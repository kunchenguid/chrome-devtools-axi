/**
 * Launch a background process on Windows without leaking the caller's handles.
 *
 * libuv always creates children with `bInheritHandles`, so `stdio: "ignore"`
 * only replaces the three standard handles: every *other* inheritable handle
 * this process was started with is still copied into the child. PowerShell and
 * cmd pipelines hand their own stdout/stderr pipes to the CLI that way, and a
 * long-lived bridge that keeps them open means whoever is capturing that shell
 * never sees end-of-file (issue #144). Node has no API to stop the copy.
 *
 * `ShellExecute` creates the process without inheriting any handles, and
 * Windows PowerShell can reach it without a native addon. The PowerShell helper
 * inherits the leaked handles itself, so it must not outlive this process: it
 * ends as soon as its stdin closes.
 */

import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { win32 } from "node:path";

const FILE_ENV = "CHROME_DEVTOOLS_AXI_LAUNCH_FILE";
const ARGS_ENV = "CHROME_DEVTOOLS_AXI_LAUNCH_ARGS";

/**
 * Prints the launched pid, then its exit code if it ends first. Values arrive
 * through the environment so no path is ever parsed as PowerShell source.
 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$info = New-Object Diagnostics.ProcessStartInfo $env:${FILE_ENV}, $env:${ARGS_ENV}
$info.UseShellExecute = $true
$info.WindowStyle = 'Hidden'
[Environment]::SetEnvironmentVariable('${FILE_ENV}', $null)
[Environment]::SetEnvironmentVariable('${ARGS_ENV}', $null)
$process = [Diagnostics.Process]::Start($info)
[Console]::Out.WriteLine($process.Id)
$parentGone = [Console]::OpenStandardInput().ReadAsync((New-Object byte[] 1), 0, 1)
$exited = New-Object Threading.ManualResetEvent $false
$exited.SafeWaitHandle = New-Object Microsoft.Win32.SafeHandles.SafeWaitHandle $process.Handle, $false
$handles = @($exited, ([IAsyncResult]$parentGone).AsyncWaitHandle)
if ([Threading.WaitHandle]::WaitAny($handles) -eq 0) {
  [Console]::Out.WriteLine($process.ExitCode)
}
`;

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

/**
 * Minimal view of the spawned bridge process that `ensureBridge` needs: an
 * `exit` notification so a bridge that dies before reporting healthy can be
 * detected. A `ChildProcess` satisfies this; tests inject a fake.
 */
export interface SpawnedBridge {
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
}

/** Quote one argument for a Windows command line (CommandLineToArgvW rules). */
function quoteArg(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Start `file` hidden, detached, and holding none of this process's handles.
 * The result reports the launched process's own exit code.
 *
 * `fallback` runs instead when PowerShell cannot launch it (missing, or locked
 * down by policy): a bridge that may hold the caller's pipes is still better
 * than no bridge.
 */
export function launchWithoutInheritedHandles(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  fallback: () => SpawnedBridge,
  spawnHelper: SpawnFn = spawn,
): SpawnedBridge {
  const launched = new EventEmitter();
  let helper: ChildProcess;
  try {
    helper = spawnHelper(
      win32.join(
        env.SystemRoot ?? "C:\\Windows",
        "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-Command",
        HELPER_SCRIPT,
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          ...env,
          [FILE_ENV]: file,
          [ARGS_ENV]: args.map(quoteArg).join(" "),
        },
        windowsHide: true,
      },
    );
  } catch {
    return fallback();
  }

  let output = "";
  let settled = false;
  helper.stdout?.on("data", (chunk) => {
    output += chunk;
    const exitCode = /^\d+\r?\n(-?\d+)\r?\n/.exec(output)?.[1];
    if (exitCode === undefined || settled) return;
    settled = true;
    helper.kill();
    launched.emit("exit", Number(exitCode), null);
  });
  const helperEnded = () => {
    // Once a pid was printed the process is running; losing the helper only
    // loses the early-exit report, and the readiness deadline still applies.
    if (settled || /^\d+\r?\n/.test(output)) return;
    settled = true;
    fallback().on("exit", (code, signal) =>
      launched.emit("exit", code, signal),
    );
  };
  helper.on("error", helperEnded);
  helper.on("close", helperEnded);
  // A helper that dies early breaks this pipe; "close" already covers that.
  helper.stdin?.on("error", () => {});

  // Never keep the CLI alive. Its exit closes stdin, which ends the helper.
  helper.unref();
  (helper.stdin as Socket | null)?.unref();
  (helper.stdout as Socket | null)?.unref();
  return launched;
}
