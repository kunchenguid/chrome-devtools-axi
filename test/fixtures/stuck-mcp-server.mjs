// A chrome-devtools-mcp stand-in that behaves like one wedged on a dead
// browser: it has a child process of its own (the "browser") and does not exit
// when its stdin closes. Both pids land in the home directory.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const browser = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
  stdio: "ignore",
  windowsHide: true,
});
writeFileSync(join(homedir(), "fake-browser.pid"), String(browser.pid));
setTimeout(() => {}, 60_000);
await import("./fake-mcp-server.mjs");
