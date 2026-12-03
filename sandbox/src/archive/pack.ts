import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { childError, waitForChild } from "../runtime/exec.js";
import type { PackResult } from "./types.js";

function settledError(result: PromiseSettledResult<unknown>): unknown {
  return result.status === "rejected" ? result.reason : undefined;
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

// Overlayfs upper dirs require device nodes and every xattr to survive the archive.
function tarCreate(sourceDir: string): string[] {
  return [
    "--create",
    "--file=-",
    `--directory=${sourceDir}`,
    "--numeric-owner",
    "--xattrs",
    "--xattrs-include=*",
    "--acls",
    "--sparse",
    "-p",
    ".",
  ];
}

function tarExtract(destDir: string): string[] {
  return [
    "--extract",
    "--file=-",
    `--directory=${destDir}`,
    "--numeric-owner",
    "--xattrs",
    "--xattrs-include=*",
    "--acls",
    "-p",
  ];
}

/**
 * The directory as an uncompressed tar stream, exactly as {@link packDir} would compress it.
 * The stream ends with an error if tar fails, so a consumer never mistakes a cut-off stream
 * for a complete one.
 */
export async function* tarStreamOf(sourceDir: string): AsyncGenerator<Buffer> {
  const tar = spawn("tar", tarCreate(sourceDir), { stdio: ["ignore", "pipe", "pipe"] });
  const exited = waitForChild(tar);
  try {
    yield* tar.stdout as AsyncIterable<Buffer>;
    const error = childError("tar", await exited);
    if (error) throw error;
  } finally {
    tar.kill();
  }
}

/** The tar stream inside a single-object archive file, with the same guarantee. */
export async function* tarStreamIn(archiveFile: string): AsyncGenerator<Buffer> {
  const zstd = spawn("zstd", ["-q", "-d", "-c", archiveFile], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = waitForChild(zstd);
  try {
    yield* zstd.stdout as AsyncIterable<Buffer>;
    const error = childError("zstd", await exited);
    if (error) throw error;
  } finally {
    zstd.kill();
  }
}

/**
 * Extract a tar stream into `destDir`, as {@link unpackDir} does for an archive file.
 * `feed` is given the function that writes the stream; the extraction is complete, and
 * known to have succeeded, when the returned promise resolves.
 */
export async function untarInto(
  destDir: string,
  feed: (write: (bytes: Buffer) => Promise<void>) => Promise<void>,
): Promise<void> {
  const tar = spawn("tar", tarExtract(destDir), { stdio: ["pipe", "pipe", "pipe"] });
  tar.stdout.resume();
  const exited = waitForChild(tar);
  // tar closing its input early surfaces as its exit status, not as an unhandled pipe error.
  let broken: Error | null = null;
  tar.stdin.on("error", (error) => {
    broken = error;
  });
  try {
    await feed(async (bytes) => {
      if (broken) throw broken;
      if (!tar.stdin.write(bytes)) await once(tar.stdin, "drain");
    });
    tar.stdin.end();
    const error = childError("tar", await exited);
    if (error) throw error;
  } catch (error) {
    // When tar gave up on its own, what it said is the reason; the broken pipe is the symptom.
    const gaveUp = tar.exitCode !== null;
    tar.kill();
    const result = await exited.catch(() => null);
    throw (gaveUp && result ? childError("tar", result) : null) ?? error;
  }
}

export async function packDir(sourceDir: string, outFile: string): Promise<PackResult> {
  await mkdir(path.dirname(outFile), { recursive: true });

  const tar = spawn("tar", tarCreate(sourceDir), { stdio: ["ignore", "pipe", "pipe"] });
  const zstd = spawn("zstd", ["-q", "-c", "-"], { stdio: ["pipe", "pipe", "pipe"] });

  const hash = createHash("sha256");
  let size = 0;
  const checksum = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
  });

  const tarDone = waitForChild(tar);
  const zstdDone = waitForChild(zstd);
  const results = await Promise.allSettled([
    tarDone,
    zstdDone,
    pipeline(tar.stdout, zstd.stdin),
    pipeline(zstd.stdout, checksum, createWriteStream(outFile, { mode: 0o600 })),
  ]);

  const tarResult = results[0];
  const zstdResult = results[1];
  let error: unknown;
  if (tarResult.status === "fulfilled") error = childError("tar", tarResult.value);
  else error = tarResult.reason;
  if (error === null || error === undefined) {
    if (zstdResult.status === "fulfilled") error = childError("zstd", zstdResult.value);
    else error = zstdResult.reason;
  }
  error ??= settledError(results[2]);
  error ??= settledError(results[3]);

  if (error !== null && error !== undefined) {
    await rm(outFile, { force: true });
    throw error;
  }
  return { sha256: hash.digest("hex"), size };
}

export async function unpackDir(archiveFile: string, destDir: string): Promise<void> {
  const zstd = spawn("zstd", ["-q", "-d", "-c", archiveFile], { stdio: ["ignore", "pipe", "pipe"] });
  const tar = spawn("tar", tarExtract(destDir), { stdio: ["pipe", "pipe", "pipe"] });

  const zstdDone = waitForChild(zstd);
  const tarDone = waitForChild(tar);
  tar.stdout.resume();
  const results = await Promise.allSettled([
    tarDone,
    zstdDone,
    pipeline(zstd.stdout, tar.stdin),
  ]);

  const tarResult = results[0];
  const zstdResult = results[1];
  let error: unknown;
  if (tarResult.status === "fulfilled") error = childError("tar", tarResult.value);
  else error = tarResult.reason;
  if (error === null || error === undefined) {
    if (zstdResult.status === "fulfilled") error = childError("zstd", zstdResult.value);
    else error = zstdResult.reason;
  }
  error ??= settledError(results[2]);
  if (error !== null && error !== undefined) throw error;
}
