import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileDigest } from "./integrity.js";
import { fileSeal } from "./seal.js";

/** Sidecars live in the private blob directory. The filename binds the OCI digest; the
 * receipt binds that digest to a specific fs-verity measurement, not just a verity flag.
 * An older runtime can read the original blob paths and simply ignores these receipts. */
export const BLOB_RECEIPT_SUFFIX = ".verity-v1";

export async function matchesBlobReceipt(blob: string): Promise<boolean> {
  let receipt: string;
  try {
    receipt = await readFile(blob + BLOB_RECEIPT_SUFFIX, "utf8");
  } catch {
    return false;
  }
  return /^[0-9a-f]{64}\n$/.test(receipt) && await fileSeal(blob, "measure") === receipt.trim();
}

/** Seal first, then read through the seal. Only a match against the independent OCI digest
 * can yield a receipt. A filesystem without verity still gets the complete OCI read. */
export async function verifyBlob(blob: string, algorithm: string, hex: string, sealIfSupported: boolean): Promise<{ valid: boolean; seal: string | null }> {
  const seal = sealIfSupported ? await fileSeal(blob, "seal-file") : null;
  try {
    const valid = await fileDigest(blob, algorithm) === hex;
    return { valid, seal: valid ? seal : null };
  } catch (error) {
    // When underlying blocks are corrupt a sealed read returns EIO instead of bad bytes.
    if ((error as NodeJS.ErrnoException).code === "EIO") return { valid: false, seal: null };
    throw error;
  }
}

export async function saveBlobReceipt(blob: string, seal: string | null): Promise<void> {
  if (seal === null) return;
  const receipt = blob + BLOB_RECEIPT_SUFFIX;
  const temporary = `${receipt}.tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, `${seal}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, receipt);
  } catch {
    // Evidence is optional: an absent or interrupted receipt costs a verified read next time.
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
