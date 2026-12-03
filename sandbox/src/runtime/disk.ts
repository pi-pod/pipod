import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ResourceSpec } from "../wire.js";
import { isMounted } from "./overlay.js";
import { run, runOk } from "./exec.js";

const GB = 1024 ** 3;
// Skip already small images. At most one legacy image is scanned at a time, off the wake path.
const LEGACY_RECLAIM_MIN_BYTES = 64 * 1024 ** 2;
const LEGACY_RECLAIM_STEP_TIMEOUT_MS = 10_000;

export interface SandboxDiskLayout {
  image: string;
  mountpoint: string;
  upper: string;
  work: string;
}

interface ExistingDiskReservation {
  id: string;
  tier: "hot" | "warm" | "stopped" | "archived" | "error";
  resources: ResourceSpec;
  ceiling: ResourceSpec;
}

/**
 * Gives every sandbox writable overlay a private fixed-size ext4 filesystem.
 *
 * A sparse image makes the quota independent of the host filesystem: unlike project
 * quotas, it needs no host mount options or per-filesystem operator setup. The host only
 * allocates blocks as the sandbox writes them, while ext4 returns ENOSPC at diskGB.
 */
export class SandboxDisks {
  private readonly legacyAttempts = new Set<string>();

  constructor(
    private readonly sandboxesDir: string,
    private readonly reserveBytes: number,
    private readonly scanAllImages = false,
  ) {}

  layout(id: string): SandboxDiskLayout {
    const directory = path.join(this.sandboxesDir, id);
    const mountpoint = path.join(directory, "writable");
    return {
      image: path.join(directory, "writable.ext4"),
      mountpoint,
      upper: path.join(mountpoint, "upper"),
      work: path.join(mountpoint, "work"),
    };
  }

  hasImage(id: string): boolean {
    return fs.existsSync(this.layout(id).image);
  }

  mounted(id: string): boolean {
    const { mountpoint } = this.layout(id);
    return fs.existsSync(mountpoint) && isMounted(mountpoint);
  }

  /** Skip newly formatted disks and those already compacted; report only worthwhile work. */
  needsLegacyReclaim(id: string): boolean {
    const { image } = this.layout(id);
    if (this.legacyAttempts.has(id) || fs.existsSync(`${image}.thin-v1`)) return false;
    const info = fs.lstatSync(image, { throwIfNoEntry: false });
    return info?.isFile() === true && info.blocks * 512 >= LEGACY_RECLAIM_MIN_BYTES;
  }

  /** One bounded maintenance attempt per daemon, and no further scans after success. */
  async reclaimLegacy(id: string): Promise<number> {
    if (!this.needsLegacyReclaim(id)) return 0;
    this.legacyAttempts.add(id);
    const bytes = await this.reclaimOffline(id, LEGACY_RECLAIM_STEP_TIMEOUT_MS);
    this.markThin(this.layout(id).image);
    return bytes;
  }

  private markThin(image: string): void {
    // This marker only saves scans; a disk-full or read-only host must not lose a workspace.
    try { fs.writeFileSync(`${image}.thin-v1`, "", { flag: "wx", mode: 0o600 }); }
    catch { /* a later daemon can try the optional work again */ }
  }

