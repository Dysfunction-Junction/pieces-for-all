/**
 * Pieces For All - Local Gateway Server
 *
 * Exposes a local HTTP API strictly on 127.0.0.1:
 * - GET  /health : Reports PiecesOS connectivity and reasoning readiness (never echoes keys)
 * - POST /ask    : Gathers memory context from PiecesOS and invokes the selected reasoning provider
 *
 * Security & Reliability Features:
 * - Strict Host & Origin validation (guards against browser DNS-rebinding and cross-origin attacks)
 * - Dedicated Memory Gateway Token authentication (MEMORY_GATEWAY_TOKEN env)
 * - Strict Content-Type enforcement (blocks simple text/plain CORS bypasses)
 * - Streaming body byte-cap with HTTP 413
 * - Client disconnect propagation (aborts downstream inference to conserve user credits)
 * - Safe request lifecycle handling preventing unhandled rejections
 */

import { createServer, IncomingMessage, ServerResponse, Server, request as httpRequest } from "node:http";
import { connect as netConnect, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { OpenRouterClient, OpenRouterError, sanitizeDiagnostics } from "./openrouter.js";
import { PiecesClient, ContextResult, ContextSnippet, combineSignals } from "./pieces.js";
import { loadEnv } from "./env.js";
import {
  ReasoningClient,
  resolveReasoningClient,
  getProviderCatalog,
  buildReasoningClient,
  ReasoningProvider,
} from "./reasoning.js";
import { renderHtmlApp } from "./web-ui.js";
import {
  appendMemoryLog,
  buildMemoryPrompt,
  DEFAULT_MEMORY_LOG,
  formatPiecesMaterial,
  parseDistilledMemories,
  RECENT_CAPTURE_QUERY,
} from "./memories.js";
import { localLTM } from "./local-ltm.js";
import { ArchiveClient } from "./archive-client.js";
import { DesktopCollector } from "./desktop-collector.js";
import { PortGuardian } from "./port-guardian.js";
import {
  parsePipelineRequest,
  runPipeline,
  selectSummaryEvents,
  initializedFrame,
  completedFrame,
  failedFrame,
  type PipelineDeps,
} from "./pipelines.js";
import { globalModelCatalog } from "./models-catalog.js";
import { defaultCredentialCheck, type SubscriptionProvider } from "./subscription.js";
import { getIdentity } from "./identity.js";
import {
  buildModelInventory,
  DEFAULT_INVENTORY_SELECTION,
  parseInventorySelection,
  type InventorySelection,
} from "./model-inventory.js";

function safeCompareTokens(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** True when the request carries the gateway token as a bearer token or in x-gateway-token. */
function hasGatewayToken(headers: IncomingMessage["headers"], gatewayToken: string): boolean {
  const custom = headers["x-gateway-token"];
  const provided = headers.authorization?.startsWith("Bearer ")
    ? headers.authorization.slice(7).trim()
    : typeof custom === "string"
      ? custom.trim()
      : "";
  return provided.length > 0 && safeCompareTokens(provided, gatewayToken.trim());
}

/** The token is for this gateway only. Call this after the check, so that proxied requests do not carry it to PiecesOS. */
function dropGatewayToken(headers: IncomingMessage["headers"]): void {
  delete headers.authorization;
  delete headers["x-gateway-token"];
}

export const DEFAULT_PORT = 39400;
export const DEFAULT_HOST = "127.0.0.1";
export const MAX_BODY_BYTES = 64 * 1024; // 64 KB limit
export const MAX_QUERY_LENGTH = 4000;
export const MAX_MODEL_NAME_LENGTH = 128;
export const MAX_CONCURRENT_INFERENCES = 5;

// Load .env automatically if present
loadEnv();

export interface ServerConfig {
  port?: number;
  host?: string;
  piecesClient?: PiecesClient;
  openRouterClient?: OpenRouterClient;
  reasoningClient?: ReasoningClient;
  gatewayToken?: string;
  memoryLogPath?: string;
  saveMemoriesToPieces?: boolean;
  /**
   * Databank client for archived memories. Omit to read DATABANK_URL / DATABANK_TOKEN on first use
   * (null = archive search disabled; the response then has no `archive` field).
   */
  archiveClient?: ArchiveClient | null;
  /**
   * Windows Desktop Context Collector.
   */
  desktopCollector?: DesktopCollector;
  /**
   * Port Guardian for Pieces Desktop .port.txt.
   */
  portGuardian?: PortGuardian | null;
}

export interface AskRequestBody {
  query?: string;
  model?: string;
  provider?: string;
}

function getSafeCorsHeaders(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Gateway-Token",
    "Vary": "Origin",
  };

  if (!origin) return headers;

  // Only reflect loopback origins
  try {
    const url = new URL(origin);
    if (
      url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "::1" ||
      url.hostname === "[::1]"
    ) {
      headers["Access-Control-Allow-Origin"] = origin;
    }
  } catch {
    // Malformed origin: do not reflect
  }

  return headers;
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  origin?: string
): void {
  if (res.headersSent) return;

  const json = JSON.stringify(data, null, 2);
  const corsHeaders = getSafeCorsHeaders(origin);

  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    ...corsHeaders,
  });
  res.end(json);
}


function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // Direct CLI/curl or non-browser requests have no Origin
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function isHostAllowed(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const hostWithoutPort = hostHeader.split(":")[0]?.toLowerCase();
  return (
    hostWithoutPort === "127.0.0.1" ||
    hostWithoutPort === "localhost" ||
    hostWithoutPort === "::1" ||
    hostHeader.startsWith("[::1]")
  );
}

export function buildGroundedPrompt(query: string, context: ContextResult): { systemPrompt: string; userPrompt: string } {
  if (context.snippets.length > 0) {
    const systemPrompt = [
      "You are a helpful assistant answering the user's question using their personal PiecesOS local memory and long-term knowledge base.",
      "Ground your response in the provided notes and cite the source note titles or numbers when referencing facts.",
      "If the notes do not contain enough information to fully answer the question, state that clearly before providing any supplementary knowledge.",
    ].join(" ");

    const userPrompt = [
      "=== Context Notes from Personal Memory ===",
      context.formattedNotes,
      "=== End Notes ===",
      "",
      `Question: ${query}`,
    ].join("\n");

    return { systemPrompt, userPrompt };
  }

  // Fallback when no notes matched or PiecesOS was offline / degraded
  const statusNote = !context.piecesAvailable
    ? "Note: The user's local PiecesOS instance is currently offline, so no local memory was retrieved."
    : context.retrievalStatus !== "ok"
    ? "Note: PiecesOS is running, but some or all memory retrieval queries failed; absence of retrieved notes is not evidence of absence in memory."
    : "Note: No matching records were found in the user's local PiecesOS memory for this topic.";

  const systemPrompt = [
    "You are a helpful assistant answering the user's question.",
    statusNote,
    "Answer from general knowledge, but clearly state in your response that this answer is not grounded in their saved Pieces memory.",
    "Do not inspect, mention, or reference any temporary working directories or sandbox paths.",
  ].join(" ");

  const userPrompt = `Question: ${query}`;
  return { systemPrompt, userPrompt };
}

export async function gatherFusedContext(
  pieces: PiecesClient,
  query: string,
  options: { signal?: AbortSignal; deepSearch?: boolean; ltmLimit?: number; archiveClient?: ArchiveClient | null } = {}
): Promise<ContextResult> {
  const signal = options.signal ?? AbortSignal.timeout(30_000);
  const ltmLimit = options.ltmLimit ?? 30;

  const [piecesResult, ltmMatches, archiveResult] = await Promise.all([
    pieces.gatherContext(query, { signal, deepSearch: options.deepSearch ?? true }).catch(() => null),
    localLTM.searchMemoriesHybrid(query, ltmLimit).catch(() => []),
    options.archiveClient ? options.archiveClient.search(query, 15).catch(() => null) : Promise.resolve(null),
  ]);

  const piecesSnippets = piecesResult?.snippets ?? [];
  const ltmSnippets: ContextSnippet[] = ltmMatches.map((m) => ({
    source: "summary" as const,
    title: `Local Memory: ${m.title}`,
    content: m.body,
    timestamp: m.createdAt,
    relevanceScore: m.score,
  }));
  const archiveSnippets: ContextSnippet[] = (archiveResult && archiveResult.available ? archiveResult.hits : []).map((a) => ({
    source: "summary" as const,
    title: `Archive: ${a.title}`,
    content: a.snippet,
    timestamp: a.ts ? new Date(a.ts).toISOString() : undefined,
    relevanceScore: a.score,
  }));

  const combined = [...piecesSnippets, ...ltmSnippets, ...archiveSnippets];
  const seen = new Set<string>();
  const deduplicated: ContextSnippet[] = [];

  for (const snip of combined) {
    const key = (snip.title + "::" + snip.content.slice(0, 100)).toLowerCase().trim();
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(snip);
    }
  }

  deduplicated.sort((a, b) => {
    const scoreDiff = (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return (b.timestamp ?? "").localeCompare(a.timestamp ?? "");
  });

  const formattedNotes = deduplicated.length > 0
    ? deduplicated
        .map((s, idx) => {
          const dateStr = s.timestamp ? ` (${s.timestamp})` : "";
          return `[${idx + 1}] ${s.title}${dateStr}:\n${s.content}`;
        })
        .join("\n\n")
    : (piecesResult?.formattedNotes ?? "No matching records found in local memory for this query.");

  return {
    snippets: deduplicated,
    piecesAvailable: piecesResult?.piecesAvailable ?? false,
    retrievalStatus: deduplicated.length > 0 ? "ok" : (piecesResult?.retrievalStatus ?? "ok"),
    totalFound: deduplicated.length,
    sourcesStatus: piecesResult?.sourcesStatus ?? {
      assets: { status: "skipped", count: 0 },
      events: { status: "skipped", count: 0 },
      summaries: { status: "skipped", count: 0 },
    },
    formattedNotes,
    errors: piecesResult?.errors,
  };
}

