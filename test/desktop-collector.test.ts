import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopCollector, DesktopEvent } from "../src/desktop-collector.js";

test("DesktopCollector - initializes with default values", () => {
  const collector = new DesktopCollector();
  const status = collector.getStatus();
  assert.equal(status.running, false);
  assert.equal(status.totalEventsIngested, 0);
  assert.equal(status.lastCapturedAt, null);
});

test("DesktopCollector - ingests event to PiecesOS and writes usage log", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-test-collector-"));
  const usageLogPath = join(tempDir, "pieces-usage-log.jsonl");

  let connectCalled = false;
  let eventCreateCalled = false;
  let assetCreateCalled = false;
  let receivedWsPayload: any = null;
  let receivedAssetPayload: any = null;

  const mockFetch: typeof fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.endsWith("/connect")) {
      connectCalled = true;
      return new Response(
        JSON.stringify({
          application: { id: "test-app-id", name: "OS_SERVER", version: "0.0.1", platform: "WINDOWS" },
        }),
        { status: 200 }
      );
    }
    if (urlStr.endsWith("/workstream_events/create")) {
      eventCreateCalled = true;
      receivedWsPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "evt-123" }), { status: 200 });
    }
    if (urlStr.includes("/assets/create")) {
      assetCreateCalled = true;
      receivedAssetPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "ast-123" }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const collector = new DesktopCollector({
    piecesBaseUrl: "http://mock-pieces:39300",
    usageLogPath,
    fetchFn: mockFetch,
  });

  const event: DesktopEvent = {
    id: "test-event-1",
    type: "desktop_telemetry",
    timestamp: "2026-10-20T03:00:00.000Z",
    readable: "[Windows · Visual Studio Code] Editing src/server.ts in pieces-for-all",
    activeWindow: {
      title: "server.ts - pieces-for-all - Visual Studio Code",
      process: "Code",
      pid: 1234,
    },
  };

  const ok = await collector.ingestDesktopEvent(event);
  assert.equal(ok, true);
  assert.equal(connectCalled, true);
  assert.equal(eventCreateCalled, true);
  assert.equal(assetCreateCalled, true);

  // Assert workstream payload
  assert.equal(receivedWsPayload.application.id, "test-app-id");
  assert.equal(receivedWsPayload.trigger.checkIn, true);
  assert.equal(receivedWsPayload.readable, event.readable);

  const status = collector.getStatus();
  assert.equal(status.totalEventsIngested, 1);
  assert.equal(status.lastCapturedAt, "2026-10-20T03:00:00.000Z");

  // Verify file write
  const fileContent = await readFile(usageLogPath, "utf-8");
  const parsedFile = JSON.parse(fileContent.trim());
  assert.equal(parsedFile.id, "test-event-1");
  assert.equal(parsedFile.readable, event.readable);

  await rm(tempDir, { recursive: true, force: true });
});

