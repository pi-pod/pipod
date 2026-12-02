import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "./exec.js";

const GB = 1024 ** 3;
const ZSWAP = "/sys/module/zswap/parameters";

/** What the host can absorb beyond RAM, as sandbox policy needs to know it. */
export interface SwapState {
  /** Host swap in bytes, whoever provided it. 0 means anonymous memory can only stay resident. */
  totalBytes: number;
}

/**
 * Cold memory needs somewhere to go.
 *
 * Without swap the kernel cannot move an anonymous page anywhere: freezing an idle sandbox
 * frees nothing, a sandbox at its ceiling is killed instead of slowed, and admission has to
 * treat every byte a sandbox has ever touched as pinned. This module gives the host a swap
 * file on the state volume with zswap in front of it, so cold pages are first compressed in
 * RAM (charged to the sandbox that owns them) and only then written to disk.
 *
 * Swap is host-wide kernel state, not something a sandbox service owns, so the rules are
 * deliberately conservative:
 *  - nothing happens unless the deployment asks for it (`PI_POD_SANDBOX_SWAP_GB`);
 *  - a host that already has at least that much swap is left exactly as its operator set it;
 *  - failure is never fatal: a filesystem that cannot hold a swap file (overlayfs, a network
 *    mount) leaves the host as it was and the caller runs without cold storage;
 *  - the file is never deactivated here. `swapoff` pages everything back in, which is the one
 *    operation that can fail a host that depends on it; it stays active until the operator
 *    runs `swapoff` or the host reboots.
 */
export async function ensureSwap(
  request: { bytes: number | "auto" } | null,
  stateDir: string,
  log: (message: string) => void = () => undefined,
): Promise<SwapState> {
  if (request === null) return hostSwap();
  const file = path.join(stateDir, "swap", "sandboxes.swap");
  try {
    const wanted = request.bytes === "auto" ? automaticBytes(stateDir) : request.bytes;
    if (await resume(file)) {
      enableZswap(log);
    } else if (hostSwap().totalBytes >= wanted) {
      log(`host already provides ${(hostSwap().totalBytes / GB).toFixed(1)} GiB of swap; leaving it as configured`);
    } else {
      await create(file, wanted);
      enableZswap(log);
      log(`activated ${(wanted / GB).toFixed(1)} GiB of swap at ${file}`);
    }
  } catch (error) {
    log(`swap unavailable, cold sandbox memory stays resident: ${error instanceof Error ? error.message : String(error)}`);
  }
  return hostSwap();
}

/** Current host swap, from the kernel. A host the service cannot read reports none. */
export function hostSwap(): SwapState {
  try {
    const match = /^SwapTotal:\s+(\d+) kB$/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    return { totalBytes: match ? Number(match[1]) * 1024 : 0 };
  } catch {
    return { totalBytes: 0 };
  }
}

/**
 * Enough to hold every sandbox's cold memory on a small host, without taking a meaningful
 * share of the volume workspaces live on: the host's RAM, at most 16 GiB, at most a tenth of
 * the state volume. In whole gibibytes, rounded down.
 */
function automaticBytes(stateDir: string): number {
  const volume = fs.statfsSync(stateDir);
  const tenth = Math.floor((volume.blocks * volume.bsize) / 10);
  return Math.floor(Math.min(os.totalmem(), 16 * GB, tenth) / GB) * GB;
}

/**
 * Bring back the swap file an earlier start made. True when it is in use afterwards, whether
 * this call activated it or it never stopped being active: swap outlives the process and the
 * container that enabled it, and the kernel then reports it under a path this mount
 * namespace may not share, so asking `swapon` is the only reliable test.
 */
async function resume(file: string): Promise<boolean> {
  if (!fs.existsSync(file)) return false;
  const activated = await run("swapon", [file]);
  return activated.code === 0 || /busy/i.test(activated.stderr);
}

async function create(file: string, bytes: number): Promise<void> {
  if (bytes < GB) throw new Error("the state volume is too small to hold a swap file");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Whatever is here could not be resumed, so it is not a usable swap file.
  fs.rmSync(file, { force: true });
  fs.closeSync(fs.openSync(file, "wx", 0o600));
  try {
    // btrfs only swaps to files without copy-on-write, and the flag must precede the data.
    // Every other filesystem rejects the flag, which is the answer wanted there.
    await run("chattr", ["+C", file]).catch(() => undefined);
    // Allocated, never sparse: the kernel refuses a swap file with holes.
    await must("fallocate", ["-l", String(bytes), file]);
    await must("mkswap", ["-q", file]);
    await must("swapon", [file]);
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

async function must(command: string, args: string[]): Promise<void> {
  const result = await run(command, args);
  if (result.code !== 0) throw new Error(`${command} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
}

/**
 * zswap keeps swapped pages compressed in RAM and charges them to the owning cgroup, so a
 * frozen sandbox's memory shrinks by the compression ratio before anything reaches the disk.
 * It is built into the kernels this service targets and off by default. Every write here is
 * best-effort: a kernel without a knob keeps its default.
 */
function enableZswap(log: (message: string) => void): void {
  const set = (name: string, value: string): boolean => {
    try {
      fs.writeFileSync(path.join(ZSWAP, name), value);
      return true;
    } catch {
      return false;
    }
  };
  if (!fs.existsSync(ZSWAP)) {
    log("this kernel has no zswap; swapped sandbox memory goes straight to disk");
    return;
  }
  // Denser than the lzo/zbud defaults; both ship in the kernels that ship zswap.
  set("compressor", "zstd");
  set("zpool", "zsmalloc");
  // Lets the kernel write the coldest compressed pages out when RAM is short.
  set("shrinker_enabled", "Y");
  if (!set("enabled", "1")) log("zswap could not be enabled; swapped sandbox memory goes straight to disk");
}
