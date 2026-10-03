/**
 * PiecesOS Local Client
 *
 * Connects to the local PiecesOS instance (default http://127.0.0.1:39300).
 * Handles:
 * - Readiness polling (os_server takes 20-30s to bind :39300 after launch with no readiness signal).
 * - Health verification (/.well-known/health and /.well-known/version).
 * - Context retrieval across Workstream Events, Assets, and Workstream Summaries with relevance filtering.
 * - Explicit tracking of per-source retrieval success vs. failure (degraded vs. empty search).
 */

export const DEFAULT_PIECES_BASE_URL = "http://127.0.0.1:39300";
export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_ASSET_SNIPPETS = 5;
export const MAX_EVENT_SNIPPETS = 7;
export const MAX_SUMMARY_SNIPPETS = 4;
export const MAX_SNIPPET_CHARS = 500;

export interface PiecesClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface HealthCheckResult {
  ok: boolean;
  status: "up" | "down";
  version?: string;
  raw?: string;
  error?: string;
}

export interface ContextSnippet {
  source: "asset" | "workstream_event" | "summary";
  title: string;
  content: string;
  timestamp?: string;
  sortKey?: string;
  id?: string;
  relevanceScore?: number;
}

export interface SourceRetrievalResult {
  status: "ok" | "degraded" | "failed" | "skipped";
  snippets: ContextSnippet[];
  error?: string;
}

export interface ContextResult {
  snippets: ContextSnippet[];
  piecesAvailable: boolean;
  retrievalStatus: "ok" | "degraded" | "failed" | "offline";
  totalFound: number;
  sourcesStatus: {
    assets: { status: "ok" | "degraded" | "failed" | "skipped"; count: number; error?: string };
    events: { status: "ok" | "degraded" | "failed" | "skipped"; count: number; error?: string };
    summaries: { status: "ok" | "degraded" | "failed" | "skipped"; count: number; error?: string };
  };
  formattedNotes: string;
  errors?: string[];
}

interface WorkstreamEvent {
  id?: string;
  readable?: string;
  updated?: { value?: string };
  created?: { value?: string };
}

export const STOPWORDS = new Set([
  "the", "and", "for", "what", "did", "you", "are", "was", "with", "that", "this",
  "have", "from", "about", "how", "why", "when", "where", "which", "who", "does",
  "can", "not", "but", "all", "any", "some", "our", "your", "they", "them", "then"
]);

