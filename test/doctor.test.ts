import { test } from "node:test";
import assert from "node:assert/strict";
import { runDoctor } from "../scripts/doctor.js";

function fetchOn(okPorts: number[]): typeof fetch {
  return (async (input: any) => {
    const url = String(input);
    const port = Number(new URL(url).port);
    if (!okPorts.includes(port)) throw new Error("ECONNREFUSED");
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "nomic-embed-text:latest" }] });
    if (url.endsWith("/.well-known/health")) return new Response("ok:123", { status: 200 });
    return new Response("12.6.2", { status: 200 });
  }) as typeof fetch;
}

const base = { envFileExists: true, portFree: async () => true, credentialCheck: () => false };

function find(checks: Awaited<ReturnType<typeof runDoctor>>, name: string) {
  const c = checks.find((x) => x.name === name);
  assert.ok(c, `missing check ${name}`);
  return c!;
}

test("runDoctor - Pieces down fails with PIECES_BASE_URL fix", async () => {
  const checks = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k" }, fetchFn: fetchOn([]) });
  const c = find(checks, "PiecesOS");
  assert.equal(c.ok, false);
  assert.match(c.fix ?? "", /PIECES_BASE_URL/);
});

test("runDoctor - Pieces on :1000 only is found", async () => {
  const checks = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k" }, fetchFn: fetchOn([1000, 11434]) });
  const c = find(checks, "PiecesOS");
  assert.equal(c.ok, true);
  assert.match(c.detail, /:1000/);
});

test("runDoctor - no key and no CLI sign-in fails provider check", async () => {
  const checks = await runDoctor({ ...base, env: {}, fetchFn: fetchOn([39300, 11434]) });
  assert.equal(find(checks, "Reasoning provider").ok, false);
});

test("runDoctor - signed-in CLI satisfies auto provider", async () => {
  const checks = await runDoctor({
    ...base,
    env: { REASONING_PROVIDER: "auto" },
    fetchFn: fetchOn([39300, 11434]),
    credentialCheck: (p) => p === "claude",
  });
  assert.equal(find(checks, "Reasoning provider").ok, true);
});

test("runDoctor - missing .env and busy port are reported", async () => {
  const checks = await runDoctor({
    ...base,
    env: { OPENROUTER_API_KEY: "k" },
    fetchFn: fetchOn([39300, 11434]),
    envFileExists: false,
    portFree: async () => false,
  });
  assert.equal(find(checks, ".env file").ok, false);
  assert.equal(find(checks, "Gateway port").ok, false);
});

test("runDoctor - happy path is all ok", async () => {
  const checks = await runDoctor({ ...base, env: { MEMORY_GATEWAY_TOKEN: "t", OPENROUTER_API_KEY: "k" }, fetchFn: fetchOn([39300, 11434]) });
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks.filter((c) => !c.ok)));
});

test("runDoctor - Ollama down fails unless embeddings are turned off", async () => {
  const down = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k" }, fetchFn: fetchOn([39300]) });
  const c = find(down, "Ollama embeddings");
  assert.equal(c.ok, false);
  assert.match(c.fix ?? "", /EXOCORTEX_EMBEDDINGS=0/);

  const off = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k", EXOCORTEX_EMBEDDINGS: "0" }, fetchFn: fetchOn([39300]) });
  assert.equal(find(off, "Ollama embeddings").ok, true);
});

test("runDoctor - unknown provider name fails", async () => {
  const checks = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k", REASONING_PROVIDER: "gpt-banana" }, fetchFn: fetchOn([39300, 11434]) });
  assert.equal(find(checks, "Reasoning provider").ok, false);
});

test("runDoctor - invalid PORT is reported, not thrown", async () => {
  const checks = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k", PORT: "99999" }, fetchFn: fetchOn([39300, 11434]) });
  assert.equal(find(checks, "Gateway port").ok, false);
});

test("runDoctor - a missing gateway token is reported, even when the old name is set", async () => {
  const checks = await runDoctor({ ...base, env: { OPENROUTER_API_KEY: "k", GATEWAY_TOKEN: "old" }, fetchFn: fetchOn([39300, 11434]) });
  assert.equal(find(checks, "Gateway token").ok, false);
});

test("runDoctor - the port guardian together with a token is reported", async () => {
  const env = { OPENROUTER_API_KEY: "k", MEMORY_GATEWAY_TOKEN: "t", PIECES_PORT_GUARDIAN: "true" };
  const checks = await runDoctor({ ...base, env, fetchFn: fetchOn([39300, 11434]) });
  assert.match(find(checks, "Gateway token").detail, /Desktop cannot send the token/);
});
