/**
 * First-run setup wizard: `npm run setup`
 *
 * Shows sign-in status for each subscription CLI (and launches the vendor's own login),
 * stores the OpenRouter key, and asks the remaining settings in one flow. Writes only the
 * keys it was given a value for; every other line in .env is left untouched.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_EMBED_MODEL, DEFAULT_OLLAMA_URL } from "../src/embeddings.js";
import { PiecesClient } from "../src/pieces.js";
import { defaultCredentialCheck, type SubscriptionProvider } from "../src/subscription.js";

export interface ProviderGuide {
  id: "claude" | "codex" | "antigravity" | "openrouter";
  label: string;
  loginCommand: string | null;
  url: string;
  signedIn: boolean | null;
  note: string;
}

export interface AskOptions {
  secret?: boolean;
  defaultValue?: string;
}

/** Thrown when input ends (EOF / Ctrl-D) before setup finished; nothing is written. */
export class SetupCancelled extends Error {
  constructor() {
    super("Setup cancelled: input ended before all questions were answered. No changes were written.");
    this.name = "SetupCancelled";
  }
}

export interface SetupDeps {
  /** Resolves the user's answer, or null when input has ended. */
  ask: (id: string, question: string, options?: AskOptions) => Promise<string | null>;
  envPath: string;
  examplePath: string;
  spawnLogin: (command: string) => Promise<number>;
  log: (line: string) => void;
  fetchFn: typeof fetch;
  credentialCheck: (p: SubscriptionProvider) => boolean;
  portFree: (port: number) => Promise<boolean>;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  randomToken: () => string;
}

const DEFAULT_PIECES_URL = "http://127.0.0.1:39300";
const PIECES_CANDIDATES = [DEFAULT_PIECES_URL, "http://127.0.0.1:1000"];
const DEFAULT_GATEWAY_PORT = 39400;
const PROVIDER_CHOICES = ["auto", "openrouter", "claude", "codex", "antigravity"];

export function providerGuides(deps: { credentialCheck?: (p: SubscriptionProvider) => boolean } = {}): ProviderGuide[] {
  const check = deps.credentialCheck ?? defaultCredentialCheck;
  return [
    {
      id: "claude",
      label: "Claude (Pro / Max)",
      loginCommand: "claude auth login",
      url: "https://claude.ai",
      signedIn: check("claude"),
      note: "Used through the official `claude` CLI.",
    },
    {
      id: "codex",
      label: "ChatGPT (Plus / Pro) via Codex",
      loginCommand: "codex login",
      url: "https://chatgpt.com",
      signedIn: check("codex"),
      note: "Used through the official `codex` CLI.",
    },
    {
      id: "antigravity",
      label: "Google AI Pro via Antigravity",
      loginCommand: "agy",
      url: "https://antigravity.google",
      signedIn: check("antigravity"),
      note: "Run `agy`, sign in with Google when prompted, then exit it. Used through the official `agy` CLI.",
    },
    {
      id: "openrouter",
      label: "OpenRouter API key (pay per token)",
      loginCommand: null,
      url: "https://openrouter.ai/keys",
      signedIn: null,
      note: "Also the route for Perplexity and Grok models: pick their model slug at https://openrouter.ai/models and set OPENROUTER_MODEL. They bill per token, not through a subscription.",
    },
  ];
}

export function normalizeKey(raw: string): string {
  let v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function upsertEnv(content: string, updates: Record<string, string>): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const remaining = new Map(Object.entries(updates));
  const out = lines.map((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && remaining.has(m[1])) {
      const value = remaining.get(m[1])!;
      remaining.delete(m[1]);
      return `${m[1]}=${value}`;
    }
    return line;
  });
  for (const [k, v] of remaining) out.push(`${k}=${v}`);
  return out.join(eol) + eol;
}

