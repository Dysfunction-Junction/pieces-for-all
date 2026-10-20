import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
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
  let receivedPayload: any = null;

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
      receivedPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "evt-123" }), { status: 200 });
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
  assert.equal(receivedPayload.application.id, "test-app-id");
  assert.equal(receivedPayload.trigger.checkIn, true);
  assert.equal(receivedPayload.readable, event.readable);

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

  // Must not throw, even when PiecesOS network fails
  const ok = await collector.ingestDesktopEvent(event);
  assert.equal(ok, false);

  // Still wrote to offline file
  const fileContent = await readFile(usageLogPath, "utf-8");
  assert.ok(fileContent.includes("test-event-offline"));

  await rm(tempDir, { recursive: true, force: true });
});