export function combineSignals(signals: (AbortSignal | null | undefined)[]): AbortSignal {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s));
  if (activeSignals.length === 0) return new AbortController().signal;
  if (activeSignals.length === 1) return activeSignals[0];
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(activeSignals);
  }
  const controller = new AbortController();
  for (const sig of activeSignals) {
    if (sig.aborted) {
      controller.abort(sig.reason);
      return controller.signal;
    }
    sig.addEventListener("abort", () => controller.abort(sig.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Extracts a bounded window around matching query keywords so that evidence
 * occurring later in a document (e.g. beyond character 500) is retained for the model.
 */
export function extractExcerpt(content: string, keywords: string[], maxChars = MAX_SNIPPET_CHARS): string {
  if (!content) return "";
  if (content.length <= maxChars) return content;

  const lower = content.toLowerCase();
  let earliestIndex = -1;
  for (const kw of keywords) {
    if (!kw) continue;
    const idx = lower.indexOf(kw);
    if (idx !== -1 && (earliestIndex === -1 || idx < earliestIndex)) {
      earliestIndex = idx;
    }
  }

  if (earliestIndex === -1) {
    return content.slice(0, maxChars) + "...";
  }

  let start = Math.max(0, earliestIndex - 60);
  let end = Math.min(content.length, start + maxChars);
  if (end - start < maxChars) {
    start = Math.max(0, end - maxChars);
  }

  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";
  return prefix + content.slice(start, end).trim() + suffix;
}

export class PiecesClient {
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: PiecesClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.PIECES_BASE_URL ?? DEFAULT_PIECES_BASE_URL).replace(/\/$/, "");
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetch = options.fetchFn ?? globalThis.fetch;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private async request(path: string, init?: RequestInit, timeoutMs = this.defaultTimeoutMs): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = combineSignals([init?.signal, timeoutSignal]);

    return this.fetch(`${this.baseUrl}${path}`, {
      ...init,
      signal,
    });
  }

  /**
   * Health check against /.well-known/health and /.well-known/version.
   */
  async checkHealth(timeoutMs = 2000, signal?: AbortSignal): Promise<HealthCheckResult> {
    try {
      const res = await this.request("/.well-known/health", { signal }, timeoutMs);
      const text = await res.text();
      const isOk = res.ok && text.startsWith("ok:");

      let version: string | undefined;
      if (isOk) {
        try {
          const verRes = await this.request("/.well-known/version", { signal }, 2000);
          if (verRes.ok) {
            version = (await verRes.text()).trim();
          }
        } catch {
          // Version is secondary, keep health ok
        }
      }

      return {
        ok: isOk,
        status: isOk ? "up" : "down",
        version,
        raw: text,
      };
    } catch (err) {
      return {
        ok: false,
        status: "down",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Polls PiecesOS until it binds :39300 and responds healthy.
   * Useful on cold startup since os_server.exe takes 20-30s to bind.
   */
  async pollReadiness(options: { maxAttempts?: number; intervalMs?: number; timeoutPerAttemptMs?: number } = {}): Promise<boolean> {
    const maxAttempts = options.maxAttempts ?? 30;
    const intervalMs = options.intervalMs ?? 1000;
    const timeoutPerAttemptMs = options.timeoutPerAttemptMs ?? 1500;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const health = await this.checkHealth(timeoutPerAttemptMs);
      if (health.ok) {
        return true;
      }
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return false;
  }

  /**
   * Extract keywords from query for text search scoring.
   * Filters English stopwords, preserves Unicode characters (e.g. accented letters),
   * and extracts CJK character bigrams for Chinese, Japanese, and Korean scripts.
   */
  public extractKeywords(query: string): string[] {
    const normalized = query.toLowerCase();

    // Replace CJK character sequences with whitespace so adjacent Latin/accented words are cleanly separated
    const nonCjk = normalized.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu, " ");
    const words = nonCjk
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w));

    const cjkMatches = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [];
    const cjkTokens: string[] = [];
    for (const seq of cjkMatches) {
      if (seq.length >= 2) {
        for (let i = 0; i < seq.length - 1; i++) cjkTokens.push(seq.slice(i, i + 2));
      } else if (seq.length === 1) {
        cjkTokens.push(seq);
      }
    }
    return [...new Set([...words, ...cjkTokens])];
  }

  public scoreText(text: string, keywords: string[]): number {
    const lower = text.toLowerCase();
    return keywords.reduce((score, kw) => (lower.includes(kw) ? score + 1 : score), 0);
  }

  /**
   * Search assets using GET /assets/search?query= and hydrate snippets.
   * Preserves errors rather than silently returning empty array.
   */
  async searchAssets(query: string, limit = MAX_ASSET_SNIPPETS, options: { signal?: AbortSignal } = {}): Promise<SourceRetrievalResult> {
    if (options.signal?.aborted) {
      return { status: "failed", snippets: [], error: "Asset search aborted by caller" };
    }

    try {
      const res = await this.request(`/assets/search?query=${encodeURIComponent(query)}`, { signal: options.signal }, 8000);
      if (!res.ok) {
        return {
          status: "failed",
          snippets: [],
          error: `Asset search failed: HTTP ${res.status}`,
        };
      }

      const body = (await res.json()) as any;
      const iterable = Array.isArray(body?.iterable) ? body.iterable : [];
      if (iterable.length === 0) {
        return { status: "ok", snippets: [] };
      }

      const candidates = iterable.slice(0, limit);
      const snippets: ContextSnippet[] = [];
      const keywords = this.extractKeywords(query);
      let hydrationFailures = 0;
      const hydrationErrors: string[] = [];

      for (const item of candidates) {
        if (options.signal?.aborted) {
          hydrationFailures++;
          hydrationErrors.push("Hydration aborted by caller");
          break;
        }

        const asset = item.asset ?? item;
        const id = asset.id ?? asset.identifier ?? item.id ?? item.identifier;
        const name = asset.name ?? "(untitled snippet)";
        const timestamp = asset.updated?.readable ?? asset.updated?.value ?? asset.created?.readable ?? asset.created?.value;
        const sortKey = asset.updated?.value ?? asset.created?.value ?? "";

        let rawContent = "";
        let hydratedSuccessfully = false;

        if (id) {
          try {
            const detailRes = await this.request(`/asset/${encodeURIComponent(id)}`, { signal: options.signal }, 4000);
            if (detailRes.ok) {
              const detail = (await detailRes.json()) as any;
              if (detail.formats?.iterable) {
                for (const fmt of detail.formats.iterable) {
                  if (typeof fmt?.fragment?.string?.raw === "string") {
                    rawContent = fmt.fragment.string.raw;
                    hydratedSuccessfully = true;
                    break;
                  }
                }
              }
              if (!hydratedSuccessfully) {
                hydratedSuccessfully = true;
              }
            } else {
              hydrationFailures++;
              hydrationErrors.push(`Asset ${id} detail HTTP ${detailRes.status}`);
            }
          } catch (hErr) {
            hydrationFailures++;
            hydrationErrors.push(`Asset ${id} detail error: ${hErr instanceof Error ? hErr.message : String(hErr)}`);
          }
        }

        // Only include in context snippets if usable content was retrieved
        if (hydratedSuccessfully && typeof rawContent === "string" && rawContent.trim().length > 0) {
          const excerpt = extractExcerpt(rawContent, keywords, MAX_SNIPPET_CHARS);
          const score = this.scoreText(name + " " + excerpt, keywords);
          snippets.push({
            source: "asset",
            title: `Asset: ${name}`,
            content: excerpt,
            timestamp,
            sortKey,
            id,
            relevanceScore: score,
          });
        }
      }

      if (candidates.length > 0 && hydrationFailures === candidates.length) {
        return {
          status: "failed",
          snippets: [],
          error: `All ${candidates.length} asset detail hydrations failed: ${hydrationErrors[0]}`,
        };
      }

      const status: "ok" | "degraded" = hydrationFailures > 0 ? "degraded" : "ok";
      return {
        status,
        snippets,
        error: hydrationErrors.length > 0 ? hydrationErrors.join("; ") : undefined,
      };
    } catch (err) {
      return {
        status: "failed",
        snippets: [],
        error: `Asset search exception: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Fetch workstream events from GET /workstream_events and score them against the query.
   * Preserves errors rather than silently returning empty array.
   */
  async fetchRelevantWorkstreamEvents(query: string, limit = MAX_EVENT_SNIPPETS, options: { signal?: AbortSignal } = {}): Promise<SourceRetrievalResult> {
    if (options.signal?.aborted) {
      return { status: "failed", snippets: [], error: "Workstream events aborted by caller" };
    }

    try {
      const res = await this.request("/workstream_events", { signal: options.signal }, 8000);
      if (!res.ok) {
        return {
          status: "failed",
          snippets: [],
          error: `Workstream events failed: HTTP ${res.status}`,
        };
      }

      const body = (await res.json()) as any;
      const iterable: WorkstreamEvent[] = Array.isArray(body?.iterable) ? body.iterable : [];

      const keywords = this.extractKeywords(query);
      const scored = iterable
        .map((event) => {
          const readable = typeof event.readable === "string" ? event.readable : "(unspecified event)";
          const excerpt = extractExcerpt(readable, keywords, MAX_SNIPPET_CHARS);
          const score = keywords.length === 0 ? 0 : this.scoreText(excerpt, keywords);
          return { event, excerpt, score };
        })
        .filter(({ score }) => score > 0);

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const aTime = a.event.updated?.value ?? a.event.created?.value ?? "";
        const bTime = b.event.updated?.value ?? b.event.created?.value ?? "";
        return bTime.localeCompare(aTime);
      });

      const snippets: ContextSnippet[] = scored.slice(0, limit).map(({ event, excerpt, score }) => {
        const time = event.updated?.value ?? event.created?.value;
        return {
          source: "workstream_event",
          title: "Workstream Event",
          content: excerpt,
          timestamp: time,
          sortKey: time,
          id: event.id,
          relevanceScore: score,
        };
      });

      return {
        status: "ok",
        snippets,
      };
    } catch (err) {
      return {
        status: "failed",
        snippets: [],
        error: `Workstream events exception: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Fetch workstream summaries with strict relevance filtering and recency ordering.
   * Prevents unrelated summaries from polluting context.
   */
  async fetchWorkstreamSummaries(query: string, limit = MAX_SUMMARY_SNIPPETS, options: { signal?: AbortSignal } = {}): Promise<SourceRetrievalResult> {
    if (options.signal?.aborted) {
      return { status: "failed", snippets: [], error: "Workstream summaries aborted by caller" };
    }

    try {
      const res = await this.request("/workstream_summaries", { signal: options.signal }, 8000);
      if (!res.ok) {
        return {
          status: "failed",
          snippets: [],
          error: `Workstream summaries failed: HTTP ${res.status}`,
        };
      }

      const body = (await res.json()) as any;
      const items: any[] = Array.isArray(body?.iterable) ? body.iterable : [];
      const keywords = this.extractKeywords(query);

      // If query has no keywords or no items found, return clean empty
      if (keywords.length === 0 || items.length === 0) {
        return {
          status: "ok",
          snippets: [],
        };
      }

      const candidates: Array<{ id: string; name: string; created: string; createdSort: string; titleScore: number }> = items.map((item) => {
        const name = typeof item.name === "string" ? item.name : "Workstream Summary";
        const titleScore = this.scoreText(name, keywords);
        return {
          id: item.id ?? item.identifier ?? "",
          name,
          created: item.created?.readable ?? item.created?.value ?? "",
          createdSort: item.created?.value ?? item.updated?.value ?? (item.created?.readable ?? ""),
          titleScore,
        };
      });

      // Prioritize candidates with matching titles, then sort by ISO recency
      candidates.sort((a, b) => {
        if (b.titleScore !== a.titleScore) return b.titleScore - a.titleScore;
        return b.createdSort.localeCompare(a.createdSort);
      });
      const topCandidates = candidates.slice(0, 10);

      let hydrationFailures = 0;
      const hydrationErrors: string[] = [];

      // Parallelize hydration using Promise.all across top candidates
      const hydrationPromises = topCandidates.map(async (item): Promise<ContextSnippet | null> => {
        if (options.signal?.aborted) {
          hydrationFailures++;
          return null;
        }

        try {
          const detailRes = await this.request(`/workstream_summary/${encodeURIComponent(item.id)}`, { signal: options.signal }, 3000);
          if (!detailRes.ok) {
            hydrationFailures++;
            hydrationErrors.push(`Summary ${item.id} detail HTTP ${detailRes.status}`);
            return null;
          }
          const detail = (await detailRes.json()) as any;
          const annotationIds: string[] = Object.keys(detail?.annotations?.indices ?? {});

          let summaryText: string | null = null;
          for (const annId of annotationIds.slice(0, 3)) {
            if (options.signal?.aborted) break;
            const annRes = await this.request(`/annotation/${encodeURIComponent(annId)}`, { signal: options.signal }, 2000);
            if (annRes.ok) {
              const ann = (await annRes.json()) as any;
              if (ann?.type === "SUMMARY" && typeof ann?.text === "string") {
                summaryText = ann.text;
                break;
              } else if (ann?.type === "DESCRIPTION" && typeof ann?.text === "string" && !summaryText) {
                summaryText = ann.text;
              }
            } else {
              hydrationErrors.push(`Annotation ${annId} HTTP ${annRes.status}`);
            }
          }

          if (summaryText) {
            const excerpt = extractExcerpt(summaryText, keywords, MAX_SNIPPET_CHARS);
            const score = this.scoreText(item.name + " " + excerpt, keywords);
            // Strictly gate: must match at least one query keyword
            if (score > 0) {
              return {
                source: "summary",
                title: `Summary: ${item.name}`,
                content: excerpt,
                timestamp: item.created,
                sortKey: item.createdSort,
                id: item.id,
                relevanceScore: score,
              };
            }
          }
        } catch (hErr) {
          hydrationFailures++;
          hydrationErrors.push(`Summary ${item.id} exception: ${hErr instanceof Error ? hErr.message : String(hErr)}`);
        }
        return null;
      });

      const hydratedRaw = await Promise.all(hydrationPromises);
      const hydrated = hydratedRaw.filter((s): s is ContextSnippet => s !== null);

      if (topCandidates.length > 0 && hydrationFailures === topCandidates.length) {
        return {
          status: "failed",
          snippets: [],
          error: `All ${topCandidates.length} summary hydrations failed: ${hydrationErrors[0] ?? "unknown error"}`,
        };
      }

      // Sort by relevance score, then chronological ISO timestamp
      hydrated.sort((a, b) => {
        const scoreDiff = (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        return (b.sortKey ?? "").localeCompare(a.sortKey ?? "");
      });

      const status: "ok" | "degraded" = hydrationFailures > 0 ? "degraded" : "ok";
      return {
        status,
        snippets: hydrated.slice(0, limit),
        error: hydrationErrors.length > 0 ? hydrationErrors.join("; ") : undefined,
      };
    } catch (err) {
      return {
        status: "failed",
        snippets: [],
        error: `Workstream summaries exception: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Gather combined context across assets, workstream events, and summaries.
   * Accurately tracks per-source retrieval status and distinguishes failed searches
   * from successful empty searches.
   */
  async gatherContext(query: string, options: { signal?: AbortSignal } = {}): Promise<ContextResult> {
    const health = await this.checkHealth(1500, options.signal);
    if (!health.ok) {
      return {
        snippets: [],
        piecesAvailable: false,
        retrievalStatus: "offline",
        totalFound: 0,
        sourcesStatus: {
          assets: { status: "skipped", count: 0, error: "PiecesOS offline" },
          events: { status: "skipped", count: 0, error: "PiecesOS offline" },
          summaries: { status: "skipped", count: 0, error: "PiecesOS offline" },
        },
        formattedNotes: "PiecesOS is currently offline or unreachable. No local memory context was retrieved.",
        errors: [health.error ?? `PiecesOS unreachable on ${this.baseUrl}`],
      };
    }

    const [assetsResult, eventsResult, summariesResult] = await Promise.all([
      this.searchAssets(query, MAX_ASSET_SNIPPETS, options),
      this.fetchRelevantWorkstreamEvents(query, MAX_EVENT_SNIPPETS, options),
      this.fetchWorkstreamSummaries(query, MAX_SUMMARY_SNIPPETS, options),
    ]);

    const errors: string[] = [];
    if (assetsResult.error) errors.push(assetsResult.error);
    if (eventsResult.error) errors.push(eventsResult.error);
    if (summariesResult.error) errors.push(summariesResult.error);

    const allSnippets = [
      ...assetsResult.snippets,
      ...eventsResult.snippets,
      ...summariesResult.snippets,
    ];

    const sourceStatuses = [assetsResult.status, eventsResult.status, summariesResult.status];
    let retrievalStatus: "ok" | "degraded" | "failed" = "ok";
    if (sourceStatuses.every((s) => s === "failed")) {
      retrievalStatus = "failed";
    } else if (sourceStatuses.some((s) => s === "failed" || s === "degraded")) {
      retrievalStatus = "degraded";
    }

    let formattedNotes: string;
    if (retrievalStatus === "failed") {
      formattedNotes = "PiecesOS is running, but memory retrieval queries encountered errors:\n" + errors.join("\n");
    } else if (allSnippets.length === 0) {
      formattedNotes = retrievalStatus === "degraded"
        ? "No matching records found, though some PiecesOS retrieval queries were degraded:\n" + errors.join("\n")
        : "No matching notes or workstream events found in PiecesOS memory for this query.";
    } else {
      formattedNotes = allSnippets
        .map((s, index) => {
          const dateStr = s.timestamp ? ` (${s.timestamp})` : "";
          return `[${index + 1}] ${s.title}${dateStr}:\n${s.content}`;
        })
        .join("\n\n");
    }

    return {
      snippets: allSnippets,
      piecesAvailable: true,
      retrievalStatus,
      totalFound: allSnippets.length,
      sourcesStatus: {
        assets: {
          status: assetsResult.status,
          count: assetsResult.snippets.length,
          error: assetsResult.error,
        },
        events: {
          status: eventsResult.status,
          count: eventsResult.snippets.length,
          error: eventsResult.error,
        },
        summaries: {
          status: summariesResult.status,
          count: summariesResult.snippets.length,
          error: summariesResult.error,
        },
      },
      formattedNotes,
      errors: errors.length > 0 ? errors : undefined,
    };
  }
}
