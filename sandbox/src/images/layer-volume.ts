import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "../runtime/exec.js";
import { mountLoop, THIN_MKFS_OPTIONS, THIN_MOUNT_OPTIONS } from "../runtime/disk.js";
import { isMounted } from "../runtime/overlay.js";

/**
 * Gives the extracted-layer store a filesystem of its own.
 *
 * Layers used to be directories on whatever filesystem holds the state volume. Two things
 * about that made every cold start expensive:
 *  - most host filesystems cannot seal files (ext4 needs a feature flag that changes how old
 *    kernels mount it, which is not this service's to set on someone's volume), so the only
 *    proof a layer was intact was to read all of it again;
 *  - a host restored from a file-level snapshot gets new inodes and timestamps for every
 *    file, so the cheap "nothing changed" fingerprint could never match after a resume.
 *
 * A sparse ext4 image the service formats itself, with fs-verity on, fixes both: files can be
 * sealed (seal.ts), and inode numbers and timestamps live inside the image, so they survive
 * however the host moves the image file around. It costs what the layers occupy: the image
 * starts as one hole, and deleted layers punch their blocks back out.
 *
 * The image is a cache. Every layer in it can be rebuilt from the verified compressed blobs
 * kept beside it, which is also how it is first filled: existing layer directories are not
 * copied in, they are dropped and re-extracted by the store's normal repair path.
 *
 * Returns whether the store is on the volume. `false` means this host cannot provide it (no
 * loop devices, no fs-verity, an old mkfs) or sandboxes are still running on the old
 * directories; the store then works exactly as before, on the directory.
 * An image that exists but cannot be mounted is an error, never a silent fallback: falling
 * back would rebuild every layer into a directory that the image hides at the next boot.
 */
export async function mountLayerVolume(stateDir: string, log: (message: string) => void = () => undefined): Promise<boolean> {
  const layers = path.join(stateDir, "layers");
  const image = path.join(stateDir, "layers.ext4");
  fs.mkdirSync(layers, { recursive: true });
  if (isMounted(layers)) return true;
  if (layersInUse(layers)) {
    log("sandboxes are running on the layer directories; the layer volume takes over at the next start without them");
    return false;
  }

  if (!fs.existsSync(image)) {
    const unavailable = await create(image, stateDir);
    if (unavailable !== null) {
      log(`layer volume unavailable, keeping layer directories: ${unavailable}`);
      return false;
    }
    log("created the layer volume; layers are re-extracted into it from their verified blobs");
  }
  // Anything in the directory now would only be hidden under the mount, still occupying the
  // disk: the directories the volume replaces, or what an older build rebuilt after a
  // rollback. Both are rebuilt inside the volume from the retained blobs.
  for (const entry of fs.readdirSync(layers)) fs.rmSync(path.join(layers, entry), { recursive: true, force: true });

  try {
    await mountLoop(image, layers, MOUNT_OPTIONS);
  } catch (first) {
    // An unclean stop the journal could not replay on its own. Repair, then try once more.
    await run("e2fsck", ["-fy", image]);
    try {
      await mountLoop(image, layers, MOUNT_OPTIONS);
    } catch {
      throw new Error(
        `the layer volume ${image} cannot be mounted (${first instanceof Error ? first.message : String(first)}); ` +
          "it is a cache: delete it to rebuild the layers from their blobs at the next start",
      );
    }
  }
  return true;
}

/** `discard` returns a deleted layer's blocks to the host as soon as ext4 frees them. */
const MOUNT_OPTIONS = `nodev,noatime,discard,${THIN_MOUNT_OPTIONS}`;

/** Whether a mounted sandbox root still names a directory under `layers` as a lower. */
function layersInUse(layers: string): boolean {
  try {
    return fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((line) => {
      const lowers = /(?:^|,)lowerdir=([^, ]+)/.exec(line)?.[1];
      return lowers?.split(":").some((lower) => lower.startsWith(`${layers}/`)) ?? false;
    });
  } catch {
    return true;
  }
}

/**
 * Format the image and prove this kernel will mount it read-write, before anything is given
 * up for it. Returns `null` on success, otherwise why this host cannot have a layer volume.
 */
async function create(image: string, stateDir: string): Promise<string | null> {
  const temporary = `${image}.creating-${randomUUID()}`;
  const probe = `${image}.probe-${randomUUID()}`;
  try {
    // As large as the volume it lives on, so it can never be the reason a layer does not fit.
    // The size is only an address space: nothing is allocated until a layer is written.
    const volume = fs.statfsSync(stateDir);
    const bytes = Math.floor((volume.blocks * volume.bsize) / 1024 ** 2) * 1024 ** 2;
    fs.closeSync(fs.openSync(temporary, "wx", 0o600));
    fs.truncateSync(temporary, bytes);
    const made = await run("mkfs.ext4", ["-q", "-F", "-m", "0", "-O", "verity", "-J", "size=64", "-E", THIN_MKFS_OPTIONS, temporary]);
    if (made.code !== 0) return `mkfs.ext4 failed: ${made.stderr.trim()}`;
    fs.mkdirSync(probe);
    try {
      await mountLoop(temporary, probe, MOUNT_OPTIONS);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const unmounted = await run("umount", [probe]);
    if (unmounted.code !== 0) return `umount failed: ${unmounted.stderr.trim()}`;
    fs.renameSync(temporary, image);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.rmSync(probe, { recursive: true, force: true });
  }
}
