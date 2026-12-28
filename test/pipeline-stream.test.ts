import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { startGatewayServer } from "../src/server.js";

const STANDUP = {
  pipeline: "STANDUP",
  pipelineIdentifier: "fae330bc-6b1f-4b64-bafb-44d286e67d2f",
  options: { ranges: [], name: "Standup Update (Oct 21)", parentHierarchicalType: "SPECIFIC_HIERARCHICAL_SUMMARY" },
};

async function fakePieces(): Promise<{ server: Server; port: number; created: any[]; linked: string[] }> {
  const created: any[] = [];
  const linked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (obj: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      const url = req.url ?? "";
      if (url.startsWith("/workstream_events/identifiers")) {
        return json({ iterable: [{ id: "e1" }] });
      }
      if (url.startsWith("/workstream_events/batch/fetch")) {
        return json({
          workstreamEvents: {
            iterable: [{ id: "e1", readable: "[Windows · Shell] Executed command: `npm test`", created: { value: new Date().toISOString() } }],
          },
        });
      }
      if (url.startsWith("/models")) return json({ iterable: [{ id: "m1", type: "ACCURACY", usage: "CODE_CONVERSATION", name: "M" }] });
      if (url.includes("/pipelines/associate/")) {
        linked.push(url);
        res.writeHead(204);
        return res.end();
      }
      if (url.startsWith("/workstream_summary/sum-42")) return json({ id: "sum-42", name: "Standup Update (Oct 21)" });
      if (url.startsWith("/workstream_summaries/create")) {
        created.push(JSON.parse(body));
        return json({ id: "sum-42" });
      }
      return json({}, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { server, port: (server.address() as any).port, created, linked };
}

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  const header = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, mask, masked]);
}

function readServerFrames(buffer: Buffer): { texts: string[]; rest: Buffer } {
  const texts: string[] = [];
  let buf = buffer;
  while (buf.length >= 2) {
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); offset = 4; }
    if (buf.length < offset + len) break;
    if ((buf[0] & 0x0f) === 1) texts.push(buf.subarray(offset, offset + len).toString("utf8"));
    buf = buf.subarray(offset + len);
  }
  return { texts, rest: buf };
}

const TOKEN = { Authorization: "Bearer test-token" };

async function wsSession(port: number, headers: Record<string, string>, send?: unknown, want = 2, path = "/pipeline/stream"): Promise<{ status: string; frames: any[] }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let raw = Buffer.alloc(0);
    let upgraded = false;
    let status = "";
    const frames: any[] = [];
    const timer = setTimeout(() => { socket.destroy(); resolve({ status, frames }); }, 4000);
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${headers.Host ?? `127.0.0.1:${port}`}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).filter(([k]) => k !== "Host").map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const end = raw.indexOf("\r\n\r\n");
        if (end === -1) return;
        status = raw.subarray(0, raw.indexOf("\r\n")).toString();
        raw = Buffer.from(raw.subarray(end + 4));
        if (!status.includes("101")) { clearTimeout(timer); socket.destroy(); return resolve({ status, frames }); }
        upgraded = true;
        if (send !== undefined) socket.write(maskedTextFrame(JSON.stringify(send)));
      }
      const parsed = readServerFrames(raw);
      raw = Buffer.from(parsed.rest);
      for (const t of parsed.texts) frames.push(JSON.parse(t));
      if (frames.length >= want) { clearTimeout(timer); socket.destroy(); resolve({ status, frames }); }
    });
    socket.on("close", () => { clearTimeout(timer); resolve({ status, frames }); });
    socket.on("error", reject);
  });
}

async function withGateway(chat: (u: string, s: string) => Promise<{ content: string }>, fn: (ctx: { port: number; created: any[]; linked: string[] }) => Promise<void>) {
  const pieces = await fakePieces();
  const prev = process.env.PIECES_BASE_URL;
  process.env.PIECES_BASE_URL = `http://127.0.0.1:${pieces.port}`;
  const reasoningClient = { chat, getStatus: () => ({ provider: "test", billing: "none", ready: true }) } as any;
  const { server, port } = await startGatewayServer({ port: 0, gatewayToken: "test-token", reasoningClient, portGuardian: null, desktopCollector: { start() {}, stop() {}, getStatus: () => ({}) } as any });
  try {
    await fn({ port, created: pieces.created, linked: pieces.linked });
  } finally {
    server.close();
    pieces.server.close();
    if (prev === undefined) delete process.env.PIECES_BASE_URL;
    else process.env.PIECES_BASE_URL = prev;
  }
}

