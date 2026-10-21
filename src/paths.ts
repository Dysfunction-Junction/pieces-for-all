/**
 * User-path resolution
 *
 * Every per-user location is derived from the environment. Helpers return null (or [])
 * when the location cannot be determined, so callers skip the feature rather than guess.
 */

import { delimiter, join, resolve } from "node:path";

type Env = NodeJS.ProcessEnv;

export function userHome(env: Env = process.env): string | null {
  return env.USERPROFILE || env.HOME || null;
}

export function usageLogPath(env: Env = process.env): string | null {
  if (env.PIECES_USAGE_LOG?.trim()) return env.PIECES_USAGE_LOG.trim();
  const home = userHome(env);
  return home ? join(home, ".claude", "pieces-usage-log.jsonl") : null;
}

export function projectRoots(env: Env = process.env): string[] {
  if (env.PIECES_PROJECT_ROOTS !== undefined) {
    return env.PIECES_PROJECT_ROOTS.split(delimiter)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => resolve(p));
  }
  const home = userHome(env);
  return home ? [join(home, "projects"), join(home, "Desktop", "projects")] : [];
}

export function powershellHistoryPath(env: Env = process.env): string | null {
  if (!env.APPDATA) return null;
  return join(env.APPDATA, "Microsoft", "Windows", "PowerShell", "PSReadLine", "ConsoleHost_history.txt");
}

export function mem0Script(env: Env = process.env): string | null {
  return env.MEM0_SCRIPT?.trim() || null;
}
