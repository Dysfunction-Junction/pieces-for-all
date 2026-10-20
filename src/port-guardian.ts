/**
 * Port Guardian for Pieces Desktop
 *
 * Ensures Pieces Desktop points to the Pieces For All gateway (port 39420)
 * rather than bypassing it to connect directly to un-spoofed native PiecesOS (port 39300).
 *
 * Pieces Desktop discovers its port by reading:
 * %LOCALAPPDATA%\Mesh Intelligent Technologies, Inc\Pieces OS\com.pieces.os\production\Config\.port.txt
 *
 * Whenever os_server boots or restarts, it overwrites this file with 39300.
 * The Port Guardian continuously monitors and enforces the gateway port, and cleanly
 * restores the native port on graceful shutdown.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PortGuardianOptions {
  targetPort?: number;
  fallbackPort?: number;
  configPath?: string;
  intervalMs?: number;
  restoreOnStop?: boolean;
}

export function getDefaultPortConfigPath(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return "";
  }
  return join(
    localAppData,
    "Mesh Intelligent Technologies, Inc",
    "Pieces OS",
    "com.pieces.os",
    "production",
    "Config",
    ".port.txt"
  );
}

export class PortGuardian {
  private targetPort: number;
  private fallbackPort: number;
  private configPath: string;
  private intervalMs: number;
  private restoreOnStop: boolean;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private lastEnforcedAt: Date | null = null;
  private enforcementCount = 0;

  constructor(options: PortGuardianOptions = {}) {
    this.targetPort = options.targetPort ?? 39420;
    this.fallbackPort = options.fallbackPort ?? 39300;
    this.configPath = options.configPath ?? getDefaultPortConfigPath();
    this.intervalMs = options.intervalMs ?? 2000;
    this.restoreOnStop = options.restoreOnStop ?? true;
  }

  public getStatus() {
    return {
      running: this.running,
      targetPort: this.targetPort,
      fallbackPort: this.fallbackPort,
      configPath: this.configPath,
      lastEnforcedAt: this.lastEnforcedAt,
      enforcementCount: this.enforcementCount,
    };
  }

  /**
   * Dynamically updates the target port (e.g. after ephemeral port 0 binds).
   */
  public setTargetPort(port: number): void {
    if (Number.isInteger(port) && port > 0 && port !== this.targetPort) {
      this.targetPort = port;
      if (this.running) {
        this.enforce();
      }
    }
  }

  /**
   * Reads .port.txt and writes targetPort if content differs or missing.
   * Returns true if a write occurred.
   */
  public enforce(): boolean {
    if (!this.configPath) return false;

    try {
      let currentVal = "";
      if (existsSync(this.configPath)) {
        currentVal = readFileSync(this.configPath, "utf8").trim();
      }

      if (currentVal !== this.targetPort.toString()) {
        const dir = dirname(this.configPath);
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
        }
        writeFileSync(this.configPath, this.targetPort.toString(), "utf8");
        this.lastEnforcedAt = new Date();
        this.enforcementCount++;
        return true;
      }
    } catch {
      // In case another process opened with shared lock or transient file access
      // Fail safely without throwing
    }

    return false;
  }

  /**
   * Starts port guardianship.
   */
  public start(): void {
    if (this.running || !this.configPath) return;

    this.running = true;
    this.enforce();

    this.timer = setInterval(() => {
      this.enforce();
    }, this.intervalMs);
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Stops guardianship and optionally restores fallback native port (39300).
   */
  public stop(): void {
    if (!this.running) return;

    this.running = false;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.restoreOnStop && this.configPath && existsSync(this.configPath)) {
      try {
        const currentVal = readFileSync(this.configPath, "utf8").trim();
        // Ownership-aware restoration: only restore if the file currently matches this guardian's targetPort
        if (currentVal === this.targetPort.toString()) {
          writeFileSync(this.configPath, this.fallbackPort.toString(), "utf8");
        }
      } catch {}
    }
  }
}
