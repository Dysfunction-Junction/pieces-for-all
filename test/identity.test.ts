import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIdentity } from "../src/identity.js";
import { getDefaultUserProfile } from "../src/server.js";

const UUID = /^[0-9a-f-]{36}$/;

test("loadIdentity - generates and persists stable IDs", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  const a = loadIdentity({ dataDir, env: {} });
  const b = loadIdentity({ dataDir, env: {} });
  assert.match(a.userId, UUID);
  assert.match(a.subscriptionId, UUID);
  assert.equal(a.userId, b.userId);
  assert.equal(a.subscriptionId, b.subscriptionId);
  assert.ok(existsSync(join(dataDir, "identity.json")));
});

test("loadIdentity - env overrides name and email", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  const set = loadIdentity({ dataDir, env: { PIECES_USER_NAME: "Ada", PIECES_USER_EMAIL: "ada@example.com" } });
  assert.equal(set.name, "Ada");
  assert.equal(set.email, "ada@example.com");
  const unset = loadIdentity({ dataDir, env: {} });
  assert.equal(unset.name, "Pieces User");
  assert.equal(unset.email, "");
});

test("loadIdentity - corrupt identity.json is replaced", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  writeFileSync(join(dataDir, "identity.json"), "{not json");
  const id = loadIdentity({ dataDir, env: {} });
  assert.match(id.userId, UUID);
});

test("loadIdentity - unwritable dataDir falls back to memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  const filePath = join(dir, "afile");
  writeFileSync(filePath, "x");
  const id = loadIdentity({ dataDir: filePath, env: {} });
  assert.match(id.userId, UUID);
  assert.match(id.subscriptionId, UUID);
});

test("loadIdentity - leaves no temp files and adopts an identity another process published", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  const first = loadIdentity({ dataDir, env: {} });
  const again = loadIdentity({ dataDir, env: {} });
  assert.equal(first.userId, again.userId);
  assert.deepEqual(readdirSync(dataDir), ["identity.json"]);
});

test("loadIdentity - warns when the identity cannot be saved", () => {
  const dir = mkdtempSync(join(tmpdir(), "pfa-id-"));
  const filePath = join(dir, "afile");
  writeFileSync(filePath, "x");
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    loadIdentity({ dataDir: filePath, env: {} });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /identity/i);
});

test("loadIdentity - a corrupt identity.json is repaired on disk, not just in memory", () => {
  for (const bad of ["", "{not json", '{"userId":1,"subscriptionId":2}']) {
    const dataDir = mkdtempSync(join(tmpdir(), "pfa-id-"));
    writeFileSync(join(dataDir, "identity.json"), bad);
    const first = loadIdentity({ dataDir, env: {} });
    const second = loadIdentity({ dataDir, env: {} });
    assert.equal(first.userId, second.userId);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf-8")).userId, first.userId);
    assert.deepEqual(readdirSync(dataDir), ["identity.json"]);
  }
});

test("getDefaultUserProfile - contains no author identity", () => {
  const json = JSON.stringify(getDefaultUserProfile());
  assert.doesNotMatch(json, /Hebert|Papa-Bear|dysfunctionjunction|micha|a5a2953d|4050fb02/i);
});
