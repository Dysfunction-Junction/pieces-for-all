/**
 * Autonomous Multi-Agent Triad Fusion Reasoning Provider
 *
 * Implements high-availability, zero-downtime reasoning across:
 *   1. Claude Code CLI (Claude 3.7 Sonnet via Claude Pro)
 *   2. OpenAI Codex CLI (gpt-6-luna/astra via ChatGPT Plus)
 *   3. Google Antigravity CLI (AGY CLI via Google subscription)
 *   4. OpenRouter BYOK (Metered fallback / safety net)
 *
 * When any provider hits session expiration, rate limits, or crashes,
 * Triad Fusion instantly and seamlessly fails over to the next healthy
 * provider in the chain with ZERO downtime and ZERO prompt token bloat.
 */

import {
  OpenRouterClient,
  OpenRouterError,
  sanitizeDiagnostics,
  type CompletionOptions,
  type OpenRouterResponse,
} from "./openrouter.js";
import {
  SubscriptionCliClient,
  defaultCredentialCheck,
  type SubscriptionProvider,
} from "./subscription.js";
import type { ReasoningClient } from "./reasoning.js";

export type TriadMember = SubscriptionProvider | "openrouter";

export interface TriadMemberStatus {
  member: TriadMember;
  name: string;
  hasCredentials: boolean;
  healthy: boolean;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  successCount: number;
}

export interface TriadFusionOptions {
  openRouter?: OpenRouterClient;
  preferredOrder?: TriadMember[];
  cooldownMs?: number;
}

export class TriadFusionClient implements ReasoningClient {
  readonly provider = "claude" as const; // for compatibility with interfaces expecting SubscriptionProvider
  readonly billing = "subscription" as const;

  private readonly openRouter?: OpenRouterClient;
  private readonly clients = new Map<TriadMember, ReasoningClient>();
  private readonly preferredOrder: TriadMember[];
  private readonly cooldownMs: number;

  private activeMember: TriadMember | null = null;
  private readonly memberHealth = new Map<
    TriadMember,
    {
      lastFailureAt: number | null;
      lastFailureReason: string | null;
      successCount: number;
    }
  >();

  constructor(options: TriadFusionOptions = {}) {
    this.openRouter = options.openRouter;
    this.preferredOrder = options.preferredOrder ?? ["claude", "codex", "antigravity", "openrouter"];
    this.cooldownMs = options.cooldownMs ?? 10 * 60 * 1000; // 10 min cooldown on failed member

    // Initialize member health records
    for (const member of this.preferredOrder) {
      this.memberHealth.set(member, {
        lastFailureAt: null,
        lastFailureReason: null,
        successCount: 0,
      });
    }

    // Initialize underlying clients
    this.clients.set("claude", new SubscriptionCliClient({ provider: "claude" }));
    this.clients.set("codex", new SubscriptionCliClient({ provider: "codex" }));
    this.clients.set("antigravity", new SubscriptionCliClient({ provider: "antigravity" }));
    if (this.openRouter) {
      this.clients.set("openrouter", {
        provider: "openrouter",
        billing: "api-key",
        hasCredentials: () => Boolean(this.openRouter?.hasApiKey()),
        getModel: () => this.openRouter?.getModel() ?? "openrouter",
        chat: (p, s, o) => this.openRouter!.chat(p, s, o),
      });
    }
  }

  public hasCredentials(): boolean {
    for (const member of this.preferredOrder) {
      const client = this.clients.get(member);
      if (client?.hasCredentials()) return true;
    }
    return false;
  }

  public getModel(): string {
    const current = this.activeMember ?? this.preferredOrder[0];
    const client = this.clients.get(current);
    const subModel = client ? client.getModel() : "auto";
    return `triad-fusion [${current}: ${subModel}]`;
  }

