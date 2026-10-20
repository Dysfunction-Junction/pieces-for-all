# HERMES HANDOFF — 2026-10-20: Pieces Desktop Copilot Activation & Model Inventory Unlocking

**Workspace:** `C:\Users\micha\projects\pieces-for-all`  
**Branch:** `master`  
**Commits:** `eed3e4d`, `6480c4a`, `ecd8ec2`  
**Runtime Gateway:** `http://127.0.0.1:39420` (Daemon task `task-1928`)  
**Native PiecesOS:** `http://127.0.0.1:39300` (PID 12964, Version 12.6.2)  
**Pieces Desktop App:** `pieces_for_x.exe` (PID 41408, Version 6.1.0)  

---

## 1. Problem Diagnosed & Solved

### Root Cause
While Pieces Desktop previously connected to the local proxy and cleared the read-only banner (`state=entitled`), opening the Copilot tab caused Pieces Desktop's `ModelInventoryNotifier` to query `POST http://127.0.0.1:39420/models/inventory` and `POST http://127.0.0.1:39420/os/nano_models/prepare`.

PiecesOS attempted to reach the defunct Pieces cloud to load remote organizational inventory, returning `HTTP 500 Internal Server Error: Models inventory failed` (logged in Flutter as `ApiException 595: User does not have an organization or active subscription`). As a result, Pieces Desktop displayed `"Unable to load available models"` and disabled the Copilot chat input.

### Solution Implemented
1. **Model Inventory Interception (`POST/GET /models/inventory` & `/model/inventory`):**
   - Implemented `getAuthoritativeModelInventory()` returning the full OpenAPI compliant schema with valid active models from PiecesOS (`Claude Opus 5.5`, `GPT-5.6 Luna`, `Gemini 3.8 Flash`).
   - Added model selection state retention across requests.
   - Enforced HTTP method validation (rejects invalid verbs with `405 Method Not Allowed` and `Allow: GET, POST, OPTIONS`).
2. **On-Device Nano Model Preparation Interception (`POST /os/nano_models/prepare`):**
   - Intercepted on-device nano model preparation requests, returning a clean success state (`conversation: null, error: null, tasks: []`).
   - Enforced HTTP method validation (rejects non-POST with `405 Method Not Allowed`).
3. **Verified Live Execution:**
   - Pieces Desktop log (`log-10202026.txt`) confirms:
     ```
     AccountAccessLifecycle: state=entitled enforcement=writable presentation=none canUseAi=true blockReason=null source=authoritative userId=a5a2953d-0bd2-4b59-a10c-208e65d7d29e identitySettled=true accessPhase=authoritative
     ModelsNotifier - Initialization complete: 41 total models
     MODELS - [models/stream/identifiers] Connection aware websocket _initializeWebSocket
     ModelsNotifier - WebSocket initialized with 105 model identifier(s)
     ModelsNotifier - Websocket ready for real-time updates
     ```
   - Zero `ApiException 595` errors.
   - Zero 500 errors.
   - Copilot interface is fully unlocked.

---

## 2. Verification & Test Summary

- `npx tsc --noEmit`: 0 errors.
- `npm test`: 117 tests passing across all test suites (0 failures).
- Pre-commit Triad review conducted with Codex / Claude advisory council.
- Git commit created on `master`: `eed3e4d` (*feat(desktop-proxy): intercept model inventory and on-device nano preparation for Desktop Copilot*).
