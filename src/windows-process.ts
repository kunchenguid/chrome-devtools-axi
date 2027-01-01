/**
 * Windows stand-ins for the POSIX process tools the bridge lifecycle relies on.
 *
 * Windows has no `ps`, no process groups, and no catchable SIGTERM
 * (`process.kill` is an immediate `TerminateProcess`), so a child's descendants
 * have to be found and ended by walking the process tree.
 */

import { execFileSync } from "node:child_process";
import { win32 } from "node:path";

export type RunFn = (file: string, args: string[], timeoutMs: number) => string;

const runHidden: RunFn = (file, args, timeout) =>
  execFileSync(file, args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout,
    windowsHide: true,
  });

/** Absolute path, so a caller's PATH or cwd cannot substitute the tool. */
function system32(...parts: string[]): string {
  return win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    ...parts,
  );
}

/** Command line of a running process; throws when it cannot be queried. */
export function readWindowsCommandLine(
  pid: number,
  run: RunFn = runHidden,
): string {
  return run(
    system32("WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
    ],
    10_000,
  );
}

/**
 * Force-end a process and every descendant. Callers must already know what
 * `pid` is: Windows reuses pids, and this would end an innocent tree.
 */
export function killWindowsProcessTree(
  pid: number,
  run: RunFn = runHidden,
): void {
  try {
    run(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], 5_000);
  } catch {
    // Already gone, or a descendant ended while the tree was being walked.
  }
}
