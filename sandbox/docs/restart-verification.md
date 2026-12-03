# Restart-time image verification

## Outcome and trust boundary

A measured Metis restart spent 361.7 of 362.4 seconds in image verification;
reconciling 799 sandbox rows took less than a second. The expensive work was
reconstructing comparison trees from retained blobs, not adopting archives.

The goal is to reuse that work without starting the API before the integrity gate.
The cache is host-owned state under `images/verifications-v1/` (directory 0700,
records 0600), outside pod mounts. As with the existing image store, a hostile host
administrator or a forged host snapshot is outside this boundary. A receipt alone
is never enough to mount a lower.

## What stays checked

Every stored ref still passes the boot gate, not just refs used by resumable rows.
The config blob is still hashed and its `rootfs.diff_ids` cross-checked against
recorded layer sources. Each distinct compressed blob is cryptographically hashed
once per offline validation pass. A missing/corrupt blob is fetched and verified,
or startup fails. Pinned sandbox layer selections still have to match the image.
`resolve()` still refuses caches not admitted by verification.

The initial scope-narrowing proposal was rejected during implementation because it
removed these existing safeguards. Neither the integrity checks nor CI were changed
to accommodate the optimization.

## What is reused

After full verification, a versioned receipt binds the diff_id, compressed blob
digest and media type to the extracted tree's content digest, metadata fingerprint,
uncompressed byte count and verification time. The tree digest is **not** the OCI
tar's diff_id: it describes the extracted contents, modes, ownership, links and xattrs.

On restart, the compressed blob is still checked. A receipt then skips decompression,
temporary extraction and content hashing only if:

- its blob, diff_id and media type match the current verified mapping;
- its uncompressed size fits the current per-layer limit;
- the live tree's metadata fingerprint matches;
- and either it is less than six hours old (future timestamps are misses too), or the
  layer was sealed and every file in it still is (below).

The fingerprint includes paths, types, modes, owners, sizes, inodes, link counts,
mtime and ctime; normal filesystem writes, link changes and xattr changes invalidate
it. Missing, malformed, expired or mismatched receipts fall back to full verification
and the existing repair path. An interrupted repair cannot leave reusable old evidence.
Identical blob/lower mappings shared by ref aliases are checked once within the
offline boot pass; that memoization is not kept across passes.

The six-hour content scrub detects corruption beneath the filesystem. It refreshes
matching receipts after a successful content check, and durably removes a receipt
when corruption is found, so restarting cannot resurrect it. Receipt age is bounded
independently of the timer: repeated restarts cannot postpone content verification.
Changing either fingerprint/digest algorithm requires a new cache namespace/version.

## Sealed layers

A receipt younger than six hours stands in for contents nobody has read since. That bound
is what made every restart after a long stop pay full verification again, and a host
restored from a file-level snapshot paid it on every start, because restored files get new
inodes and timestamps and no fingerprint can match.

The layer store therefore lives in a filesystem the service owns: `<state>/layers.ext4`, a
sparse ext4 image formatted with fs-verity and loop-mounted at `<state>/layers`
(`src/images/layer-volume.ts`). Inode numbers and timestamps are inside the image, so they
survive however the host moves the file. Before a layer's contents are compared with the
tree rebuilt from its verified blob, every regular file in it is sealed with fs-verity
(`src/images/seal.ts`, helper `pps-seal`): the file can no longer be written, and the
kernel checks every block read from it against a hash tree built at that moment. A file
cannot be unsealed, only replaced, and replacing it changes the fingerprint. The receipt
records `sealed: true`.

A sealed receipt does not expire. At boot the layer is accepted without reading its
contents when the fingerprint matches **and** the kernel reports every regular file as
still sealed (`statx`, no file or hash-tree reads). A layer with an unsealed file is verified
in full like any other.
What the six-hour bound guarded is now enforced on every read: a block that rots after
verification returns an I/O error to whoever reads it, never different bytes. The six-hour
scrub still reads every layer, treats that I/O error as a mismatch, and drops the receipt
so the next pull or boot rebuilds the layer from its blob.

Every stored ref still passes the gate. The image is a cache; deleting `layers.ext4`
while the service is stopped rebuilds every layer from the blobs. Compressed sources
never move into the extracted-layer image: otherwise deleting that cache could delete
its independent recovery source too.

The volume is used only when this host can provide it (loop devices, fs-verity, an
`mkfs.ext4` that knows the feature). Otherwise, and while sandboxes adopted across a
restart still run on layer directories, the store works on directories exactly as before.
The first start on the volume drops the old layer directories and re-extracts every layer
from its blob. An image that exists but cannot be mounted (after one `e2fsck -fy`) fails
the boot rather than fall back, because a fallback would rebuild directories the image
then hides.

Measured on kernel 6.8 with 13 layers (33,000 files, 1.6 GiB extracted, 466 MiB of blobs),
`image-verify` in the boot log:

| Case | Layer directories | Sealed volume |
| --- | --- | --- |
| Restart, receipts 7 h old | 29–47 s | 0.8 s |
| The same with the page cache dropped | 34.8 s | 1.4 s |
| State directory copied file by file, then started | 25.4 s (receipts fresh) | 2.3 s (receipts 7 h old) |
| Restart, receipts fresh | 1.0 s | 1.3 s |

These measurements include full hashing of the compressed blobs.

## Compressed layer blobs

On a filesystem that supports fs-verity, the verifier seals the compressed layer blob,
then verifies its OCI digest through that seal. It stores a private receipt alongside the
blob binding the OCI digest (the cache filename) to the kernel's measured verity digest.
On subsequent boots a matching measurement avoids reading the compressed data. A replacement
file, even one with a different valid seal, cannot use the old receipt. Configuration blobs
are small and still checked by reading. Normal downloads are stream-verified; their first
cached verification can produce a receipt. A damaged sealed source fails when read; if layer
recovery cannot decompress it, the store rechecks the compressed bytes and refetches from
the registry if corrupt. Required inputs that cannot be recovered still fail closed.

The blob path stays `<state>/images/blobs`. If that path is not on verity-enabled ext4,
f2fs or btrfs, or the kernel or helper does not support sealing, the full OCI read remains
mandatory. A self-host operator can provision a suitable filesystem at the same path while
the service is stopped, copying the original blob store into it and keeping the original as
rollback until verification succeeds. The mount must be present on every start, including
a rollback; older runtimes can read the same sealed files and rehash them without the receipts.
Do not enable filesystem features on a live shared state volume to pursue this optimization.
On snapshot-based hosts, verify that restore retains fs-verity before claiming the fast path;
if a snapshot restores ordinary files instead, the runtime re-verifies their contents.

## Verification and deployment

Use the production offline verifier (`dist/scripts/verify-images.js`) against an
explicit disposable state directory for cold/warm runs, content/mode/xattr changes,
missing blobs, invalid selections and expired receipts. Do not run an offline verifier
against state owned by a live service. Existing integration/root qualification remains
required; no unit tests are added or run.

The first verification after upgrading populates receipts and may remain slow. Measure
a second restart on unchanged inputs using the `sandbox boot phase` log, and report
`image-verify` and total time separately. A real sandbox-container recreate stops its
live pods: do not use one merely as a benchmark. Prefer a disposable volume containing
only copies of the host image cache for production-scale measurements, and defer any
live activation that cannot preserve active work.
