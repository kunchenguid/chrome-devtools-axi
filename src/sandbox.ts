/**
 * Sandbox mode - `CHROME_DEVTOOLS_AXI_SANDBOX=1`.
 *
 * A locked-down process sandbox such as the macOS Seatbelt profile an
 * org-managed Claude Code applies to every shell command denies Chrome's normal
 * multi-process startup (its `bootstrap_check_in` for the Mach port rendezvous
 * server fails with "Permission denied"). Sandbox mode applies the launch setup
 * that works there: Puppeteer's `chrome-headless-shell` run as one process with
 * Chrome's own sandbox and crash reporter off. See README "Running inside a
 * sandbox" for the allowances the outer sandbox itself still needs.
 *
 * Explicit settings win: `CHROME_DEVTOOLS_AXI_EXECUTABLE_PATH` (or
 * `CHROME_DEVTOOLS_AXI_CHANNEL`) replaces the detected binary and
 * `CHROME_DEVTOOLS_AXI_CHROME_ARGS` replaces {@link SANDBOX_CHROME_ARGS}.
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SANDBOX_ENV = "CHROME_DEVTOOLS_AXI_SANDBOX";

/**
 * Chrome flags for a browser launched inside a process sandbox: one process
 * (no child-process Mach port rendezvous), no nested Chrome sandbox, and no
 * crashpad handler process.
 */
export const SANDBOX_CHROME_ARGS = [
  "--single-process",
  "--no-sandbox",
  "--disable-crash-reporter",
] as const;

export function isSandboxMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SANDBOX_ENV]?.trim() === "1";
}

/** Puppeteer's browser cache: `PUPPETEER_CACHE_DIR`, else `~/.cache/puppeteer`. */
export function resolvePuppeteerCacheDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.PUPPETEER_CACHE_DIR?.trim() || join(homedir(), ".cache", "puppeteer")
  );
}

/**
 * Puppeteer's platform folder prefix for this host (`mac_arm-157.0...`), or
 * null on a platform Puppeteer does not ship chrome-headless-shell for.
 */
export function puppeteerPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin") return arch === "arm64" ? "mac_arm" : "mac";
  if (platform === "linux") return arch === "arm64" ? "linux_arm" : "linux";
  if (platform === "win32") return arch === "ia32" ? "win32" : "win64";
  return null;
}

/** Filesystem reads used by {@link findChromeHeadlessShell}; injectable for tests. */
export interface HeadlessShellProbe {
  readdir: (path: string) => string[];
  isFile: (path: string) => boolean;
}

const FS_PROBE: HeadlessShellProbe = {
  readdir: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
};

function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Find the newest `chrome-headless-shell` this host's platform has in the
 * Puppeteer cache, laid out as
 * `<cache>/chrome-headless-shell/<platform>-<version>/chrome-headless-shell-<suffix>/chrome-headless-shell[.exe]`
 * (what `npx @puppeteer/browsers install chrome-headless-shell@stable` writes).
 * Returns null when none is installed.
 */
export function findChromeHeadlessShell(
  cacheDir: string = resolvePuppeteerCacheDir(),
  probe: HeadlessShellProbe = FS_PROBE,
  platform: string | null = puppeteerPlatform(),
  binaryName: string = process.platform === "win32"
    ? "chrome-headless-shell.exe"
    : "chrome-headless-shell",
): string | null {
  if (!platform) return null;
  const root = join(cacheDir, "chrome-headless-shell");
  const prefix = `${platform}-`;
  const versions = probe
    .readdir(root)
    .filter((dir) => dir.startsWith(prefix))
    .map((dir) => ({ dir, version: dir.slice(prefix.length) }))
    .sort((a, b) => compareVersionsDesc(a.version, b.version));
  for (const { dir } of versions) {
    const versionDir = join(root, dir);
    for (const sub of probe.readdir(versionDir)) {
      if (!sub.startsWith("chrome-headless-shell-")) continue;
      const candidate = join(versionDir, sub, binaryName);
      if (probe.isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The Chrome binary sandbox mode launches: the newest cached
 * chrome-headless-shell. Throws with the install command when there is none,
 * because a full Chrome cannot start inside the sandbox and falling back to it
 * would only fail later with a less useful error.
 */
export function resolveSandboxExecutablePath(
  env: NodeJS.ProcessEnv = process.env,
  find: (cacheDir: string) => string | null = (dir) =>
    findChromeHeadlessShell(dir),
): string {
  const cacheDir = resolvePuppeteerCacheDir(env);
  const found = find(cacheDir);
  if (found) return found;
  throw new Error(
    `${SANDBOX_ENV}=1 found no chrome-headless-shell under ${join(cacheDir, "chrome-headless-shell")}. ` +
      `Install one with \`npx @puppeteer/browsers install chrome-headless-shell@stable --path "${cacheDir}"\`, ` +
      "or set CHROME_DEVTOOLS_AXI_EXECUTABLE_PATH to a browser that can run in your sandbox.",
  );
}