function readEnvValue(content: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*${key}\\s*=(.*)$`, "m").exec(content);
  let v = m?.[1].replace(/\r$/, "").trim() ?? "";
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return v ? v : undefined;
}

function isValidPort(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}

export type OllamaStatus = { state: "down" } | { state: "up"; models: string[] };

/** Asks Ollama for its installed models, with a generous timeout and one retry for a busy server. */
export async function probeOllama(fetchFn: typeof fetch, baseUrl: string): Promise<OllamaStatus> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const body = (await res.json()) as { models?: Array<{ name?: string }> };
        return { state: "up", models: (body.models ?? []).map((m) => m.name ?? "") };
      }
    } catch {
      // Retry once, then report down.
    }
  }
  return { state: "down" };
}

const yes = (answer: string, defaultYes: boolean) => {
  const a = answer.trim().toLowerCase();
  return a === "" ? defaultYes : a.startsWith("y");
};

export async function runSetup(deps: SetupDeps): Promise<void> {
  const { log } = deps;
  const ask = async (id: string, question: string, options?: AskOptions): Promise<string> => {
    const answer = await deps.ask(id, question, options);
    if (answer === null) throw new SetupCancelled();
    return answer;
  };
  let content = existsSync(deps.envPath)
    ? readFileSync(deps.envPath, "utf-8")
    : existsSync(deps.examplePath)
      ? readFileSync(deps.examplePath, "utf-8")
      : "";
  const updates: Record<string, string> = {};
  const existing = (key: string) => readEnvValue(content, key) ?? deps.env[key];

  log("\n== Reasoning providers ==");
  const guides = providerGuides({ credentialCheck: deps.credentialCheck });
  for (const g of guides) {
    const status = g.signedIn === null ? "" : g.signedIn ? " [signed in]" : " [not signed in]";
    log(`- ${g.label}${status}\n    ${g.url}\n    ${g.note}`);
  }

  for (const g of guides) {
    if (g.loginCommand && g.signedIn === false) {
      const answer = await ask(`login:${g.id}`, `Sign in to ${g.label} now by running \`${g.loginCommand}\`? [Y/n]`);
      if (yes(answer, true)) await deps.spawnLogin(g.loginCommand);
    }
  }

  const anySignedIn = providerGuides({ credentialCheck: deps.credentialCheck }).some((g) => g.signedIn === true);
  const configuredProvider = (existing("REASONING_PROVIDER") ?? "").toLowerCase();
  const defaultProvider = PROVIDER_CHOICES.includes(configuredProvider) ? configuredProvider : anySignedIn ? "auto" : "openrouter";
  const providerAnswer = (
    await ask("provider", `Which provider should answer? (${PROVIDER_CHOICES.join("/")}) [${defaultProvider}]`, { defaultValue: defaultProvider })
  )
    .trim()
    .toLowerCase();
  const provider = PROVIDER_CHOICES.includes(providerAnswer) ? providerAnswer : defaultProvider;
  updates.REASONING_PROVIDER = provider;

  const key = normalizeKey(await ask("key", "OpenRouter API key (input hidden; Enter to keep current / skip):", { secret: true }));
  if (key) updates.OPENROUTER_API_KEY = key;

  if (provider === "openrouter" || provider === "auto") {
    const model = (await ask("model", "OpenRouter model slug (Enter to keep default):")).trim();
    if (model) updates.OPENROUTER_MODEL = model;
  }

  let foundPieces: string | null = null;
  const configuredPieces = existing("PIECES_BASE_URL");
  for (const candidate of configuredPieces ? [configuredPieces] : PIECES_CANDIDATES) {
    const client = new PiecesClient({ baseUrl: candidate, fetchFn: deps.fetchFn, timeoutMs: 1500 });
    if ((await client.checkHealth(1500)).ok) {
      foundPieces = candidate;
      break;
    }
  }
  if (!foundPieces) {
    log("PiecesOS did not answer on the usual ports. Start it, or enter where it listens.");
    const answer = (await ask("piecesUrl", `PiecesOS URL (Enter to keep ${configuredPieces ?? DEFAULT_PIECES_URL}):`)).trim();
    if (answer) {
      let valid = false;
      try {
        const protocol = new URL(answer).protocol;
        valid = protocol === "http:" || protocol === "https:";
      } catch {
        valid = false;
      }
      if (valid) updates.PIECES_BASE_URL = answer;
      else log(`Ignoring "${answer}": enter a full http:// or https:// URL.`);
    }
  } else if (!configuredPieces && foundPieces !== DEFAULT_PIECES_URL) {
    const answer = (await ask("piecesUrl", `PiecesOS answered at ${foundPieces}. Use it? [${foundPieces}]`, { defaultValue: foundPieces })).trim();
    updates.PIECES_BASE_URL = answer || foundPieces;
  }

  if (!existing("MEMORY_GATEWAY_TOKEN")) {
    const renamed = existing("GATEWAY_TOKEN") || existing("PIECES_GATEWAY_TOKEN");
    updates.MEMORY_GATEWAY_TOKEN = renamed || deps.randomToken();
    log(
      renamed
        ? "GATEWAY_TOKEN is now MEMORY_GATEWAY_TOKEN. Your token was copied to the new name in .env."
        : "A gateway token was saved to .env as MEMORY_GATEWAY_TOKEN. Clients send it as 'Authorization: Bearer <token>'."
    );
  }

  const name = (await ask("name", "Your name as shown in Pieces Desktop (optional):")).trim();
  if (name) updates.PIECES_USER_NAME = name;
  const email = (await ask("email", "Your email as shown in Pieces Desktop (optional):")).trim();
  if (email) updates.PIECES_USER_EMAIL = email;

  const ollamaUrl = (existing("OLLAMA_URL") ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const embedModel = existing("EXOCORTEX_EMBED_MODEL") ?? DEFAULT_EMBED_MODEL;
  const ollama = await probeOllama(deps.fetchFn, ollamaUrl);
  if (ollama.state === "down") {
    log(`Ollama is not answering at ${ollamaUrl}. Semantic memory search needs it; without it, search falls back to keywords.`);
    const answer = await ask("embeddings", "Turn semantic search off for now (EXOCORTEX_EMBEDDINGS=0)? [Y/n]");
    if (yes(answer, true)) updates.EXOCORTEX_EMBEDDINGS = "0";
  } else if (!ollama.models.some((m) => m === embedModel || m.startsWith(`${embedModel}:`))) {
    log(`Ollama is running but the embedding model is missing. Run: ollama pull ${embedModel}`);
  }

  if (deps.platform === "win32") {
    const watcher = await ask("watcher", "Capture your active window, shell history and git repos into local memory? [y/N]");
    if (!yes(watcher, false) && existing("ENABLE_DESKTOP_WATCHER") === "true") {
      updates.ENABLE_DESKTOP_WATCHER = "false";
    }
    if (yes(watcher, false)) {
      updates.ENABLE_DESKTOP_WATCHER = "true";
      const roots = (await ask("roots", "Project folders to scan (separate with ';', Enter for ~/projects and ~/Desktop/projects):")).trim();
      if (roots) updates.PIECES_PROJECT_ROOTS = roots;
    }
    const guardian = await ask(
      "guardian",
      "Let the gateway rewrite the Pieces Desktop port file so Desktop talks to it? This edits another app's config. Desktop cannot send the gateway token, so this also needs MEMORY_GATEWAY_INSECURE_DEV=1 and no token. [y/N]"
    );
    if (yes(guardian, false)) updates.PIECES_PORT_GUARDIAN = "true";
    else if (existing("PIECES_PORT_GUARDIAN") === "true") updates.PIECES_PORT_GUARDIAN = "false";
  }

  const configuredPort = existing("PORT");
  const port = configuredPort && isValidPort(configuredPort) ? Number(configuredPort) : DEFAULT_GATEWAY_PORT;
  if (configuredPort && !isValidPort(configuredPort)) {
    log(`Existing PORT "${configuredPort}" is not a valid port; using ${port}.`);
    updates.PORT = String(port);
  }
  if (!(await deps.portFree(port))) {
    const answer = (await ask("port", `Port ${port} is in use. Gateway port to use instead:`)).trim();
    if (isValidPort(answer)) updates.PORT = answer;
    else if (answer) log(`Ignoring "${answer}": a port must be a whole number from 1 to 65535.`);
  }

  content = upsertEnv(content, updates);
  if (deps.platform !== "win32" && existsSync(deps.envPath)) {
    try {
      chmodSync(deps.envPath, 0o600);
    } catch {
      // Best effort: the file may be on a filesystem without POSIX modes.
    }
  }
  writeFileSync(deps.envPath, content, { mode: 0o600 });
  const keys = Object.keys(updates).map((k) => (k === "OPENROUTER_API_KEY" || k === "MEMORY_GATEWAY_TOKEN" ? `${k} (hidden)` : k));
  log(`\nSaved ${keys.join(", ")} to ${deps.envPath}`);
  log("Next: npm run doctor");
}