test("/pipeline/stream - a STANDUP request is answered locally and saved to PiecesOS", async () => {
  await withGateway(async () => ({ content: "## TL;DR\nWorked on auth.\n\n## Today\n- auth" }), async ({ port, created, linked }) => {
    const { status, frames } = await wsSession(port, TOKEN, STANDUP, 2);
    assert.match(status, /101/);
    assert.equal(frames[0].status, "INITIALIZED");
    assert.equal(frames[1].status, "COMPLETED");
    assert.equal(frames[1].request, frames[0].request);
    assert.equal(created.length, 1);
    assert.equal(created[0].name, "Standup Update (Oct 21)");
    assert.equal(created[0].annotations[0].type, "SUMMARY");
    assert.deepEqual(created[0].events.iterable.map((e: any) => e.id), ["e1"]);
    assert.equal(linked.length, 1);
    assert.ok(linked[0].endsWith("/workstream_summary/sum-42/pipelines/associate/fae330bc-6b1f-4b64-bafb-44d286e67d2f"));
    assert.equal(frames[1].summary.id, "sum-42");
    assert.equal(frames[1].summary.reference.name, "Standup Update (Oct 21)");
  });
});

test("/pipeline/stream - a failing model yields a FAILED frame and saves nothing", async () => {
  await withGateway(async () => { throw new Error("provider down"); }, async ({ port, created }) => {
    const { frames } = await wsSession(port, TOKEN, STANDUP, 2);
    assert.equal(frames[0].status, "INITIALIZED");
    assert.equal(frames[1].status, "FAILED");
    assert.match(frames[1].errorMessage, /provider down/);
    assert.equal(created.length, 0);
  });
});

test("/pipeline/stream - browser origins and rebinding hosts are refused", async () => {
  await withGateway(async () => ({ content: "x" }), async ({ port, created }) => {
    const web = await wsSession(port, { ...TOKEN, Origin: "https://evil.example" }, STANDUP, 1);
    assert.match(web.status, /403/);
    const rebinding = await wsSession(port, { ...TOKEN, Host: "evil.example" }, STANDUP, 1);
    assert.doesNotMatch(rebinding.status, /101/);
    assert.equal(created.length, 0);
  });
});

test("/pipeline/stream - junk messages are ignored without crashing", async () => {
  await withGateway(async () => ({ content: "x" }), async ({ port }) => {
    const { status, frames } = await wsSession(port, TOKEN, { nothing: true }, 1);
    assert.match(status, /101/);
    assert.deepEqual(frames, []);
  });
});

test("WebSocket routes - each one needs a local host, a trusted origin and the gateway token", async () => {
  let modelCalls = 0;
  await withGateway(async () => { modelCalls++; return { content: "x" }; }, async ({ port, created }) => {
    const paths = ["/pipeline/stream", "/qgpt/stream", "/user/stream", "/workstream_pattern_engine/processors/status/stream", "/other"];
    const status = async (path: string, headers: Record<string, string>) =>
      (await wsSession(port, headers, { ...STANDUP, query: "hello" }, 1, path)).status;
    await Promise.all(paths.map(async (path) => {
      assert.match(await status(path, {}), / 401 /, path);
      assert.match(await status(path, { Authorization: "Bearer wrong" }), / 401 /, path);
      assert.match(await status(path, { ...TOKEN, Origin: "https://evil.example" }), / 403 /, path);
      assert.match(await status(path, { ...TOKEN, Host: "evil.example" }), / 403 /, path);
    }));
    assert.equal(modelCalls, 0);
    assert.equal(created.length, 0);
    assert.match((await wsSession(port, { "x-gateway-token": "test-token" }, undefined, 1, "/qgpt/stream")).status, / 101 /);
  });
});
