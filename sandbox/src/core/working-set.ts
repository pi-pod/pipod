/**
 * What each live sandbox has recently needed, for measured memory admission.
 *
 * Admission cannot charge a sandbox its ceiling without wasting most of the host (agent pods
 * with 8 GiB ceilings were measured holding 0.3–0.9 GiB), and it cannot charge the reading
 * of the moment either: a build that peaked a minute ago will peak again. So the charge is the
 * highest working set seen in the last ten minutes plus headroom to grow into, never below
 * the sandbox's guaranteed floor and never above its ceiling.
 *
 * This is deliberately in memory only. After a restart every sandbox is unobserved for one
 * sampling interval and is charged {@link UNOBSERVED_MEMORY_BYTES}, which is what a new
 * sandbox is charged anyway.
 */
import { UNOBSERVED_MEMORY_BYTES } from "./resources.js";

const MINUTE = 60_000;
/** How long a peak keeps counting. Long enough to span the quiet between two build steps. */
const WINDOW_MINUTES = 10;
/** Room to grow before the next sample: a quarter of the peak, at least 256 MiB. */
const HEADROOM_RATIO = 0.25;
const HEADROOM_MIN_BYTES = 256 * 1024 ** 2;

export class WorkingSets {
  /** Sandbox id → peak working set per minute, newest last. */
  private readonly peaks = new Map<string, Array<{ minute: number; bytes: number }>>();

  /** Record one reading. Call on a steady cadence; gaps simply age out. */
  observe(id: string, bytes: number, now = Date.now()): void {
    const minute = Math.floor(now / MINUTE);
    const history = (this.peaks.get(id) ?? []).filter((entry) => entry.minute > minute - WINDOW_MINUTES);
    const latest = history[history.length - 1];
    if (latest?.minute === minute) latest.bytes = Math.max(latest.bytes, bytes);
    else history.push({ minute, bytes });
    this.peaks.set(id, history);
  }

  /**
   * Replace the history with one reading. For the moment a sandbox is frozen and its memory
   * paged out: what it held while running is no longer what it holds, and waiting ten minutes
   * to notice would keep the host full of memory that is already free.
   */
  reset(id: string, bytes: number, now = Date.now()): void {
    this.peaks.set(id, [{ minute: Math.floor(now / MINUTE), bytes }]);
  }

  forget(id: string): void {
    this.peaks.delete(id);
  }

  /** Bytes admission charges this sandbox, within `[floorBytes, ceilingBytes]`. */
  charge(id: string, floorBytes: number, ceilingBytes: number, now = Date.now()): number {
    const cutoff = Math.floor(now / MINUTE) - WINDOW_MINUTES;
    const recent = (this.peaks.get(id) ?? []).filter((entry) => entry.minute > cutoff);
    const needed = recent.length === 0
      ? UNOBSERVED_MEMORY_BYTES
      : (() => {
          const peak = Math.max(...recent.map((entry) => entry.bytes));
          return peak + Math.max(HEADROOM_MIN_BYTES, peak * HEADROOM_RATIO);
        })();
    return Math.round(Math.min(ceilingBytes, Math.max(floorBytes, needed)));
  }
}
