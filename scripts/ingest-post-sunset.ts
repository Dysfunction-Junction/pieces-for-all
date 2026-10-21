/**
 * Ingestion and Rollup Pipeline for Post-Sunset Pieces Telemetry
 *
 * Implements Pieces' native 3-tier architecture:
 *  - Tier 1: High-surprisal milestone memories (Productivity, Communication, Shopping, Finance, Travel)
 *  - Tier 2: Ambient context daily rollups (Timeline of what got done, sensor noise collapsed)
 *  - Tier 3: Ephemeral sensor noise suppression (Wyze camera motion/sound alerts dropped)
 *
 * Indexed with Ollama nomic-embed-text:latest into data/memories.jsonl.vec.jsonl.
 */

import { loadEnv } from "../src/env.js";
import { getDefaultLtmFile } from "../src/local-ltm.js";
import { usageLogPath } from "../src/paths.js";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import * as readline from "node:readline";
import { OllamaEmbedder, VectorCache } from "../src/embeddings.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
loadEnv();
const USAGE_LOG = usageLogPath();
const MEMORIES_FILE = getDefaultLtmFile();
const VEC_FILE = `${MEMORIES_FILE}.vec.jsonl`;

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

// Tier 3 Suppression: Packages that represent pure ambient or automated background noise
const SENSOR_NOISE_PACKAGES = new Set([
  "com.hualai",                             // Wyze cameras (13,000+ motion/sound pings)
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

async function run() {
  if (!USAGE_LOG) {
    console.error("No usage log path: set PIECES_USAGE_LOG or HOME/USERPROFILE.");
    process.exit(1);
  }
  console.log("=== Post-Sunset Telemetry Ingestion Pipeline (Pieces Taxonomy) ===");
  console.log("Source:", USAGE_LOG);
  console.log("Target:", MEMORIES_FILE);

  const fileStream = createReadStream(USAGE_LOG, "utf-8");
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  const eventsByDate = new Map<string, TelemetryEvent[]>();
  let totalRawEvents = 0;
  let wyzeSuppressed = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as TelemetryEvent;
      if (e.timestamp && e.timestamp >= "2026-09-28") {
        totalRawEvents++;
        const pkg = e.package || "";
        const label = e.app_label || "";
        const tel = e.telemetry || "";

        // Check if Wyze or repetitive sensor alert
        if (
          SENSOR_NOISE_PACKAGES.has(pkg) ||
          label === "Wyze" ||
          label === "ieGeek Cam" ||
          tel.startsWith("Notification from Wyze") ||
          tel.includes("TITLE: Sound Detected") ||
          tel.includes("TITLE: 🚶Person Walking")
        ) {
          wyzeSuppressed++;
          // We count it for date-level sensor overview, but drop from individual processing
          const d = e.timestamp.slice(0, 10);
          if (!eventsByDate.has(d)) eventsByDate.set(d, []);
          eventsByDate.get(d)!.push({ ...e, isSensorNoise: true } as any);
          continue;
        }

        // Drop companion app internal refresh loops
        if (label === "Pieces-Android Companion - Seamless" && tel.includes("What Got Done\nbutton|Refresh")) {
          continue;
        }

        const d = e.timestamp.slice(0, 10);
        if (!eventsByDate.has(d)) eventsByDate.set(d, []);
        eventsByDate.get(d)!.push(e);
      }
    } catch {
      // Ignore malformed lines
    }
  }

  console.log(`Loaded ${totalRawEvents} events across ${eventsByDate.size} dates.`);
  console.log(`Suppressed ${wyzeSuppressed} ephemeral Wyze/sensor notifications from standalone memory creation.`);

  const generatedMemories: MemoryItem[] = [];
  const sortedDates = Array.from(eventsByDate.keys()).sort();

  // Surprisal gate history cache across runs
  const seenHashes = new Set<string>();
  const recentTokenSets: Array<Set<string>> = [];

  function isNovel(text: string): boolean {
    const h = hashOf(text);
    if (seenHashes.has(h)) return false;
    seenHashes.add(h);

    const tokens = tokenize(text);
    for (const prev of recentTokenSets) {
      if (jaccardSimilarity(tokens, prev) >= 0.85) return false;
    }
    recentTokenSets.push(tokens);
    if (recentTokenSets.length > 50) recentTokenSets.shift();
    return true;
  }

  for (const date of sortedDates) {
    const events = eventsByDate.get(date)!;
    const humanEvents = events.filter((e: any) => !e.isSensorNoise);
    const sensorCount = events.length - humanEvents.length;

    const apps = new Map<string, number>();
    const messages: string[] = [];
    const searches: string[] = [];
    const pineTasks: string[] = [];
    let bearhouseActive = false;

    // Track domain milestones for this date
    const claudeMilestones: string[] = [];
    const shoppingMilestones: string[] = [];
    const mapsReviews: string[] = [];
    const commMilestones: string[] = [];

    for (const e of humanEvents) {
      const app = e.app_label || e.package || "Unknown";
      apps.set(app, (apps.get(app) || 0) + 1);

      const tel = e.telemetry || "";

      // 1. Productivity: Claude AI Developer Sessions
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

      // 2. Productivity: Bear House Classic / Family OS
      if (app === "HotMessExpress - The Family OS" || app.includes("Family OS") || e.package === "com.bearhouse.app") {
        bearhouseActive = true;
        if (tel.includes("Alexa Media Player needs attention") && !commMilestones.some(x => x.includes("Alexa"))) {
          commMilestones.push("FamilyOS maintenance alert: Alexa Media Player authentication required for household TTS.");
        }
      }

      // 3. Autonomous Automation & Finance: Pine Assistant
      if (app === "Pine" || e.package === "com.pineai.app.release" || tel.includes("Pine")) {
        if (tel.includes("canceled your Audible") && !pineTasks.some(t => t.includes("Audible"))) {
          pineTasks.push("Canceled Audible Premium Plus membership via Pine assistant");
        }
        if (tel.includes("Experian") && !pineTasks.some(t => t.includes("Experian"))) {
          pineTasks.push("Pine attempted Experian cancellation call");
        }
      }

      // 4. Shopping & Supplies: Sysco Shop, MOXē, Walmart
      if (app === "Sysco Shop" || app === "MOXē") {
        if (tel.includes("DELIVERED") || tel.includes("Container Plastic Deli") || tel.includes("Cracker Saltine") || tel.includes("Prev Oakridge Purchases")) {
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

      // 6. Communications: Voicemails & Messages
      if (app === "Messages" || app === "Visual Voicemail" || app === "Voicemail") {
        const vmMatch = tel.match(/voicemail from ([^.]+)\./i) || tel.match(/New voicemail from ([^:]+):/i) || tel.match(/from:\s*([^\n]+)/i);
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

      // Queries
      if (e.query && !searches.includes(e.query.trim())) {
        searches.push(e.query.trim());
      }
    }

    // Format human date
    const dObj = new Date(date + "T12:00:00Z");
    const dateFormatted = dObj.toLocaleDateString("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
      year: "numeric",
    });

    // --- TIER 1: DOMAIN MILESTONES (HIGH SURPRISAL) ---
    if (claudeMilestones.length > 0) {
      const body = claudeMilestones.map(m => `- ${m}`).join("\n");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Claude AI Engineering Session — ${dateFormatted}`,
          body,
          createdAt: `${date}T19:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["productivity", "engineering", "ai", "claude"],
        });
      }
    }

    if (bearhouseActive) {
      const upkeepDetails = commMilestones.filter(m => m.includes("FamilyOS") || m.includes("Alexa"));
      const body = `Active FamilyOS maintenance on ${dateFormatted}. Upkeep checks, offline change sync, and household status review recorded in HotMessExpress.` +
        (upkeepDetails.length > 0 ? `\n\nNotes:\n` + upkeepDetails.map(n => `- ${n}`).join("\n") : "");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Bear House Classic (FamilyOS) Activity — ${dateFormatted}`,
          body,
          createdAt: `${date}T18:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["productivity", "familyos", "bearhouse", "upkeep"],
        });
      }
    }

    if (pineTasks.length > 0) {
      const body = `Pine automated background task log for ${dateFormatted}:\n` + pineTasks.map(t => `- ${t}`).join("\n");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Pine AI Assistant Actions — ${dateFormatted}`,
          body,
          createdAt: `${date}T15:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["finance_adjacent", "pine", "assistant", "automation"],
        });
      }
    }

    if (shoppingMilestones.length > 0) {
      const body = `Procurement and inventory activity on ${dateFormatted}:\n` + shoppingMilestones.map(m => `- ${m}`).join("\n");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Oakridge Smokehouse Procurement & Inventory — ${dateFormatted}`,
          body,
          createdAt: `${date}T16:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["shopping", "procurement", "inventory", "oakridge"],
        });
      }
    }

    if (mapsReviews.length > 0) {
      const body = `Google Maps customer reviews recorded for Oakridge Smokehouse Restaurant:\n` + mapsReviews.map(r => `- ${r}`).join("\n");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Oakridge Smokehouse Customer Feedback (Maps) — ${dateFormatted}`,
          body,
          createdAt: `${date}T17:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["travel", "feedback", "reviews", "oakridge"],
        });
      }
    }

    const businessComms = commMilestones.filter(m => !m.includes("FamilyOS") && !m.includes("Alexa"));
    if (businessComms.length > 0) {
      const body = `Key communications and escalation contacts on ${dateFormatted}:\n` + businessComms.map(c => `- ${c}`).join("\n");
      if (isNovel(body)) {
        generatedMemories.push({
          title: `Business & Escalation Communications — ${dateFormatted}`,
          body,
          createdAt: `${date}T14:00:00.000Z`,
          source: "pieces-triage-distiller",
          tags: ["communication", "escalation", "support"],
        });
      }
    }

    // --- TIER 2: CLEAN DAILY ROLLUP (Sensor Noise Collapsed) ---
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

    // Single concise note for sensor status without noise description spam
    if (sensorCount > 0) {
      summaryParts.push(`Property sensors: Wyze cameras recorded routine monitoring across active zones (${sensorCount} alerts filtered as background telemetry).`);
    }

    generatedMemories.push({
      title: `Daily Rollup — ${dateFormatted}`,
      body: summaryParts.join("\n\n"),
      createdAt: `${date}T23:59:59.000Z`,
      source: "pieces-triage-distiller",
      tags: ["rollup", "daily", "workstream", ...Array.from(apps.keys()).slice(0, 4)],
    });
  }

  console.log(`Generated ${generatedMemories.length} high-signal categorized memories and daily rollups.`);

  // Baseline canonical memories to preserve (Search, Ask, Status, Refresh + 1 Sovereign Exocortex + 1 Autonomous Triad)
  const canonicalBase: MemoryItem[] = [
    {
      title: "Companion app opened Search Activity screen",
      body: "The Pieces Android Companion showed its Search screen, which finds past activity by meaning across locally captured items and the home PC's. Sort options were Newest First and Best Match, with results from 12 and 21 days ago. It was captured at 18:37 UTC.",
      createdAt: "2026-10-06T18:49:58.433Z",
      source: "pieces-android-companion",
      tags: ["search", "companion", "ui"],
    },
    {
      title: "Copilot Ask request in Companion app",
      body: "The Ask Copilot screen was used to submit \"Summarize my recent activity\", and it showed \"Copilot is thinking…\". About a minute later the screen showed \"Ask is currently unavailable\" and \"PiecesOS did not respond in time.\"",
      createdAt: "2026-10-06T18:49:58.433Z",
      source: "pieces-android-companion",
      tags: ["ask", "copilot", "ui"],
    },
    {
      title: "Companion app System Status screen",
      body: "The Pieces Companion showed its System Status screen, covering live bridge health and diagnostics. The allowlist was set to 508 selected apps, and a Scan Screen Text action was available. Tabs were Status, Ask, Recent, Search and Setup.",
      createdAt: "2026-10-06T18:49:58.433Z",
      source: "pieces-android-companion",
      tags: ["status", "diagnostics", "ui"],
    },
    {
      title: "Companion app idle refresh state",
      body: "The Companion app later showed only a Refresh action available, at 18:45 UTC. It had briefly shown a screen with the time 1:38:39 PM at 18:38 UTC.",
      createdAt: "2026-10-06T18:49:58.433Z",
      source: "pieces-android-companion",
      tags: ["status", "companion", "ui"],
    },
    {
      title: "Sovereign Exocortex Memory",
      body: "Zero token rent local long-term memory store",
      createdAt: "2026-10-09T01:01:16.029Z",
      source: "pieces-android-companion-seamless",
      tags: ["exocortex", "sovereign"],
    },
    {
      title: "Autonomous Triad Sentinel Protocol",
      body: "Air-gapped background execution loop with zero cloud egress and local biometric gating.",
      createdAt: "2026-10-09T01:03:07.889Z",
      source: "pieces-android-companion-seamless",
      tags: ["exocortex", "sentinel", "sovereign"],
    },
  ];

  // Combine canonical base with freshly generated categorized memories
  const allCleanMemories = [...canonicalBase, ...generatedMemories];
  console.log(`Writing ${allCleanMemories.length} deduplicated, noise-filtered memories to memories.jsonl...`);

  const fileOutput = allCleanMemories.map(m => JSON.stringify(m)).join("\n") + "\n";
  await writeFile(MEMORIES_FILE, fileOutput, "utf-8");
  console.log("Updated data/memories.jsonl successfully!");

  // Vector Indexing with Ollama nomic-embed-text
  console.log("Updating vector index via Ollama nomic-embed-text:latest...");
  const embedder = new OllamaEmbedder();
  const vectorCache = new VectorCache(VEC_FILE, embedder.model);

  const cache = await vectorCache.load();
  const texts = allCleanMemories.map(m => `${m.title}\n${m.body}\n${(m.tags || []).join(" ")}`);
  const keys = texts.map(t => vectorCache.keyFor(t));

  const missingIndices: number[] = [];
  keys.forEach((k, i) => {
    if (!cache.has(k)) missingIndices.push(i);
  });

  console.log(`Total clean memories: ${allCleanMemories.length}. Missing embeddings: ${missingIndices.length}.`);

  if (missingIndices.length > 0) {
    const BATCH_SIZE = 10;
    for (let i = 0; i < missingIndices.length; i += BATCH_SIZE) {
      const chunk = missingIndices.slice(i, i + BATCH_SIZE);
      const chunkTexts = chunk.map(idx => texts[idx]);
      console.log(`Embedding chunk ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(missingIndices.length / BATCH_SIZE)} (${chunk.length} items)...`);
      const vectors = await embedder.embedDocuments(chunkTexts);
      const toStore: Array<{ k: string; v: number[] }> = [];
      vectors.forEach((v, n) => {
        if (v) toStore.push({ k: keys[chunk[n]], v });
      });
      await vectorCache.put(toStore);
    }
    console.log("Vector embeddings updated successfully!");
  } else {
    console.log("All clean memories are already vector-indexed!");
  }

  // Clean memory hygiene: tell Ollama to unload the model from physical RAM
  try {
    console.log("Unloading Ollama nomic-embed-text from RAM...");
    await fetch("http://127.0.0.1:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "nomic-embed-text:latest", keep_alive: 0 }),
    });
    console.log("Ollama model unloaded.");
  } catch {
    // Non-fatal
  }

  console.log("=== Ingestion and Indexing Complete ===");
}

run().catch(err => {
  console.error("Ingestion failed:", err);
  process.exit(1);
});
