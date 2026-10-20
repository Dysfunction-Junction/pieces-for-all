# Pieces For All Handoff — 2026-10-20

## Summary of Accomplishments

1. **Root Cause Diagnosis for Missing Computer Context:**
   - PiecesOS (`os_server.exe` on `:39300`) is strictly an ingestion and database engine.
   - Desktop activity was historically captured by the closed-source `PiecesDesktop` client, which ceased running after the 2026-09-28 cloud sunset.
   - The Android companion (`pieces-android-companion-seamless` on port 8787) was actively streaming thousands of events, dominating recency-sorted queries.

2. **Native Windows Desktop Context Collector Implemented:**
   - Created [`src/desktop-collector.ts`](file:///C:/Users/micha/projects/pieces-for-all/src/desktop-collector.ts):
     - Uses Win32 desktop API ([`scripts/get-active-windows.ps1`](file:///C:/Users/micha/projects/pieces-for-all/scripts/get-active-windows.ps1)) to capture top-level foreground and Z-order windows without process injection.
     - Scans active repositories across `~/projects` and `~/Desktop/projects` for git commits and file modifications.
     - Scans `ConsoleHost_history.txt` for recent shell commands.
     - Formats clean timeline events: e.g. `[Windows · Git] Committed in sovereign-exocortex: "..."`, `[Windows · Shell] Executed command: "pnpm --filter @exocortex/mobile dev"`.
     - Ingests events into PiecesOS via `POST /workstream_events/create` and `LocalLTM` (`data/memories.jsonl`).
     - Includes smart debouncing and deduplication.

3. **Pieces Desktop "Crack" / Spoofing Gateway Implemented & Verified:**
   - Pieces Desktop reads `AppData\Local\Mesh Intelligent Technologies, Inc\Pieces OS\com.pieces.os\production\Config\.port.txt` to discover PiecesOS. Configured to point to port `39420` (`pieces-for-all`).
   - Granted AppContainer loopback exemption for `com.meshintelligenttechnologi.piecesdesktop_84gz00a5z79wr`.
   - **Absolute URI Reverse-Proxy Fix**: Normalized inbound requests so Dart `HttpClient` absolute request targets (`http://127.0.0.1:39420/.well-known/version`) parse and route cleanly to upstream PiecesOS without 400 Bad Request.
   - **RFC 6455 WebSocket Upgrade Proxying**: Built lightweight, dependency-free WebSocket streaming proxy (`server.on("upgrade")`) forwarding all real-time streams (`/conversations/stream`, `/models/stream`, `/user/account_access_status/stream`). On `/user/stream`, it intercepts server-to-client text frames, injects the active enterprise license into `user.subscriptions`, and re-encodes frames on the fly.
   - **OpenAPI Schema-Compliant Subscription Spoofing**:
     - `POST /connect` & `GET /user`: Return `ReferencedSubscription` with valid `price_id`, `product_id`, `quantity`, `term: "year"`, `user`, and `active: true`.
     - `GET /subscriptions` & `GET /subscription/*`: Hydrates matching subscription IDs directly.
     - `POST /user/has_feature_access`: Returns `{ canUse: true, enabled: true, isEnterpriseUser: true, reason: null }`.
     - `POST /user/beta_status`: Returns `{ beta: true, canUse: true }`.
   - **Token-Shielded QGPT Bridge**:
     - `POST /qgpt/question` & `POST /qgpt/stream`: Intercepts Desktop Copilot queries and forwards them to our Triad Token Shield Reasoning pipeline (Claude Pro CLI / Codex / Antigravity with zero-token MCP stripper, `--tools ""`, saving ~576k tokens and $0 incremental cost).
     - Formats responses directly into PiecesOS SDK OpenAPI schema (`answers.iterable[0].text`).

4. **Live Verification Results:**
   - Pieces Desktop attached to port `39420`: `Updating apiConfigurationProvider - PORT: 39420`.
   - `AccountAccessLifecycle` settled on:
     ```
     state=entitled enforcement=writable presentation=none canUseAi=true blockReason=null source=authoritative
     ```
   - Read-only banner is completely removed (`presentation=none`).
   - AI features unlocked: `WorkstreamEventSuggestedPromptsNotifier - Refresh completed` (no longer blocked by `canUseAi=false`).
   - All **115** tests passing in `npm test`. Clean TypeScript check (`npx tsc --noEmit` = 0 errors).

## Live Configuration
- **PiecesOS Backend:** `http://127.0.0.1:39300` (Version `12.6.2`, status: `up`)
- **Pieces For All Gateway:** `http://127.0.0.1:39420` (running background task)
- **Config Port Redirect:** `C:\Users\micha\AppData\Local\Mesh Intelligent Technologies, Inc\Pieces OS\com.pieces.os\production\Config\.port.txt` set to `39420`
- **Pieces Desktop App:** Active, entitled, and connected to `:39420`.
