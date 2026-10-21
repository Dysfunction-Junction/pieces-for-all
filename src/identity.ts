/**
 * Per-install identity
 *
 * PiecesOS Desktop expects a user and subscription record. Rather than shipping fixed IDs,
 * each install generates its own and persists them in data/identity.json. Name and email
 * come from PIECES_USER_NAME / PIECES_USER_EMAIL.
 */

import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Identity {
  userId: string;
  subscriptionId: string;
  name: string;
  email: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultDataDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../data");
}

function readIds(file: string): { userId: string; subscriptionId: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    if (UUID_RE.test(parsed?.userId) && UUID_RE.test(parsed?.subscriptionId)) {
      return { userId: parsed.userId, subscriptionId: parsed.subscriptionId };
    }
  } catch {
    // Missing or corrupt: regenerate below.
  }
  return null;
}

export function loadIdentity(options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {}): Identity {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? defaultDataDir();
  const file = join(dataDir, "identity.json");

  let ids = readIds(file);
  if (!ids) {
    ids = { userId: randomUUID(), subscriptionId: randomUUID() };
    // Write a complete temp file, then publish it with a hard link: the link is atomic and fails
    // if another process got there first, in which case that process's identity wins.
    const temp = join(dataDir, `identity.${process.pid}.${randomUUID()}.tmp`);
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(temp, JSON.stringify(ids, null, 2));
      try {
        linkSync(temp, file);
      } catch (err) {
        const winner = readIds(file);
        if (winner) {
          ids = winner;
        } else {
          // The existing file is corrupt, or this filesystem has no hard links: replace it atomically.
          renameSync(temp, file);
          ids = readIds(file) ?? ids;
        }
      }
    } catch (err) {
      console.warn(`[pieces-for-all] Could not save identity to ${file}; using a temporary one for this run:`, err instanceof Error ? err.message : err);
    } finally {
      try {
        unlinkSync(temp);
      } catch {
        // Temp file was never created or is already gone.
      }
    }
  }

  return {
    ...ids,
    name: env.PIECES_USER_NAME?.trim() || "Pieces User",
    email: env.PIECES_USER_EMAIL?.trim() || "",
  };
}

let cached: Identity | null = null;

export function getIdentity(): Identity {
  cached ??= loadIdentity();
  return cached;
}
