// Launches a long-lived process the way the CLI launches its bridge on Windows,
// prints its pid once it runs, and exits. test/windows-launch.test.ts captures
// this through a cmd pipeline to see whether that process kept the pipe open.
import { existsSync, readFileSync } from "node:fs";
import { launchWithoutInheritedHandles } from "../../src/windows-launch.js";

const pidFile = process.argv[2] as string;
launchWithoutInheritedHandles(
  process.execPath,
  [
    "-e",
    'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000);',
    pidFile,
  ],
  process.env,
  () => {
    throw new Error("fell back to a direct spawn");
  },
);
while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) {
  await new Promise((settle) => setTimeout(settle, 25));
}
console.log("launched");
