import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DesktopCollector } from "../src/desktop-collector.js";
import { getDefaultLtmFile } from "../src/local-ltm.js";
import { startGatewayServer } from "../src/server.js";
import { renderHtmlApp } from "../src/web-ui.js";

const quiet = { port: 0, portGuardian: null, desktopCollector: { start() {}, stop() {}, getStatus: () => ({}) } as any };

async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const key of Object.keys(vars)) delete process.env[key];
  }
}

test("gateway token - the server does not start without one", async () => {
  await assert.rejects(startGatewayServer(quiet), /MEMORY_GATEWAY_TOKEN is required/);
  await assert.rejects(startGatewayServer({ ...quiet, gatewayToken: " " }), /MEMORY_GATEWAY_TOKEN is required/);
  await withEnv({ GATEWAY_TOKEN: "old" }, () =>
    assert.rejects(startGatewayServer(quiet), /GATEWAY_TOKEN is now MEMORY_GATEWAY_TOKEN/)
  );
});

test("gateway token - only the exact token opens the API, and only the web page is public", async () => {
  await withEnv({ MEMORY_GATEWAY_TOKEN: "right-token" }, async () => {
    const { server, port } = await startGatewayServer(quiet);
    const get = async (path: string, headers: Record<string, string> = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      await res.arrayBuffer();
      return res.status;
    };
    try {
      assert.equal(await get("/health"), 401);
      assert.equal(await get("/health", { Authorization: "Bearer wrong-token" }), 401);
      assert.equal(await get("/health", { Authorization: "Bearer right-token" }), 200);
      assert.equal(await get("/health", { "x-gateway-token": "right-token" }), 200);
      assert.equal(await get("/ui"), 200);
      assert.equal(await get("/", { Accept: "text/html" }), 200);
      assert.equal(await get("/", { Accept: "application/json" }), 401);
      assert.equal(await get("/ui/x", { Accept: "text/html" }), 401);
      assert.equal(await get("/api/events", { Accept: "text/html" }), 401);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test("isolation - tests use a throwaway home, and the backfill state stays beside the memory file", () => {
  assert.match(basename(homedir()), /^pieces-for-all-test-/);
  const collector = new DesktopCollector({ usageLogPath: "" });
  assert.equal((collector as any).backfillStatePath, join(dirname(getDefaultLtmFile()), "desktop-backfill.json"));
});

test("web page - asks for the token once, keeps it for the tab, and stops asking after a refusal", async () => {
  const script = renderHtmlApp().match(/<script>([\s\S]*?)<\/script>/)![1];
  new Function(script); // the page is built from strings, so check that it still parses
  const source = script.slice(0, script.indexOf("return send(token);")) + "return send(token);\n}\nreturn apiFetch;";
  const page = (answer: string | null) => {
    const stored = new Map<string, string>();
    const seen = { prompts: 0 };
    const fakeFetch = async (_url: string, options: any) => ({ status: options.headers["x-gateway-token"] === "right" ? 200 : 401 });
    const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) };
    const window = { prompt: () => { seen.prompts++; return answer; } };
    const apiFetch = new Function("fetch", "sessionStorage", "window", source)(fakeFetch, storage, window);
    return { apiFetch, seen };
  };
  const good = page("right");
  const results = await Promise.all([good.apiFetch("/health"), good.apiFetch("/api/providers", { method: "POST" })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(good.seen.prompts, 1);
  const refused = page(null);
  assert.equal((await refused.apiFetch("/health")).status, 401);
  assert.equal((await refused.apiFetch("/health")).status, 401);
  assert.equal(refused.seen.prompts, 1);
});