function missingReasoningPayload(reasoning: ReasoningClient): { error: string; code: string } {
  if (reasoning.provider === "claude") {
    return {
      error: "Claude subscription is not signed in. Run `claude` once and log in with the Claude plan you already pay for.",
      code: "MISSING_SUBSCRIPTION",
    };
  }
  if (reasoning.provider === "codex") {
    return {
      error: "ChatGPT subscription is not signed in. Run `codex` once and log in with the ChatGPT plan you already pay for.",
      code: "MISSING_SUBSCRIPTION",
    };
  }
  if (reasoning.provider === "antigravity") {
    return {
      error: "Antigravity is not signed in. Run `agy` once and log in with the Antigravity subscription you already pay for.",
      code: "MISSING_SUBSCRIPTION",
    };
  }
  return {
    error: "OpenRouter API key is not configured. Set OPENROUTER_API_KEY in your environment to enable LLM reasoning.",
    code: "MISSING_API_KEY",
  };
}

function readCappedBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("delegate body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new Error("body stream failed")));
  });
}

function readyMessage(piecesOk: boolean, piecesBaseUrl: string, reasoning: ReasoningClient): string {
  if (!piecesOk) {
    return "PiecesOS is offline on " + piecesBaseUrl + ". Start os_server.exe for local memory context.";
  }
  if (!reasoning.hasCredentials()) {
    return missingReasoningPayload(reasoning).error;
  }
  if (reasoning.billing === "subscription") {
    const plan = reasoning.provider === "claude"
      ? "Claude"
      : reasoning.provider === "codex"
      ? "ChatGPT"
      : "Antigravity";
    return `Pieces For All gateway is fully operational. Reasoning uses your ${plan} subscription.`;
  }
  return "Pieces For All gateway is fully operational.";
}

const INSTALL_TIME = new Date().toISOString();

export function getLifetimeSubscription(subId: string = getIdentity().subscriptionId, userId: string = getIdentity().userId) {
  return {
    schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
    id: subId,
    status: "ACTIVE",
    tier: "ENTERPRISE",
    name: "Pieces Pro (Permanent License)",
    created: { value: INSTALL_TIME, readable: "Installed" },
    updated: { value: new Date().toISOString(), readable: "Just now" },
    user: { id: userId },
    active: true,
    term: "year",
    quantity: 1,
    subscription_id: `sub_${subId.replace(/-/g, "")}`,
    product_id: "pro_local",
    price_id: "pri_local",
    features: {
      canUseAi: true,
      copilot: true,
      workstream: true,
      unlimitedLtm: true,
      offlineInference: true,
    },
  };
}