function spawnLoginCommand(command: string): Promise<number> {
  return new Promise((done) => {
    const child = spawn(command, { shell: true, stdio: "inherit" });
    child.on("close", (code) => done(code ?? 0));
    child.on("error", () => done(1));
  });
}

function checkPortFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once("error", () => done(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => done(true)));
  });
}

function createTerminalAsk(): { ask: SetupDeps["ask"]; close: () => void; pause: () => void; resume: () => void } {
  let muted = false;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const write = (rl as any)._writeToOutput?.bind(rl);
  (rl as any)._writeToOutput = (s: string) => {
    if (!muted) write?.(s);
  };
  // Lines are queued so piped input that arrives before a question is asked is not dropped.
  const lines: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let ended = false;
  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });
  rl.on("close", () => {
    ended = true;
    while (waiters.length) waiters.shift()!(null);
  });
  return {
    ask: (_id, question, options) =>
      new Promise((done) => {
        process.stdout.write(`${question} `);
        const secret = Boolean(options?.secret) && Boolean(process.stdin.isTTY);
        muted = secret;
        const finish = (line: string | null) => {
          muted = false;
          if (secret) process.stdout.write("\n");
          else if (!process.stdin.isTTY) process.stdout.write("\n");
          done(line);
        };
        if (lines.length) finish(lines.shift()!);
        else if (ended) finish(null);
        else waiters.push(finish);
      }),
    close: () => rl.close(),
    // Hand the terminal to a child process (e.g. a CLI login) and take it back afterwards.
    pause: () => {
      rl.pause();
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    },
    resume: () => {
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      rl.resume();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const terminal = createTerminalAsk();
  runSetup({
    ask: terminal.ask,
    envPath: resolve(root, ".env"),
    examplePath: resolve(root, ".env.example"),
    spawnLogin: async (command) => {
      terminal.pause();
      try {
        return await spawnLoginCommand(command);
      } finally {
        terminal.resume();
      }
    },
    log: (line) => console.log(line),
    fetchFn: fetch,
    credentialCheck: defaultCredentialCheck,
    portFree: checkPortFree,
    platform: process.platform,
    env: process.env,
    randomToken: () => randomBytes(24).toString("hex"),
  })
    .catch((err) => {
      console.error(err instanceof SetupCancelled ? err.message : `Setup failed: ${err instanceof Error ? err.message : err}`);
      process.exitCode = 1;
    })
    .finally(() => terminal.close());
}
