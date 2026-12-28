import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerGuides, upsertEnv, normalizeKey, probeOllama, runSetup, SetupCancelled, type SetupDeps } from "../scripts/setup.js";

function parse(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function fetchOn(okPorts: number[]): typeof fetch {
  return (async (input: any) => {
    const url = new URL(String(input));
    if (!okPorts.includes(Number(url.port))) throw new Error("ECONNREFUSED");
    if (url.pathname === "/.well-known/health") return new Response("ok:1", { status: 200 });
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "nomic-embed-text:latest" }] });
    return new Response("12.6.2", { status: 200 });
  }) as typeof fetch;
}

function setup(answers: Record<string, string>, overrides: Partial<SetupDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pfa-setup-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, "# example\nOPENROUTER_API_KEY=your_openrouter_api_key_here\n");
  const logs: string[] = [];
  const logins: string[] = [];
  const deps: SetupDeps = {
    ask: async (id) => answers[id] ?? "",
    envPath,
    examplePath,
    spawnLogin: async (cmd) => { logins.push(cmd); return 0; },
    log: (s) => logs.push(s),
    fetchFn: fetchOn([39300, 11434]),
    credentialCheck: () => false,
    portFree: async () => true,
    platform: "linux",
    env: {},
    randomToken: () => "a".repeat(48),
    ...overrides,
  };
  return { deps, envPath, logs, logins, read: () => readFileSync(envPath, "utf-8") };
}

test("upsertEnv - replaces existing key and preserves comments and other lines", () => {
  const out = upsertEnv("# note\nPORT=1\nOPENROUTER_API_KEY=old\nOTHER=x\n", { OPENROUTER_API_KEY: "new" });
  assert.equal(out, "# note\nPORT=1\nOPENROUTER_API_KEY=new\nOTHER=x\n");
});

test("upsertEnv - appends missing key with trailing newline", () => {
  assert.equal(upsertEnv("A=1", { B: "2" }), "A=1\nB=2\n");
  assert.equal(upsertEnv("", { B: "2" }), "B=2\n");
});

test("upsertEnv - keeps CRLF line endings", () => {
  assert.equal(upsertEnv("A=1\r\nB=2\r\n", { B: "3" }), "A=1\r\nB=3\r\n");
});

test("normalizeKey - strips whitespace and quotes", () => {
  assert.equal(normalizeKey('  "sk-or-v1-abc" '), "sk-or-v1-abc");
  assert.equal(normalizeKey("'sk-or-v1-abc'"), "sk-or-v1-abc");
  assert.equal(normalizeKey("sk-or-v1-abc"), "sk-or-v1-abc");
});

test("providerGuides - reports signedIn from credential check", () => {
  const guides = providerGuides({ credentialCheck: (p) => p === "claude" });
  const by = Object.fromEntries(guides.map((g) => [g.id, g]));
  assert.equal(by.claude.signedIn, true);
  assert.equal(by.codex.signedIn, false);
  assert.equal(by.antigravity.signedIn, false);
  assert.equal(by.openrouter.signedIn, null);
  assert.equal(by.claude.loginCommand, "claude auth login");
  assert.equal(by.codex.loginCommand, "codex login");
  assert.equal(by.openrouter.loginCommand, null);
});

test("runSetup - writes key and provider, never logs the key", async () => {
  const s = setup({ provider: "openrouter", key: "  sk-or-v1-secret ", token: "n" });
  await runSetup(s.deps);
  const env = parse(s.read());
  assert.equal(env.OPENROUTER_API_KEY, "sk-or-v1-secret");
  assert.equal(env.REASONING_PROVIDER, "openrouter");
  assert.ok(s.logs.every((l) => !l.includes("secret")));
});

