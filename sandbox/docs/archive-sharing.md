# Archives that share large files

`PI_POD_SANDBOX_ARCHIVE_DEDUP=1` changes how a workspace is archived on the `local` and `s3`
drivers. Instead of one compressed tar per archive, the large files in it are stored once
for all of an owner's archives. The `proxy` driver is unaffected.

On one self-hosted site, files of 256 KiB and more were three quarters of archive bytes, and
across 24 archives 40% of those bytes were copies of a file another archive already held; the
share kept rising with more archives. Small files and per-file headers did not repeat in a
way worth one object per directory, so they are not shared.

## What an archive is

| Object | Key | Content |
| --- | --- | --- |
| index | `<sandbox>/chunked/upper-<sha256 of the object>.tar.zst` | zstd-compressed JSON: which chunks, in what order |
| chunk | `_chunks/<host id>/<scope>/<first two hex>/<sha256 of the plain bytes>.zst` | zstd-compressed bytes |

The chunks, concatenated as the index lists them, are the tar stream a single-object archive
would hold compressed, byte for byte. The index records that stream's SHA-256 and length:

```json
{ "format": "pipod-chunked-archive", "version": 1,
  "chunks": "_chunks/local/3f…",
  "tar": { "sha256": "…", "bytes": 1812348928 },
  "rest": [["<sha256>", 4194304], …],
  "layout": [1536, ["<sha256>", 1048576], 512, …] }
```

Reading `layout` in order, a number takes that many bytes from the `rest` chunks laid end to
end, and a pair is one chunk of a large file. Each large file is cut into chunks of its own
at positions its content decides, so the same file gives the same chunks in every archive,
and two versions of a file share what they have in common.

The row points at the index exactly as it points at a single-object archive: same key
shape, the object's own SHA-256 and size. The handshake, import, hold and retire routes
carry it unchanged. `archiveSizeBytes` in the usage feed is therefore the index's size, a few
kilobytes, not the bytes the archive occupies together with others.

## Who shares with whom

`<scope>` is a digest of the sandbox's owner key, so archives share chunks only with other
archives of the same owner on the same host. A sandbox without an owner shares with nothing.
A restore refuses an index whose scope is neither the sandbox's own nor its owner's, before
reading a chunk. Two owners holding the same file never learn it from each other: nothing
about one owner's archive, including how long it took, depends on another's.

## What is checked, and when

- Packing stores each new chunk with its checksum and reads an existing chunk back once
  before relying on it. Before the index is stored, the whole archive is read back from the
  object store and must reassemble into the stream that was packed. Only then is the local
  workspace released, as before.
- Restoring checks every chunk against its name and the reassembled stream against the
  index. A missing or damaged chunk fails the restore; the sandbox stays archived.

## Chunks nobody lists

Deleting or replacing an archive deletes its index. Its chunks stay until the daily
collection: the host lists the store, reads every index in it (its own and other hosts'),
and deletes the chunks under its own `_chunks/<host id>/` that no index lists and that are
more than 24 hours old. It never runs while this host is packing an archive, and it deletes
nothing if any index fails to read or if the listing lacks an index one of this host's
sandboxes points at: a listing that misses one index cannot be trusted about the rest. Hosts sharing a store must have different
`PI_POD_SANDBOX_HOST_ID`s, as they already must for disaster-recovery snapshots.

## Archives written before

With the setting on, the host also moves existing single-object archives to chunks, a few
each minute while no archive is being made: it re-cuts the stored tar stream without
extracting it, reads the result back, compares it with the original stream, repoints the
row, and deletes the old object. Shared or held rows are skipped. A sandbox being converted
waits to start until its conversion finishes. Conversion needs free space of about twice the
archive being converted, and waits when there is less.

## Turning it on, and back off

A release that predates this cannot restore a chunked archive: the restore fails and the
archive is untouched. So turn the setting on once you no longer intend to roll the sandbox
back to such a release. Turning it off stops new archives and conversions from using
chunks; chunked archives already written stay restorable and are rewritten as single
objects only when their sandbox is next archived.

## Reading an archive by hand

```sh
zstd -dc <store>/<sandbox>/chunked/upper-<sha>.tar.zst > index.json
python3 - index.json <store> <<'PY' | tar --extract --xattrs --xattrs-include='*' --acls --numeric-owner -p -C <dir>
import json, subprocess, sys
index = json.load(open(sys.argv[1])); store = sys.argv[2]
def chunk(ref):
    path = f"{store}/{index['chunks']}/{ref[0][:2]}/{ref[0]}.zst"
    return subprocess.run(["zstd", "-dc", path], check=True, capture_output=True).stdout
rest, at = b"", 0
for entry in index["layout"]:
    if isinstance(entry, list):
        sys.stdout.buffer.write(chunk(entry)); continue
    while entry:
        if not rest: rest = chunk(index["rest"][at]); at += 1
        sys.stdout.buffer.write(rest[:entry]); taken = min(entry, len(rest)); rest = rest[taken:]; entry -= taken
PY
```
