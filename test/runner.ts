/**
 * Test Runner for Pieces For All
 *
 * Runs all test suites under test/ using node:test and tsx in-process.
 * Eliminates V8 child-process fork memory pressure on low-commit systems.
 */

process.env.EXOCORTEX_EMBEDDINGS ??= "0";

async function main() {
  await import("./isolate.js");
  await import("./openrouter.test.js");
  await import("./subscription.test.js");
  await import("./pieces.test.js");
  await import("./memories.test.js");
  await import("./server.test.js");
  await import("./local-ltm.test.js");
  await import("./embeddings.test.js");
  await import("./archive-client.test.js");
  await import("./desktop-collector.test.js");
  await import("./triad-fusion.test.js");
  await import("./port-guardian.test.js");
  await import("./identity.test.js");
  await import("./paths.test.js");
  await import("./opt-in.test.js");
  await import("./doctor.test.js");
  await import("./setup.test.js");
  await import("./pipelines.test.js");
  await import("./pipeline-stream.test.js");
  await import("./gateway-token.test.js");
}

main().catch((err) => {
  console.error("Test runner failed:", err);
  process.exit(1);
});
