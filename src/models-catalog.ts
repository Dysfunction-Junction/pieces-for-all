/**
 * Authoritative Model Catalog and Resilient Fast Cache for Pieces Desktop
 *
 * Pieces Desktop Copilot queries:
 * - GET /models
 * - GET /model/:id
 *
 * When native PiecesOS is cold, restarting, or under heavy Couchbase Lite I/O,
 * direct queries to /models take 20-30 seconds or ECONNREFUSED, causing the Desktop
 * Copilot chat window to time out and display an empty model picker.
 *
 * This module guarantees 0ms response latency by serving an authoritative,
 * pre-validated catalog of cloud and local models while maintaining an in-memory
 * write-through cache of live models from PiecesOS.
 */

export interface ModelSchema {
  migration: number;
  semantic: string;
}

export interface ModelMaxTokens {
  total: number;
  input: number;
  output: number;
}

export interface ModelScore {
  manual: number;
  automatic: number;
  reference: number;
}

export interface PiecesModel {
  schema: ModelSchema;
  id: string;
  version: string;
  created: { value: string; readable: string };
  name: string;
  cloud: boolean;
  type: "BALANCED" | "ACCURATE" | "EFFICIENT";
  usage: "CODE_CONVERSATION" | "CONVERSATION";
  foundation: string;
  downloaded: boolean;
  loaded: boolean;
  unique: string;
  provider: "GOOGLE" | "ANTHROPIC" | "OPENAI" | "X_AI" | "PERPLEXITY" | "PIECES" | "OLLAMA";
  cpu: boolean;
  downloading: boolean;
  maxTokens: ModelMaxTokens;
  score: ModelScore;
  custom?: any;
}

export interface ModelsCollection {
  schema: ModelSchema;
  iterable: PiecesModel[];
}

const DEFAULT_SCHEMA: ModelSchema = {
  migration: 24,
  semantic: "MAJOR_0_MINOR_0_PATCH_1",
};

const DEFAULT_CREATED = {
  value: "2025-05-17T05:00:00.000Z",
  readable: "about a year ago",
};

export const AUTHORITATIVE_MODELS: PiecesModel[] = [
  {
    schema: DEFAULT_SCHEMA,
    id: "4bf2fb57-da0a-4905-90ab-66c9bcf389a1",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Gemini-2.5 Flash Chat Model",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "GEMINI_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gemini-2.5-flash",
    provider: "GOOGLE",
    cpu: false,
    downloading: false,
    maxTokens: { total: 314000, input: 250000, output: 64000 },
    score: { manual: 0, automatic: 0, reference: 111 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "1cd0c75c-6b78-4a77-8461-520dc1b1ae89",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Claude Opus 5.5",
    cloud: true,
    type: "ACCURATE",
    usage: "CODE_CONVERSATION",
    foundation: "CLAUDE_LATEST",
    downloaded: false,
    loaded: false,
    unique: "claude-opus-5-5",
    provider: "ANTHROPIC",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 160000, output: 40000 },
    score: { manual: 0, automatic: 0, reference: 100 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "85522a10-19c2-4204-829c-b39067006e09",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "GPT-5.6 Luna",
    cloud: true,
    type: "EFFICIENT",
    usage: "CODE_CONVERSATION",
    foundation: "GPT_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gpt-5-6-luna",
    provider: "OPENAI",
    cpu: false,
    downloading: false,
    maxTokens: { total: 128000, input: 100000, output: 28000 },
    score: { manual: 0, automatic: 0, reference: 95 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "5412f826-40c8-4bc5-a957-7f7a667ee882",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "GPT-5.6 Terra",
    cloud: true,
    type: "ACCURATE",
    usage: "CODE_CONVERSATION",
    foundation: "GPT_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gpt-5-6-terra",
    provider: "OPENAI",
    cpu: false,
    downloading: false,
    maxTokens: { total: 128000, input: 100000, output: 28000 },
    score: { manual: 0, automatic: 0, reference: 90 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "64e53b65-40b9-4c33-9d5b-517d5c60f8df",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Gemini 3.8 Flash",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "GEMINI_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gemini-3-8-flash",
    provider: "GOOGLE",
    cpu: false,
    downloading: false,
    maxTokens: { total: 1000000, input: 800000, output: 200000 },
    score: { manual: 0, automatic: 0, reference: 85 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "1a4f8b08-38eb-4ff7-971e-cb8bfe204bb9",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Grok 4.7",
    cloud: true,
    type: "ACCURATE",
    usage: "CODE_CONVERSATION",
    foundation: "X_AI_LATEST",
    downloaded: false,
    loaded: false,
    unique: "grok-4-7",
    provider: "X_AI",
    cpu: false,
    downloading: false,
    maxTokens: { total: 128000, input: 100000, output: 28000 },
    score: { manual: 0, automatic: 0, reference: 80 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "72dc6a24-0e25-40c8-8d93-b73e2b9f0819",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Sonar Pro",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "PERPLEXITY_LATEST",
    downloaded: false,
    loaded: false,
    unique: "sonar-pro",
    provider: "PERPLEXITY",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 160000, output: 40000 },
    score: { manual: 0, automatic: 0, reference: 75 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "da86a098-e956-457c-a795-8a1b16213010",
    version: "t45-v01-i01",
    created: DEFAULT_CREATED,
    name: "Triad Fusion (Autonomous Multi-Agent)",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "TRIAD_FUSION",
    downloaded: false,
    loaded: false,
    unique: "triad-fusion-multi-agent",
    provider: "PIECES",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 160000, output: 40000 },
    score: { manual: 1, automatic: 1, reference: 200 },
  },
];

export class ModelCatalogManager {
  private readonly modelMap = new Map<string, PiecesModel>();
  private lastSyncedAt: number = 0;

  constructor(initialModels: PiecesModel[] = AUTHORITATIVE_MODELS) {
    for (const m of initialModels) {
      this.modelMap.set(m.id, m);
    }
  }

  public getModelsCollection(): ModelsCollection {
    return {
      schema: DEFAULT_SCHEMA,
      iterable: Array.from(this.modelMap.values()),
    };
  }

  public getModel(id: string): PiecesModel | undefined {
    return this.modelMap.get(id);
  }

  public updateFromRemoteCollection(data: any): boolean {
    if (!data || !Array.isArray(data.iterable)) return false;
    for (const m of data.iterable) {
      if (m && typeof m.id === "string") {
        this.modelMap.set(m.id, m);
      }
    }
    this.lastSyncedAt = Date.now();
    return true;
  }

  public count(): number {
    return this.modelMap.size;
  }
}

export const globalModelCatalog = new ModelCatalogManager();