test("runSetup - creates .env from .env.example when missing", async () => {
  const s = setup({ provider: "openrouter", token: "n" });
  assert.equal(existsSync(s.envPath), false);
  await runSetup(s.deps);
  assert.match(s.read(), /# example/);
});

test("runSetup - empty key answer leaves existing key unchanged", async () => {
  const s = setup({ provider: "openrouter", key: "", token: "n" });
  writeFileSync(s.envPath, "OPENROUTER_API_KEY=keepme\n");
  await runSetup(s.deps);
  assert.equal(parse(s.read()).OPENROUTER_API_KEY, "keepme");
});

test("runSetup - generates MEMORY_GATEWAY_TOKEN and keeps an existing one", async () => {
  const fresh = setup({ provider: "openrouter", token: "y" });
  await runSetup(fresh.deps);
  assert.match(parse(fresh.read()).MEMORY_GATEWAY_TOKEN, /^[0-9a-f]{48}$/);

  const existing = setup({ provider: "openrouter", token: "y" });
  writeFileSync(existing.envPath, "MEMORY_GATEWAY_TOKEN=mine\n");
  await runSetup(existing.deps);
  assert.equal(parse(existing.read()).MEMORY_GATEWAY_TOKEN, "mine");
});

test("runSetup - writes EXOCORTEX_EMBEDDINGS=0 when Ollama probe fails", async () => {
  const s = setup({ provider: "openrouter", token: "n" }, { fetchFn: fetchOn([39300]) });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).EXOCORTEX_EMBEDDINGS, "0");
});

test("runSetup - keeps embeddings on when the user declines turning them off", async () => {
  const s = setup({ provider: "openrouter", token: "n", embeddings: "n" }, { fetchFn: fetchOn([39300]) });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).EXOCORTEX_EMBEDDINGS, undefined);
});

test("runSetup - Ollama up without the embedding model logs the pull command and writes nothing", async () => {
  const fetchFn = (async (input: any) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "qwen3:4b" }] });
    return fetchOn([39300])(input);
  }) as typeof fetch;
  const s = setup({ provider: "openrouter", token: "n" }, { fetchFn });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).EXOCORTEX_EMBEDDINGS, undefined);
  assert.ok(s.logs.some((l) => l.includes("ollama pull nomic-embed-text")));
});

test("probeOllama - retries once after a transient failure", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    if (calls === 1) throw new Error("busy");
    return Response.json({ models: [{ name: "nomic-embed-text:latest" }] });
  }) as typeof fetch;
  const status = await probeOllama(fetchFn, "http://127.0.0.1:11434");
  assert.equal(status.state, "up");
  assert.equal(calls, 2);
});

test("runSetup - offers :1000 when only it answers", async () => {
  const s = setup({ provider: "openrouter", token: "n" }, { fetchFn: fetchOn([1000, 11434]) });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).PIECES_BASE_URL, "http://127.0.0.1:1000");
});

test("runSetup - unanswered optional questions write only the provider and the token", async () => {
  const s = setup({ token: "n" });
  await runSetup(s.deps);
  assert.deepEqual(Object.keys(parse(s.read())).filter((k) => k !== "OPENROUTER_API_KEY").sort(), ["MEMORY_GATEWAY_TOKEN", "REASONING_PROVIDER"]);
});

test("runSetup - launches login for signed-out CLIs only when accepted", async () => {
  const s = setup({ "login:claude": "y", "login:codex": "n", "login:antigravity": "", provider: "claude", token: "n" });
  await runSetup(s.deps);
  assert.deepEqual(s.logins, ["claude auth login", "agy"]);
});

test("runSetup - windows-only questions are skipped elsewhere and written on windows", async () => {
  const answers = { watcher: "y", roots: "C:\code", guardian: "y", provider: "openrouter", token: "n" };
  const linux = setup(answers);
  await runSetup(linux.deps);
  assert.equal(parse(linux.read()).ENABLE_DESKTOP_WATCHER, undefined);

  const win = setup(answers, { platform: "win32" });
  await runSetup(win.deps);
  const env = parse(win.read());
  assert.equal(env.ENABLE_DESKTOP_WATCHER, "true");
  assert.equal(env.PIECES_PROJECT_ROOTS, "C:\code");
  assert.equal(env.PIECES_PORT_GUARDIAN, "true");
});

test("runSetup - EOF cancels before anything is written", async () => {
  const s = setup({}, { ask: async () => null });
  await assert.rejects(() => runSetup(s.deps), SetupCancelled);
  assert.equal(existsSync(s.envPath), false);
  assert.deepEqual(s.logins, []);
});

