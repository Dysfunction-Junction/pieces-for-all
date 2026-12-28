/**
 * First-run diagnostics: `npm run doctor`
 *
 * Checks Node version, .env, PiecesOS reachability, reasoning provider, and the gateway port.
 */

import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/env.js";
import { DEFAULT_EMBED_MODEL, DEFAULT_OLLAMA_URL } from "../src/embeddings.js";
import { PiecesClient } from "../src/pieces.js";
import { defaultCredentialCheck, type SubscriptionProvider } from "../src/subscription.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface DoctorDeps {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  envFileExists?: boolean;
  portFree?: (port: number) => Promise<boolean>;
  credentialCheck?: (p: SubscriptionProvider) => boolean;
}

const CLI_PROVIDERS: SubscriptionProvider[] = ["claude", "codex", "antigravity"];
const PIECES_CANDIDATES = ["http://127.0.0.1:39300", "http://127.0.0.1:1000"];

function defaultPortFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once("error", () => done(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => done(true)));
  });
}

function nodeCheck(): DoctorCheck {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const ok = major > 20 || (major === 20 && minor >= 6);
  return {
    name: "Node.js",
    ok,
    detail: `v${process.versions.node}`,
    fix: ok ? undefined : "Install Node.js 20.6 or newer from https://nodejs.org",
  };
}

async function piecesCheck(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<DoctorCheck> {
  const configured = env.PIECES_BASE_URL?.trim();
  const candidates = configured ? [configured] : PIECES_CANDIDATES;
  for (const baseUrl of candidates) {
    const result = await new PiecesClient({ baseUrl, fetchFn, timeoutMs: 1500 }).checkHealth(1500);
    if (result.ok) {
      const note = !configured && baseUrl !== PIECES_CANDIDATES[0] ? ` Set PIECES_BASE_URL=${baseUrl}.` : "";
      return { name: "PiecesOS", ok: true, detail: `${baseUrl} version ${result.version ?? "unknown"}.${note}`.trim() };
    }
  }
  return {
    name: "PiecesOS",
    ok: false,
    detail: `No response from ${candidates.join(" or ")}`,
    fix: "Start PiecesOS and wait about 30 seconds, or set PIECES_BASE_URL in .env to where it listens.",
  };
}

function providerCheck(env: NodeJS.ProcessEnv, credentialCheck: (p: SubscriptionProvider) => boolean): DoctorCheck {
  const choice = (env.REASONING_PROVIDER?.trim() || "openrouter").toLowerCase();
  const hasKey = Boolean(env.OPENROUTER_API_KEY?.trim());
  const signedIn = CLI_PROVIDERS.filter((p) => credentialCheck(p));
  const name = "Reasoning provider";
  const fix = "Run `npm run setup` to sign in or add an OpenRouter key.";

  if (choice !== "openrouter" && choice !== "auto" && !(CLI_PROVIDERS as string[]).includes(choice)) {
    return {
      name,
      ok: false,
      detail: `Unknown REASONING_PROVIDER "${choice}"`,
      fix: "Use one of: openrouter, claude, codex, antigravity, auto.",
    };
  }
  if ((CLI_PROVIDERS as string[]).includes(choice)) {
    const ok = credentialCheck(choice as SubscriptionProvider);
    return { name, ok, detail: ok ? `${choice} CLI signed in` : `${choice} CLI is not signed in`, fix: ok ? undefined : fix };
  }
  if (choice === "auto") {
    const ok = signedIn.length > 0 || hasKey;
    const sources = [...signedIn, ...(hasKey ? ["openrouter"] : [])].join(", ");
    return { name, ok, detail: ok ? `auto: ${sources}` : "auto: nothing signed in and no OpenRouter key", fix: ok ? undefined : fix };
  }
  return {
    name,
    ok: hasKey,
    detail: hasKey ? "OpenRouter key set" : "OPENROUTER_API_KEY is not set",
    fix: hasKey ? undefined : fix,
  };
}

async function ollamaCheck(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<DoctorCheck> {
  const name = "Ollama embeddings";
  if (env.EXOCORTEX_EMBEDDINGS === "0") return { name, ok: true, detail: "turned off (EXOCORTEX_EMBEDDINGS=0)" };
  const baseUrl = (env.OLLAMA_URL?.trim() || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const model = env.EXOCORTEX_EMBED_MODEL?.trim() || DEFAULT_EMBED_MODEL;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const body = (await res.json()) as { models?: Array<{ name?: string }> };
      const has = (body.models ?? []).some((m) => m.name === model || m.name?.startsWith(`${model}:`));
      return has
        ? { name, ok: true, detail: `${baseUrl} has ${model}` }
        : { name, ok: false, detail: `${baseUrl} is running but ${model} is not installed`, fix: `Run: ollama pull ${model}` };
    } catch {
      // Retry once for a busy server.
    }
  }
  return {
    name,
    ok: false,
    detail: `No answer from ${baseUrl}`,
    fix: "Start Ollama, or set EXOCORTEX_EMBEDDINGS=0 in .env to use keyword search only.",
  };
}

function tokenCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const hasToken = !!env.MEMORY_GATEWAY_TOKEN?.trim();
  const ok = hasToken || env.MEMORY_GATEWAY_INSECURE_DEV === "1";
  if (hasToken && env.PIECES_PORT_GUARDIAN === "true") {
    return {
      name: "Gateway token",
      ok: false,
      detail: "PIECES_PORT_GUARDIAN points Pieces Desktop at this gateway, but Desktop cannot send the token",
      fix: "Set PIECES_PORT_GUARDIAN=false in .env.",
    };
  }
  return {
    name: "Gateway token",
    ok,
    detail: ok ? "set" : "MEMORY_GATEWAY_TOKEN is missing, so the gateway does not start",
    fix: ok ? undefined : "Run `npm run setup`. It creates the token, or moves an old GATEWAY_TOKEN to the new name.",
  };
}

export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorCheck[]> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? fetch;
  const envFileExists = deps.envFileExists ?? existsSync(resolve(process.cwd(), ".env"));
  const portFree = deps.portFree ?? defaultPortFree;
  const credentialCheck = deps.credentialCheck ?? defaultCredentialCheck;
  const rawPort = env.PORT?.trim();
  const portValid = !rawPort || (/^[0-9]+$/.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535);
  const port = rawPort && portValid ? Number(rawPort) : 39400;

  const gatewayPortFree = portValid && (await portFree(port));
  return [
    nodeCheck(),
    {
      name: ".env file",
      ok: envFileExists,
      detail: envFileExists ? "found" : "missing",
      fix: envFileExists ? undefined : "Run `npm run setup` (or copy .env.example to .env).",
    },
    tokenCheck(env),
    await piecesCheck(env, fetchFn),
    providerCheck(env, credentialCheck),
    await ollamaCheck(env, fetchFn),
    {
      name: "Gateway port",
      ok: gatewayPortFree,
      detail: !portValid ? `PORT "${rawPort}" is not a valid port` : gatewayPortFree ? `:${port} is free` : `:${port} is in use`,
      fix: gatewayPortFree
        ? undefined
        : !portValid
          ? "Set PORT in .env to a whole number from 1 to 65535."
          : "Stop the other process, or set PORT in .env. (Already running the gateway? That is fine.)",
    },
  ];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  runDoctor().then((checks) => {
    for (const c of checks) {
      console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name}: ${c.detail}`);
      if (!c.ok && c.fix) console.log(`     Fix: ${c.fix}`);
    }
    process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
  });
}
