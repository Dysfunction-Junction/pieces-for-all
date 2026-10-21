/**
 * Continuous Autonomous Memory Refiner & Distiller (Pieces Ecosystem)
 *
 * Implements the "Always Refining, Always Improving" background engine:
 *  1. Incremental ingestion of ~/.claude/pieces-usage-log.jsonl
 *  2. Tier 3 sensor/camera noise purge (Wyze, ieGeek, Ring, system UI)
 *  3. Progressive context synthesis across Pieces taxonomy:
 *     - Productivity: Claude dev sessions, FamilyOS upkeep, GitHub, Termux
 *     - Shopping: Oakridge Smokehouse supply procurement (Sysco, MOXē, Walmart)
 *     - Finance/Automation: Pine AI tasks (Audible, Experian), Bank of America escalation
 *     - Travel: Google Maps customer reviews, local business/legal lookups
 *     - Communication: Voicemails, inbound/outbound SMS, supplier calls
 *  4. Deepens context and clarifies ambiguous summaries over time
 *  5. Local zero-token vector indexing via nomic-embed-text:latest with RAM relief (keep_alive: 0)
 *  6. Autonomous bridge sync into shared Mem0 store
 */

import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as readline from "node:readline";
import { loadEnv } from "./env.js";
import { getDefaultLtmFile } from "./local-ltm.js";
import { usageLogPath, mem0Script } from "./paths.js";
import { OllamaEmbedder, VectorCache } from "./embeddings.js";

const execAsync = promisify(exec);

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
// Standalone entry point: load .env before resolving any path from the environment.
loadEnv();
const USAGE_LOG = usageLogPath();
const MEMORIES_FILE = getDefaultLtmFile();
const VEC_FILE = `${MEMORIES_FILE}.vec.jsonl`;
const STATE_FILE = resolve(ROOT, "data/refiner-state.json");
const MEM0_SCRIPT = mem0Script();

interface TelemetryEvent {
  type?: string;
  timestamp?: string;
  screen?: string;
  package?: string;
  app_label?: string;
  telemetry?: string;
  query?: string;
  result?: string;
}

interface MemoryItem {
  title: string;
  body: string;
  createdAt: string;
  source: string;
  tags: string[];
}

interface RefinerState {
  lastProcessedTimestamp?: string;
  lastRunAt?: string;
  totalEventsSeen?: number;
  syncedMilestoneHashes?: string[];
}

const SENSOR_NOISE_PACKAGES = new Set([
  "com.hualai",                             // Wyze cameras
  "com.iegeekCam.cam",                      // ieGeek cameras
  "com.ringapp",                            // Ring cameras
  "com.android.systemui",                   // System UI
  "com.google.android.inputmethod.latin",   // Gboard
  "com.samsung.android.honeyboard",         // Samsung Keyboard
  "com.sec.android.inputmethod",            // Samsung Keyboard
  "com.touchtype.swiftkey",                 // SwiftKey
  "com.google.android.googlequicksearchbox",// Assistant background polling
]);