test("runSetup - does not print the generated gateway token", async () => {
  const s = setup({ provider: "openrouter", token: "y" });
  await runSetup(s.deps);
  assert.ok(s.logs.every((l) => !l.includes("a".repeat(48))));
});

test("runSetup - copies an old GATEWAY_TOKEN to the new name without printing it", async () => {
  const s = setup({ provider: "openrouter" });
  writeFileSync(s.envPath, "GATEWAY_TOKEN=old-value\n");
  await runSetup(s.deps);
  assert.equal(parse(s.read()).MEMORY_GATEWAY_TOKEN, "old-value");
  assert.ok(s.logs.every((l) => !l.includes("old-value")));
});

test("runSetup - quoted empty MEMORY_GATEWAY_TOKEN counts as unset", async () => {
  const s = setup({ provider: "openrouter", token: "y" });
  writeFileSync(s.envPath, 'MEMORY_GATEWAY_TOKEN=""\n');
  await runSetup(s.deps);
  assert.match(parse(s.read()).MEMORY_GATEWAY_TOKEN, /^[0-9a-f]{48}$/);
});

test("runSetup - rerun keeps the configured provider when Enter is pressed", async () => {
  const s = setup({ token: "n" }, { credentialCheck: (p) => p === "claude" });
  writeFileSync(s.envPath, "REASONING_PROVIDER=codex\n");
  await runSetup(s.deps);
  assert.equal(parse(s.read()).REASONING_PROVIDER, "codex");
});

test("runSetup - declining a previously enabled Windows feature turns it off", async () => {
  const s = setup({ watcher: "n", guardian: "n", provider: "openrouter", token: "n" }, { platform: "win32" });
  writeFileSync(s.envPath, "ENABLE_DESKTOP_WATCHER=true\nPIECES_PORT_GUARDIAN=true\n");
  await runSetup(s.deps);
  const env = parse(s.read());
  assert.equal(env.ENABLE_DESKTOP_WATCHER, "false");
  assert.equal(env.PIECES_PORT_GUARDIAN, "false");
});

test("runSetup - rejects out-of-range gateway ports", async () => {
  const s = setup({ port: "99999", provider: "openrouter", token: "n" }, { portFree: async () => false });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).PORT, undefined);
});

test("runSetup - asks for a PiecesOS URL when none answers", async () => {
  const s = setup({ piecesUrl: "http://127.0.0.1:4242", provider: "openrouter", token: "n" }, { fetchFn: fetchOn([]) });
  await runSetup(s.deps);
  assert.equal(parse(s.read()).PIECES_BASE_URL, "http://127.0.0.1:4242");
});

test("runSetup - .env is owner-only on POSIX", { skip: process.platform === "win32" }, async () => {
  const s = setup({ provider: "openrouter", key: "sk-or-v1-x", token: "n" });
  await runSetup(s.deps);
  assert.equal(statSync(s.envPath).mode & 0o777, 0o600);
});

test("runSetup - repairs an invalid existing PORT even when the default port is free", async () => {
  const s = setup({ provider: "openrouter", token: "n" });
  writeFileSync(s.envPath, "PORT=39400junk" + String.fromCharCode(10));
  await runSetup(s.deps);
  assert.equal(parse(s.read()).PORT, "39400");
});

test("runSetup - rejects non-http PiecesOS URLs", async () => {
  for (const bad of ["localhost:4242", "file:///etc/passwd", "mailto:a@b.c"]) {
    const s = setup({ piecesUrl: bad, provider: "openrouter", token: "n" }, { fetchFn: fetchOn([]) });
    await runSetup(s.deps);
    assert.equal(parse(s.read()).PIECES_BASE_URL, undefined, bad);
  }
});

test("runSetup - an existing world-readable .env is tightened before secrets are written", { skip: process.platform === "win32" }, async () => {
  const s = setup({ provider: "openrouter", key: "sk-or-v1-x", token: "n" });
  writeFileSync(s.envPath, "A=1" + String.fromCharCode(10), { mode: 0o644 });
  await runSetup(s.deps);
  assert.equal(statSync(s.envPath).mode & 0o777, 0o600);
});
