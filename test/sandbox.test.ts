import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  findChromeHeadlessShell,
  isSandboxMode,
  puppeteerPlatform,
  resolvePuppeteerCacheDir,
  resolveSandboxExecutablePath,
  type HeadlessShellProbe,
} from "../src/sandbox.js";

/** A probe over an in-memory tree: directory -> entries, plus a set of files. */
function fakeProbe(
  dirs: Record<string, string[]>,
  files: string[],
): HeadlessShellProbe {
  const fileSet = new Set(files);
  return {
    readdir: (path) => dirs[path] ?? [],
    isFile: (path) => fileSet.has(path),
  };
}

const CACHE = "/cache";
const ROOT = join(CACHE, "chrome-headless-shell");
const shellPath = (dir: string) =>
  join(ROOT, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");

describe("isSandboxMode", () => {
  it("is on only for CHROME_DEVTOOLS_AXI_SANDBOX=1", () => {
    expect(isSandboxMode({ CHROME_DEVTOOLS_AXI_SANDBOX: "1" })).toBe(true);
    expect(isSandboxMode({ CHROME_DEVTOOLS_AXI_SANDBOX: " 1 " })).toBe(true);
    expect(isSandboxMode({})).toBe(false);
    expect(isSandboxMode({ CHROME_DEVTOOLS_AXI_SANDBOX: "" })).toBe(false);
    expect(isSandboxMode({ CHROME_DEVTOOLS_AXI_SANDBOX: "0" })).toBe(false);
    expect(isSandboxMode({ CHROME_DEVTOOLS_AXI_SANDBOX: "true" })).toBe(false);
  });
});

describe("resolvePuppeteerCacheDir", () => {
  it("honors PUPPETEER_CACHE_DIR and defaults to ~/.cache/puppeteer", () => {
    expect(resolvePuppeteerCacheDir({ PUPPETEER_CACHE_DIR: "/pc" })).toBe(
      "/pc",
    );
    expect(resolvePuppeteerCacheDir({ PUPPETEER_CACHE_DIR: "  " })).toBe(
      join(homedir(), ".cache", "puppeteer"),
    );
    expect(resolvePuppeteerCacheDir({})).toBe(
      join(homedir(), ".cache", "puppeteer"),
    );
  });
});

describe("puppeteerPlatform", () => {
  it("maps host platform and arch to Puppeteer's folder prefix", () => {
    expect(puppeteerPlatform("darwin", "arm64")).toBe("mac_arm");
    expect(puppeteerPlatform("darwin", "x64")).toBe("mac");
    expect(puppeteerPlatform("linux", "x64")).toBe("linux");
    expect(puppeteerPlatform("linux", "arm64")).toBe("linux_arm");
    expect(puppeteerPlatform("win32", "x64")).toBe("win64");
    expect(puppeteerPlatform("win32", "ia32")).toBe("win32");
    expect(puppeteerPlatform("freebsd", "x64")).toBeNull();
  });
});

describe("findChromeHeadlessShell", () => {
  it("returns the newest installed version for this platform", () => {
    const probe = fakeProbe(
      {
        [ROOT]: [
          "mac_arm-99.0.1.2",
          "mac_arm-157.0.8103.78",
          "mac_arm-154.0.8037.57",
          "mac-200.0.0.0",
        ],
        [join(ROOT, "mac_arm-99.0.1.2")]: ["chrome-headless-shell-mac-arm64"],
        [join(ROOT, "mac_arm-157.0.8103.78")]: [
          "chrome-headless-shell-mac-arm64",
        ],
        [join(ROOT, "mac_arm-154.0.8037.57")]: [
          "chrome-headless-shell-mac-arm64",
        ],
      },
      [
        shellPath("mac_arm-99.0.1.2"),
        shellPath("mac_arm-157.0.8103.78"),
        shellPath("mac_arm-154.0.8037.57"),
      ],
    );

    expect(
      findChromeHeadlessShell(CACHE, probe, "mac_arm", "chrome-headless-shell"),
    ).toBe(shellPath("mac_arm-157.0.8103.78"));
  });

  it("skips a version folder whose binary is missing", () => {
    const probe = fakeProbe(
      {
        [ROOT]: ["mac_arm-157.0.8103.78", "mac_arm-154.0.8037.57"],
        [join(ROOT, "mac_arm-157.0.8103.78")]: [
          "chrome-headless-shell-mac-arm64",
        ],
        [join(ROOT, "mac_arm-154.0.8037.57")]: [
          "chrome-headless-shell-mac-arm64",
        ],
      },
      [shellPath("mac_arm-154.0.8037.57")],
    );

    expect(
      findChromeHeadlessShell(CACHE, probe, "mac_arm", "chrome-headless-shell"),
    ).toBe(shellPath("mac_arm-154.0.8037.57"));
  });

  it("ignores other platforms and returns null when nothing matches", () => {
    const probe = fakeProbe(
      {
        [ROOT]: ["mac-157.0.8103.78"],
        [join(ROOT, "mac-157.0.8103.78")]: ["chrome-headless-shell-mac-x64"],
      },
      [
        join(
          ROOT,
          "mac-157.0.8103.78",
          "chrome-headless-shell-mac-x64",
          "chrome-headless-shell",
        ),
      ],
    );

    expect(
      findChromeHeadlessShell(CACHE, probe, "mac_arm", "chrome-headless-shell"),
    ).toBeNull();
    expect(
      findChromeHeadlessShell(
        CACHE,
        fakeProbe({}, []),
        "mac_arm",
        "chrome-headless-shell",
      ),
    ).toBeNull();
    expect(
      findChromeHeadlessShell(CACHE, probe, null, "chrome-headless-shell"),
    ).toBeNull();
  });
});

describe("resolveSandboxExecutablePath", () => {
  it("searches the resolved Puppeteer cache", () => {
    const searched: string[] = [];
    const path = resolveSandboxExecutablePath(
      { PUPPETEER_CACHE_DIR: "/pc" },
      (dir) => {
        searched.push(dir);
        return "/pc/shell";
      },
    );
    expect(path).toBe("/pc/shell");
    expect(searched).toEqual(["/pc"]);
  });

  it("fails loud with the install command when no shell is cached", () => {
    expect(() =>
      resolveSandboxExecutablePath({ PUPPETEER_CACHE_DIR: "/pc" }, () => null),
    ).toThrow(
      /CHROME_DEVTOOLS_AXI_SANDBOX=1 found no chrome-headless-shell under \/pc\/chrome-headless-shell.*npx @puppeteer\/browsers install chrome-headless-shell@stable --path "\/pc".*CHROME_DEVTOOLS_AXI_EXECUTABLE_PATH/,
    );
  });
});
