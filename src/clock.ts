import { readFileSync } from "node:fs";

// A point in time that survives suspend: wall time plus the awake clock (CLOCK_MONOTONIC, which stands still while
// the machine sleeps) of one boot. Without a boot id (not Linux) time is plain wall time.
export interface Stamp {
  at: string;
  boot: string;
  mono_ms: number;
}

export function bootId(): string {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return ""; }
}

export function monoMs(): number {
  return Math.round(Number(process.hrtime.bigint()) / 1e6);
}

export function stamp(): Stamp {
  return { at: new Date().toISOString(), boot: bootId(), mono_ms: monoMs() };
}

// Awake milliseconds since the stamp. After a reboot only the awake time of this boot is known, so that is what counts.
export function awakeSince(from: Stamp): number {
  const wall = Date.now() - Date.parse(from.at);
  if (!from.boot || !bootId()) return wall;
  return Math.min(wall, from.boot === bootId() ? monoMs() - from.mono_ms : monoMs());
}

// Milliseconds since the stamp during which this machine was asleep or off.
export function sleptSince(from: Stamp | undefined): number {
  return from ? Math.max(0, Date.now() - Date.parse(from.at) - awakeSince(from)) : 0;
}
