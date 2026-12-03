/**
 * Finds the large file bodies in a tar byte stream.
 *
 * A workspace archive is mostly a few large files (toolchains, native modules, packed git
 * history) that are identical in many workspaces, plus a great many small files and per-file
 * headers that are not. To store the large files once they have to be cut out of the stream
 * at exactly their own boundaries, and only tar's framing knows where those are.
 *
 * This reads no more of tar than that framing: where each header is, how long the body after
 * it is, and whether the member is a file. Everything it is given comes back out, in order,
 * as either `rest` or `large`, so the two concatenated in arrival order are always the
 * original stream. Misreading the framing can therefore only make sharing worse, never lose
 * a byte: a header that does not check out turns the remainder of the stream into one large
 * body.
 */
const BLOCK = 512;

export interface TarSplitSink {
  /** Bytes that are not part of a large file body: headers, padding, small bodies. */
  rest(bytes: Buffer): void;
  /** A piece of a large file body; `last` marks the end of that file. */
  large(bytes: Buffer, last: boolean): void;
}

export class TarSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** What the bytes after the current header are, and how many of them remain. */
  private state: "header" | "large" | "small" | "extension" | "padding" | "unframed" = "header";
  private remaining = 0;
  private paddingAfter = 0;
  /** A pax extended header being collected, and the size it announced for the next member. */
  private extension: { pax: boolean; parts: Buffer[] } | null = null;
  private announcedSize: number | null = null;

  constructor(
    private readonly sink: TarSplitSink,
    private readonly largeBytes: number,
  ) {}

  write(chunk: Buffer): void {
    if (this.state === "unframed") {
      this.sink.large(chunk, false);
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    for (;;) {
      if (this.state === "header") {
        if (this.pendingBytes < BLOCK) return;
        this.header(this.take(BLOCK));
        if ((this.state as string) === "unframed") {
          if (this.pendingBytes > 0) this.sink.large(this.take(this.pendingBytes), false);
          return;
        }
        continue;
      }
      if (this.pendingBytes === 0) return;
      const piece = this.take(Math.min(this.remaining, this.pendingBytes));
      this.remaining -= piece.length;
      if (this.state === "large") this.sink.large(piece, this.remaining === 0);
      else {
        if (this.state === "extension") this.extension?.parts.push(piece);
        this.sink.rest(piece);
      }
      if (this.remaining > 0) return;
      if (this.state === "extension") this.extensionRead();
      if (this.state !== "padding" && this.paddingAfter > 0) {
        this.state = "padding";
        this.remaining = this.paddingAfter;
        this.paddingAfter = 0;
      } else {
        this.state = "header";
      }
    }
  }

  /** The stream is over; whatever is still buffered is emitted. */
  end(): void {
    if (this.pendingBytes > 0) this.sink.rest(this.take(this.pendingBytes));
    if (this.state === "large" || this.state === "unframed") this.sink.large(Buffer.alloc(0), true);
  }

  private take(bytes: number): Buffer {
    const first = this.pending[0]!;
    if (first.length === bytes) {
      this.pending.shift();
      this.pendingBytes -= bytes;
      return first;
    }
    const all = this.pending.length === 1 ? first : Buffer.concat(this.pending);
    const rest = all.subarray(bytes);
    this.pending = rest.length > 0 ? [rest] : [];
    this.pendingBytes = rest.length;
    return all.subarray(0, bytes);
  }

  private header(block: Buffer): void {
    // End-of-archive markers and inter-archive padding are zero blocks.
    if (block.every((byte) => byte === 0)) {
      this.sink.rest(block);
      return;
    }
    if (!checksumMatches(block)) {
      this.state = "unframed";
      this.sink.large(block, false);
      return;
    }
    this.sink.rest(block);
    const type = String.fromCharCode(block[156] || 0x30);
    let size = fieldNumber(block, 124, 12);
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      // Extended headers and GNU long names: metadata for the member that follows.
      this.extension = { pax: type === "x", parts: [] };
      this.body("extension", size);
      if (size === 0) this.extensionRead();
      return;
    }
    if (this.announcedSize !== null) size = this.announcedSize;
    this.announcedSize = null;
    // Links, devices, directories and FIFOs carry no body whatever their size field says.
    if ("123456".includes(type) || !Number.isSafeInteger(size) || size <= 0) return;
    this.body(size >= this.largeBytes ? "large" : "small", size);
  }

  private body(state: "large" | "small" | "extension", size: number): void {
    this.paddingAfter = (BLOCK - (size % BLOCK)) % BLOCK;
    if (size === 0) return;
    this.state = state;
    this.remaining = size;
  }

  /** A pax header may carry the real size of a member too large for the header's own field. */
  private extensionRead(): void {
    const extension = this.extension;
    this.extension = null;
    if (!extension?.pax) return;
    const records = Buffer.concat(extension.parts);
    for (let at = 0; at < records.length; ) {
      const space = records.indexOf(0x20, at);
      if (space < 0) return;
      const length = Number(records.toString("latin1", at, space));
      if (!Number.isSafeInteger(length) || length <= 0 || at + length > records.length) return;
      const record = records.toString("latin1", space + 1, at + length - 1);
      if (record.startsWith("size=")) {
        const size = Number(record.slice(5));
        if (Number.isSafeInteger(size) && size >= 0) this.announcedSize = size;
      }
      at += length;
    }
  }
}

/** A header field: octal text, or GNU's binary form when the first bit is set. */
function fieldNumber(block: Buffer, offset: number, length: number): number {
  if (block[offset]! & 0x80) {
    let value = 0n;
    for (let i = offset + 1; i < offset + length; i++) value = (value << 8n) | BigInt(block[i]!);
    return Number(value);
  }
  const text = block.toString("latin1", offset, offset + length).replace(/[\0 ]+$/, "").trim();
  return text === "" ? 0 : /^[0-7]+$/.test(text) ? parseInt(text, 8) : Number.NaN;
}

/** tar's header checksum: the byte sum with the checksum field itself read as spaces. */
function checksumMatches(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return sum === fieldNumber(block, 148, 8);
}
