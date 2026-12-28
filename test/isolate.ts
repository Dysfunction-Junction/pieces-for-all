// The runner imports this before any test. It gives them a throwaway home, memory file, backfill state and usage
// log, and a current folder without a .env file. `data/identity.json` stays in this checkout: it holds only random ids,
// and the code writes it only when it is missing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pieces-for-all-test-"));
const startedIn = process.cwd();
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: join(home, "AppData", "Local"),
  LOCAL_LTM_FILE: join(home, "memories.jsonl"),
});
const SETTINGS = /^(PIECES_|OPENROUTER_|DATABANK_|MEM0_|MEMORY_GATEWAY_|GATEWAY_TOKEN$|ENABLE_DESKTOP_WATCHER$|REASONING_PROVIDER$)/;
for (const key of Object.keys(process.env)) {
  if (SETTINGS.test(key)) delete process.env[key];
}
process.chdir(home);
process.on("exit", () => {
  process.chdir(startedIn); // Windows cannot delete the current folder
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best effort: on Windows, a child process that is still closing can hold the folder.
  }
});