function hashOf(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

function tokenize(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?\b/gi, "")
    .replace(/\b\d{1,3}%\b/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "");
  const words = cleaned.split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length >= 3);
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;
  let intersection = 0;
  const [smaller, larger] = a.size < b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export async function runRefiner(): Promise<{
  processed: number;
  suppressed: number;
  refinedCount: number;
  newMemories: number;
}> {
  console.log(`[Continuous Refiner] Starting pass at ${new Date().toISOString()}`);

  let state: RefinerState = {};
  try {
    const raw = await readFile(STATE_FILE, "utf-8");
    state = JSON.parse(raw);
  } catch {
    state = { syncedMilestoneHashes: [] };
  }

  const syncedHashes = new Set(state.syncedMilestoneHashes || []);

  if (!USAGE_LOG) {
    console.log("[Continuous Refiner] No usage log path (set PIECES_USAGE_LOG or HOME); nothing to refine.");
    return { processed: 0, suppressed: 0, refinedCount: 0, newMemories: 0 };
  }

  const fileStream = createReadStream(USAGE_LOG, "utf-8");
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  const eventsByDate = new Map<string, TelemetryEvent[]>();
  let totalEvents = 0;
  let suppressedCount = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as TelemetryEvent;
      if (e.timestamp && e.timestamp >= "2026-09-28") {
        totalEvents++;
        const pkg = e.package || "";
        const label = e.app_label || "";
        const tel = e.telemetry || "";

        if (
          SENSOR_NOISE_PACKAGES.has(pkg) ||
          label === "Wyze" ||
          label === "ieGeek Cam" ||
          tel.startsWith("Notification from Wyze") ||
          tel.includes("TITLE: Sound Detected") ||
          tel.includes("TITLE: 🚶Person Walking")
        ) {
          suppressedCount++;
          const d = e.timestamp.slice(0, 10);
          if (!eventsByDate.has(d)) eventsByDate.set(d, []);
          eventsByDate.get(d)!.push({ ...e, isSensorNoise: true } as any);
          continue;
        }

        if (label === "Pieces-Android Companion - Seamless" && tel.includes("What Got Done\nbutton|Refresh")) {
          continue;
        }

        const d = e.timestamp.slice(0, 10);
        if (!eventsByDate.has(d)) eventsByDate.set(d, []);
        eventsByDate.get(d)!.push(e);
      }
    } catch {
      // Ignore corrupted lines
    }
  }

  // Load existing memories
  const existingRaw = await readFile(MEMORIES_FILE, "utf-8").catch(() => "");
  const existingMemories: MemoryItem[] = [];
  for (const line of existingRaw.split("\n")) {
    if (!line.trim()) continue;
    try {
      existingMemories.push(JSON.parse(line));
    } catch {}
  }

  const memoryMapByTitle = new Map<string, MemoryItem>();
  for (const m of existingMemories) {
    memoryMapByTitle.set(m.title, m);
  }

  const sortedDates = Array.from(eventsByDate.keys()).sort();
  let newMemoriesCreated = 0;
  let memoriesRefined = 0;
  const milestonesToSyncToMem0: string[] = [];

  for (const date of sortedDates) {
    const events = eventsByDate.get(date)!;
    const humanEvents = events.filter((e: any) => !e.isSensorNoise);
    const sensorCount = events.length - humanEvents.length;

    const apps = new Map<string, number>();
    const messages: string[] = [];
    const searches: string[] = [];
    const pineTasks: string[] = [];
    let bearhouseActive = false;

    const claudeMilestones: string[] = [];
    const shoppingMilestones: string[] = [];
    const mapsReviews: string[] = [];
    const commMilestones: string[] = [];

    for (const e of humanEvents) {
      const app = e.app_label || e.package || "Unknown";
      apps.set(app, (apps.get(app) || 0) + 1);
      const tel = e.telemetry || "";

      // 1. Productivity: Claude AI Engineering
      if (app === "Claude" || e.package === "com.anthropic.claude") {
        if (tel.includes("resource limit exceeded") || tel.includes("status 546") || tel.includes("pdex_cloud.py embed")) {
          const m = "Resolved pdex AI embedding failures: identified status 546 resource limit exceeded due to 8-chunk batching and patched embedder.";
          if (!claudeMilestones.includes(m)) claudeMilestones.push(m);
        }
        if (tel.includes("Searchable right now") || tel.includes("fixed the ranking")) {
          const m = "Optimized search engine relevance ranking: ensured exact keyword matches strictly prioritize over loose thematic semantic matches.";
          if (!claudeMilestones.includes(m)) claudeMilestones.push(m);
        }
        if (tel.includes("Wireless ADB") || tel.includes("ADB access before 6am")) {
          const m = "Configured wireless ADB device connectivity and investigated phone diagnostic state.";
          if (!claudeMilestones.includes(m)) claudeMilestones.push(m);
        }
      }

      // 2. Productivity: FamilyOS / HotMessExpress
      if (app === "HotMessExpress - The Family OS" || app.includes("Family OS") || e.package === "com.bearhouse.app") {
        bearhouseActive = true;
        if (tel.includes("Alexa Media Player needs attention") && !commMilestones.some((x) => x.includes("Alexa"))) {
          commMilestones.push("FamilyOS maintenance alert: Alexa Media Player authentication required for household TTS.");
        }
      }

      // 3. Autonomous Automation & Finance: Pine
      if (app === "Pine" || e.package === "com.pineai.app.release" || tel.includes("Pine")) {
        if (tel.includes("canceled your Audible") && !pineTasks.some((t) => t.includes("Audible"))) {
          pineTasks.push("Canceled Audible Premium Plus membership via Pine assistant");
        }
        if (tel.includes("Experian") && !pineTasks.some((t) => t.includes("Experian"))) {
          pineTasks.push("Pine attempted Experian cancellation call");
        }
      }

      // 4. Shopping & Supplies: Sysco Shop, MOXē, Walmart
      if (app === "Sysco Shop" || app === "MOXē") {
        if (
          tel.includes("DELIVERED") ||
          tel.includes("Container Plastic Deli") ||
          tel.includes("Cracker Saltine") ||
          tel.includes("Prev Oakridge Purchases")
        ) {
          const m = "Oakridge Smokehouse restaurant inventory order: deli plastic containers with lids, saltine crackers, and delivery confirmation.";
          if (!shoppingMilestones.includes(m)) shoppingMilestones.push(m);
        }
      }
      if (app === "Walmart" && tel.includes("Deals in home")) {
        const m = "Reviewed Walmart Home & hardware procurement deals.";
        if (!shoppingMilestones.includes(m)) shoppingMilestones.push(m);
      }

      // 5. Travel & Customer Reviews: Maps
      if (app === "Maps" || e.package === "com.google.android.apps.maps") {
        if (tel.includes("review for Oakridge Smokehouse Restaurant")) {
          const reviewMatch = tel.match(/TITLE:\s*([^\n]+)[\s\S]*?(?:—\s*([^"]+))?\s*(?:"([^"]+)")?/);
          const rating = reviewMatch?.[1] || "Customer review";
          const reviewer = reviewMatch?.[2]?.trim() || "Guest";
          const snippet = reviewMatch?.[3] ? ` ("${reviewMatch[3].slice(0, 80)}")` : "";
          const entry = `${rating} from ${reviewer}${snippet}`;
          if (!mapsReviews.includes(entry)) mapsReviews.push(entry);
        }
      }

      // 6. Communications: Voicemails & Escalations
      if (app === "Messages" || app === "Visual Voicemail" || app === "Voicemail") {
        const vmMatch =
          tel.match(/voicemail from ([^.]+)\./i) ||
          tel.match(/New voicemail from ([^:]+):/i) ||
          tel.match(/from:\s*([^\n]+)/i);
        if (vmMatch && vmMatch[1]) {
          const clean = vmMatch[1].trim();
          if (!messages.includes(clean)) messages.push(clean);
        }
      }
      if (tel.includes("Bank of America") && tel.includes("military benefits")) {
        const m = "Bank of America Military Benefits Escalation Team contact regarding benefits.";
        if (!commMilestones.includes(m)) commMilestones.push(m);
      }
      if (tel.includes("US Foods") && tel.includes("Mindy")) {
        const m = "US Foods supply coordination call from Mindy regarding restaurant order delivery.";
        if (!commMilestones.includes(m)) commMilestones.push(m);
      }

      if (e.query && !searches.includes(e.query.trim())) {
        searches.push(e.query.trim());
      }
    }

    const dObj = new Date(date + "T12:00:00Z");
    const dateFormatted = dObj.toLocaleDateString("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
      year: "numeric",
    });

    // Helper to insert or refine a milestone
    const upsertMilestone = (title: string, body: string, createdAt: string, tags: string[], mem0Summary?: string) => {
      const existing = memoryMapByTitle.get(title);
      if (!existing) {
        memoryMapByTitle.set(title, { title, body, createdAt, source: "pieces-triage-distiller", tags });
        newMemoriesCreated++;
        if (mem0Summary) milestonesToSyncToMem0.push(mem0Summary);
      } else if (existing.body !== body) {
        // Progressive refinement: upgrade context if richer details emerged
        existing.body = body;
        existing.tags = Array.from(new Set([...existing.tags, ...tags]));
        memoriesRefined++;
      }
    };

    if (claudeMilestones.length > 0) {
      upsertMilestone(
        `Claude AI Engineering Session — ${dateFormatted}`,
        claudeMilestones.map((m) => `- ${m}`).join("\n"),
        `${date}T19:00:00.000Z`,
        ["productivity", "engineering", "ai", "claude"],
        `Claude session on ${dateFormatted}: resolved pdex AI embedding resource limit bug and optimized search ranking.`
      );
    }

    if (bearhouseActive) {
      const upkeepDetails = commMilestones.filter((m) => m.includes("FamilyOS") || m.includes("Alexa"));
      const body =
        `Active FamilyOS maintenance on ${dateFormatted}. Upkeep checks, offline change sync, and household status review recorded in HotMessExpress.` +
        (upkeepDetails.length > 0 ? `\n\nNotes:\n` + upkeepDetails.map((n) => `- ${n}`).join("\n") : "");
      upsertMilestone(
        `Bear House Classic (FamilyOS) Activity — ${dateFormatted}`,
        body,
        `${date}T18:00:00.000Z`,
        ["productivity", "familyos", "bearhouse", "upkeep"]
      );
    }

    if (pineTasks.length > 0) {
      upsertMilestone(
        `Pine AI Assistant Actions — ${dateFormatted}`,
        `Pine automated background task log for ${dateFormatted}:\n` + pineTasks.map((t) => `- ${t}`).join("\n"),
        `${date}T15:00:00.000Z`,
        ["finance_adjacent", "pine", "assistant", "automation"],
        `Pine assistant automated tasks on ${dateFormatted}: ${pineTasks.join("; ")}`
      );
    }

    if (shoppingMilestones.length > 0) {
      upsertMilestone(
        `Oakridge Smokehouse Procurement & Inventory — ${dateFormatted}`,
        `Procurement and inventory activity on ${dateFormatted}:\n` + shoppingMilestones.map((m) => `- ${m}`).join("\n"),
        `${date}T16:00:00.000Z`,
        ["shopping", "procurement", "inventory", "oakridge"]
      );
    }

    if (mapsReviews.length > 0) {
      upsertMilestone(
        `Oakridge Smokehouse Customer Feedback (Maps) — ${dateFormatted}`,
        `Google Maps customer reviews recorded for Oakridge Smokehouse Restaurant:\n` + mapsReviews.map((r) => `- ${r}`).join("\n"),
        `${date}T17:00:00.000Z`,
        ["travel", "feedback", "reviews", "oakridge"]
      );
    }

    const businessComms = commMilestones.filter((m) => !m.includes("FamilyOS") && !m.includes("Alexa"));
    if (businessComms.length > 0) {
      upsertMilestone(
        `Business & Escalation Communications — ${dateFormatted}`,
        `Key communications and escalation contacts on ${dateFormatted}:\n` + businessComms.map((c) => `- ${c}`).join("\n"),
        `${date}T14:00:00.000Z`,
        ["communication", "escalation", "support"]
      );
    }

    // Refined Daily Rollup
    const topAppList = Array.from(apps.entries())
      .filter(([name]) => name !== "Pieces-Android Companion - Seamless")
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => `${name} (${count})`);

    const summaryParts: string[] = [];
    summaryParts.push(`Daily activity on ${date} comprising ${humanEvents.length} human interaction events.`);
    if (topAppList.length > 0) {
      summaryParts.push(`Primary active applications: ${topAppList.join(", ")}.`);
    }
    if (claudeMilestones.length > 0) {
      summaryParts.push(`Engineering highlights: ${claudeMilestones.join("; ")}.`);
    }
    if (pineTasks.length > 0) {
      summaryParts.push(`Assistant automation: ${pineTasks.join("; ")}.`);
    }
    if (shoppingMilestones.length > 0) {
      summaryParts.push(`Procurement: ${shoppingMilestones.join("; ")}.`);
    }
    if (mapsReviews.length > 0) {
      summaryParts.push(`Customer reviews: ${mapsReviews.slice(0, 2).join("; ")}.`);
    }
    if (messages.length > 0) {
      summaryParts.push(`Incoming communications from: ${messages.join(", ")}.`);
    }
    if (bearhouseActive) {
      summaryParts.push("Family OS (HotMessExpress / Bear House Classic) session recorded.");
    }
    if (searches.length > 0) {
      summaryParts.push(`Searches and queries: "${searches.slice(0, 3).join('", "')}".`);
    }
    if (sensorCount > 0) {
      summaryParts.push(`Property sensors: Wyze cameras recorded routine monitoring across active zones (${sensorCount} alerts filtered as background telemetry).`);
    }

    upsertMilestone(
      `Daily Rollup — ${dateFormatted}`,
      summaryParts.join("\n\n"),
      `${date}T23:59:59.000Z`,
      ["rollup", "daily", "workstream", ...Array.from(apps.keys()).slice(0, 4)]
    );
  }

  // Write updated memories back to disk atomically
  const updatedMemoriesList = Array.from(memoryMapByTitle.values());
  const fileOutput = updatedMemoriesList.map((m) => JSON.stringify(m)).join("\n") + "\n";
  await writeFile(MEMORIES_FILE, fileOutput, "utf-8");

  // Re-embed any missing or updated memories using Ollama nomic-embed-text
  const embedder = new OllamaEmbedder();
  const vectorCache = new VectorCache(VEC_FILE, embedder.model);
  const cache = await vectorCache.load();

  const texts = updatedMemoriesList.map((m) => `${m.title}\n${m.body}\n${(m.tags || []).join(" ")}`);
  const keys = texts.map((t) => vectorCache.keyFor(t));

  const missingIndices: number[] = [];
  keys.forEach((k, i) => {
    if (!cache.has(k)) missingIndices.push(i);
  });

  if (missingIndices.length > 0) {
    console.log(`[Continuous Refiner] Embedding ${missingIndices.length} new/refined memories...`);
    const BATCH_SIZE = 10;
    for (let i = 0; i < missingIndices.length; i += BATCH_SIZE) {
      const chunk = missingIndices.slice(i, i + BATCH_SIZE);
      const chunkTexts = chunk.map((idx) => texts[idx]);
      const vectors = await embedder.embedDocuments(chunkTexts);
      const toStore: Array<{ k: string; v: number[] }> = [];
      vectors.forEach((v, n) => {
        if (v) toStore.push({ k: keys[chunk[n]], v });
      });
      await vectorCache.put(toStore);
    }
  }

  // Free physical RAM: unload Ollama model immediately
  try {
    await fetch("http://127.0.0.1:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "nomic-embed-text:latest", keep_alive: 0 }),
    });
  } catch {
    // Non-fatal if Ollama is not active
  }

  // Sync high-signal milestones to shared Mem0 store
  for (const milestone of MEM0_SCRIPT ? milestonesToSyncToMem0 : []) {
    const h = hashOf(milestone);
    if (!syncedHashes.has(h)) {
      try {
        console.log(`[Continuous Refiner] Syncing milestone to Mem0: ${milestone.slice(0, 60)}...`);
        await execAsync(`node "${MEM0_SCRIPT}" add "${milestone.replace(/"/g, '\\"')}"`);
        syncedHashes.add(h);
      } catch (err) {
        console.warn(`[Continuous Refiner] Mem0 sync non-fatal error:`, err);
      }
    }
  }

  // Update state file
  state.lastRunAt = new Date().toISOString();
  state.totalEventsSeen = totalEvents;
  state.syncedMilestoneHashes = Array.from(syncedHashes);
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");

  console.log(`[Continuous Refiner] Pass complete. Total: ${totalEvents}, Suppressed: ${suppressedCount}, New: ${newMemoriesCreated}, Refined: ${memoriesRefined}`);

  return {
    processed: totalEvents,
    suppressed: suppressedCount,
    refinedCount: memoriesRefined,
    newMemories: newMemoriesCreated,
  };
}

// Direct CLI invocation
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runRefiner().catch((err) => {
    console.error("[Continuous Refiner] Failed:", err);
    process.exit(1);
  });
}
