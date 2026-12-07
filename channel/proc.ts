/** Parent pid and command line of a process, on Linux, macOS and Windows. */

import { readFileSync } from "node:fs";

export interface ProcInfo {
  readonly ppid: number;
  readonly cmd: string;
}

function run(argv: string[]): string {
  try {
    const out = Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    return out.exitCode === 0 ? out.stdout.toString() : "";
  } catch {
    return "";
  }
}

function linux(pid: number): ProcInfo | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 2 is "(comm)" and can hold spaces, so read after its last ")".
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    return Number.isFinite(ppid) ? { ppid, cmd } : null;
  } catch {
    return null;
  }
}

function windows(pid: number): ProcInfo | null {
  const out = run([
    "powershell", "-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
  ]);
  if (out.trim() === "") return null;
  try {
    const row = JSON.parse(out) as { ParentProcessId?: number; CommandLine?: string | null };
    return { ppid: Number(row.ParentProcessId ?? 0), cmd: row.CommandLine ?? "" };
  } catch {
    return null;
  }
}

function posix(pid: number): ProcInfo | null {
  const out = run(["ps", "-o", "ppid=,command=", "-p", String(pid)]).trim();
  const match = /^(\d+)\s+(.*)$/.exec(out);
  return match ? { ppid: Number(match[1]), cmd: match[2] ?? "" } : null;
}

export function procInfo(pid: number): ProcInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return windows(pid);
  if (process.platform === "linux") return linux(pid);
  return posix(pid);
}
