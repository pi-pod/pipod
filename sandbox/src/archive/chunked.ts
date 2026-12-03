/**
 * Workspace archives that store identical large files once.
 *
 * An archive here is a small index object plus chunks. The chunks, concatenated in the order
 * the index lists them, are the workspace's tar stream, byte for byte. Each large file is cut
 * into chunks of its own (see {@link Chunker}), so a toolchain or a dependency tree present in
 * many workspaces is stored once; everything else in the stream, the per-file headers and the
 * small files, goes into chunks that belong to one archive in practice. Chunks are named by
 * the SHA-256 of their content and live under a namespace, and only archives packed with the
 * same namespace ever share them: the caller picks it so that sharing never crosses owners.
 *
 * Nothing in the object store records which chunks are in use except the indexes themselves.
 * {@link ChunkedArchives.collectGarbage} therefore reads every index in the store and deletes
 * the chunks in this host's namespace that none of them lists.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { Chunker } from "./chunker.js";
import { TarSplitter } from "./tar-split.js";
import type { ObjectStore, PackResult, StoredObject } from "./types.js";

const compress = promisify(zlib.zstdCompress);
const decompress = promisify(zlib.zstdDecompress);

const FORMAT = "pipod-chunked-archive";
const MB = 1024 ** 2;
/** Files at least this large get chunks of their own; they are three quarters of archive bytes. */
const LARGE_FILE_BYTES = 256 * 1024;
const LARGE_FILE_CHUNKS = { min: 256 * 1024, averageBits: 20, max: 4 * MB };
/** The rest of the stream is not expected to match anything, so it is cut at a fixed size. */
const REST_CHUNKS = { min: 4 * MB, averageBits: 0, max: 4 * MB };
/**
 * A chunk nothing lists is deleted only once it is this old. Packing and collection never
 * overlap on one host, so this is not what keeps a chunk an archive in progress needs; it
 * bounds the damage of the cases outside that rule, such as a second host wrongly configured
 * with this host's id.
 */
const UNLISTED_CHUNK_GRACE_MS = 24 * 60 * 60_000;

const SHA256 = /^[0-9a-f]{64}$/;
const NAMESPACE = /^_chunks\/[A-Za-z0-9._-]{1,64}\/[0-9a-f]{32}$/;
/** Where an index object lives: beside the single-object archives of the same sandbox. */
export const CHUNKED_ARCHIVE_KEY = /^[^/]+\/chunked\/upper-[0-9a-f]{64}\.tar\.zst$/;

type ChunkRef = [sha256: string, bytes: number];

/**
 * The index object, zstd-compressed JSON. `layout` reproduces the stream in order: a number
 * takes that many bytes from the concatenation of the `rest` chunks, a pair is a chunk of a
 * large file.
 */
interface ArchiveIndex {
  format: typeof FORMAT;
  version: 1;
  chunks: string;
  tar: { sha256: string; bytes: number };
  rest: ChunkRef[];
  layout: Array<number | ChunkRef>;
}

export function chunkedArchiveKey(sandboxId: string, indexSha256: string): string {
  return `${sandboxId}/chunked/upper-${indexSha256}.tar.zst`;
}

export class ChunkedArchives {
  /** Chunk keys this process has written or read back intact; these are not checked again. */
  private readonly intact = new Set<string>();
  /** Chunks each index lists, kept because indexes never change and collection reads them all. */
  private readonly listed = new Map<string, string[]>();
  private writers = 0;
  private collecting: Promise<unknown> | null = null;

  constructor(
    private readonly objects: ObjectStore,
    private readonly spoolDir: string,
    hostId: string,
  ) {
    this.hostPrefix = `_chunks/${safeName(hostId)}`;
  }

  private readonly hostPrefix: string;

