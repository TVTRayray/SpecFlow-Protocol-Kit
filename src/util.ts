import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { execFile as execFileCallback } from "node:child_process";

export function fail(message: string): never {
  throw new Error(message);
}

export function id(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function readYaml<T>(path: string): Promise<T> {
  return parse(await readFile(path, "utf8")) as T;
}

// Write-then-rename, so a crash or a concurrent reader never sees a half-written file.
export async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function writeYaml(path: string, value: unknown): Promise<void> {
  await writeAtomic(path, stringify(value));
}

export const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const templatesDir = join(runtimeRoot, "02-project-template");

export const execFile = promisify(execFileCallback);
