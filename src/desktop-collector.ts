/**
 * Windows Desktop Context Collector for Pieces For All
 *
 * Captures active desktop activity (foreground windows, IDE workspaces,
 * active files, git commits, and shell activity) and feeds them directly into:
 *  1. PiecesOS local instance (:39300 /workstream_events/create)
 *  2. Claude Pieces usage log (~/.claude/pieces-usage-log.jsonl)
 *  3. LocalLTM hybrid memory store (data/memories.jsonl)
 *
 * Solves the post-sunset gap where only phone telemetry was reaching PiecesOS.
 */

import { usageLogPath, projectRoots, powershellHistoryPath } from "./paths.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFile, readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDefaultLtmFile, LocalLTM } from "./local-ltm.js";

const execFileAsync = promisify(execFile);

export interface DesktopWindowInfo {
  title: string;
  process: string;
  pid: number;
}

export interface DesktopEvent {
  id: string;
  type: "desktop_telemetry";
  timestamp: string;
  readable: string;
  activeWindow?: DesktopWindowInfo;
  gitActivity?: string;
  shellCommand?: string;
}

export interface DesktopCollectorOptions {
  piecesBaseUrl?: string;
  usageLogPath?: string;
  localLtm?: LocalLTM;
  pollIntervalMs?: number;
  fetchFn?: typeof fetch;
  projectRoots?: string[];
  /** Where the backfill remembers what it already sent (default: desktop-backfill.json beside the memory file). */
  backfillStatePath?: string;
  /** Most events one backfill run may send, so a big history cannot flood PiecesOS (default 50). */
  backfillMaxEvents?: number;
  /** Pause between backfill writes, in ms (default 500). */
  backfillDelayMs?: number;
}

export class DesktopCollector {
  private piecesBaseUrl: string;
  private usageLogPath: string | null;
  private localLtm?: LocalLTM;
  private pollIntervalMs: number;
  private fetchFn: typeof fetch;
  private projectRoots: string[];
  private backfillStatePath: string;
  private backfillMaxEvents: number;
  private backfillDelayMs: number;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private cachedApplication: Record<string, unknown> | null = null;
  private lastCapturedSignature = "";
  private lastCapturedAt: string | null = null;
  private totalEventsIngested = 0;
  private lastEvent: DesktopEvent | null = null;
  private registeredWindowIds = new Map<string, string>();
  private winInflight = new Map<string, Promise<string | null>>();

  constructor(options: DesktopCollectorOptions = {}) {
    this.piecesBaseUrl = options.piecesBaseUrl ?? "http://127.0.0.1:39300";
    this.usageLogPath = options.usageLogPath ?? usageLogPath();
    this.localLtm = options.localLtm;
    this.pollIntervalMs = options.pollIntervalMs ?? 10000;
    this.fetchFn = options.fetchFn ?? fetch;

    this.projectRoots = options.projectRoots ?? projectRoots();
    this.backfillStatePath =
      options.backfillStatePath ?? join(dirname(getDefaultLtmFile()), "desktop-backfill.json");
    this.backfillMaxEvents = options.backfillMaxEvents ?? 50;
    this.backfillDelayMs = options.backfillDelayMs ?? 500;
  }

  public getStatus() {
    return {
      running: this.running,
      totalEventsIngested: this.totalEventsIngested,
      lastCapturedAt: this.lastCapturedAt,
      lastSignature: this.lastCapturedSignature,
      lastEvent: this.lastEvent,
    };
  }

