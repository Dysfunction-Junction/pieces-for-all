/**
 * Live End-to-End Verification Script
 *
 * Starts a local gateway server instance and exercises real HTTP routes:
 * 1. GET  /health - verifies PiecesOS health and OpenRouter key configuration
 * 2. POST /ask    - exercises the full pipeline (memory retrieval + reasoning)
 *
 * Properly exits with code 1 if any assertion fails.
 * Explicitly marks checks as PASSED, FAILED, or SKIPPED.
 */

import { startGatewayServer } from "../src/server.js";
import { PiecesClient } from "../src/pieces.js";
import { OpenRouterClient } from "../src/openrouter.js";
import { loadEnv } from "../src/env.js";
import { wrapOpenRouter } from "../src/reasoning.js";

loadEnv();

async function runE2E() {
  console.log("=================================================");
  console.log("       Pieces For All - Live E2E Verification    ");
  console.log("=================================================\n");

  const pieces = new PiecesClient();
  const openRouter = new OpenRouterClient();

  // 1. Direct PiecesOS Probe
  console.log(`[1] Probing PiecesOS at ${pieces.getBaseUrl()}...`);
  const piecesHealth = await pieces.checkHealth(2000);
  console.log(`    Status:  ${piecesHealth.status.toUpperCase()}`);
  console.log(`    Healthy: ${piecesHealth.ok}`);
  if (piecesHealth.version) console.log(`    Version: ${piecesHealth.version}`);

  if (piecesHealth.ok) {
    console.log("    Retrieving a bounded recent-work context (no full-library snapshot)...");
    const context = await pieces.gatherContext("What have I been working on recently?", {
      signal: AbortSignal.timeout(25_000),
    });
    console.log(`    Retrieval: ${context.retrievalStatus}`);
    console.log(`    Assets:    ${context.sourcesStatus.assets.status} (${context.sourcesStatus.assets.count})`);
    console.log(`    Events:    ${context.sourcesStatus.events.status} (${context.sourcesStatus.events.count})`);
    console.log(`    Summaries: ${context.sourcesStatus.summaries.status} (${context.sourcesStatus.summaries.count})`);
    if (context.errors?.length) {
      console.log(`    Retrieval notes: ${context.errors.join(" | ").slice(0, 300)}`);
    }
    if (context.retrievalStatus === "failed" || context.retrievalStatus === "offline") {
      throw new Error(`PiecesOS is healthy but memory retrieval failed (${context.retrievalStatus})`);
    }
    if (context.snippets.length === 0) {
      throw new Error("PiecesOS is healthy but the bounded search returned no memory snippets");
    }
    console.log(`    ✓ Retrieved ${context.snippets.length} local memory snippets.`);
  }

  // 2. OpenRouter Probe
  const hasKey = openRouter.hasApiKey();
  console.log(`\n[2] Probing OpenRouter configuration...`);
  console.log(`    Model:            ${openRouter.getModel()}`);
  console.log(`    API Key Present:  ${hasKey}`);

  // 3. Start ephemeral Gateway Server for real HTTP testing
  console.log(`\n[3] Starting ephemeral Gateway Server on loopback...`);
  const { server, port, host } = await startGatewayServer({
    port: 0, // OS assigns random available port
    piecesClient: pieces,
    openRouterClient: openRouter,
    // This probe always exercises the OpenRouter path. Subscription CLIs are covered by unit tests.
    reasoningClient: wrapOpenRouter(openRouter),
  });
  console.log(`    Gateway listening at http://${host}:${port}`);

  try {
    const gatewayToken = process.env.GATEWAY_TOKEN ?? process.env.PIECES_GATEWAY_TOKEN;
    const authHeaders: Record<string, string> = gatewayToken && gatewayToken.trim().length > 0
      ? { Authorization: `Bearer ${gatewayToken.trim()}` }
      : {};

    // 4. Test GET /health over HTTP
    console.log(`\n[4] Testing GET http://${host}:${port}/health...`);
    const healthRes = await fetch(`http://${host}:${port}/health`, {
      headers: { ...authHeaders },
    });
    if (!healthRes.ok) {
      throw new Error(`GET /health failed with HTTP ${healthRes.status}`);
    }
    const healthData = (await healthRes.json()) as any;
    console.log(`    Response status: ${healthData.status}`);
    console.log(`    PiecesOS reported: ${healthData.piecesOs?.status}`);
    console.log(`    OpenRouter key configured: ${healthData.openRouter?.keyConfigured}`);

    // Verify key is not leaked in health JSON
    const rawHealthJson = JSON.stringify(healthData);
    if (process.env.OPENROUTER_API_KEY && rawHealthJson.includes(process.env.OPENROUTER_API_KEY)) {
      throw new Error("SECURITY FAILURE: Real API key was found in /health response!");
    }
    console.log("    ✓ Health check verified (zero key leakage).");

    // 5. Test POST /ask over HTTP
    console.log(`\n[5] Testing POST http://${host}:${port}/ask...`);
    const askPayload = { query: "What did I work on recently?" };

    const askRes = await fetch(`http://${host}:${port}/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(askPayload),
    });

    if (!hasKey) {
      if (askRes.status !== 503) {
        throw new Error(`Expected HTTP 503 for missing key, got HTTP ${askRes.status}`);
      }
      const errData = (await askRes.json()) as any;
      if (errData.code !== "MISSING_API_KEY") {
        throw new Error(`Expected code MISSING_API_KEY, got ${errData.code}`);
      }
      console.log("    ✓ Correctly rejected with HTTP 503 (MISSING_API_KEY).");
      console.log("\n=================================================");
      console.log("RESULT: Local Gateway verified successfully.");
      if (piecesHealth.ok) {
        console.log(`[VERIFIED] PiecesOS connected & healthy on ${pieces.getBaseUrl()}`);
      } else {
        console.log(`[SKIPPED] PiecesOS was offline on ${pieces.getBaseUrl()} (degraded path verified).`);
      }
      console.log("[SKIPPED] Live OpenRouter LLM call skipped because OPENROUTER_API_KEY is not set.");
      console.log("To run live reasoning: set OPENROUTER_API_KEY=your_key and rerun npm run e2e.");
      console.log("=================================================");
      return;
    }

    // If key is present, verify 200 response and non-empty answer
    if (!askRes.ok) {
      const errBody = await askRes.text();
      throw new Error(`POST /ask failed with HTTP ${askRes.status}: ${errBody}`);
    }

    const askData = (await askRes.json()) as any;
    if (typeof askData.answer !== "string" || askData.answer.trim().length === 0) {
      throw new Error("Verification failure: 'answer' in response was empty or non-string");
    }

    console.log(`    Answer received (${askData.answer.length} chars)`);
    console.log(`    Pieces connected: ${askData.piecesConnected}`);
    console.log(`    Sources retrieved: ${askData.sources?.length ?? 0}`);
    console.log(`    Model: ${askData.model}`);

    console.log("\n=================================================");
    if (askData.piecesConnected && askData.contextSupplied) {
      console.log("RESULT: PASSED. Live Gateway, PiecesOS memory retrieval, and OpenRouter verified.");
    } else if (askData.piecesConnected) {
      console.log("RESULT: PASSED. Live Gateway and OpenRouter verified; PiecesOS connected (no matching notes found).");
    } else {
      console.log("RESULT: PASSED (Degraded Mode). Live Gateway and OpenRouter verified; PiecesOS offline (general knowledge fallback verified).");
    }
    console.log("=================================================");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runE2E().catch((err) => {
  console.error("\n❌ E2E VERIFICATION FAILED:", err);
  process.exitCode = 1;
});
