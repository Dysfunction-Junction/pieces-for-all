import { readFile, appendFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface MemoryEntry {
  title: string;
  body: string;
  createdAt: string;
  source?: string;
  tags?: string[];
}

export interface MemorySearchResult extends MemoryEntry {
  score: number;
  untrusted: boolean;
}

function getDefaultLtmFile(): string {
  if (process.env.LOCAL_LTM_FILE && process.env.LOCAL_LTM_FILE.trim().length > 0) {
    return process.env.LOCAL_LTM_FILE.trim();
  }
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, "../data/memories.jsonl");
}

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  return new Set(words);
}

function computeSimilarity(queryTokens: Set<string>, docTokens: Set<string>): number {
  if (queryTokens.size === 0 || docTokens.size === 0) return 0;
  let matches = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) matches += 1;
  }
  return matches / Math.sqrt(queryTokens.size * docTokens.size);
}

export class LocalLTM {
  private filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? getDefaultLtmFile();
  }

  public async addMemory(entry: {
    title: string;
    body: string;
    source?: string;
    tags?: string[];
  }): Promise<MemoryEntry> {
    const memory: MemoryEntry = {
      title: entry.title.trim(),
      body: entry.body.trim(),
      createdAt: new Date().toISOString(),
      source: entry.source ?? "unknown",
      tags: entry.tags,
    };
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(memory) + "\n", "utf8");
    return memory;
  }

  public async getAllMemories(): Promise<MemoryEntry[]> {
    if (!existsSync(this.filePath)) {
      return [];
    }
    const raw = await readFile(this.filePath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const results: MemoryEntry[] = [];
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (item && typeof item === "object" && typeof item.title === "string") {
          results.push(item);
        }
      } catch {
        // Skip malformed lines
      }
    }
    return results;
  }

  public async searchMemories(query: string, limit = 5): Promise<MemorySearchResult[]> {
    const queryTokens = tokenize(query);
    if (queryTokens.size === 0) return [];

    const memories = await this.getAllMemories();
    const scored: Array<MemorySearchResult & { _rawScore: number }> = [];

    for (const mem of memories) {
      const docTokens = tokenize(`${mem.title} ${mem.body} ${(mem.tags || []).join(" ")}`);
      const rawScore = computeSimilarity(queryTokens, docTokens);
      if (rawScore > 0) {
        scored.push({
          ...mem,
          score: Math.round(rawScore * 100) / 100,
          untrusted: true,
          _rawScore: rawScore,
        });
      }
    }

    scored.sort((a, b) => {
      if (b._rawScore !== a._rawScore) return b._rawScore - a._rawScore;
      return b.createdAt.localeCompare(a.createdAt);
    });

    return scored.slice(0, Math.min(Math.max(limit, 1), 50)).map(({ _rawScore, ...rest }) => rest);
  }
}

export const localLTM = new LocalLTM();
