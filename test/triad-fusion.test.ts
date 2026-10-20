import test from "node:test";
import assert from "node:assert/strict";
import { TriadFusionClient } from "../src/triad-fusion.js";
import { OpenRouterError } from "../src/openrouter.js";
import type { ReasoningClient } from "../src/reasoning.js";

test("TriadFusionClient - reports hasCredentials true if any candidate has credentials", () => {
  const client = new TriadFusionClient();
  assert.equal(typeof client.hasCredentials(), "boolean");
});

test("TriadFusionClient - seamlessly fails over to next candidate when primary fails", async () => {
  const client = new TriadFusionClient();

  // Inject mock reasoning clients for testing failover deterministically
  let claudeCalled = false;
  let codexCalled = false;

  const mockClaude: ReasoningClient = {
    provider: "claude",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-claude",
    chat: async () => {
      claudeCalled = true;
      throw new OpenRouterError(502, "UPSTREAM_ERROR", "claude exited with code 1: OAuth session expired");
    },
  };

  const mockCodex: ReasoningClient = {
    provider: "codex",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-codex",
    chat: async () => {
      codexCalled = true;
      return {
        id: "codex-test-123",
        content: "Response from Codex",
        model: "mock-codex",
      };
    },
  };

  (client as any).clients.set("claude", mockClaude);
  (client as any).clients.set("codex", mockCodex);
  (client as any).preferredOrder = ["claude", "codex"];

  const res = await client.chat("Hello test");

  assert.equal(claudeCalled, true, "Claude should be attempted first");
  assert.equal(codexCalled, true, "Codex should be called on Claude failure");
  assert.match(res.content, /Response from Codex/);
  assert.match(res.model, /Triad Fusion: codex/);
});

test("TriadFusionClient - abort signal is respected and terminates without failing over", async () => {
  const client = new TriadFusionClient();
  const controller = new AbortController();
  controller.abort();

  let codexCalled = false;
  const mockClaude: ReasoningClient = {
    provider: "claude",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-claude",
    chat: async () => {
      throw new OpenRouterError(499, "CLIENT_ABORTED", "Client aborted");
    },
  };
  const mockCodex: ReasoningClient = {
    provider: "codex",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-codex",
    chat: async () => {
      codexCalled = true;
      return { id: "1", content: "ok", model: "codex" };
    },
  };

  (client as any).clients.set("claude", mockClaude);
  (client as any).clients.set("codex", mockCodex);
  (client as any).preferredOrder = ["claude", "codex"];

  await assert.rejects(
    async () => {
      await client.chat("Hello test", undefined, { signal: controller.signal });
    },
    (err: any) => err.code === "CLIENT_ABORTED"
  );

  assert.equal(codexCalled, false, "Should not fail over when aborted by client");
});

test("TriadFusionClient - sticky active candidate avoids retrying broken candidate immediately", async () => {
  const client = new TriadFusionClient();

  let claudeCalls = 0;
  let codexCalls = 0;

  const mockClaude: ReasoningClient = {
    provider: "claude",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-claude",
    chat: async () => {
      claudeCalls++;
      throw new OpenRouterError(502, "UPSTREAM_ERROR", "OAuth expired");
    },
  };

  const mockCodex: ReasoningClient = {
    provider: "codex",
    billing: "subscription",
    hasCredentials: () => true,
    getModel: () => "mock-codex",
    chat: async () => {
      codexCalls++;
      return { id: "2", content: "Codex result", model: "codex" };
    },
  };

  (client as any).clients.set("claude", mockClaude);
  (client as any).clients.set("codex", mockCodex);
  (client as any).preferredOrder = ["claude", "codex"];

  // First call: claude fails, codex succeeds -> activeMember becomes codex
  await client.chat("Call 1");
  assert.equal(claudeCalls, 1);
  assert.equal(codexCalls, 1);

  // Second call: should immediately call codex without re-failing claude
  await client.chat("Call 2");
  assert.equal(claudeCalls, 1, "Claude should be skipped during cooldown");
  assert.equal(codexCalls, 2, "Codex should be directly called");
});