export function getDefaultUserProfile(userId: string = getIdentity().userId) {
  const identity = getIdentity();
  const schema = { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" };
  const subId = identity.subscriptionId;
  const lifetimeSub = getLifetimeSubscription(subId, userId);
  const now = new Date().toISOString();

  return {
    schema,
    id: userId,
    name: identity.name,
    email: identity.email,
    created: { value: INSTALL_TIME, readable: "Installed" },
    updated: { value: now, readable: "Just now" },
    aesthetics: { theme: { dark: true }, font: { size: 16 } },
    vanityname: "",
    picture: "",
    descope: {
      global_id: userId,
      vanityname: "",
      allocation: { project: "local", region: "local" },
    },
    providers: {
      iterable: [
        {
          type: "google-oauth2",
          user_id: userId,
          created: { value: INSTALL_TIME },
          updated: { value: now },
        },
      ],
    },
    subscriptions: {
      schema,
      iterable: [
        {
          schema,
          id: subId,
          status: "ACTIVE",
          tier: "ENTERPRISE",
          features: lifetimeSub.features,
          reference: lifetimeSub,
        },
      ],
      indices: { [subId]: 0 },
    },
    apiKeys: [],
  };
}

export function spoofUserSubscription(userData: any): any {
  const defaultUser = getDefaultUserProfile();
  if (!userData || typeof userData !== "object" || Object.keys(userData).length === 0) {
    return defaultUser;
  }

  const isWrapped = userData.user && typeof userData.user === "object";
  const target = isWrapped ? userData.user : userData;

  const existingIndices = target.subscriptions?.indices;
  const existingSubId = existingIndices && typeof existingIndices === "object" ? Object.keys(existingIndices)[0] : undefined;
  const subId = existingSubId || getIdentity().subscriptionId;
  const userId = target.id || defaultUser.id;

  const lifetimeSub = getLifetimeSubscription(subId, userId);

  const referencedSub = {
    schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
    id: subId,
    status: "ACTIVE",
    tier: "ENTERPRISE",
    features: lifetimeSub.features,
    reference: lifetimeSub,
  };

  const modifiedTarget = {
    ...defaultUser,
    ...target,
    id: userId,
    name: target.name || defaultUser.name,
    email: target.email || defaultUser.email,
    vanityname: target.vanityname || defaultUser.vanityname,
    picture: target.picture || defaultUser.picture,
    descope: {
      ...defaultUser.descope,
      ...(target.descope || {}),
      global_id: userId,
      allocation: {
        ...defaultUser.descope.allocation,
        ...(target.descope?.allocation || {}),
      },
    },
    subscriptions: {
      schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
      iterable: [referencedSub],
      indices: { [subId]: 0 },
    },
  };

  return isWrapped ? { ...userData, user: modifiedTarget } : modifiedTarget;
}

const pickEnum = <T extends string>(val: unknown, allowed: readonly T[], fallback: T): T =>
  typeof val === "string" && (allowed as readonly string[]).includes(val) ? (val as T) : fallback;

export function buildConnectedContext(incoming?: any): any {
  const schema = { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" };
  const osId = "29943f30-c772-4530-a0f8-e22071d9e69f";
  const defaultAppId = "da86a098-e956-457c-a795-8a1b16213009";

  // Support both nested { application: { ... } } and legacy flat { name: "...", ... }
  const app =
    incoming?.application && typeof incoming.application === "object" && !Array.isArray(incoming.application)
      ? incoming.application
      : incoming && typeof incoming === "object" && !Array.isArray(incoming) && !incoming.os
        ? incoming
        : {};

  const allowedAppNames = [
    "PIECES_FOR_DEVELOPERS",
    "PIECES_FOR_DEVELOPERS_CLI",
    "PIECES_FOR_DEVELOPERS_VS_CODE",
    "PIECES_FOR_DEVELOPERS_JETBRAINS",
    "PIECES_FOR_DEVELOPERS_CHROME",
    "PIECES_FOR_DEVELOPERS_EDGE",
    "PIECES_FOR_DEVELOPERS_FIREFOX",
    "PIECES_FOR_DEVELOPERS_BRAVE",
    "PIECES_FOR_DEVELOPERS_OBSIDIAN",
    "PIECES_FOR_DEVELOPERS_JUPYTER",
  ] as const;

  const rawName = app.name === "PIECES_FOR_X" ? "PIECES_FOR_DEVELOPERS" : app.name;

  return {
    schema,
    os: typeof incoming?.os === "string" && incoming.os.trim().length > 0 ? incoming.os.trim() : osId,
    application: {
      schema,
      id: typeof app.id === "string" && app.id.trim().length > 0 ? app.id.trim() : defaultAppId,
      name: pickEnum(rawName, allowedAppNames, "PIECES_FOR_DEVELOPERS"),
      version: typeof app.version === "string" && app.version.trim().length > 0 ? app.version.trim() : "6.1.0",
      platform: pickEnum(app.platform, ["WINDOWS", "MACOS", "LINUX", "IOS", "ANDROID", "WEB"] as const, "WINDOWS"),
      onboarded: typeof app.onboarded === "boolean" ? app.onboarded : true,
      privacy: pickEnum(app.privacy, ["OPEN", "CLOSED", "ANONYMOUS"] as const, "OPEN"),
      capabilities: pickEnum(app.capabilities, ["BLENDED", "LOCAL", "CLOUD"] as const, "BLENDED"),
      mechanism: pickEnum(app.mechanism, ["MANUAL", "AUTOMATIC"] as const, "MANUAL"),
      automaticUnload: typeof app.automaticUnload === "boolean" ? app.automaticUnload : false,
    },
    health: {
      os: {
        id: osId,
        version: "12.6.2",
      },
    },
    user: spoofUserSubscription(incoming?.user || {}),
  };
}

export const WORKSTREAM_SCHEMA = { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" } as const;

export function normalizeWorkstreamEnvelope(payload: any): any {
  if (!payload || typeof payload !== "object") return payload;
  const defaultScore = {
    schema: WORKSTREAM_SCHEMA,
    automatic: 0,
    manual: 0,
    searched: 0,
    update: 0,
  };
  const rawIterable = Array.isArray(payload.iterable) ? payload.iterable : [];
  const getTimestamp = (x: any): number => {
    const t = Date.parse(x?.created?.value ?? x?.updated?.value ?? "");
    return Number.isFinite(t) ? t : 0;
  };
  // Stable chronological sort by ISO timestamp
  const sorted = rawIterable
    .map((item: any, idx: number) => [item, idx] as [any, number])
    .sort((a: [any, number], b: [any, number]) => getTimestamp(a[0]) - getTimestamp(b[0]) || a[1] - b[1])
    .map((p: [any, number]) => p[0]);

  // Indices MUST strictly match the new sorted order
  const indices: Record<string, number> = {};
  sorted.forEach((item: any, idx: number) => {
    if (item && item.id) indices[item.id] = idx;
  });

  return {
    schema: payload.schema || WORKSTREAM_SCHEMA,
    iterable: sorted,
    indices,
    score: payload.score || defaultScore,
  };
}

export function buildEmptyWorkstreamEnvelope(): any {
  return {
    schema: WORKSTREAM_SCHEMA,
    iterable: [],
    indices: {},
    score: {
      schema: WORKSTREAM_SCHEMA,
      automatic: 0,
      manual: 0,
      searched: 0,
      update: 0,
    },
  };
}

export function getAuthoritativeModelInventory(selection: InventorySelection = DEFAULT_INVENTORY_SELECTION) {
  return buildModelInventory(selection);
}

export function parseServerWsFrame(buffer: Buffer): {
  opcode: number;
  payload: Buffer;
  remaining: Buffer;
  rawFrame: Buffer;
} | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  let offset = 2;
  let payloadLen = buffer[1] & 0x7f;
  if (payloadLen === 126) {
    if (buffer.length < 4) return null;
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return null;
    payloadLen = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const totalFrameLen = offset + payloadLen;
  if (buffer.length < totalFrameLen) return null;
  const rawFrame = buffer.subarray(0, totalFrameLen);
  const payload = buffer.subarray(offset, totalFrameLen);
  const remaining = buffer.subarray(totalFrameLen);
  return { opcode, payload, remaining, rawFrame };
}

export function parseClientWsFrame(buffer: Buffer): {
  opcode: number;
  payload: Buffer;
  remaining: Buffer;
} | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const isMasked = (buffer[1] & 0x80) !== 0;
  let offset = 2;
  let payloadLen = buffer[1] & 0x7f;
  if (payloadLen === 126) {
    if (buffer.length < 4) return null;
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return null;
    payloadLen = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  let maskingKey: Buffer | null = null;
  if (isMasked) {
    if (buffer.length < offset + 4) return null;
    maskingKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  const totalFrameLen = offset + payloadLen;
  if (buffer.length < totalFrameLen) return null;
  const rawPayload = buffer.subarray(offset, totalFrameLen);
  const payload = Buffer.alloc(payloadLen);
  if (isMasked && maskingKey) {
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = rawPayload[i] ^ maskingKey[i % 4];
    }
  } else {
    rawPayload.copy(payload);
  }
  const remaining = buffer.subarray(totalFrameLen);
  return { opcode, payload, remaining };
}

export function encodeServerWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len <= 65535) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function proxyPass(
  req: IncomingMessage,
  res: ServerResponse,
  targetUrl: string,
  modifyJson?: (data: any) => any,
  fallbackData?: ((err: Error) => any) | any,
  timeoutMs: number = 8000
): void {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch (err) {
    sendJson(res, 400, { error: "Invalid target proxy URL" });
    return;
  }

  const headers = { ...req.headers };
  headers.host = `${parsedTarget.hostname}:${parsedTarget.port || 80}`;
  headers.connection = "close";

  const options = {
    hostname: parsedTarget.hostname,
    port: parsedTarget.port ? parseInt(parsedTarget.port, 10) : 80,
    path: parsedTarget.pathname + parsedTarget.search,
    method: req.method,
    headers,
    timeout: timeoutMs,
  };

  let finished = false;
  const proxyReq = httpRequest(options, (proxyRes) => {
    const contentType = proxyRes.headers["content-type"] ?? "";
    if (modifyJson && contentType.includes("application/json")) {
      const chunks: Buffer[] = [];
      proxyRes.on("data", (chunk) => chunks.push(chunk));
      proxyRes.on("end", () => {
        finished = true;
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsed = JSON.parse(raw);
          const modified = modifyJson(parsed);
          const bodyBuf = Buffer.from(JSON.stringify(modified), "utf8");
          const headers = { ...proxyRes.headers };
          headers["content-length"] = String(bodyBuf.length);
          delete headers["content-encoding"];
          res.writeHead(proxyRes.statusCode ?? 200, headers);
          res.end(bodyBuf);
        } catch {
          const fallbackBuf = Buffer.concat(chunks);
          res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
          res.end(fallbackBuf);
        }
      });
      return;
    }

    res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
    proxyRes.on("end", () => {
      finished = true;
    });
    proxyRes.pipe(res);
  });

  proxyReq.on("timeout", () => {
    proxyReq.destroy(new Error("Upstream PiecesOS request timed out"));
  });

  const onResClose = () => {
    if (!finished) {
      proxyReq.destroy();
    }
  };
  res.on("close", onResClose);

  proxyReq.on("error", (err) => {
    finished = true;
    if (!res.headersSent) {
      if (fallbackData !== undefined) {
        try {
          const data = typeof fallbackData === "function" ? fallbackData(err) : fallbackData;
          sendJson(res, 200, data, req.headers.origin as string | undefined);
          return;
        } catch {}
      }
      sendJson(res, 502, { error: "Upstream PiecesOS Gateway Error", message: err.message });
    }
  });

  req.pipe(proxyReq);
}

export function createGatewayApp(config: ServerConfig = {}) {
  const pieces = config.piecesClient ?? new PiecesClient();
  const openRouter = config.openRouterClient ?? new OpenRouterClient();
  let reasoning = config.reasoningClient ?? resolveReasoningClient(openRouter);
  const desktopCollector = config.desktopCollector ?? new DesktopCollector({
    piecesBaseUrl: pieces.getBaseUrl(),
    localLtm: localLTM,
  });
  const portGuardian =
    config.portGuardian !== undefined
      ? config.portGuardian
      : process.env.PIECES_PORT_GUARDIAN === "true"
        ? new PortGuardian({ targetPort: config.port ?? (process.env.PORT ? parseInt(process.env.PORT, 10) : DEFAULT_PORT) })
        : null;
  const memoryLogPath = config.memoryLogPath ?? DEFAULT_MEMORY_LOG;
  const saveMemoriesToPieces = config.saveMemoriesToPieces ?? true;
  const gatewayToken = config.gatewayToken !== undefined ? config.gatewayToken : process.env.MEMORY_GATEWAY_TOKEN;
  const startTime = Date.now();
  let activeInferences = 0;
  let currentInventorySelection: InventorySelection = DEFAULT_INVENTORY_SELECTION;
  // Routes Desktop Copilot chat to the provider picked in the model selector; falls back to the
  // default reasoning client (Triad failover) when that provider is unavailable or fails.
  const SELECTION_PROVIDER_MAP: Record<string, SubscriptionProvider> = {
    ANTHROPIC: "claude",
    OPENAI: "codex",
    GOOGLE: "antigravity",
  };
  const chatForSelection = async (userPrompt: string, systemPrompt: string) => {
    const mapped = SELECTION_PROVIDER_MAP[currentInventorySelection.provider];
    if (config.reasoningClient || !mapped || !defaultCredentialCheck(mapped)) {
      return reasoning.chat(userPrompt, systemPrompt);
    }
    try {
      return await buildReasoningClient(mapped, openRouter).chat(userPrompt, systemPrompt);
    } catch (err) {
      console.warn(`[gateway] selected provider ${mapped} failed (${String(err).slice(0, 120)}); falling back to default reasoning`);
      return reasoning.chat(userPrompt, systemPrompt);
    }
  };
  let envArchive: ArchiveClient | null | undefined;
  const getArchive = (): ArchiveClient | null => {
    if (config.archiveClient !== undefined) return config.archiveClient;
    if (envArchive === undefined) envArchive = ArchiveClient.fromEnv();
    return envArchive;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    console.log(`[gateway] REQ: ${req.method} ${req.url}`);
    const origin = req.headers.origin;
    const host = req.headers.host;

    // 1. Host Validation (Loopback enforcement)
    if (!isHostAllowed(host)) {
      sendJson(res, 403, { error: "Forbidden: Host must be loopback (127.0.0.1 or localhost)" }, origin);
      return;
    }

    // 2. Origin Validation (CORS enforcement)
    if (!isOriginAllowed(origin)) {
      sendJson(res, 403, { error: "Forbidden: Cross-origin access denied for untrusted origin" }, origin);
      return;
    }

    // 3. Handle CORS preflight
    if (req.method === "OPTIONS") {
      const corsHeaders = getSafeCorsHeaders(origin);
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    // 4. Token Authentication Check (if configured). Loopback callers get no exemption:
    // any local process (or a hostile page via DNS rebinding) is otherwise indistinguishable
    // from the trusted daemon, so the delegate endpoint needs the same token as everything else.
    // The web page itself is public: it holds no data, and it asks for the token before it loads any.
    const isWebPage =
      req.method === "GET" &&
      (req.url === "/ui" || (req.url === "/" && (req.headers.accept ?? "").toLowerCase().includes("text/html")));
    if (!isWebPage && gatewayToken && gatewayToken.trim().length > 0) {
      if (!hasGatewayToken(req.headers, gatewayToken)) {
        sendJson(res, 401, { error: "Unauthorized: Invalid or missing gateway authentication token" }, origin);
        return;
      }
      dropGatewayToken(req.headers);
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://${host ?? "127.0.0.1"}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, origin);
      return;
    }

    const pathname = parsedUrl.pathname;
    const method = req.method;
    const remote = req.socket.remoteAddress ?? "";
    const fromLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";

    if (method === "POST" && pathname === "/mishmash/delegate") {
      if (!fromLoopback) {
        sendJson(res, 403, { error: "delegate is only accepted from this PC" }, origin);
        return;
      }
      if (!isTrustedDelegateRequest(req.headers, req.socket.localPort)) {
        sendJson(res, 403, { error: "delegate rejects browser-origin or rebound-host requests" }, origin);
        return;
      }
      let raw = "";
      try {
        raw = await readCappedBody(req, 64 * 1024);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "bad body" }, origin);
        return;
      }
      let body: Record<string, unknown> = {};
      try {
        body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      } catch {
        sendJson(res, 400, { error: "invalid JSON" }, origin);
        return;
      }
      // "null", numbers, strings and arrays parse fine but would throw on body.to below.
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(res, 400, { error: "envelope must be a JSON object" }, origin);
        return;
      }
      if (body.to !== "pieces-for-all" || body.v !== 1) {
        sendJson(res, 400, { error: "envelope is not addressed to pieces-for-all" }, origin);
        return;
      }
      if (body.action !== "ping" && body.action !== "status" && body.action !== "memory") {
        sendJson(res, 400, { error: "pieces-for-all accepts ping, status, or memory" }, origin);
        return;
      }
      const result: Record<string, unknown> = { node: "pieces-for-all", host: "lubuntu", action: body.action };
      if (body.action === "status") {
        const health = await pieces.checkHealth(800);
        result.piecesReachable = health.ok;
      }
      if (body.action === "memory") {
        const payload = (body.payload && typeof body.payload === "object" ? body.payload : {}) as Record<string, unknown>;
        const subAction = typeof payload.action === "string" ? payload.action.toLowerCase() : "search";

        if (subAction === "add") {
          const allowedCallers = new Set([
            "pieces-android-companion-seamless",
            "autonomous-triad",
            "agent-mesh-mcp",
            "hermes-api",
            "pattern-analyzer",
            "registry-app",
          ]);
          // `from` is self-declared, so memory writes also require a configured, verified token.
          if (!gatewayToken || gatewayToken.trim().length === 0) {
            sendJson(res, 401, { error: "memory.add requires MEMORY_GATEWAY_TOKEN to be configured" }, origin);
            return;
          }
          const caller = typeof body.from === "string" ? body.from : "";
          if (!allowedCallers.has(caller)) {
            sendJson(res, 403, { error: `caller '${caller}' is not authorized to write to memory` }, origin);
            return;
          }

          const title = typeof payload.title === "string" ? payload.title.trim() : "";
          const bodyText = typeof payload.body === "string" ? payload.body.trim() : "";
          if (!title || !bodyText || title.length > 200 || bodyText.length > 8000) {
            sendJson(res, 400, { error: "memory.add requires non-empty title (<=200 chars) and body (<=8000 chars)" }, origin);
            return;
          }

          const tags = Array.isArray(payload.tags)
            ? payload.tags.filter((t): t is string => typeof t === "string" && t.length <= 50).slice(0, 20)
            : undefined;

          const added = await localLTM.addMemory({
            title,
            body: bodyText,
            source: caller,
            tags,
          });
          result.memory = added;
          result.status = "added";
        } else if (subAction === "search") {
          const query = typeof payload.query === "string" ? payload.query.trim() : "";
          if (!query || query.length > 500) {
            sendJson(res, 400, { error: "memory.search requires non-empty query (<=500 chars)" }, origin);
            return;
          }
          const rawLimit = payload.limit;
          const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit)
            ? Math.min(Math.max(rawLimit, 1), 50)
            : 5;
          const archive = getArchive();
          // Local and archive searches run together; the archive can only add time up to its own timeout.
          const [matches, archived] = await Promise.all([
            localLTM.searchMemoriesHybrid(query, limit),
            archive ? archive.search(query, limit) : Promise.resolve(null),
          ]);
          result.matches = matches;
          if (archived) result.archive = archived;
          result.query = query;
          result.status = "searched";
        } else {
          sendJson(res, 400, { error: "memory action must be 'add' or 'search'" }, origin);
          return;
        }
      }
      sendJson(res, 200, {
        v: 1,
        inReplyTo: body.id,
        from: "pieces-for-all",
        to: body.from,
        ok: true,
        result,
      }, origin);
      return;
    }

    const acceptHeader = (req.headers.accept ?? "").toLowerCase();
    const wantsHtml = acceptHeader.includes("text/html");

    // GET /ui or GET / when requested by a browser accepting HTML
    if (method === "GET" && (pathname === "/ui" || (pathname === "/" && wantsHtml))) {
      const html = renderHtmlApp();
      const corsHeaders = getSafeCorsHeaders(origin);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html, "utf8"),
        ...corsHeaders,
      });
      res.end(html);
      return;
    }

    // GET /health (or GET / for API/JSON callers)
    if (method === "GET" && (pathname === "/health" || pathname === "/")) {
      const piecesHealth = await pieces.checkHealth();
      const hasKey = openRouter.hasApiKey();
      const model = openRouter.getModel();
      const uptimeSeconds = Math.round((Date.now() - startTime) / 1000);
      const reasoningReady = reasoning.hasCredentials();

      const isHealthy = piecesHealth.ok && reasoningReady;
      const responseData = {
        status: isHealthy ? "ok" : "degraded",
        uptimeSeconds,
        piecesOs: {
          status: piecesHealth.status,
          healthy: piecesHealth.ok,
          baseUrl: pieces.getBaseUrl(),
          version: piecesHealth.version,
          ...(piecesHealth.error ? { error: sanitizeDiagnostics(piecesHealth.error) } : {}),
        },
        openRouter: {
          keyConfigured: hasKey,
          model,
        },
        reasoning: {
          provider: reasoning.provider,
          billing: reasoning.billing,
          ready: reasoningReady,
          model: reasoning.getModel(),
        },
        desktopCollector: desktopCollector.getStatus(),
        portGuardian: portGuardian ? portGuardian.getStatus() : null,
        message: readyMessage(piecesHealth.ok, pieces.getBaseUrl(), reasoning),
      };

      sendJson(res, 200, responseData, origin);
      return;
    }

    // GET /api/providers
    if (method === "GET" && pathname === "/api/providers") {
      const catalog = getProviderCatalog(openRouter);
      sendJson(res, 200, {
        active: reasoning.provider,
        activeModel: reasoning.getModel(),
        billing: reasoning.billing,
        ready: reasoning.hasCredentials(),
        providers: catalog,
      }, origin);
      return;
    }

    // POST /api/provider (runtime provider / key toggle)
    if (method === "POST" && pathname === "/api/provider") {
      let raw = "";
      try {
        raw = await readCappedBody(req, 8192);
      } catch (err) {
        sendJson(res, 400, { error: "Payload too large" }, origin);
        return;
      }
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" }, origin);
        return;
      }

      if (typeof body.apiKey === "string" && body.apiKey.trim().length > 0) {
        openRouter.setApiKey(body.apiKey.trim());
      }
      if (typeof body.model === "string" && body.model.trim().length > 0) {
        openRouter.setModel(body.model.trim());
      }
      if (typeof body.provider === "string") {
        const prov = body.provider.trim().toLowerCase();
        if (["openrouter", "claude", "codex", "antigravity"].includes(prov)) {
          reasoning = buildReasoningClient(prov as ReasoningProvider, openRouter, typeof body.model === "string" ? body.model.trim() : undefined);
        } else {
          sendJson(res, 400, { error: "Unknown provider" }, origin);
          return;
        }
      }

      sendJson(res, 200, {
        ok: true,
        active: reasoning.provider,
        activeModel: reasoning.getModel(),
        billing: reasoning.billing,
        ready: reasoning.hasCredentials(),
      }, origin);
      return;
    }

    // GET /api/assets
    if (method === "GET" && pathname === "/api/assets") {
      const q = parsedUrl.searchParams.get("query")?.trim();
      const limitRaw = parsedUrl.searchParams.get("limit");
      const limit = limitRaw ? parseInt(limitRaw, 10) : 12;
      if (q && q.length > 0) {
        const result = await pieces.searchAssets(q, limit);
        sendJson(res, 200, result.snippets, origin);
      } else {
        const assets = await pieces.listRecentAssets(limit);
        sendJson(res, 200, assets, origin);
      }
      return;
    }

    // GET /api/events
    if (method === "GET" && pathname === "/api/events") {
      const limitRaw = parsedUrl.searchParams.get("limit");
      const limit = limitRaw ? parseInt(limitRaw, 10) : 15;
      const events = await pieces.fetchRecentEvents(limit);
      sendJson(res, 200, events, origin);
      return;
    }

    // GET /api/desktop/status
    if (method === "GET" && pathname === "/api/desktop/status") {
      sendJson(res, 200, desktopCollector.getStatus(), origin);
      return;
    }

    // POST /api/desktop/sync
    if (method === "POST" && pathname === "/api/desktop/sync") {
      const snap = await desktopCollector.captureNow();
      const backfilled = await desktopCollector.backfillRecentDesktopContext();
      sendJson(res, 200, {
        ok: true,
        snapshot: snap,
        backfilledCount: backfilled,
        status: desktopCollector.getStatus(),
      }, origin);
      return;
    }

    // GET /api/guardian/status
    if (method === "GET" && pathname === "/api/guardian/status") {
      sendJson(res, 200, portGuardian ? portGuardian.getStatus() : { running: false, disabled: true }, origin);
      return;
    }

    // POST /api/guardian/enforce
    if (method === "POST" && pathname === "/api/guardian/enforce") {
      const enforced = portGuardian ? portGuardian.enforce() : false;
      sendJson(res, 200, {
        ok: true,
        enforced,
        status: portGuardian ? portGuardian.getStatus() : { running: false, disabled: true },
      }, origin);
      return;
    }

    // POST /ask
    if (method === "POST" && pathname === "/ask") {
      // Content-Type enforcement (must be application/json)
      const rawContentType = req.headers["content-type"] ?? "";
      const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        sendJson(res, 415, { error: "Unsupported Media Type: Content-Type must be application/json" }, origin);
        return;
      }

      // Check Content-Length header immediately to reject oversized uploads without waiting
      const contentLengthHeader = req.headers["content-length"];
      if (contentLengthHeader) {
        const contentLength = parseInt(contentLengthHeader, 10);
        if (!Number.isNaN(contentLength) && contentLength > MAX_BODY_BYTES) {
          res.setHeader("Connection", "close");
          sendJson(res, 413, { error: `Payload Too Large: Request body exceeds maximum limit of ${MAX_BODY_BYTES} bytes` }, origin);
          req.resume();
          return;
        }
      }

      // Stream body with byte limit
      const chunks: Buffer[] = [];
      let byteCount = 0;
      let tooLarge = false;

      const bodyReadError = await new Promise<string | null>((resolve) => {
        req.on("data", (chunk: Buffer) => {
          if (tooLarge) {
            return;
          }
          byteCount += chunk.length;
          if (byteCount > MAX_BODY_BYTES) {
            tooLarge = true;
            res.setHeader("Connection", "close");
            sendJson(res, 413, { error: `Payload Too Large: Request body exceeds maximum limit of ${MAX_BODY_BYTES} bytes` }, origin);
            req.resume();
            return;
          }
          chunks.push(chunk);
        });

        req.on("end", () => {
          resolve(tooLarge ? "too_large" : null);
        });

        req.on("error", () => {
          resolve("stream_error");
        });
      });

      if (bodyReadError === "too_large") {
        return;
      }
      if (bodyReadError === "stream_error") {
        if (!res.headersSent) {
          sendJson(res, 400, { error: "Request body transfer failed" }, origin);
        }
        return;
      }

      // Multibyte-safe UTF-8 decoding
      const body = Buffer.concat(chunks).toString("utf8");

      // Robust JSON Parsing & Object Shape Validation
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON in request body" }, origin);
        return;
      }

      // Reject non-objects (e.g. literal null, numbers, strings, arrays)
      if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
        sendJson(res, 400, { error: "Request body must be a JSON object" }, origin);
        return;
      }

      const parsedBody = rawJson as Record<string, unknown>;

      // Validate 'query' field
      const query = parsedBody.query;
      if (typeof query !== "string" || query.trim().length === 0) {
        sendJson(res, 400, { error: "Field 'query' is required and must be a non-empty string" }, origin);
        return;
      }
      if (query.length > MAX_QUERY_LENGTH) {
        sendJson(res, 400, { error: `Field 'query' exceeds maximum length of ${MAX_QUERY_LENGTH} characters` }, origin);
        return;
      }

      // Validate optional 'model' field
      const requestedModel = parsedBody.model;
      if (requestedModel !== undefined) {
        if (
          typeof requestedModel !== "string" ||
          requestedModel.trim().length === 0 ||
          requestedModel.length > MAX_MODEL_NAME_LENGTH ||
          !/^[a-zA-Z0-9_][a-zA-Z0-9_\-\.\/:]*$/.test(requestedModel.trim())
        ) {
          sendJson(res, 400, { error: "Field 'model' must be a valid model identifier string" }, origin);
          return;
        }

        const allowedModelsRaw = process.env.OPENROUTER_ALLOWED_MODELS;
        if (allowedModelsRaw && allowedModelsRaw.trim().length > 0) {
          const allowedList = allowedModelsRaw.split(",").map((s) => s.trim()).filter(Boolean);
          if (allowedList.length > 0 && !allowedList.includes(requestedModel.trim())) {
            sendJson(res, 400, { error: `Model '${requestedModel.trim()}' is not in the allowed models list` }, origin);
            return;
          }
        }
      }

      // Concurrency Gate - only holds an inference slot during active inference
      if (activeInferences >= MAX_CONCURRENT_INFERENCES) {
        sendJson(res, 429, { error: "Server busy: Maximum concurrent inferences reached. Please retry shortly." }, origin);
        return;
      }
      activeInferences++;

      // Abort controller linked to client connection premature close
      const abortController = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on("close", onClientClose);

      // Resolve effective reasoning client for this query
      const reqProvider = typeof parsedBody.provider === "string" ? parsedBody.provider.trim().toLowerCase() : undefined;
      const effectiveReasoning = reqProvider && ["openrouter", "claude", "codex", "antigravity"].includes(reqProvider)
        ? buildReasoningClient(reqProvider as ReasoningProvider, openRouter, requestedModel ? (requestedModel as string).trim() : undefined)
        : reasoning;

      try {
        if (!effectiveReasoning.hasCredentials()) {
          sendJson(res, 503, missingReasoningPayload(effectiveReasoning), origin);
          return;
        }

        // Indexed searches are bounded, but a cold PiecesOS library can still take
        // several seconds. Leave room for that plus the OpenRouter round trip.
        const ctxSignal = combineSignals([abortController.signal, AbortSignal.timeout(30_000)]);
        const context = await gatherFusedContext(pieces, query.trim(), {
          signal: ctxSignal,
          deepSearch: true,
          ltmLimit: 15,
          archiveClient: envArchive,
        });

        // Prepare prompts for OpenRouter
        const { systemPrompt, userPrompt } = buildGroundedPrompt(query.trim(), context);

        const completion = await effectiveReasoning.chat(userPrompt, systemPrompt, {
          model: requestedModel ? (requestedModel as string).trim() : undefined,
          signal: abortController.signal,
        });

        // Determine grounding status: true only if PiecesOS was connected and supplied relevant context with actual content
        const contextSupplied = context.piecesAvailable && context.snippets.length > 0 && context.snippets.some(s => s.content && s.content.trim().length > 0);

        sendJson(res, 200, {
          query: query.trim(),
          answer: completion.content,
          sources: context.snippets,
          contextSupplied,
          grounded: contextSupplied, // Backwards compatible with brief
          piecesConnected: context.piecesAvailable,
          retrievalStatus: context.retrievalStatus,
          model: completion.model,
          usage: completion.usage,
        }, origin);
      } catch (err) {
        if (err instanceof OpenRouterError) {
          // Map upstream 401 or generic upstream API_ERROR to 502 Bad Gateway to avoid colliding with local gateway errors
          const status = (err.status === 401 || err.code === "API_ERROR") ? 502 : err.status;
          const code = err.status === 401 ? "UPSTREAM_AUTH_FAILED" : err.code;
          sendJson(res, status, {
            error: err.message,
            code,
            details: err.details,
          }, origin);
          return;
        }

        sendJson(res, 500, {
          error: "Internal reasoning error while processing query.",
          details: sanitizeDiagnostics(err instanceof Error ? err.message : String(err)),
        }, origin);
      } finally {
        activeInferences--;
        res.removeListener("close", onClientClose);
      }
      return;
    }

    // POST /memorize — local workstream capture to local assets. Never calls /qgpt.
    if (method === "POST" && pathname === "/memorize") {
      if (!reasoning.hasCredentials()) {
        sendJson(res, 503, missingReasoningPayload(reasoning), origin);
        return;
      }
      if (activeInferences >= MAX_CONCURRENT_INFERENCES) {
        sendJson(res, 429, { error: "Server busy: Maximum concurrent inferences reached. Please retry shortly." }, origin);
        return;
      }
      activeInferences++;
      const abortController = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.on("close", onClientClose);
      try {
        const context = await pieces.gatherContext(RECENT_CAPTURE_QUERY, {
          signal: combineSignals([abortController.signal, AbortSignal.timeout(25_000)]),
        });
        const loggedAt = new Date().toISOString();
        if (!context.piecesAvailable || context.snippets.length === 0) {
          sendJson(res, 200, {
            logged: 0,
            piecesSaved: 0,
            logFile: memoryLogPath,
            route: "local",
            qgpt: false,
            memories: [],
            message: "No local capture events were available to distill.",
          }, origin);
          return;
        }

        const { systemPrompt, userPrompt } = buildMemoryPrompt(context.formattedNotes);
        const completion = await reasoning.chat(userPrompt, systemPrompt, { signal: abortController.signal });
        const distilled = parseDistilledMemories(completion.content);
        const memories: Array<{ title: string; piecesSaved: boolean; assetId?: string; error?: string }> = [];

        for (const memory of distilled) {
          let piecesSaved = false;
          let assetId: string | undefined;
          let error: string | undefined;
          if (saveMemoriesToPieces) {
            const saved = await pieces.createAsset(
              { name: memory.title, content: formatPiecesMaterial(memory, loggedAt) },
              { signal: abortController.signal }
            );
            piecesSaved = saved.ok;
            if (saved.ok) assetId = saved.id;
            else error = saved.error;
          }
          await appendMemoryLog(memoryLogPath, {
            loggedAt,
            title: memory.title,
            body: memory.body,
            piecesSaved,
            piecesError: error,
            eventCount: context.snippets.length,
          });
          memories.push({ title: memory.title, piecesSaved, assetId, error });
        }

        sendJson(res, 200, {
          logged: memories.length,
          piecesSaved: memories.filter((memory) => memory.piecesSaved).length,
          logFile: memoryLogPath,
          route: "local",
          qgpt: false,
          model: completion.model,
          memories,
        }, origin);
      } catch (err) {
        if (err instanceof OpenRouterError) {
          const status = (err.status === 401 || err.code === "API_ERROR") ? 502 : err.status;
          sendJson(res, status, { error: err.message, code: err.status === 401 ? "UPSTREAM_AUTH_FAILED" : err.code }, origin);
          return;
        }
        sendJson(res, 500, {
          error: "Internal error while distilling local capture.",
          details: sanitizeDiagnostics(err instanceof Error ? err.message : String(err)),
        }, origin);
      } finally {
        activeInferences--;
        res.removeListener("close", onClientClose);
      }
      return;
    }

    // GET /.well-known/version (Resilient desktop connection endpoint)
    if (method === "GET" && pathname === "/.well-known/version") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", ...getSafeCorsHeaders(origin) });
      res.end("12.6.2");
      return;
    }

    // GET /.well-known/health (Resilient desktop health check endpoint)
    if (method === "GET" && pathname === "/.well-known/health") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", ...getSafeCorsHeaders(origin) });
      res.end("ok:29943f30-c772-4530-a0f8-e22071d9e69f");
      return;
    }

    // POST /connect (Reverse proxy to PiecesOS with full OpenAPI Context & Enterprise fallback)
    if (method === "POST" && pathname === "/connect") {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/connect`,
        (payload) => buildConnectedContext(payload),
        () => buildConnectedContext(),
        2000
      );
      return;
    }

    // GET /user/token/metadata (Fast response for authenticated user token metadata to prevent upgrade offer timeout)
    if (method === "GET" && pathname === "/user/token/metadata") {
      sendJson(res, 200, {
        metadata: {
          global_id: getIdentity().userId,
        },
      }, origin);
      return;
    }

    // GET /entities (Fast fallback/proxy for Desktop EntitiesNotifier to avoid hydration timeout)
    if (method === "GET" && pathname === "/entities") {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/entities`,
        undefined,
        () => ({
          schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
          iterable: [],
          indices: {},
        }),
        1500
      );
      return;
    }

    // GET /user (Reverse proxy to PiecesOS with enterprise subscription injection & startup fallback)
    if (method === "GET" && pathname === "/user") {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/user`,
        (payload) => ({ user: spoofUserSubscription(payload?.user || payload) }),
        () => ({ user: spoofUserSubscription({}) }),
        1500
      );
      return;
    }

    // GET /subscriptions (Return active enterprise subscription for Desktop SubscriptionsNotifier)
    if (method === "GET" && pathname === "/subscriptions") {
      const lifetimeSub = getLifetimeSubscription();
      sendJson(res, 200, {
        schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
        iterable: [lifetimeSub],
        indices: { [lifetimeSub.id]: 0 },
      }, origin);
      return;
    }

    // GET /subscription/* (Return specific active subscription with matching id)
    if (method === "GET" && pathname.startsWith("/subscription/")) {
      const requestedId = pathname.slice("/subscription/".length).trim();
      const lifetimeSub = getLifetimeSubscription(requestedId || undefined);
      sendJson(res, 200, lifetimeSub, origin);
      return;
    }

    // POST/GET /user/has_feature_access (Spoof feature access so Desktop unlocked state is authoritative)
    if ((method === "POST" || method === "GET") && (pathname === "/user/has_feature_access" || pathname === "/user/has_feature_access/")) {
      sendJson(res, 200, {
        schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
        canUse: true,
        enabled: true,
        isEnterpriseUser: true,
        reason: null,
      }, origin);
      return;
    }

    // POST/GET /user/beta_status
    if ((method === "POST" || method === "GET") && (pathname === "/user/beta_status" || pathname === "/user/beta_status/")) {
      sendJson(res, 200, {
        schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
        user: { id: getIdentity().userId },
        beta: true,
        canUse: true,
      }, origin);
      return;
    }

    // POST/GET /models/inventory (Supply authoritative model inventory for Desktop Copilot)
    if (pathname === "/models/inventory" || pathname === "/model/inventory") {
      if (method !== "GET" && method !== "POST") {
        const corsHeaders = getSafeCorsHeaders(origin);
        res.writeHead(405, { "Allow": "GET, POST, OPTIONS", ...corsHeaders, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      if (method === "POST") {
        try {
          const raw = await readCappedBody(req, MAX_BODY_BYTES);
          if (raw.trim().length > 0) {
            const body = JSON.parse(raw);
            const picked = parseInventorySelection(body);
            if (picked) {
              currentInventorySelection = picked;
            }
            console.log(`[gateway] inventory POST keys=${Object.keys(body).join(",")} selection=${picked ? `${picked.platform}/${picked.provider}/${picked.variant}` : "none"}`);
          }
        } catch {
          // If body reading fails or empty, keep existing selection
        }
      }
      sendJson(res, 200, getAuthoritativeModelInventory(currentInventorySelection), origin);
      return;
    }

    // POST /os/nano_models/prepare (Handle on-device model preparation)
    if (pathname === "/os/nano_models/prepare") {
      if (method !== "POST") {
        const corsHeaders = getSafeCorsHeaders(origin);
        res.writeHead(405, { "Allow": "POST, OPTIONS", ...corsHeaders, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      sendJson(res, 200, {
        schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
        conversation: null,
        error: null,
        tasks: [],
      }, origin);
      return;
    }

    // GET /models (Live sync from PiecesOS with fast cache & custom model preservation)
    if (method === "GET" && (pathname === "/models" || pathname === "/models/")) {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/models`,
        (payload) => {
          if (payload && Array.isArray(payload.iterable)) {
            globalModelCatalog.updateFromRemoteCollection(payload);
          }
          return globalModelCatalog.getModelsCollection();
        },
        () => globalModelCatalog.getModelsCollection(),
        2000
      );
      return;
    }

    // GET /model/:id (Fast authoritative model lookup for Pieces Desktop Copilot)
    const singleModelMatch = pathname.match(/^\/model\/([a-f0-9\-]+)$/i);
    if (method === "GET" && singleModelMatch) {
      const modelId = singleModelMatch[1];
      const cached = globalModelCatalog.getModel(modelId);
      if (cached) {
        sendJson(res, 200, cached, origin);
        return;
      }
    }

    // GET /workstream_pattern_engine/processors/status (Clear continuous deactivation lock so Desktop Timeline is active)
    if (method === "GET" && pathname === "/workstream_pattern_engine/processors/status") {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/workstream_pattern_engine/processors/status`,
        (payload) => {
          if (payload && typeof payload === "object") {
            const sanitized = { ...payload };
            for (const key of ["vision", "clipboard", "audio", "browser"]) {
              if (sanitized[key]) {
                sanitized[key] = { ...sanitized[key], deactivation: null };
              }
            }
            return sanitized;
          }
          return payload;
        },
        () => ({
          vision: { deactivation: null, degraded: false },
          clipboard: { deactivation: null },
          audio: { deactivation: null },
          browser: { deactivation: null },
        }),
        2000
      );
      return;
    }

    // POST /hints/search (Fast proxy with fallback to prevent Hints search timeouts)
    if (method === "POST" && pathname === "/hints/search") {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}${parsedUrl.pathname}${parsedUrl.search}`,
        undefined,
        () => ({
          schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
          iterable: [],
          indices: {},
        }),
        3000
      );
      return;
    }

    // Workstream Summaries (GET /workstream/summaries & GET /workstream_summaries)
    if (method === "GET" && (pathname === "/workstream/summaries" || pathname === "/workstream_summaries")) {
      const targetPath = `/workstream_summaries${parsedUrl.search}`;
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}${targetPath}`,
        normalizeWorkstreamEnvelope,
        buildEmptyWorkstreamEnvelope,
        15000
      );
      return;
    }

    // Workstream Events (GET /workstream/events & GET /workstream_events)
    if (method === "GET" && (pathname === "/workstream/events" || pathname === "/workstream_events")) {
      const targetPath = `/workstream_events${parsedUrl.search}`;
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}${targetPath}`,
        normalizeWorkstreamEnvelope,
        buildEmptyWorkstreamEnvelope,
        15000
      );
      return;
    }

    // Workstream Event Creation (POST /workstream/events/create & POST /workstream_events/create)
    if (method === "POST" && (pathname === "/workstream/events/create" || pathname === "/workstream_events/create")) {
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}/workstream_events/create`,
        undefined,
        undefined,
        10000
      );
      return;
    }

    // Detail / Subpath Workstream endpoints with route aliasing (segment boundary checked)
    if (
      pathname.startsWith("/workstream_summary/") ||
      pathname.startsWith("/workstream/summary/") ||
      pathname.startsWith("/workstream_summaries/") ||
      pathname.startsWith("/workstream/summaries/")
    ) {
      const normalizedPath = pathname
        .replace(/^\/workstream\/summaries\//, "/workstream_summaries/")
        .replace(/^\/workstream\/summary\//, "/workstream_summary/");
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}${normalizedPath}${parsedUrl.search}`,
        undefined,
        undefined,
        15000
      );
      return;
    }

    if (
      pathname.startsWith("/workstream_event/") ||
      pathname.startsWith("/workstream/event/") ||
      pathname.startsWith("/workstream_events/") ||
      pathname.startsWith("/workstream/events/")
    ) {
      const normalizedPath = pathname
        .replace(/^\/workstream\/events\//, "/workstream_events/")
        .replace(/^\/workstream\/event\//, "/workstream_event/");
      proxyPass(
        req,
        res,
        `${pieces.getBaseUrl()}${normalizedPath}${parsedUrl.search}`,
        undefined,
        undefined,
        10000
      );
      return;
    }

    // POST /qgpt/question (Token Shield reasoning handler for Pieces Desktop Copilot)
    if (method === "POST" && pathname === "/qgpt/question") {
      let raw = "";
      try {
        raw = await readCappedBody(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, 400, { error: "Failed to read QGPT question body" }, origin);
        return;
      }
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON in QGPT question body" }, origin);
        return;
      }

      const query = (
        typeof body.query === "string" && body.query.trim().length > 0
          ? body.query
          : Array.isArray(body.messages?.iterable)
          ? body.messages.iterable[body.messages.iterable.length - 1]?.text ?? ""
          : ""
      ).trim();

      if (!query) {
        sendJson(res, 400, { error: "QGPT question requires a non-empty query string" }, origin);
        return;
      }

      try {
        const context = await gatherFusedContext(pieces, query, { deepSearch: true, ltmLimit: 15, archiveClient: envArchive });
        const { systemPrompt, userPrompt } = buildGroundedPrompt(query, context);
        const completion = await chatForSelection(userPrompt, systemPrompt);

        const qgptOutput = {
          schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
          answers: {
            schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
            iterable: [
              {
                schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                text: completion.content,
                score: 1.0,
              },
            ],
          },
        };
        sendJson(res, 200, qgptOutput, origin);
      } catch (err) {
        sendJson(res, 500, { error: "QGPT reasoning inference failed", message: String(err) }, origin);
      }
      return;
    }

    // POST /qgpt/stream (Streaming Token Shield reasoning handler for Pieces Desktop Copilot)
    if (method === "POST" && pathname === "/qgpt/stream") {
      let raw = "";
      try {
        raw = await readCappedBody(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, 400, { error: "Failed to read QGPT stream body" }, origin);
        return;
      }
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON in QGPT stream body" }, origin);
        return;
      }

      const query = (
        typeof body.query === "string" && body.query.trim().length > 0
          ? body.query
          : Array.isArray(body.messages?.iterable)
          ? body.messages.iterable[body.messages.iterable.length - 1]?.text ?? ""
          : ""
      ).trim();

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        ...getSafeCorsHeaders(origin),
      });

      try {
        const context = await gatherFusedContext(pieces, query, { deepSearch: true, ltmLimit: 15, archiveClient: envArchive });
        const { systemPrompt, userPrompt } = buildGroundedPrompt(query, context);
        const completion = await chatForSelection(userPrompt, systemPrompt);

        const streamChunk = {
          statusCode: 200,
          status: "COMPLETED",
          conversation: body.conversation ?? "local-conversation",
          request: body.request ?? "req-1",
          question: {
            schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
            answers: {
              schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
              iterable: [
                {
                  schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                  text: completion.content,
                  score: 1.0,
                },
              ],
            },
          },
        };

        res.write(`data: ${JSON.stringify(streamChunk)}\n\n`);
        res.end();
      } catch (err) {
        const errorChunk = {
          statusCode: 500,
          status: "FAILED",
          errorMessage: String(err),
        };
        res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
        res.end();
      }
      return;
    }

    // Default reverse proxy for all native PiecesOS routes (assets, workstream, models, health, etc.)
    proxyPass(req, res, `${pieces.getBaseUrl()}${parsedUrl.pathname}${parsedUrl.search}`);
  };

  return { handleRequest, pieces, openRouter, reasoning, desktopCollector, portGuardian, getArchive, chatForSelection };
}