test("DesktopCollector - registers active window with Workstream Pattern Engine and increments score", async () => {
  let sourceWindowCreated = false;
  let scoreIncremented = false;
  let createdPayload: any = null;
  let incrementPayload: any = null;

  const mockFetch: typeof fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.endsWith("/connect")) {
      return new Response(
        JSON.stringify({
          application: { id: "test-app-id", name: "OS_SERVER", version: "0.0.1", platform: "WINDOWS" },
        }),
        { status: 200 }
      );
    }
    if (urlStr.endsWith("/workstream_pattern_engine/source_windows/create")) {
      sourceWindowCreated = true;
      createdPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "sw-uuid-456", name: createdPayload.name }), { status: 200 });
    }
    if (urlStr.includes("/scores/increment")) {
      scoreIncremented = true;
      incrementPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ score: { automatic: 1 } }), { status: 200 });
    }
    if (urlStr.endsWith("/workstream_events/create")) {
      return new Response(JSON.stringify({ id: "evt-789" }), { status: 200 });
    }
    if (urlStr.includes("/assets/create")) {
      return new Response(JSON.stringify({ id: "ast-789" }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const collector = new DesktopCollector({
    piecesBaseUrl: "http://mock-pieces:39300",
    fetchFn: mockFetch,
  });

  const event: DesktopEvent = {
    id: "test-event-wpe",
    type: "desktop_telemetry",
    timestamp: "2026-10-20T04:00:00.000Z",
    readable: "[Windows · IDE] Active in main.rs",
    activeWindow: {
      title: "main.rs - rust-project - Visual Studio Code",
      process: "Code",
      pid: 9999,
    },
  };

  const ok = await collector.ingestDesktopEvent(event);
  assert.equal(ok, true);
  assert.equal(sourceWindowCreated, true);
  assert.equal(scoreIncremented, true);
  assert.equal(createdPayload.schema.migration, 24);
  assert.equal(createdPayload.schema.semantic, "MAJOR_0_MINOR_0_PATCH_1");
  assert.equal(createdPayload.name, "main.rs - rust-project - Visual Studio Code");
  assert.equal(incrementPayload.schema.migration, 24);
  assert.equal(incrementPayload.schema.semantic, "MAJOR_0_MINOR_0_PATCH_1");
});

test("DesktopCollector - independent error boundaries isolate thrown workstream and asset requests", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-test-boundaries-"));
  const usageLogPath = join(tempDir, "pieces-usage-log.jsonl");

  let assetCreated = false;
  const mockFetchWsFails: typeof fetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.endsWith("/connect")) {
      return new Response(JSON.stringify({ application: { id: "app-1" } }), { status: 200 });
    }
    if (urlStr.includes("/workstream_events/create")) {
      throw new Error("Workstream endpoint crashed with network timeout");
    }
    if (urlStr.includes("/assets/create")) {
      assetCreated = true;
      return new Response(JSON.stringify({ id: "ast-456" }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const collector1 = new DesktopCollector({
    piecesBaseUrl: "http://mock-pieces:39300",
    usageLogPath,
    fetchFn: mockFetchWsFails,
  });

  const event1: DesktopEvent = {
    id: "evt-iso-1",
    type: "desktop_telemetry",
    timestamp: new Date().toISOString(),
    readable: "[Windows · IDE] Isolated workstream failure test",
  };

  const ok1 = await collector1.ingestDesktopEvent(event1);
  assert.equal(ok1, true, "Should succeed via asset when workstream throws");
  assert.equal(assetCreated, true, "Asset creation must still run");

  await rm(tempDir, { recursive: true, force: true });
});

test("DesktopCollector - survives PiecesOS offline gracefully", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-test-collector-err-"));
  const usageLogPath = join(tempDir, "pieces-usage-log.jsonl");

  const failingFetch: typeof fetch = async () => {
    throw new Error("Connection refused ECONNREFUSED 127.0.0.1:39300");
  };

  const collector = new DesktopCollector({
    piecesBaseUrl: "http://127.0.0.1:39300",
    usageLogPath,
    fetchFn: failingFetch,
  });

  const event: DesktopEvent = {
    id: "test-event-offline",
    type: "desktop_telemetry",
    timestamp: new Date().toISOString(),
    readable: "[Windows · Terminal] Ran git status",
  };

  const ok = await collector.ingestDesktopEvent(event);
  assert.equal(ok, false);

  const fileContent = await readFile(usageLogPath, "utf-8");
  assert.ok(fileContent.includes("test-event-offline"));

  await rm(tempDir, { recursive: true, force: true });
});

class StubCollector extends DesktopCollector {
  public ingested: string[] = [];
  constructor(
    options: ConstructorParameters<typeof DesktopCollector>[0],
    private commits: Array<{ project: string; message: string; date: string }>,
    private commands: string[] = []
  ) {
    super(options);
  }
  public async getRecentGitActivity() {
    return this.commits;
  }
  public async getRecentShellCommands() {
    return this.commands;
  }
  public async ingestDesktopEvent(event: { id: string }) {
    this.ingested.push(event.id);
    return true;
  }
}

function backfillFixture(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "pfa-backfill-"));
  const now = Date.now();
  const commits = Array.from({ length: count }, (_, i) => ({
    project: "proj",
    message: `commit ${i}`,
    date: new Date(now - i * 60_000).toISOString(),
  }));
  return { statePath: join(dir, "backfill.json"), commits };
}

test("backfill - events already sent in an earlier run are not sent again", async () => {
  const { statePath, commits } = backfillFixture(3);
  const opts = { backfillStatePath: statePath, backfillDelayMs: 0, projectRoots: [], usageLogPath: "" };
  const first = new StubCollector(opts, commits, ["npm test"]);
  assert.equal(await first.backfillRecentDesktopContext(), 4);
  const second = new StubCollector(opts, commits, ["npm test"]);
  assert.equal(await second.backfillRecentDesktopContext(), 0);
  assert.deepEqual(second.ingested, []);
});

test("backfill - caps events per run and sends the remainder next run", async () => {
  const { statePath, commits } = backfillFixture(5);
  const opts = { backfillStatePath: statePath, backfillMaxEvents: 2, backfillDelayMs: 0, projectRoots: [], usageLogPath: "" };
  const counts: number[] = [];
  for (let run = 0; run < 4; run++) {
    counts.push(await new StubCollector(opts, commits).backfillRecentDesktopContext());
  }
  assert.deepEqual(counts, [2, 2, 1, 0]);
});

test("backfill - unreadable state file is treated as empty", async () => {
  const { statePath, commits } = backfillFixture(2);
  writeFileSync(statePath, "{not json");
  const c = new StubCollector({ backfillStatePath: statePath, backfillDelayMs: 0, projectRoots: [], usageLogPath: "" }, commits);
  assert.equal(await c.backfillRecentDesktopContext(), 2);
});
