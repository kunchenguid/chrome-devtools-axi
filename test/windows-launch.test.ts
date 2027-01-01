import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnBridgeProcess } from "../src/client.js";
import {
  launchWithoutInheritedHandles,
  type SpawnedBridge,
  type SpawnFn,
} from "../src/windows-launch.js";

/** A stand-in for the PowerShell helper, or for a directly spawned bridge. */
function fakeChild() {
  const pipe = () => Object.assign(new PassThrough(), { unref: vi.fn() });
  return Object.assign(new EventEmitter(), {
    stdin: pipe(),
    stdout: pipe(),
    unref: vi.fn(),
    kill: vi.fn(),
  });
}

function exitOf(launched: SpawnedBridge) {
  return new Promise<[number | null, NodeJS.Signals | null]>((done) =>
    launched.on("exit", (code, signal) => done([code, signal])),
  );
}

const settle = () => new Promise((done) => setImmediate(done));

describe("launchWithoutInheritedHandles", () => {
  it("reports the launched process's exit code and drops the helper", async () => {
    const helper = fakeChild();
    const fallback = vi.fn();
    const launched = launchWithoutInheritedHandles(
      "node.exe",
      [],
      {},
      fallback,
      () => helper as unknown as ChildProcess,
    );
    const exit = exitOf(launched);

    helper.stdout.write("4242\r\n4");
    helper.stdout.write("8\r\n");

    await expect(exit).resolves.toEqual([48, null]);
    expect(helper.kill).toHaveBeenCalled();
    helper.emit("close", null, "SIGTERM");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("does not launch twice when the helper is lost after launching", async () => {
    const helper = fakeChild();
    const fallback = vi.fn();
    const launched = launchWithoutInheritedHandles(
      "node.exe",
      [],
      {},
      fallback,
      () => helper as unknown as ChildProcess,
    );
    const onExit = vi.fn();
    launched.on("exit", onExit);

    helper.stdout.write("4242\r\n");
    await settle();
    helper.emit("close", 1, null);

    expect(fallback).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("falls back once, forwarding its exit, when the helper cannot launch", () => {
    const helper = fakeChild();
    const direct = new EventEmitter();
    const fallback = vi.fn(() => direct as unknown as SpawnedBridge);
    const launched = launchWithoutInheritedHandles(
      "node.exe",
      [],
      {},
      fallback,
      () => helper as unknown as ChildProcess,
    );
    const onExit = vi.fn();
    launched.on("exit", onExit);

    helper.emit("error", new Error("ENOENT"));
    helper.emit("close", -2, null);
    direct.emit("exit", 1, null);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(1, null);
  });

  it("falls back once, forwarding its exit, when spawning the helper throws", () => {
    const direct = new EventEmitter();
    const fallback = vi.fn(() => direct as unknown as SpawnedBridge);
    const launched = launchWithoutInheritedHandles(
      "node.exe",
      [],
      {},
      fallback,
      () => {
        throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
      },
    );
    const onExit = vi.fn();
    launched.on("exit", onExit);

    direct.emit("exit", 1, null);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(1, null);
  });
});

describe("spawnBridgeProcess", () => {
  it("spawns the bridge directly and detached off Windows", () => {
    const child = fakeChild();
    const spawnFn = vi.fn<SpawnFn>(() => child as unknown as ChildProcess);

    expect(spawnBridgeProcess(9333, "work", "linux", spawnFn)).toBe(child);

    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn.mock.calls[0]?.[2]).toMatchObject({
      stdio: "ignore",
      detached: true,
      env: {
        CHROME_DEVTOOLS_AXI_PORT: "9333",
        CHROME_DEVTOOLS_AXI_SESSION: "work",
      },
    });
    expect(child.unref).toHaveBeenCalled();
  });

  it("uses the helper on Windows and the direct spawn when it fails", () => {
    const helper = fakeChild();
    const direct = fakeChild();
    const spawnFn = vi
      .fn<SpawnFn>()
      .mockReturnValueOnce(helper as unknown as ChildProcess)
      .mockReturnValueOnce(direct as unknown as ChildProcess);

    spawnBridgeProcess(9333, "work", "win32", spawnFn);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn.mock.calls[0]?.[0]).toMatch(/powershell\.exe$/);
    expect(spawnFn.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true });

    helper.emit("close", 1, null);
    expect(spawnFn.mock.calls[1]?.[2]).toMatchObject({
      stdio: "ignore",
      detached: true,
    });
  });
});

describe.runIf(process.platform === "win32")("on real Windows", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "axi launch 'q' & "));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const noFallback = () => {
    throw new Error("fell back to a direct spawn");
  };

  it("keeps the exit code, arguments, and environment intact", async () => {
    const out = join(dir, "out.json");
    const args = ["two words", 'say "hi"', "back\\slash\\", "%PATH%", ""];
    const value = `sp ace "double" 'single' $env:X \u00e9`;
    const launched = launchWithoutInheritedHandles(
      process.execPath,
      [
        "-e",
        'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), env: process.env })); process.exitCode = 48;',
        out,
        ...args,
      ],
      { ...process.env, AXI_TEST_VALUE: value },
      noFallback,
    );

    await expect(exitOf(launched)).resolves.toEqual([48, null]);
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen.args).toEqual(args);
    expect(seen.env.AXI_TEST_VALUE).toBe(value);
    expect(
      Object.keys(seen.env).filter((key) =>
        key.startsWith("CHROME_DEVTOOLS_AXI_LAUNCH"),
      ),
    ).toEqual([]);
  }, 20_000);

  it("lets a shell pipeline's reader reach end-of-file while the process runs", async () => {
    const pidFile = join(dir, "holder.pid");
    const root = resolve(import.meta.dirname, "..");
    // cmd runs the launcher with a pipe of its own as stdout and leaves *our*
    // pipe inheritable, which is the extra handle a plain spawn passes on.
    const shell = spawn(
      "cmd.exe",
      [
        "/d",
        "/s",
        "/c",
        `""${process.execPath}" --import tsx "${join(import.meta.dirname, "fixtures", "launch-holder.ts")}" "${pidFile}" | findstr launched"`,
      ],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    );
    let output = "";
    shell.stdout.on("data", (chunk) => (output += chunk));
    const reachedEof = await Promise.race([
      new Promise<boolean>((done) => shell.on("close", () => done(true))),
      new Promise<boolean>((done) => setTimeout(() => done(false), 15_000)),
    ]);
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    try {
      expect(output.trim()).toBe("launched");
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(reachedEof).toBe(true);
    } finally {
      if (pid) process.kill(pid, "SIGKILL");
    }
  }, 25_000);
});