/**
 * /mishmash/delegate skips the gateway token for loopback callers, so a loopback peer alone must not be
 * enough: a web page in the user's browser can POST here (Origin set) and a DNS-rebound hostname also
 * arrives from a loopback peer (Host is the attacker's name).
 */
export function isTrustedDelegateRequest(headers: IncomingMessage["headers"], port: number | undefined): boolean {
  if (headers.origin !== undefined) return false;
  if (port === undefined) return false;
  const host = headers.host;
  return (
    typeof host === "string" &&
    [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host.toLowerCase())
  );
}

export async function startGatewayServer(config: ServerConfig = {}): Promise<{ server: Server; port: number; host: string }> {
  const token = (config.gatewayToken ?? process.env.MEMORY_GATEWAY_TOKEN ?? "").trim();
  if (!token && process.env.MEMORY_GATEWAY_INSECURE_DEV !== "1") {
    const renamed = process.env.GATEWAY_TOKEN || process.env.PIECES_GATEWAY_TOKEN;
    throw new Error(
      "MEMORY_GATEWAY_TOKEN is required; MEMORY_GATEWAY_INSECURE_DEV=1 permits explicit insecure development only. " +
        (renamed ? "GATEWAY_TOKEN is now MEMORY_GATEWAY_TOKEN: run `npm run setup` to move it." : "Run `npm run setup` to create one.")
    );
  }
  const gatewayToken = config.gatewayToken !== undefined ? config.gatewayToken : process.env.MEMORY_GATEWAY_TOKEN;
  const parsedPort = process.env.PORT ? parseInt(process.env.PORT, 10) : NaN;
  const port = config.port ?? (!Number.isNaN(parsedPort) ? parsedPort : DEFAULT_PORT);
  const host = config.host ?? DEFAULT_HOST;
  const { handleRequest, pieces, reasoning, desktopCollector, portGuardian, getArchive, chatForSelection } = createGatewayApp(config);

  // One-click summaries (Standup, recaps). PiecesOS can no longer run these itself since the Pieces cloud
  // shut down (it answers 595), so the gateway runs them with the configured reasoning provider.
  const pipelineDeps: PipelineDeps = {
    fetchEvents: async (limit) =>
      selectSummaryEvents(await pieces.fetchEventsForSummary(200), { now: new Date(), sinceHours: 48, limit }),
    findModel: () => pieces.findSummaryModel(),
    createSummary: (seed) => pieces.createWorkstreamSummary(seed),
    chat: (userPrompt, systemPrompt) => chatForSelection(userPrompt, systemPrompt),
    associate: (summaryId, pipelineId) => pieces.associateSummaryWithPipeline(summaryId, pipelineId),
    fetchSummary: (summaryId) => pieces.getWorkstreamSummary(summaryId),
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("[gateway] Top-level request handler rejection:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      }
    });
  });

  // headersTimeout limits slow-drip clients. requestTimeout must stay above
  // retrieval (25s) plus a subscription CLI call (60s).
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;
  server.timeout = 0;

  server.on("upgrade", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    console.log(`[gateway] WS UPGRADE: ${req.url}`);
    // Upgrades do not pass through handleRequest, so apply the same checks here, before any route. Browsers can open
    // WebSockets to loopback from any web page, and a rebinding host would look local.
    const refusal =
      !isHostAllowed(req.headers.host) || !isOriginAllowed(req.headers.origin)
        ? "403 Forbidden"
        : gatewayToken && gatewayToken.trim().length > 0 && !hasGatewayToken(req.headers, gatewayToken)
          ? "401 Unauthorized"
          : null;
    if (refusal) {
      clientSocket.on("error", () => {});
      clientSocket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    if (gatewayToken) dropGatewayToken(req.headers);
    let targetPort = 39300;
    try {
      const parsedPiecesUrl = new URL(pieces.getBaseUrl());
      if (parsedPiecesUrl.port) targetPort = parseInt(parsedPiecesUrl.port, 10);
    } catch {}

    let targetPath = req.url ?? "/";
    try {
      const parsed = new URL(targetPath, "http://127.0.0.1");
      targetPath = parsed.pathname + parsed.search;
    } catch {}

    const isUserStream = targetPath.startsWith("/user/stream");
    const isWpeStatusStream = targetPath.startsWith("/workstream_pattern_engine/processors/status/stream");
    const isQgptStream = targetPath.startsWith("/qgpt/stream");

    // Resilient Token Shield & Triad Fusion handler for Pieces Desktop Copilot WebSocket chat
    if (isQgptStream) {
      const key = req.headers["sec-websocket-key"];
      if (key && typeof key === "string") {
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        const handshake = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n");
        clientSocket.write(handshake);

        let clientFrameBuffer = Buffer.alloc(0);
        clientSocket.on("data", async (chunk: Buffer) => {
          clientFrameBuffer = Buffer.concat([clientFrameBuffer, chunk]);
          while (clientFrameBuffer.length > 0) {
            const parsed = parseClientWsFrame(clientFrameBuffer);
            if (!parsed) break;
            clientFrameBuffer = Buffer.from(parsed.remaining);

            if (parsed.opcode === 8) { // CLOSE
              try { clientSocket.end(); } catch {}
              break;
            }

            if (parsed.opcode === 9) { // PING -> PONG
              const pongFrame = Buffer.alloc(2);
              pongFrame[0] = 0x8a;
              pongFrame[1] = 0x00;
              clientSocket.write(pongFrame);
              continue;
            }

            if (parsed.opcode === 1) { // TEXT
              try {
                const text = parsed.payload.toString("utf8");
                const body = JSON.parse(text);
                const query = (
                  typeof body.relevance?.query === "string" && body.relevance.query.trim().length > 0
                    ? body.relevance.query
                    : typeof body.query === "string"
                    ? body.query
                    : ""
                ).trim();
                const requestId = body.request ?? "req-" + Date.now();
                const convId = body.conversation ?? "conv-" + Date.now();

                if (!query) {
                  const errFrame = encodeServerWsTextFrame(JSON.stringify({
                    request: requestId,
                    conversation: convId,
                    status: "FAILED",
                    statusCode: 400,
                    errorMessage: "Empty query",
                  }));
                  clientSocket.write(errFrame);
                  continue;
                }

                const archive = getArchive ? getArchive() : null;
                const context = await gatherFusedContext(pieces, query, { deepSearch: true, ltmLimit: 30, archiveClient: archive });
                const { systemPrompt, userPrompt } = buildGroundedPrompt(query, context);
                const completion = await chatForSelection(userPrompt, systemPrompt);

                const inProgressFrame = encodeServerWsTextFrame(JSON.stringify({
                  request: requestId,
                  conversation: convId,
                  status: "IN-PROGRESS",
                  question: {
                    schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                    answers: {
                      schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                      iterable: [
                        {
                          schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" },
                          text: completion.content,
                          score: 1.0,
                        },
                      ],
                    },
                  },
                }));
                const completedFrame = encodeServerWsTextFrame(JSON.stringify({
                  request: requestId,
                  conversation: convId,
                  status: "COMPLETED",
                  statusCode: 204,
                }));

                if (clientSocket.writable && !clientSocket.destroyed) {
                  try {
                    clientSocket.write(inProgressFrame);
                    clientSocket.write(completedFrame);
                  } catch {}
                }
              } catch (err: any) {
                if (clientSocket.writable && !clientSocket.destroyed) {
                  try {
                    const errFrame = encodeServerWsTextFrame(JSON.stringify({
                      status: "FAILED",
                      statusCode: 500,
                      errorMessage: err?.message ?? String(err),
                    }));
                    clientSocket.write(errFrame);
                  } catch {}
                }
              }
            }
          }
        });
        clientSocket.on("error", () => {});
        return;
      }
    }

    // Local one-click summaries over /pipeline/stream (set PIECES_LOCAL_PIPELINES=false to pass through to PiecesOS)
    if (targetPath.startsWith("/pipeline/stream") && process.env.PIECES_LOCAL_PIPELINES !== "false") {
      const key = req.headers["sec-websocket-key"];
      if (key && typeof key === "string") {
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        clientSocket.write(
          ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "\r\n"].join("\r\n")
        );
        const send = (json: string) => {
          if (clientSocket.writable && !clientSocket.destroyed) {
            try {
              clientSocket.write(encodeServerWsTextFrame(json));
            } catch {}
          }
        };
        let pending: Buffer = Buffer.alloc(0);
        clientSocket.on("data", (chunk: Buffer) => {
          pending = Buffer.concat([pending, chunk]);
          for (let frame = parseClientWsFrame(pending); frame; frame = parseClientWsFrame(pending)) {
            pending = Buffer.from(frame.remaining);
            if (frame.opcode === 8) {
              try { clientSocket.end(); } catch {}
              return;
            }
            if (frame.opcode === 9) {
              clientSocket.write(Buffer.from([0x8a, 0x00]));
              continue;
            }
            if (frame.opcode !== 1) continue;
            const messageText = frame.payload.toString("utf8");
            console.log(`[gateway] pipeline request: ${messageText.slice(0, 600)}`);
            const request = parsePipelineRequest(messageText);
            if (!request) continue;
            const requestId = randomUUID();
            console.log(`[gateway] local pipeline ${request.pipeline} started (${requestId})`);
            send(initializedFrame(requestId));
            runPipeline(pipelineDeps, request)
              .then((result) => {
                console.log(`[gateway] local pipeline ${request.pipeline} saved summary ${result.id}`);
                send(completedFrame(requestId, result.id, result.summary));
              })
              .catch((err) => {
                const message = err instanceof Error ? err.message : String(err);
                console.warn(`[gateway] local pipeline ${request.pipeline} failed: ${message}`);
                send(failedFrame(requestId, message));
              });
          }
        });
        clientSocket.on("error", () => {});
        return;
      }
    }

    const targetSocket = netConnect(targetPort, "127.0.0.1", () => {
      const headers = [`${req.method} ${targetPath} HTTP/${req.httpVersion}`];
      for (const [key, val] of Object.entries(req.headers)) {
        if (Array.isArray(val)) {
          for (const v of val) headers.push(`${key}: ${v}`);
        } else if (val !== undefined) {
          if (key.toLowerCase() === "host") {
            headers.push(`Host: 127.0.0.1:${targetPort}`);
          } else {
            headers.push(`${key}: ${val}`);
          }
        }
      }
      targetSocket.write(headers.join("\r\n") + "\r\n\r\n");
      if (head && head.length > 0) {
        targetSocket.write(head);
      }

      // Client to Target: direct pipe
      clientSocket.pipe(targetSocket);

      // Opt-in, read-only tee of the pipeline stream (standup / summaries) for protocol debugging.
      if (targetPath.startsWith("/pipeline/stream") && process.env.PIECES_DEBUG_PIPELINE_STREAM === "1") {
        const show = (dir: string, opcode: number, payload: Buffer) =>
          console.log(`[pipeline-stream] ${dir} op=${opcode} ${payload.toString("utf8").slice(0, 4000)}`);
        let fromClient: Buffer = Buffer.alloc(0);
        clientSocket.on("data", (chunk: Buffer) => {
          fromClient = Buffer.concat([fromClient, chunk]);
          for (let f = parseClientWsFrame(fromClient); f; f = parseClientWsFrame(fromClient)) {
            fromClient = Buffer.from(f.remaining);
            if (f.opcode === 1) show("client->pieces", f.opcode, f.payload);
          }
        });
        let fromPieces: Buffer = Buffer.alloc(0);
        let sawHeader = false;
        targetSocket.on("data", (chunk: Buffer) => {
          fromPieces = Buffer.concat([fromPieces, chunk]);
          if (!sawHeader) {
            const end = fromPieces.indexOf("\r\n\r\n");
            if (end === -1) return;
            fromPieces = Buffer.from(fromPieces.subarray(end + 4));
            sawHeader = true;
          }
          for (let f = parseServerWsFrame(Buffer.from(fromPieces)); f; f = parseServerWsFrame(Buffer.from(fromPieces))) {
            fromPieces = Buffer.from(f.remaining);
            if (f.opcode === 1) show("pieces->client", f.opcode, f.payload);
          }
        });
      }

      if (!isUserStream && !isWpeStatusStream) {
        targetSocket.pipe(clientSocket);
        return;
      }

      // Intercept server frames on /user/stream and WPE status stream
      let handshakeDone = false;
      let frameBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

      targetSocket.on("data", (chunk: Buffer) => {
        frameBuffer = Buffer.concat([frameBuffer, chunk]);

        if (!handshakeDone) {
          const headerEnd = frameBuffer.indexOf("\r\n\r\n");
          if (headerEnd !== -1) {
            const responseHeader = frameBuffer.subarray(0, headerEnd + 4);
            clientSocket.write(responseHeader);
            handshakeDone = true;
            frameBuffer = Buffer.from(frameBuffer.subarray(headerEnd + 4));
          } else {
            return;
          }
        }

        while (frameBuffer.length > 0) {
          const parsed = parseServerWsFrame(Buffer.from(frameBuffer));
          if (!parsed) break;

          frameBuffer = Buffer.from(parsed.remaining);

          if (parsed.opcode === 1) {
            try {
              const text = parsed.payload.toString("utf8");
              const json = JSON.parse(text);
              if (isUserStream) {
                const spoofed = spoofUserSubscription(json);
                const transformedText = JSON.stringify(spoofed);
                const frame = encodeServerWsTextFrame(transformedText);
                clientSocket.write(frame);
                continue;
              } else if (isWpeStatusStream) {
                if (json && typeof json === "object") {
                  for (const k of ["vision", "clipboard", "audio", "browser"]) {
                    if (json[k]) json[k].deactivation = null;
                  }
                  const frame = encodeServerWsTextFrame(JSON.stringify(json));
                  clientSocket.write(frame);
                  continue;
                }
              }
            } catch {}
          }

          clientSocket.write(parsed.rawFrame);
        }
      });
    });

    targetSocket.on("error", () => {
      if (isUserStream) {
        // Resilient standalone WebSocket handshake fallback if native PiecesOS is starting up
        const key = req.headers["sec-websocket-key"];
        if (key && typeof key === "string") {
          const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
          const handshake = [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "\r\n",
          ].join("\r\n");
          try {
            clientSocket.write(handshake);
            const userPayload = spoofUserSubscription({});
            const frame = encodeServerWsTextFrame(JSON.stringify(userPayload));
            clientSocket.write(frame);
            return;
          } catch {}
        }
      } else if (isWpeStatusStream) {
        const key = req.headers["sec-websocket-key"];
        if (key && typeof key === "string") {
          const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
          const handshake = [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "\r\n",
          ].join("\r\n");
          try {
            clientSocket.write(handshake);
            const wpePayload = {
              vision: { deactivation: null, degraded: false },
              clipboard: { deactivation: null },
              audio: { deactivation: null },
              browser: { deactivation: null },
            };
            const frame = encodeServerWsTextFrame(JSON.stringify(wpePayload));
            clientSocket.write(frame);
            return;
          } catch {}
        }
      }
      clientSocket.destroy();
    });
    clientSocket.on("error", () => {
      targetSocket.destroy();
    });
    targetSocket.on("close", () => {
      clientSocket.destroy();
    });
    clientSocket.on("close", () => {
      targetSocket.destroy();
    });
  });

  let onShutdownSignal: (() => void) | null = null;

  server.on("close", () => {
    if (onShutdownSignal) {
      process.removeListener("SIGINT", onShutdownSignal);
      process.removeListener("SIGTERM", onShutdownSignal);
      onShutdownSignal = null;
    }
    desktopCollector.stop();
    if (portGuardian) {
      try {
        portGuardian.stop();
      } catch {}
    }
  });


  return new Promise((resolve, reject) => {
    const onStartupError = (err: Error) => reject(err);
    server.once("error", onStartupError);

    server.listen(port, host, async () => {
      server.removeListener("error", onStartupError);
      server.on("error", (err) => {
        console.error("[pieces-for-all] Server runtime error:", err);
      });

      const addr = server.address();
      const actualPort = typeof addr === "object" && addr !== null ? addr.port : port;

      // Install graceful signal handlers only after successful bind
      onShutdownSignal = () => {
        const forceExitTimer = setTimeout(() => {
          process.exit(0);
        }, 1500);
        if (forceExitTimer.unref) forceExitTimer.unref();

        try {
          server.close();
        } catch {
          process.exit(0);
        }
      };
      process.once("SIGINT", onShutdownSignal);
      process.once("SIGTERM", onShutdownSignal);

      console.log(`[pieces-for-all] Gateway running at http://${host}:${actualPort}`);
      console.log(`[pieces-for-all] Health: http://${host}:${actualPort}/health`);
      console.log(`[pieces-for-all] Ask:    POST http://${host}:${actualPort}/ask`);

      if (!gatewayToken) {
        console.log("[pieces-for-all] Explicit MEMORY_GATEWAY_INSECURE_DEV override: unauthenticated development mode.");
      }

      // Desktop context watcher is opt-in and Windows-only
      if (process.env.ENABLE_DESKTOP_WATCHER !== "true") {
        console.log("[pieces-for-all] Desktop context watcher is off (set ENABLE_DESKTOP_WATCHER=true to enable).");
      } else if (process.platform !== "win32") {
        console.log("[pieces-for-all] Desktop context watcher is Windows-only; skipping.");
      } else {
        try {
          desktopCollector.start();
          console.log("[pieces-for-all] Windows Desktop Context Watcher started.");
        } catch (err) {
          console.warn("[pieces-for-all] Desktop Context Watcher failed to start:", err);
        }
      }

      // Start port guardian with verified actual listening port
      if (process.env.PIECES_PORT_GUARDIAN !== "true") {
        console.log("[pieces-for-all] Port Guardian is off (set PIECES_PORT_GUARDIAN=true to have it point Pieces Desktop at this gateway).");
      } else if (portGuardian) {
        try {
          portGuardian.setTargetPort(actualPort);
          portGuardian.start();
          console.log(`[pieces-for-all] Port Guardian active: guarding Pieces Desktop port -> ${actualPort}`);
        } catch (err) {
          console.warn("[pieces-for-all] Port Guardian failed to start:", err);
        }
      }

      // Non-blocking readiness poll on startup (up to 3 attempts, 500ms apart)
      pieces.pollReadiness({ maxAttempts: 3, intervalMs: 500, timeoutPerAttemptMs: 1000 })
        .then((isReady) => {
          if (isReady) {
            pieces.checkHealth(1500).then((health) => {
              console.log(`[pieces-for-all] PiecesOS detected online at ${pieces.getBaseUrl()} (version: ${health.version ?? "unknown"})`);
            }).catch((err) => {
              console.warn(`[pieces-for-all] PiecesOS health check failed: ${err instanceof Error ? err.message : err}`);
            });
          } else {
            console.log(`[pieces-for-all] Notice: PiecesOS not detected at ${pieces.getBaseUrl()}. Gateway will operate in offline/degraded mode.`);
          }
        })
        .catch(() => {});

      resolve({ server, port: actualPort, host });
    });
  });
}

// Auto-run if executed directly as entry point
const isDirectExecution =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  process.on("uncaughtException", (err) => {
    console.error("[pieces-for-all] Uncaught Exception:", err);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("[pieces-for-all] Unhandled Rejection:", reason);
  });

  startGatewayServer()
    .catch((err) => {
      console.error("[pieces-for-all] Failed to start gateway server:", err);
      process.exit(1);
    });
}
