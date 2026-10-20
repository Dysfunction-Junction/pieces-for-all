/**
 * Reasoning providers for the local gateway.
 *
 * openrouter — metered API key (OPENROUTER_API_KEY)
 * claude     — Claude Pro/Max subscription via the official Claude Code CLI
 * codex        — ChatGPT Plus/Pro subscription via the official Codex CLI
 * antigravity — Antigravity subscription via the official agy CLI
 * auto        — a signed-in subscription CLI, then the OpenRouter key
 */

import { OpenRouterClient, type CompletionOptions, type OpenRouterResponse } from "./openrouter.js";
import { defaultCredentialCheck, SubscriptionCliClient, type SubscriptionProvider } from "./subscription.js";
import { TriadFusionClient } from "./triad-fusion.js";

export type ReasoningProvider = "openrouter" | SubscriptionProvider | "triad";

export interface ReasoningClient {
  readonly provider: ReasoningProvider;
  readonly billing: "api-key" | "subscription";
  hasCredentials(): boolean;
  getModel(): string;
  chat(prompt: string, systemPrompt?: string, options?: CompletionOptions): Promise<OpenRouterResponse>;
}

export interface ProviderInfo {
  id: ReasoningProvider;
  name: string;
  type: "subscription" | "api-key";
  available: boolean;
  cost: string;
  command?: string;
  model: string;
  tokenShield: string;
}

export function getProviderCatalog(openRouter: OpenRouterClient): ProviderInfo[] {
  return [
    {
      id: "triad",
      name: "Triad Fusion (Autonomous Failover: Claude Pro -> ChatGPT Plus Codex -> Antigravity)",
      type: "subscription",
      available:
        defaultCredentialCheck("claude") ||
        defaultCredentialCheck("codex") ||
        defaultCredentialCheck("antigravity") ||
        openRouter.hasApiKey(),
      cost: "$0 incremental (Triad High-Availability)",
      command: "claude / codex / agy",
      model: "triad-fusion",
      tokenShield: "Zero-Token MCP Stripper + Ephemeral Read-Only Sandbox + Auto Failover",
    },
    {
      id: "claude",
      name: "Claude Pro / Max (CLI)",
      type: "subscription",
      available: defaultCredentialCheck("claude"),
      cost: "$0 incremental (Included in Claude Pro)",
      command: "claude -p",
      model: process.env.CLAUDE_MODEL ?? "claude-subscription",
      tokenShield: "Zero-Token MCP Stripper + Setting Sources Bypassed (~576k tokens saved)",
    },
    {
      id: "codex",
      name: "ChatGPT Plus / Pro (Codex CLI)",
      type: "subscription",
      available: defaultCredentialCheck("codex"),
      cost: "$0 incremental (Included in ChatGPT Plus)",
      command: "codex exec",
      model: process.env.CODEX_MODEL ?? "codex-subscription",
      tokenShield: "Ephemeral Read-Only Sandbox + Stdin Piped",
    },
    {
      id: "antigravity",
      name: "Google Antigravity (AGY CLI)",
      type: "subscription",
      available: defaultCredentialCheck("antigravity"),
      cost: "$0 incremental (Included in Antigravity)",
      command: "agy plan",
      model: process.env.ANTIGRAVITY_MODEL ?? "antigravity-subscription",
      tokenShield: "Plan Mode Sandbox + Bounded Timeout",
    },
    {
      id: "openrouter",
      name: "OpenRouter (BYOK API Key)",
      type: "api-key",
      available: openRouter.hasApiKey(),
      cost: "Metered per token (User Key)",
      model: openRouter.getModel(),
      tokenShield: "Bounded 12-Event Window + Excerpt Caps",
    },
  ];
}

export function buildReasoningClient(
  provider: ReasoningProvider,
  openRouter: OpenRouterClient,
  model?: string
): ReasoningClient {
  if (provider === "triad") {
    return new TriadFusionClient({ openRouter });
  }
  if (provider === "openrouter") {
    if (model) openRouter.setModel(model);
    return wrapOpenRouter(openRouter);
  }
  return new SubscriptionCliClient({ provider, model });
}

export function wrapOpenRouter(client: OpenRouterClient): ReasoningClient {
  return {
    provider: "openrouter",
    billing: "api-key",
    hasCredentials: () => client.hasApiKey(),
    getModel: () => client.getModel(),
    chat: (prompt, systemPrompt, options) => client.chat(prompt, systemPrompt, options),
  };
}

export function resolveReasoningClient(
  openRouter: OpenRouterClient,
  env: NodeJS.ProcessEnv = process.env
): ReasoningClient {
  const raw = (env.REASONING_PROVIDER ?? "openrouter").trim().toLowerCase();

  if (raw === "openrouter" || raw.length === 0) {
    return wrapOpenRouter(openRouter);
  }

  if (raw === "claude" || raw === "codex" || raw === "antigravity") {
    return new SubscriptionCliClient({ provider: raw });
  }

  if (raw === "auto" || raw === "triad" || raw === "fusion") {
    return new TriadFusionClient({ openRouter });
  }

  throw new Error(
    `Unknown REASONING_PROVIDER '${raw}'. Use openrouter, claude, codex, antigravity, triad, or auto.`
  );
}
