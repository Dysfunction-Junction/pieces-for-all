import { test } from "node:test";
import assert from "node:assert/strict";
import { startGatewayServer } from "../src/server.js";

function fakeCollector() {
  const calls = { start: 0 };
  return { calls, obj: { start: () => { calls.start++; }, stop: () => {} } as any };
}

function fakeGuardian() {
  const calls = { start: 0 };
  return { calls, obj: { setTargetPort: () => {}, start: () => { calls.start++; }, stop: () => {} } as any };
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function boot(collector: any, guardian: any) {
  const { server } = await startGatewayServer({ port: 0, gatewayToken: "test-token", desktopCollector: collector, portGuardian: guardian });
  server.close();
}

test("startGatewayServer - port guardian and desktop watcher are off by default", async () => {
  await withEnv({ ENABLE_DESKTOP_WATCHER: undefined, PIECES_PORT_GUARDIAN: undefined }, async () => {
    const c = fakeCollector();
    const g = fakeGuardian();
    await boot(c.obj, g.obj);
    assert.equal(c.calls.start, 0);
    assert.equal(g.calls.start, 0);
  });
});

test("startGatewayServer - features start when explicitly enabled", async () => {
  await withEnv({ ENABLE_DESKTOP_WATCHER: "true", PIECES_PORT_GUARDIAN: "true" }, async () => {
    const c = fakeCollector();
    const g = fakeGuardian();
    await boot(c.obj, g.obj);
    assert.equal(c.calls.start, process.platform === "win32" ? 1 : 0);
    assert.equal(g.calls.start, 1);
  });
});