  /**
   * Reclaim zero-filled blocks in a stopped, detached ext4 backing image without changing its
   * logical bytes. The caller holds the sandbox's lifecycle slot. Refuse an attached image or
   * one that fails the read-only filesystem check; never repair or truncate retained data.
   */
  async reclaimOffline(id: string, timeout?: number): Promise<number> {
    const { image } = this.layout(id);
    if (!fs.existsSync(image)) return 0;
    const info = fs.lstatSync(image);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`workspace image is not a regular file: ${id}`);
    if (this.mounted(id) || (await runOk("losetup", ["-j", image])).trim() !== "") {
      throw new Error(`workspace image is still attached: ${id}`);
    }
    await runOk("e2fsck", ["-fn", image], { timeout });
    const before = info.blocks * 512;
    await runOk("fallocate", ["-d", image], { timeout });
    await runOk("e2fsck", ["-fn", image], { timeout });
    return Math.max(0, before - fs.statSync(image).blocks * 512);
  }

  private bytes(diskGB: number) {
    const bytes = Math.floor(diskGB * GB);
    if (!Number.isFinite(bytes) || bytes < 8 * 1024 ** 2) {
      throw new Error(`diskGB must describe an ext4 filesystem of at least 8 MiB; received ${diskGB}`);
    }
    return bytes;
  }

  private async createImage(image: string, diskGB: number): Promise<void> {
    const temporary = `${image}.creating-${randomUUID()}`;
    fs.mkdirSync(path.dirname(image), { recursive: true });
    try {
      const fd = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.ftruncateSync(fd, this.bytes(diskGB));
      } finally {
        fs.closeSync(fd);
      }
      await runOk("mkfs.ext4", ["-q", "-F", "-m", "0", "-E", THIN_MKFS_OPTIONS, temporary]);
      fs.renameSync(temporary, image);
      this.markThin(image);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  /** Mount the quota filesystem and migrate a pre-quota upper directory, if present. */
  async ensureMounted(id: string, diskGB: number): Promise<SandboxDiskLayout> {
    const layout = this.layout(id);
    fs.mkdirSync(layout.mountpoint, { recursive: true });
    if (!fs.existsSync(layout.image)) await this.createImage(layout.image, diskGB);
    if (!this.mounted(id)) await mountLoop(layout.image, layout.mountpoint, `nosuid,nodev,${THIN_MOUNT_OPTIONS}`);
    fs.mkdirSync(layout.upper, { recursive: true });
    fs.mkdirSync(layout.work, { recursive: true });
    await this.migrateLegacyLayout(id, layout);
    return layout;
  }

  private async migrateLegacyLayout(id: string, layout: SandboxDiskLayout): Promise<void> {
    const directory = path.join(this.sandboxesDir, id);
    const legacyUpper = path.join(directory, "upper");
    const legacyWork = path.join(directory, "work");
    if (!fs.existsSync(legacyUpper)) return;

    // cp -a preserves overlay whiteouts, ownership and trusted.overlay xattrs. The old
    // directory is retained unless the complete copy succeeds, so ENOSPC is recoverable by
    // raising diskGB and starting again.
    await runOk("cp", ["-a", "--", `${legacyUpper}/.`, layout.upper]);
    fs.rmSync(legacyUpper, { recursive: true, force: true });
    fs.rmSync(legacyWork, { recursive: true, force: true });
  }

  /**
   * Hand the blocks of deleted files back to the host. A sparse image only ever grows on its
   * own: ext4 forgets a deleted file's blocks, but the image file keeps them allocated until
   * the filesystem says they are free. Returns the bytes the host got back.
   *
   * An optimization, never a step anything depends on: a filesystem that is not mounted, a
   * host filesystem that cannot punch holes, or a trim that takes too long all return 0.
   */
  async trim(id: string): Promise<number> {
    const { image, mountpoint } = this.layout(id);
    if (!this.mounted(id)) return 0;
    try {
      const before = fs.statSync(image).blocks * 512;
      const trimmed = await run("fstrim", [mountpoint], { timeout: TRIM_TIMEOUT_MS });
      if (trimmed.code !== 0) return 0;
      return Math.max(0, before - fs.statSync(image).blocks * 512);
    } catch {
      return 0;
    }
  }

  async unmount(id: string): Promise<void> {
    const { mountpoint } = this.layout(id);
    if (!fs.existsSync(mountpoint) || !isMounted(mountpoint)) return;
    await runOk("umount", [mountpoint]);
  }

  async unmountVerified(id:string):Promise<void>{
    const {mountpoint}=this.layout(id);
    if(!fs.existsSync(mountpoint))return;
    if(isMounted(mountpoint))await runOk("umount",[mountpoint]);
    if(isMounted(mountpoint))throw new Error(`workspace image remains mounted at ${mountpoint}`);
  }

  async destroy(id: string): Promise<void> {
    const layout = this.layout(id);
    await this.unmount(id);
    fs.rmSync(layout.image, { force: true });
    fs.rmSync(`${layout.image}.thin-v1`, { force: true });
    this.legacyAttempts.delete(id);
    fs.rmSync(layout.mountpoint, { recursive: true, force: true });
  }

  /** ext4 supports online growth. Shrinking would require stopping the workload. */
  async grow(id: string, oldDiskGB: number, newDiskGB: number): Promise<void> {
    if (newDiskGB === oldDiskGB || !this.hasImage(id)) return;
    if (newDiskGB < oldDiskGB) {
      throw new Error(
        `disk quota cannot shrink from ${oldDiskGB}GB to ${newDiskGB}GB while preserving a sandbox filesystem`,
      );
    }

    const wasMounted = this.mounted(id);
    const layout = await this.ensureMounted(id, oldDiskGB);
    fs.truncateSync(layout.image, this.bytes(newDiskGB));
    try {
      const source = (await runOk("findmnt", ["-n", "-o", "SOURCE", "--target", layout.mountpoint])).trim();
      if (!source) throw new Error(`could not find loop device for ${layout.mountpoint}`);
      // A loop device keeps the size its image had when attached; without this, resize2fs
      // sees the old size, changes nothing, and the sandbox stays full under a larger quota.
      await runOk("losetup", ["--set-capacity", source]);
      await runOk("resize2fs", [source]);
    } finally {
      if (!wasMounted) await this.unmount(id);
    }
  }

  /**
   * Reserve every local sandbox's complete quota while accounting sparse-image blocks as
   * already paid for in statfs. This prevents individually compliant sandboxes from jointly
   * filling the host state filesystem.
   */
  admits(
    existing: ExistingDiskReservation[],
    incomingDiskGB: number,
    incomingId?: string,
  ): { ok: boolean; reason?: string; hint?: string } {
    const { committedBytes, capacityBytes } = this.capacity(existing, incomingId);
    const requested = incomingDiskGB * GB;
    if (committedBytes + requested > capacityBytes) {
      return {
        ok: false,
        reason: `disk quotas exhausted: ${(committedBytes / GB).toFixed(1)}GB committed of ${Math.max(0, capacityBytes / GB).toFixed(1)}GB, ${incomingDiskGB}GB requested`,
        hint: "archive or delete a sandbox, lower the requested disk quota, or add state-volume capacity",
      };
    }
    return { ok: true };
  }

  /**
   * Raw host-side numbers for the admission controller: blocks the named sparse images
   * actually occupy, and the state filesystem's headroom with the operator reserve removed
   * and those blocks added back (they are already paid for in statfs).
   */
  probe(ids: Iterable<string>): { capacityBytes: number; allocatedBytes: number; allocatedById: Map<string, number> } {
    let allocated = 0;
    const allIds = new Set(ids);
    // Include abandoned images not represented by SQLite: deleting a row must not buy quota.
    if (this.scanAllImages) {
      for (const entry of fs.readdirSync(this.sandboxesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) allIds.add(entry.name);
      }
    }
    const allocatedById = new Map<string, number>();
    for (const id of allIds) {
      let bytes = 0;
      try { bytes = fs.statSync(this.layout(id).image).blocks * 512; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (this.scanAllImages) {
        const visit = (file: string): number => {
          let s: fs.Stats;
          try { s = fs.lstatSync(file); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
          return s.blocks * 512 + (s.isDirectory() ? fs.readdirSync(file).reduce((sum, name) => sum + visit(path.join(file, name)), 0) : 0);
        };
        bytes += visit(path.join(this.sandboxesDir, id, "upper"));
      }
      allocatedById.set(id, bytes);
      allocated += bytes;
    }
    const stat = fs.statfsSync(this.sandboxesDir);
    return {
      capacityBytes: stat.bavail * stat.bsize + allocated - this.reserveBytes,
      allocatedBytes: allocated,
      allocatedById,
    };
  }

  /** The two totals {@link admits} compares, so capacity reporting cannot drift from it. */
  capacity(
    existing: ExistingDiskReservation[],
    incomingId?: string,
  ): { committedBytes: number; capacityBytes: number } {
    const local = existing.filter((row) => row.tier !== "archived");
    const committedBytes = local.reduce(
      (sum, row) => sum + (row.ceiling.diskGB ?? row.resources.diskGB ?? 0) * GB,
      0,
    );
    const allocationIds = new Set(local.map((row) => row.id));
    if (incomingId) allocationIds.add(incomingId);
    const allocated = [...allocationIds].reduce((sum, id) => {
      try {
        return sum + fs.statSync(this.layout(id).image).blocks * 512;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return sum;
        throw error;
      }
    }, 0);
    const stat = fs.statfsSync(this.sandboxesDir);
    return {
      committedBytes,
      capacityBytes: stat.bavail * stat.bsize + allocated - this.reserveBytes,
    };
  }
}

/**
 * A sparse ext4 image should cost the host what is written to it, not what it could hold.
 * By default mkfs zeroes the journal and the kernel later zeroes every inode table, which
 * allocated 139 MB for an empty 20 GiB image and 542 MB for a 100 GiB one (measured, kernel
 * 6.8). Neither is needed on a file that starts as one hole: unwritten blocks already read as
 * zeros, which is exactly the state both passes exist to create. With these options the same
 * images allocate about 5 MB, so a large quota is free until it is used.
 */
export const THIN_MKFS_OPTIONS = "lazy_itable_init=1,lazy_journal_init=1,nodiscard";
/** Keeps the kernel from zeroing inode tables in the background after the mount. */
export const THIN_MOUNT_OPTIONS = "noinit_itable";
/** A trim is bookkeeping; one that hangs must not hold a stop. */
const TRIM_TIMEOUT_MS = 20_000;

/**
 * `mount -o loop`, on any host. A container's /dev is a copy of the host's taken when the
 * container started, while the kernel creates loop devices on demand: mount can pick a free
 * device that has no node here and fail with "failed to setup loop device". Create the node
 * first. Another mount can claim that device in between, so a failure is retried a few times.
 */
export async function mountLoop(image: string, mountpoint: string, options: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await ensureFreeLoopNode();
    const mounted = await run("mount", ["-t", "ext4", "-o", `loop,${options}`, image, mountpoint]);
    if (mounted.code === 0) return;
    if (attempt >= 3 || !mounted.stderr.includes("loop device")) {
      throw new Error(`mount ${image} failed (${mounted.code}): ${mounted.stderr.trim()}`);
    }
  }
}

async function ensureFreeLoopNode(): Promise<void> {
  // losetup needs the control node before it can name a free device. A host that has not
  // loaded the loop driver yet has neither; where the tools to fix that are absent, losetup
  // reports the problem itself.
  if (!fs.existsSync("/dev/loop-control")) {
    await run("modprobe", ["loop"]).catch(() => undefined);
    await run("mknod", ["-m", "0660", "/dev/loop-control", "c", "10", "237"]).catch(() => undefined);
  }
  const device = (await runOk("losetup", ["--find"])).trim();
  const name = path.basename(device);
  if (!/^loop\d+$/.test(name) || fs.existsSync(device)) return;
  // The kernel registered the device when losetup asked for a free one; use its numbers.
  const [major, minor] = fs.readFileSync(`/sys/block/${name}/dev`, "utf8").trim().split(":");
  const made = await run("mknod", ["-m", "0660", device, "b", major!, minor!]);
  if (made.code !== 0 && !fs.existsSync(device)) {
    throw new Error(`could not create ${device}: ${made.stderr.trim()}`);
  }
}
