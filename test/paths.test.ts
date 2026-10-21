import { test } from "node:test";
import assert from "node:assert/strict";
import { delimiter, join, resolve } from "node:path";
import { userHome, usageLogPath, projectRoots, powershellHistoryPath, mem0Script } from "../src/paths.js";

test("userHome - prefers USERPROFILE, then HOME, else null", () => {
  assert.equal(userHome({ USERPROFILE: "U", HOME: "H" }), "U");
  assert.equal(userHome({ HOME: "H" }), "H");
  assert.equal(userHome({}), null);
});

test("usageLogPath - env override, default, and no-home", () => {
  assert.equal(usageLogPath({ PIECES_USAGE_LOG: "/x/log.jsonl", HOME: "H" }), "/x/log.jsonl");
  assert.equal(usageLogPath({ HOME: "H" }), join("H", ".claude", "pieces-usage-log.jsonl"));
  assert.equal(usageLogPath({}), null);
});

test("projectRoots - env override ignores empty segments", () => {
  const env = { PIECES_PROJECT_ROOTS: ["a", "", "b", ""].join(delimiter) };
  assert.deepEqual(projectRoots(env), [resolve("a"), resolve("b")]);
});

test("projectRoots - defaults under home, [] without home", () => {
  assert.deepEqual(projectRoots({ HOME: "H" }), [join("H", "projects"), join("H", "Desktop", "projects")]);
  assert.deepEqual(projectRoots({}), []);
});

test("powershellHistoryPath - needs APPDATA", () => {
  assert.equal(
    powershellHistoryPath({ APPDATA: "A" }),
    join("A", "Microsoft", "Windows", "PowerShell", "PSReadLine", "ConsoleHost_history.txt")
  );
  assert.equal(powershellHistoryPath({}), null);
});

test("mem0Script - only from MEM0_SCRIPT", () => {
  assert.equal(mem0Script({ MEM0_SCRIPT: "/m.js" }), "/m.js");
  assert.equal(mem0Script({}), null);
});