  /**
   * Store `tar` as an archive of `sandboxId` and return the index object that now holds it.
   *
   * `scope` names the group of archives this one may share chunks with: archives packed on
   * this host with the same scope, and no others. It is hashed, never stored.
   *
   * Resolves only after the archive has been read back from the object store and found to be
   * the stream that was packed, and its index stored, so the caller may then delete its only
   * other copy. The result describes the index object, as `packDir` describes its file.
   */
  async pack(tar: AsyncIterable<Buffer>, sandboxId: string, scope: string): Promise<StoredObject & PackResult> {
    const namespace = `${this.hostPrefix}/${scopeName(scope)}`;
    // Until the index is stored nothing lists the chunks it relies on, so collection waits.
    while (this.collecting) await this.collecting;
    this.writers++;
    try {
      const index: ArchiveIndex = { format: FORMAT, version: 1, chunks: namespace, tar: { sha256: "", bytes: 0 }, rest: [], layout: [] };
      const uploads: Array<{ sha256: string; data: Buffer }> = [];
      const chunkOf = (data: Buffer): ChunkRef => {
        const sha256 = createHash("sha256").update(data).digest("hex");
        uploads.push({ sha256, data });
        return [sha256, data.length];
      };
      const large = new Chunker((data) => index.layout.push(chunkOf(data)), LARGE_FILE_CHUNKS);
      const rest = new Chunker((data) => index.rest.push(chunkOf(data)), REST_CHUNKS);
      const splitter = new TarSplitter(
        {
          rest: (bytes) => {
            rest.write(bytes);
            const last = index.layout[index.layout.length - 1];
            if (typeof last === "number") index.layout[index.layout.length - 1] = last + bytes.length;
            else index.layout.push(bytes.length);
          },
          large: (bytes, last) => {
            large.write(bytes);
            if (last) large.flush();
          },
        },
        LARGE_FILE_BYTES,
      );
      const digest = createHash("sha256");
      for await (const bytes of tar) {
        digest.update(bytes);
        index.tar.bytes += bytes.length;
        splitter.write(bytes);
        for (const upload of uploads.splice(0)) await this.storeChunk(namespace, upload.sha256, upload.data);
      }
      splitter.end();
      large.flush();
      rest.flush();
      for (const upload of uploads.splice(0)) await this.storeChunk(namespace, upload.sha256, upload.data);
      index.tar.sha256 = digest.digest("hex");
      await this.reassemble(index, async () => undefined);

      const encoded = await compress(Buffer.from(JSON.stringify(index)));
      const sha256 = createHash("sha256").update(encoded).digest("hex");
      const key = chunkedArchiveKey(sandboxId, sha256);
      await this.putBytes(key, encoded, sha256);
      return { key, sha256, size: encoded.length };
    } finally {
      this.writers--;
    }
  }

  /**
   * Write the tar stream an index describes to `write`, in order. Every chunk is checked
   * against its name and the whole stream against the index, and a mismatch throws.
   * `scopes` are the ones the reader is entitled to; an index packed under any other scope,
   * on whichever host, is refused before a chunk is read.
   */
  async unpack(indexFile: string, scopes: readonly string[], write: (bytes: Buffer) => Promise<void>): Promise<void> {
    const index = await parseIndex(await fs.promises.readFile(indexFile));
    if (!scopes.some((scope) => index.chunks.endsWith(`/${scopeName(scope)}`))) {
      throw new Error("archive index was packed under a scope this sandbox may not read");
    }
    await this.reassemble(index, write);
  }

  private async reassemble(index: ArchiveIndex, write: (bytes: Buffer) => Promise<void>): Promise<void> {
    const digest = createHash("sha256");
    let bytes = 0;
    const emit = async (data: Buffer): Promise<void> => {
      digest.update(data);
      bytes += data.length;
      await write(data);
    };
    let restAt = 0;
    let restChunk: Buffer = Buffer.alloc(0);
    for (const entry of index.layout) {
      if (typeof entry !== "number") {
        await emit(await this.readChunk(index.chunks, entry));
        continue;
      }
      for (let wanted = entry; wanted > 0; ) {
        if (restChunk.length === 0) {
          const next = index.rest[restAt++];
          if (!next) throw new Error("archive index lists less data than its layout takes");
          restChunk = await this.readChunk(index.chunks, next);
        }
        const piece = restChunk.subarray(0, wanted);
        restChunk = restChunk.subarray(piece.length);
        wanted -= piece.length;
        await emit(piece);
      }
    }
    if (restChunk.length > 0 || restAt !== index.rest.length) throw new Error("archive index lists data its layout never takes");
    if (bytes !== index.tar.bytes || digest.digest("hex") !== index.tar.sha256) {
      throw new Error("archive chunks do not reassemble into the stream that was packed");
    }
  }

