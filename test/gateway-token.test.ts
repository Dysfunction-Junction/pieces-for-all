import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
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

test("gateway token - is not passed on to PiecesOS", async () => {
  const received: Array<Record<string, unknown>> = [];
  const pieces = createServer((req, res) => { received.push(req.headers); res.end("{}"); });
  pieces.on("upgrade", (req, socket) => { received.push(req.headers); socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); });
  await new Promise<void>((done) => pieces.listen(0, "127.0.0.1", done));
  const PIECES_BASE_URL = `http://127.0.0.1:${(pieces.address() as any).port}`;
  await withEnv({ PIECES_BASE_URL }, async () => {
    const { server, port } = await startGatewayServer({ ...quiet, gatewayToken: "right-token" });
    try {
      received.length = 0;
      const headers = { Authorization: "Bearer right-token", "x-gateway-token": "right-token", "x-marker": "client" };
      await (await fetch(`http://127.0.0.1:${port}/some/pieces/route`, { headers })).arrayBuffer();
      await new Promise<void>((done) => {
        const upgrade = { ...headers, Connection: "Upgrade", Upgrade: "websocket" };
        const req = request({ host: "127.0.0.1", port, path: "/other", headers: upgrade });
        req.on("response", (res) => { res.resume(); done(); }).on("error", () => done()).end();
      });
      const forwarded = received.filter((h) => h["x-marker"] === "client");
      assert.equal(forwarded.length, 2);
      for (const h of forwarded) assert.doesNotMatch(JSON.stringify(h), /right-token/);
    } finally {
      server.closeAllConnections();
      server.close();
      pieces.closeAllConnections();
      pieces.close();
    }
  });
});
