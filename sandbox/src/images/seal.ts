import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../runtime/exec.js";

/**
 * Sealing an extracted layer hands its file contents to the kernel to guard.
 *
 * A sealed file (fs-verity) can no longer be written, and the kernel checks every block read
 * from it against a hash tree built at sealing time: its contents stay what they were, or the
 * read fails. A file cannot be unsealed, only replaced, and replacing it changes the tree's
 * fingerprint. So a tree that was verified after it was sealed, whose fingerprint is
 * unchanged and whose files are all still sealed, holds exactly the verified contents —
 * shown without reading any of them. A block that rots later is an I/O error for whoever
 * reads it, never different bytes.
 *
 * Sealing needs a filesystem with fs-verity, which is what the layer volume provides
 * (layer-volume.ts). Everywhere else both functions answer `false` and the caller keeps
 * verifying by reading, as it always has.
 */

/** Seal every regular file under `root`. False: this tree cannot be sealed here. */
export function sealTree(root: string): Promise<boolean> {
  return helper("seal", root);
}

/** Whether every regular file under `root` is sealed, asked of the kernel; reads no contents. */
export function isSealed(root: string): Promise<boolean> {
  return helper("check", root);
}

/** The kernel's measured verity digest, not the OCI content digest. No data reads when measuring. */
export async function fileSeal(file: string, mode: "seal-file" | "measure"): Promise<string | null> {
  const program = binary();
  if (program === null) return null;
  try {
    const result = await run(program, [mode, file]);
    const digest = result.stdout.trim();
    return result.code === 0 && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
  } catch {
    // Missing support or evidence cannot make a file trusted; the caller reads the full blob.
    return null;
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Built next to the sandbox init by scripts/build-init.sh; absent in a bare source checkout. */
function binary(): string | null {
  const candidates = [
    process.env.PI_POD_SANDBOX_SEAL ?? "",
    path.resolve(HERE, "../../bin/pps-seal"),
    path.resolve(HERE, "../bin/pps-seal"),
    path.resolve(HERE, "../../../bin/pps-seal"),
    "/usr/local/lib/pi-pod-sandbox/pps-seal",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function helper(mode: "seal" | "check", root: string): Promise<boolean> {
  await lstat(root); // a missing tree is ENOENT, as for the tree digest and fingerprint
  const program = binary();
  if (program === null) return false;
  return await new Promise<boolean>((resolve, reject) => {
    const child = spawn(program, [mode, root], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    // A helper that cannot be started cannot seal anything, the same answer as no helper.
    child.once("error", () => resolve(false));
    child.once("close", (code) => {
      // 3: no fs-verity on this filesystem. 4: a file that is not sealed. Both mean the
      // kernel is not vouching for this tree, which is an answer, not a failure.
      if (code === 0) resolve(true);
      else if (code === 3 || code === 4) resolve(false);
      else reject(new Error(`pps-seal ${mode} ${root} failed (${code ?? "signal"}): ${stderr.trim()}`));
    });
  });
}
