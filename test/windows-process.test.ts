import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  killWindowsProcessTree,
  readWindowsCommandLine,
} from "../src/windows-process.js";

describe("killWindowsProcessTree", () => {
  it("force-ends the tree and tolerates one that is already gone", () => {
    const run = vi.fn(() => {
      throw new Error("not found");
    });
    killWindowsProcessTree(42, run);
    expect(run).toHaveBeenCalledWith(
      expect.stringMatching(/taskkill\.exe$/),
      ["/PID", "42", "/T", "/F"],
      expect.any(Number),
    );
  });
});

describe.runIf(process.platform === "win32")("on real Windows", () => {
  it("reads a command line, and nothing for a pid that is gone", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)", "axi-marker"],
      { stdio: "ignore", windowsHide: true },
    );
    const exited = new Promise((done) => child.once("exit", done));
    try {
      expect(readWindowsCommandLine(child.pid as number)).toContain(
        "axi-marker",
      );
    } finally {
      child.kill();
    }
    await exited;
    expect(readWindowsCommandLine(child.pid as number).trim()).toBe("");
  }, 20_000);
});