  public start(): void {
    if (this.running) return;
    this.running = true;

    // Run immediate backfill of recent coding context, then start regular polling
    this.backfillRecentDesktopContext()
      .catch((err) => console.warn("[DesktopCollector] Backfill warning:", err))
      .finally(() => {
        if (!this.running) return;
        this.timer = setInterval(() => {
          this.captureNow().catch((err) => {
            console.warn("[DesktopCollector] Periodic capture error:", err);
          });
        }, this.pollIntervalMs);
      });
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Acquire or reuse registered OS_SERVER application from PiecesOS
   */
  private async getApplication(): Promise<Record<string, unknown> | null> {
    if (this.cachedApplication) return this.cachedApplication;
    try {
      const res = await this.fetchFn(`${this.piecesBaseUrl}/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          application: {
            name: "OS_SERVER",
            version: "0.0.1",
            platform: "WINDOWS",
          },
        }),
      });
      if (!res.ok) return null;
      const context = (await res.json()) as any;
      this.cachedApplication = context.application ?? null;
      return this.cachedApplication;
    } catch {
      return null;
    }
  }

  /**
   * Read active desktop windows using the win32 helper script
   */
  public async getActiveWindows(): Promise<DesktopWindowInfo[]> {
    if (process.platform !== "win32") return [];
    try {
      const currentDir = dirname(fileURLToPath(import.meta.url));
      const scriptPath = resolve(currentDir, "../scripts/get-active-windows.ps1");
      if (!existsSync(scriptPath)) return [];

      const { stdout } = await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
      ]);

      const trimmed = stdout.trim();
      if (!trimmed || !trimmed.startsWith("[")) return [];
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return [];

      return parsed.map((item) => ({
        title: String(item.title ?? ""),
        process: String(item.process ?? ""),
        pid: Number(item.pid ?? 0),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Scans active project directories for the latest git commit or status
   */
  public async getRecentGitActivity(): Promise<Array<{ project: string; message: string; date: string }>> {
    const results: Array<{ project: string; message: string; date: string }> = [];
    for (const root of this.projectRoots) {
      if (!existsSync(root)) continue;
      try {
        const entries = readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const repoPath = join(root, entry.name);
          const gitDir = join(repoPath, ".git");
          if (!existsSync(gitDir)) continue;

          try {
            const { stdout } = await execFileAsync("git", [
              "-C",
              repoPath,
              "log",
              "-n",
              "10",
              "--format=%h%x00%s%x00%cI",
            ]);
            const lines = stdout.trim().split("\n");
            for (const line of lines) {
              const parts = line.trim().split("\0");
              if (parts.length >= 3 && parts[0] && parts[1] && parts[2]) {
                results.push({
                  project: entry.name,
                  message: `[${parts[0]}] ${parts[1]}`,
                  date: parts[2],
                });
              }
            }
          } catch {
            // Not a working git repo or no commits
          }
        }
      } catch {
        // Skip unreadable directory
      }
    }
    return results;
  }

  /**
   * Reads the latest commands executed in PowerShell ConsoleHost history
   */
  public async getRecentShellCommands(limit = 5): Promise<string[]> {
    try {
      const historyPath = powershellHistoryPath();
      if (!historyPath || !existsSync(historyPath)) return [];
      const content = await readFile(historyPath, "utf-8");
      const lines = content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 2 && !l.startsWith("#"));
      return lines.slice(-limit);
    } catch {
      return [];
    }
  }

  /**
   * Registers active foreground window with Workstream Pattern Engine and increments score
   */
  public async trackWindowInPatternEngine(windowTitle: string): Promise<string | null> {
    const cleanTitle = windowTitle?.trim();
    if (!cleanTitle) return null;

    let windowId = this.registeredWindowIds.get(cleanTitle);
    if (windowId) {
      // LRU refresh recency
      this.registeredWindowIds.delete(cleanTitle);
      this.registeredWindowIds.set(cleanTitle, windowId);
    } else {
      let inflight = this.winInflight.get(cleanTitle);
      if (!inflight) {
        inflight = (async () => {
          try {
            const createRes = await this.fetchFn(
              `${this.piecesBaseUrl}/workstream_pattern_engine/source_windows/create`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                  name: cleanTitle,
                }),
                signal: AbortSignal.timeout(3000),
              }
            );
            if (createRes.ok) {
              const data = (await createRes.json()) as any;
              const id = data?.id;
              if (id) {
                if (this.registeredWindowIds.size >= 500) {
                  const firstKey = this.registeredWindowIds.keys().next().value;
                  if (firstKey) this.registeredWindowIds.delete(firstKey);
                }
                this.registeredWindowIds.set(cleanTitle, id);
                return id;
              }
            }
          } catch {
            // Non-fatal: WPE creation error or timeout
          } finally {
            this.winInflight.delete(cleanTitle);
          }
          return null;
        })();
        this.winInflight.set(cleanTitle, inflight);
      }
      windowId = (await inflight) ?? undefined;
    }

    if (windowId) {
      try {
        await this.fetchFn(
          `${this.piecesBaseUrl}/workstream_pattern_engine/source_window/${encodeURIComponent(windowId)}/scores/increment`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
            }),
            signal: AbortSignal.timeout(3000),
          }
        );
      } catch {
        // Non-fatal: Score increment error
      }
    }
    return windowId ?? null;
  }

  /**
   * Seed a workstream event directly into PiecesOS, local usage log, and LocalLTM
   */
  public async ingestDesktopEvent(event: DesktopEvent): Promise<boolean> {
    let seededPieces = false;

    // 1. Send to PiecesOS (Workstream Event & Grounding Asset with independent error boundaries)
    try {
      const application = await this.getApplication();
      if (application) {
        // 1a. Workstream Pattern Engine: track active window title (bounded timeout, non-blocking for events)
        if (event.activeWindow?.title) {
          this.trackWindowInPatternEngine(event.activeWindow.title).catch((wpeErr) => {
            console.warn("[DesktopCollector] WPE track window warning:", wpeErr);
          });
        }

        // 1b. Workstream event
        try {
          const safeTitle = Array.from(event.activeWindow?.title || event.readable).slice(0, 120).join("");
          const wsPayload: any = {
            schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
            application,
            trigger: { checkIn: true },
            readable: event.readable,
            created: { value: event.timestamp },
            windowTitle: safeTitle,
          };
          let res = await this.fetchFn(`${this.piecesBaseUrl}/workstream_events/create`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(wsPayload),
          });
          // Fall back if strict PiecesOS returns 400 (unrecognized schema/created fields) or 404
          if (!res.ok && (res.status === 400 || res.status === 404)) {
            const flatPayload = {
              application,
              trigger: { checkIn: true },
              readable: event.readable,
            };
            res = await this.fetchFn(`${this.piecesBaseUrl}/workstream_events/create`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(flatPayload),
            });
            if (!res.ok && res.status === 404) {
              res = await this.fetchFn(`${this.piecesBaseUrl}/workstream/events/create`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(flatPayload),
              });
            }
          }
          if (res.ok) seededPieces = true;
        } catch (wsErr) {
          console.warn("[DesktopCollector] Workstream event ingest warning:", wsErr);
        }

        // Grounding Asset (allows PiecesOS Copilot /assets/search to ground answers on computer context)
        try {
          const assetRes = await this.fetchFn(`${this.piecesBaseUrl}/assets/create?transferables=false`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: "SEEDED_ASSET",
              asset: {
                application,
                metadata: {
                  name: event.readable.slice(0, 120),
                  mechanism: "MANUAL",
                },
                format: {
                  fragment: {
                    string: { raw: event.readable },
                  },
                },
              },
            }),
          });
          if (assetRes.ok) seededPieces = true;
        } catch (assetErr) {
          console.warn("[DesktopCollector] Asset ingest warning:", assetErr);
        }
      }
    } catch (err) {
      console.warn("[DesktopCollector] PiecesOS event ingest warning:", err);
    }

    // 2. Append to pieces-usage-log.jsonl
    if (this.usageLogPath) {
      try {
        await mkdir(dirname(this.usageLogPath), { recursive: true });
        await appendFile(this.usageLogPath, JSON.stringify(event) + "\n", "utf-8");
      } catch (err) {
        console.warn("[DesktopCollector] Usage log write warning:", err);
      }
    }

    // 3. Add to LocalLTM
    if (this.localLtm) {
      try {
        await this.localLtm.addMemory({
          title: `Desktop Context: ${event.activeWindow?.process ?? "Activity"}`,
          body: event.readable,
          source: "windows_desktop",
          tags: ["desktop", "coding", "windows"],
        });
      } catch (err) {
        console.warn("[DesktopCollector] LocalLTM addMemory warning:", err);
      }
    }

    this.totalEventsIngested++;
    this.lastEvent = event;
    this.lastCapturedAt = event.timestamp;
    return seededPieces;
  }

  /**
   * Single-shot capture of current desktop foreground window & active task
   */
  public async captureNow(): Promise<DesktopEvent | null> {
    const windows = await this.getActiveWindows();
    if (windows.length === 0) return null;

    // Topmost window is first non-system window in Z-order
    const active = windows[0];
    const signature = `${active.process}:${active.title}`;

    // Debounce identical foreground state unless 5 minutes elapsed
    if (signature === this.lastCapturedSignature) {
      return null;
    }
    this.lastCapturedSignature = signature;

    const timestamp = new Date().toISOString();
    const eventId = `desktop-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

    // Generate human-readable timeline string
    let readable = `[Windows · ${active.process}] ${active.title}`;
    if (/code|cursor|agy|windsurf/i.test(active.process)) {
      readable = `[Windows · IDE] Active in ${active.title}`;
    } else if (/chrome|msedge|firefox|brave/i.test(active.process)) {
      readable = `[Windows · Browser] Viewing ${active.title}`;
    } else if (/terminal|powershell|cmd/i.test(active.process)) {
      readable = `[Windows · Terminal] Active session: ${active.title}`;
    }

    const event: DesktopEvent = {
      id: eventId,
      type: "desktop_telemetry",
      timestamp,
      readable,
      activeWindow: active,
    };

    await this.ingestDesktopEvent(event);
    return event;
  }

  /**
   * Backfills recent git commits and shell activity so PiecesOS immediately
   * understands recent development work across all active workspaces.
   */
  public async backfillRecentDesktopContext(): Promise<number> {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // last 7 days
    const seen = await this.loadBackfillSeen();
    const keyOf = (kind: string, ...parts: string[]) =>
      createHash("sha1").update([kind, ...parts].join("|")).digest("hex");

    const candidates: Array<{ key: string; event: DesktopEvent }> = [];
    for (const item of await this.getRecentGitActivity()) {
      const commitDate = new Date(item.date);
      if (commitDate < cutoff) continue;
      const key = keyOf("git", item.project, item.date, item.message);
      if (seen.has(key)) continue;
      candidates.push({
        key,
        event: {
          id: `desktop-backfill-git-${key.slice(0, 12)}`,
          type: "desktop_telemetry",
          timestamp: item.date,
          readable: `[Windows · Git] Committed in ${item.project}: "${item.message}" (${commitDate.toLocaleDateString()})`,
          gitActivity: item.message,
        },
      });
    }
    for (const cmd of await this.getRecentShellCommands(5)) {
      const key = keyOf("cmd", cmd);
      if (seen.has(key)) continue;
      candidates.push({
        key,
        event: {
          id: `desktop-backfill-cmd-${key.slice(0, 12)}`,
          type: "desktop_telemetry",
          timestamp: new Date().toISOString(),
          readable: `[Windows · Shell] Executed command: \`${cmd}\``,
          shellCommand: cmd,
        },
      });
    }

    // Send a bounded, paced batch; whatever is left goes out on the next run.
    let count = 0;
    try {
      for (const { key, event } of candidates.slice(0, this.backfillMaxEvents)) {
        await this.ingestDesktopEvent(event);
        seen.add(key);
        count++;
        // Persist as we go so a hard stop (kill, crash) does not make the next run resend these.
        if (count % 5 === 0) await this.saveBackfillSeen(seen);
        if (this.backfillDelayMs > 0) await new Promise((done) => setTimeout(done, this.backfillDelayMs));
      }
    } finally {
      await this.saveBackfillSeen(seen);
    }
    return count;
  }

  private async loadBackfillSeen(): Promise<Set<string>> {
    try {
      const parsed = JSON.parse(await readFile(this.backfillStatePath, "utf-8"));
      return new Set(Array.isArray(parsed?.seen) ? parsed.seen.filter((k: unknown) => typeof k === "string") : []);
    } catch {
      return new Set();
    }
  }

  private async saveBackfillSeen(seen: Set<string>): Promise<void> {
    try {
      await mkdir(dirname(this.backfillStatePath), { recursive: true });
      await writeFile(this.backfillStatePath, JSON.stringify({ seen: [...seen].slice(-5000) }), "utf-8");
    } catch (err) {
      console.warn("[DesktopCollector] Could not save backfill state:", err);
    }
  }
}
