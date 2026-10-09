import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LocalLTM } from "../src/local-ltm.js";

const TEST_FILE = "data/test-memories.jsonl";

test("LocalLTM offline memory storage and retrieval", async (t) => {
  const ltm = new LocalLTM(TEST_FILE);
  await rm(TEST_FILE, { force: true });

  try {
    await t.test("adds memories to local storage with provenance", async () => {
      const mem1 = await ltm.addMemory({
        title: "Android Shizuku Purge",
        body: "Stripped Shizuku elevation in favor of native AccessibilityService.",
        source: "pieces-android-companion-seamless",
        tags: ["android", "security"],
      });
      assert.equal(mem1.title, "Android Shizuku Purge");
      assert.equal(mem1.source, "pieces-android-companion-seamless");

      const mem2 = await ltm.addMemory({
        title: "Biometric Gating Plane",
        body: "Speculative pre-execution proposals gated by 128-bit single-use nonces.",
        source: "autonomous-triad",
        tags: ["biometric", "triad"],
      });
      assert.equal(mem2.title, "Biometric Gating Plane");
      assert.equal(mem2.source, "autonomous-triad");
    });

    await t.test("searches memories by keyword token overlap with zero cloud calls", async () => {
      const hits = await ltm.searchMemories("accessibility android", 5);
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].title, "Android Shizuku Purge");
      assert.ok(hits[0].score > 0);
      assert.equal(hits[0].untrusted, true);

      const bioHits = await ltm.searchMemories("nonce biometric", 5);
      assert.ok(bioHits.length >= 1);
      assert.equal(bioHits[0].title, "Biometric Gating Plane");
      assert.equal(bioHits[0].untrusted, true);
    });

    await t.test("clamps limit safely and handles empty queries", async () => {
      const emptyHits = await ltm.searchMemories("", 5);
      assert.equal(emptyHits.length, 0);

      const clamped = await ltm.searchMemories("biometric", 100);
      assert.ok(clamped.length <= 50);
    });
  } finally {
    await rm(TEST_FILE, { force: true });
  }
});