  public getStatus(): TriadMemberStatus[] {
    const now = Date.now();
    return this.preferredOrder.map((member) => {
      const client = this.clients.get(member);
      const health = this.memberHealth.get(member)!;
      const isCooldown = health.lastFailureAt !== null && now - health.lastFailureAt < this.cooldownMs;
      const hasCreds = Boolean(client?.hasCredentials());

      let displayName = member.toUpperCase();
      if (member === "claude") displayName = "Claude 3.7 Sonnet (Claude Pro)";
      if (member === "codex") displayName = "OpenAI Codex (ChatGPT Plus)";
      if (member === "antigravity") displayName = "Google Antigravity (AGY)";
      if (member === "openrouter") displayName = "OpenRouter (BYOK Key)";

      return {
        member,
        name: displayName,
        hasCredentials: hasCreds,
        healthy: hasCreds && !isCooldown,
        lastFailureAt: health.lastFailureAt ? new Date(health.lastFailureAt).toISOString() : null,
        lastFailureReason: health.lastFailureReason,
        successCount: health.successCount,
      };
    });
  }

  /**
   * Resets cooldown on a member so it will be retried immediately
   */
  public resetCooldown(member?: TriadMember): void {
    if (member) {
      const h = this.memberHealth.get(member);
      if (h) {
        h.lastFailureAt = null;
        h.lastFailureReason = null;
      }
    } else {
      for (const h of this.memberHealth.values()) {
        h.lastFailureAt = null;
        h.lastFailureReason = null;
      }
    }
  }

  /**
   * Selects candidate members in priority order.
   * If an active member is known healthy, try it first; otherwise follow preferredOrder,
   * skipping members currently in failure cooldown unless all are in cooldown.
   */
  private getCandidateOrder(): TriadMember[] {
    const now = Date.now();
    const available = this.preferredOrder.filter((m) => {
      const client = this.clients.get(m);
      return client && client.hasCredentials();
    });

    if (available.length === 0) return [];

    // Filter out candidates currently in cooldown
    const healthyCandidates = available.filter((m) => {
      const health = this.memberHealth.get(m);
      if (!health || health.lastFailureAt === null) return true;
      return now - health.lastFailureAt >= this.cooldownMs;
    });

    const candidates = healthyCandidates.length > 0 ? healthyCandidates : available;

    // If activeMember is in candidates, prioritize it
    if (this.activeMember && candidates.includes(this.activeMember)) {
      return [this.activeMember, ...candidates.filter((m) => m !== this.activeMember)];
    }

    return candidates;
  }

  public async chat(
    prompt: string,
    systemPrompt?: string,
    options: CompletionOptions = {}
  ): Promise<OpenRouterResponse> {
    const candidates = this.getCandidateOrder();

    if (candidates.length === 0) {
      throw new OpenRouterError(
        503,
        "NO_TRIAD_MEMBERS_AVAILABLE",
        "No Triad member credentials found. Please sign in with Claude Pro, ChatGPT Plus (Codex), Antigravity, or configure an OpenRouter API key."
      );
    }

    const errors: Array<{ member: TriadMember; error: string }> = [];

    for (let i = 0; i < candidates.length; i++) {
      const member = candidates[i];
      const client = this.clients.get(member)!;

      // Abort signal check before attempting
      if (options.signal?.aborted) {
        throw new OpenRouterError(499, "CLIENT_ABORTED", "Client aborted reasoning request.");
      }

      try {
        const result = await client.chat(prompt, systemPrompt, options);

        // Success! Record health and mark as active member
        const health = this.memberHealth.get(member)!;
        health.successCount++;
        health.lastFailureAt = null;
        health.lastFailureReason = null;
        this.activeMember = member;

        return {
          ...result,
          model: `${result.model} [Triad Fusion: ${member}]`,
        };
      } catch (err) {
        if (options.signal?.aborted) {
          throw new OpenRouterError(499, "CLIENT_ABORTED", "Client aborted reasoning request.");
        }

        const msg = err instanceof Error ? err.message : String(err);
        const health = this.memberHealth.get(member)!;
        health.lastFailureAt = Date.now();
        health.lastFailureReason = sanitizeDiagnostics(msg);
        errors.push({ member, error: msg });

        console.warn(
          `[TriadFusion] Member '${member}' failed: ${msg}. Seamlessly failing over to next Triad candidate...`
        );

        // If this was our activeMember, reset it so next candidate can take over
        if (this.activeMember === member) {
          this.activeMember = null;
        }
      }
    }

    const failureSummary = errors.map((e) => `[${e.member}: ${e.error}]`).join("; ");
    throw new OpenRouterError(
      502,
      "TRIAD_FUSION_EXHAUSTED",
      `All Triad Fusion candidates failed: ${failureSummary}`
    );
  }
}