  /**
   * Delete this host's chunks that no index in the store lists, and return what was freed.
   *
   * A chunk is deleted on the strength of not being listed, so the listing has to be whole.
   * `knownIndexes` are the index objects the caller is certain exist (the ones its sandboxes
   * point at). Returns null without deleting anything when an archive is being packed, when
   * the store's listing lacks any of those, or when any index could not be read.
   */
  async collectGarbage(knownIndexes: Iterable<string>, now = Date.now()): Promise<{ chunks: number; bytes: number } | null> {
    if (this.writers > 0 || this.collecting) return null;
    const run = this.collect(knownIndexes, now);
    this.collecting = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      this.collecting = null;
    }
  }

  private async collect(knownIndexes: Iterable<string>, now: number): Promise<{ chunks: number; bytes: number } | null> {
    const objects = await this.objects.list("");
    const indexes = new Set(objects.map((object) => object.key).filter((key) => CHUNKED_ARCHIVE_KEY.test(key)));
    // An index the caller knows of that the listing does not show means the listing cannot
    // be trusted to show the others either.
    for (const key of knownIndexes) {
      if (!indexes.has(key)) return null;
    }
    for (const key of this.listed.keys()) {
      if (!indexes.has(key)) this.listed.delete(key);
    }
    const inUse = new Set<string>();
    for (const key of indexes) {
      let keys = this.listed.get(key);
      if (!keys) {
        const file = path.join(this.spoolDir, `index-${randomUUID()}`);
        try {
          await this.objects.get(key, file);
          const index = await parseIndex(await fs.promises.readFile(file));
          keys = [...index.rest, ...index.layout.filter((entry): entry is ChunkRef => typeof entry !== "number")]
            .map(([sha256]) => chunkKey(index.chunks, sha256));
        } catch {
          return null;
        } finally {
          await fs.promises.rm(file, { force: true });
        }
        this.listed.set(key, keys);
      }
      for (const chunk of keys) inUse.add(chunk);
    }
    const freed = { chunks: 0, bytes: 0 };
    for (const object of objects) {
      if (!object.key.startsWith(`${this.hostPrefix}/`) || inUse.has(object.key)) continue;
      if (now - object.lastModified < UNLISTED_CHUNK_GRACE_MS) continue;
      await this.objects.delete(object.key);
      this.intact.delete(object.key);
      freed.chunks++;
      freed.bytes += object.size;
    }
    return freed;
  }

  /** Make sure the store holds this chunk, intact, without sending it again if it does. */
  private async storeChunk(namespace: string, sha256: string, data: Buffer): Promise<void> {
    const key = chunkKey(namespace, sha256);
    if (this.intact.has(key)) return;
    if ((await this.objects.head(key)) !== null) {
      // Another archive stored it. Rely on it only after reading it back once; a damaged
      // copy is replaced below.
      const stored = await this.readChunk(namespace, [sha256, data.length]).catch(() => null);
      if (stored) return;
    }
    const encoded = await compress(data);
    await this.putBytes(key, encoded, createHash("sha256").update(encoded).digest("hex"));
    this.intact.add(key);
  }

  private async putBytes(key: string, bytes: Buffer, sha256: string): Promise<void> {
    const file = path.join(this.spoolDir, `chunk-${randomUUID()}`);
    await fs.promises.mkdir(this.spoolDir, { recursive: true });
    try {
      await fs.promises.writeFile(file, bytes, { mode: 0o600 });
      await this.objects.put(key, file, { sha256 });
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }

  private async readChunk(namespace: string, [sha256, bytes]: ChunkRef): Promise<Buffer> {
    const key = chunkKey(namespace, sha256);
    const file = path.join(this.spoolDir, `chunk-${randomUUID()}`);
    await fs.promises.mkdir(this.spoolDir, { recursive: true });
    try {
      await this.objects.get(key, file);
      const data = await decompress(await fs.promises.readFile(file), { maxOutputLength: bytes + 1 });
      if (data.length !== bytes || createHash("sha256").update(data).digest("hex") !== sha256) {
        throw new Error(`archive chunk ${sha256.slice(0, 12)}… does not match its name`);
      }
      this.intact.add(key);
      return data;
    } catch (error) {
      // Whatever this process believed about the chunk, the store says otherwise; the next
      // archive that needs it stores it again.
      this.intact.delete(key);
      throw error;
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }
}

function chunkKey(namespace: string, sha256: string): string {
  return `${namespace}/${sha256.slice(0, 2)}/${sha256}.zst`;
}

/** The namespace segment for a sharing scope: a digest, so the scope itself is never a key. */
function scopeName(scope: string): string {
  return createHash("sha256").update(scope).digest("hex").slice(0, 32);
}

/** A host id as one object-key segment; anything it cannot spell is replaced by a digest. */
function safeName(name: string): string {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) && !/^\.+$/.test(name)
    ? name
    : createHash("sha256").update(name).digest("hex").slice(0, 32);
}

/** Decode an index object, accepting only what {@link ChunkedArchives.pack} can have written. */
async function parseIndex(encoded: Buffer): Promise<ArchiveIndex> {
  const index = JSON.parse((await decompress(encoded, { maxOutputLength: 512 * MB })).toString("utf8")) as ArchiveIndex;
  const size = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const ref = (value: unknown): value is ChunkRef =>
    Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && SHA256.test(value[0]) && size(value[1]);
  if (
    index?.format !== FORMAT || index.version !== 1 ||
    typeof index.chunks !== "string" || !NAMESPACE.test(index.chunks) ||
    typeof index.tar?.sha256 !== "string" || !SHA256.test(index.tar.sha256) || !size(index.tar.bytes) ||
    !Array.isArray(index.rest) || !index.rest.every(ref) ||
    !Array.isArray(index.layout) || !index.layout.every((entry) => size(entry) || ref(entry))
  ) {
    throw new Error("not a chunked archive index this release understands");
  }
  return index;
}
