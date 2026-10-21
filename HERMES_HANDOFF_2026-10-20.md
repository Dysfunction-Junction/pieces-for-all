# Hermes Handoff: Telemetry Feeds Compliance & Pieces Timeline Alignment
**Date:** 2026-10-20
**Status:** Completed & Verified (100% Tests Passing, 0 TypeScript Errors, Committed & Pushed)

---

## 1. Summary of Completed Objectives

This workstream audited and aligned all connected telemetry feeds (Windows Desktop Context Watcher, Android Companion `pieces-android-shizuku-fix`, and Sovereign Exocortex) with native PiecesOS 12.6.2 Workstream Pattern Engine (WPE) and Pieces Desktop Dart UI timeline requirements.

### Core Achievements

1. **Active Workstream Context & Window Tracking (Desktop Watcher):**
   - **File:** `pieces-for-all/scripts/get-active-windows.ps1`
     - Upgraded to Win32 `GetForegroundWindow()`, ensuring the topmost focused application window is deterministically at index 0.
     - Implemented character-by-character JSON escaping supporting control characters (`< 0x20`), `\`, `"`, `\r`, and `\n`.
     - Added `using` blocks for `System.Diagnostics.Process` disposal to eliminate Win32 process handle leaks.
     - Filtered out utility/background windows (`Program Manager`, `Windows Input Experience`, `TF_FloatingLangBar`, `MSCTFIME UI`).
   - **File:** `pieces-for-all/src/desktop-collector.ts`
     - Added `trackWindowInPatternEngine(windowTitle)` registering active window with WPE (`/workstream_pattern_engine/source_windows/create`) and incrementing score (`/source_window/{id}/scores/increment`).
     - Added LRU cache and inflight promise deduplication (`winInflight`) with `AbortSignal.timeout(3000)`.
     - In `ingestDesktopEvent`, populated conforming `schema: { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" }`, ISO-8601 `created: { value: timestamp }`, surrogate-safe `windowTitle`, and fallback for dual routes (`/workstream/events/create` $\leftrightarrow$ `/workstream_events/create`).

2. **Schema Integrity & Dual-Route Aliasing (Gateway Server):**
   - **File:** `pieces-for-all/src/server.ts`
     - Created top-level module functions `normalizeWorkstreamEnvelope` and `buildEmptyWorkstreamEnvelope`.
     - Implemented dual aliasing between Dart UI routes (`/workstream/events`, `/workstream/summaries`) and native PiecesOS OpenAPI routes (`/workstream_events`, `/workstream_summaries`).
     - Enforced strict `indices` rebuilding from the sorted array (`indices[item.id] = idx`) to resolve UI blank rendering.
     - Implemented stable, NaN-safe chronological sorting using ISO timestamps (`Date.parse(x?.created?.value ?? x?.updated?.value ?? "")`) with index tie-breaking.
     - Added unit tests in `test/server.test.ts` verifying both slash and underscore routes with valid schema envelopes.

3. **Android Telemetry & Outbox Durability:**
   - **Files:** `pieces-android-shizuku-fix/packages/allowlist/src/index.ts`, `apps/proxy/src/seeder.ts`, `seed-queue.ts`, `server.ts`
     - Allowlisted `/mobile/workstream/events`, `/mobile/workstream/summaries`, `/workstream/events`, `/workstream/summaries`, `/workstream_events`, `/workstream_summaries`, and `/workstream/events/create`.
     - Updated `seedWorkstreamEvent` to accept `timestamp?: string` and `windowTitle?: string`, attaching schema migration 24 and `created: { value: timestamp }`.
     - Updated `SeedQueue` to persist `timestamp?: string` and `title?: string`, preserving historical telemetry time upon offline queue drain.
     - Extended proxy route timeout to `ASSETS_TIMEOUT_MS` (30s) for workstream endpoints to prevent 502/504 errors on large Couchbase Lite scans.

---

## 2. Test & Verification Matrix

| Workspace / Target | Test Suite Result | TypeScript Typecheck | Commit / Push Status |
|---|---|---|---|
| `pieces-for-all` | **132/132 passing** (100%) | **0 errors** (`tsc -p tsconfig.json --noEmit`) | Commit `1fd8705` pushed to `origin/master` |
| `pieces-android-shizuku-fix` | **18/18 passing** (100%) | **0 errors** (`npm run typecheck`) | Commit `0e30998` pushed to `origin/shizuku-master` |
| `sovereign-exocortex` | **216/216 passing** (100%) | **0 errors** (`pnpm typecheck`) | Invariants and outbox routes verified clean |

---

## 3. Autonomous Triad & Advisory Review

- Advisory council verification completed via `advisor.py`.
- Incorporates all recommended invariants:
  - Strict re-indexing of `indices[item.id]` on sorted arrays.
  - NaN-resilient ISO date comparator.
  - Window tracking inflight lock and LRU cache.
  - Preservation of original event timestamp through offline queues.
- Clean git commits with zero secret leaks.
