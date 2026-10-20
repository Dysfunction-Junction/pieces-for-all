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
    score: { manual: 0, automatic: 0, reference: 112 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "ad16d1ab-9ee3-4bc3-a566-5fa2638b51d7",
    version: "t55-v01-i01",
    created: DEFAULT_CREATED,
    name: "Claude 4.6 Sonnet Chat Model",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "CLAUDE_LATEST",
    downloaded: false,
    loaded: false,
    unique: "claude-sonnet-4-6",
    provider: "ANTHROPIC",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 200000, output: 64000 },
    score: { manual: 0, automatic: 0, reference: 105 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "f4123f10-644c-4df7-8b65-3b1cdfa2166e",
    version: "t56-v01-i01",
    created: DEFAULT_CREATED,
    name: "Claude 4.6 Opus Chat Model",
    cloud: true,
    type: "ACCURATE",
    usage: "CODE_CONVERSATION",
    foundation: "CLAUDE_LATEST",
    downloaded: false,
    loaded: false,
    unique: "claude-opus-4-6",
    provider: "ANTHROPIC",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 200000, output: 128000 },
    score: { manual: 0, automatic: 0, reference: 100 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "fc4031e2-519c-4279-b96e-ead777c0e6da",
    version: "t59-v01-i01",
    created: DEFAULT_CREATED,
    name: "GPT-5.4 Chat Model",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "GPT_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gpt-5.4-2026-03-05",
    provider: "OPENAI",
    cpu: false,
    downloading: false,
    maxTokens: { total: 250000, input: 250000, output: 64000 },
    score: { manual: 0, automatic: 0, reference: 95 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "ed05b98e-3c72-49cb-8e2a-de97653c1a0f",
    version: "t43-v01-i01",
    created: DEFAULT_CREATED,
    name: "Claude 4.5 Sonnet Chat Model",
    cloud: true,
    type: "BALANCED",
    usage: "CODE_CONVERSATION",
    foundation: "CLAUDE_LATEST",
    downloaded: false,
    loaded: false,
    unique: "claude-sonnet-4-5-20250929",
    provider: "ANTHROPIC",
    cpu: false,
    downloading: false,
    maxTokens: { total: 200000, input: 200000, output: 64000 },
    score: { manual: 0, automatic: 0, reference: 90 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "875953ca-501f-4726-9852-48dcf5198822",
    version: "t43-v01-i01",
    created: DEFAULT_CREATED,
    name: "Gemini-2.5 Pro Chat Model",
    cloud: true,
    type: "ACCURATE",
    usage: "CODE_CONVERSATION",
    foundation: "GEMINI_LATEST",
    downloaded: false,
    loaded: false,
    unique: "gemini-2.5-pro",
    provider: "GOOGLE",
    cpu: false,
    downloading: false,
    maxTokens: { total: 314000, input: 250000, output: 64000 },
    score: { manual: 0, automatic: 0, reference: 85 },
  },
  {
    schema: DEFAULT_SCHEMA,
    id: "c06af538-402f-4da3-bd03-19fab8c2a662",
    version: "t24-v01-i01",
    created: DEFAULT_CREATED,
    name: "GPT-4o Chat Model",
    cloud: true,
    type: "EFFICIENT",
    usage: "CODE_CONVERSATION",
    foundation: "GPT_4",
    downloaded: false,
    loaded: false,
    unique: "gpt-4o",
    provider: "OPENAI",
    cpu: false,
    downloading: false,
    maxTokens: { total: 68096, input: 64000, output: 4096 },
    score: { manual: 0, automatic: 0, reference: 80 },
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
    foundation: "OPENAI",
    downloaded: false,
    loaded: false,
    unique: "triad-fusion-multi-agent",
    provider: "OPENAI",
    cpu: false,
    downloading: false,
    custom: true,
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
