import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PortGuardian } from "../src/port-guardian.js";

test("PortGuardian - initializes with default values", () => {
  const guardian = new PortGuardian();
  const status = guardian.getStatus();
  assert.equal(status.running, false);
  assert.equal(status.targetPort, 39420);
  assert.equal(status.fallbackPort, 39300);
});

test("PortGuardian - enforces target port when file does not exist", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-guardian-test-"));
  const configPath = join(tempDir, "Config", ".port.txt");

  try {
    const guardian = new PortGuardian({
      configPath,
      targetPort: 39420,
      fallbackPort: 39300,
      restoreOnStop: true,
    });

    const changed = guardian.enforce();
    assert.equal(changed, true);
    assert.equal(existsSync(configPath), true);
    const content = await readFile(configPath, "utf8");
    assert.equal(content, "39420");

    // Second enforce should be no-op
    const changedAgain = guardian.enforce();
    assert.equal(changedAgain, false);

    guardian.stop();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("PortGuardian - re-enforces target port when overwritten by external process", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-guardian-test-"));
  const configPath = join(tempDir, "Config", ".port.txt");

  try {
    const guardian = new PortGuardian({
      configPath,
      targetPort: 39420,
      fallbackPort: 39300,
      intervalMs: 100,
      restoreOnStop: true,
    });

    guardian.start();
    assert.equal(await readFile(configPath, "utf8"), "39420");

    // External process (os_server) overwrites with 39300
    await writeFile(configPath, "39300", "utf8");
    assert.equal(await readFile(configPath, "utf8"), "39300");

    // Enforce detects and fixes it
    const fixed = guardian.enforce();
    assert.equal(fixed, true);
    assert.equal(await readFile(configPath, "utf8"), "39420");

    // On stop, restores fallbackPort
    guardian.stop();
    assert.equal(await readFile(configPath, "utf8"), "39300");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("PortGuardian - setTargetPort updates running configuration and rewrites file", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-guardian-test-"));
  const configPath = join(tempDir, "Config", ".port.txt");

  try {
    const guardian = new PortGuardian({
      configPath,
      targetPort: 39420,
      fallbackPort: 39300,
      restoreOnStop: true,
    });

    guardian.start();
    assert.equal(await readFile(configPath, "utf8"), "39420");

    guardian.setTargetPort(39450);
    assert.equal(guardian.getStatus().targetPort, 39450);
    assert.equal(await readFile(configPath, "utf8"), "39450");

    guardian.stop();
    assert.equal(await readFile(configPath, "utf8"), "39300");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("PortGuardian - ownership-aware restoration does not clobber foreign port", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pieces-guardian-test-"));
  const configPath = join(tempDir, "Config", ".port.txt");

  try {
    const guardian = new PortGuardian({
      configPath,
      targetPort: 39420,
      fallbackPort: 39300,
      restoreOnStop: true,
    });

    guardian.start();
    assert.equal(await readFile(configPath, "utf8"), "39420");

    // Foreign instance or user set a different port
    await writeFile(configPath, "39999", "utf8");

    // Stopping this instance should NOT clobber the foreign port with 39300
    guardian.stop();
    assert.equal(await readFile(configPath, "utf8"), "39999");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
