/**
 * Cuts a byte stream into chunks at positions chosen by the content itself.
 *
 * A boundary falls wherever a rolling hash of the preceding bytes hits a fixed pattern, so the
 * same run of bytes is cut the same way wherever it appears: two versions of a file that
 * differ in the middle still share the chunks before and after the difference. Chunks are
 * between `min` and `max` bytes and average about `2 ** averageBits` beyond the minimum.
 *
 * The hash table is part of what makes two archives share chunks. Changing it, or the size
 * parameters callers pass, loses no data but stops new chunks matching stored ones.
 */
const GEAR = (() => {
  const table = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    table[i] = x;
  }
  return table;
})();

export interface ChunkSizes {
  min: number;
  averageBits: number;
  max: number;
}

export class Chunker {
  private parts: Buffer[] = [];
  private bytes = 0;
  private hash = 0;
  private readonly mask: number;

  constructor(
    private readonly emit: (chunk: Buffer) => void,
    private readonly sizes: ChunkSizes,
  ) {
    this.mask = (1 << sizes.averageBits) - 1;
  }

  write(input: Buffer): void {
    let start = 0;
    let at = 0;
    while (at < input.length) {
      const held = this.bytes + (at - start);
      if (held < this.sizes.min) {
        // No boundary is allowed yet, so these bytes need not be hashed.
        at += Math.min(input.length - at, this.sizes.min - held);
        continue;
      }
      const limit = Math.min(input.length, at + (this.sizes.max - held));
      let hash = this.hash;
      let cut = -1;
      for (; at < limit; at++) {
        hash = ((hash << 1) + GEAR[input[at]!]!) >>> 0;
        if ((hash & this.mask) === 0) {
          cut = at + 1;
          break;
        }
      }
      this.hash = hash;
      if (cut < 0 && this.bytes + (at - start) >= this.sizes.max) cut = at;
      if (cut < 0) continue;
      this.parts.push(input.subarray(start, cut));
      this.bytes += cut - start;
      this.flush();
      start = cut;
      at = cut;
    }
    if (start < input.length) {
      this.parts.push(input.subarray(start));
      this.bytes += input.length - start;
    }
  }

  /** End the current chunk here, whatever its size. */
  flush(): void {
    if (this.bytes === 0) return;
    const chunk = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts);
    this.parts = [];
    this.bytes = 0;
    this.hash = 0;
    this.emit(chunk);
  }
}
