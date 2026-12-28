# Pieces for All (Prototype)

**Status:** active prototype.

> **Local Memory + Bring-Your-Own-Key LLM Reasoning for PiecesOS**
> *Decentralized architecture combining local memory context with user-owned OpenRouter reasoning.*

---

## 1. What This Is

Following the sunset of Pieces cloud services on September 28, 2026, founder Tsavo Knott articulated a compelling future for Pieces:
> *"Pieces OS running locally, with your own key through something like OpenRouter doing the LLM reasoning, and no account or subscription needed."*

**Pieces for All** is a working, local prototype of that exact vision. It acts as a lightweight local gateway (`127.0.0.1:39400`) that:
1. Keeps **PiecesOS (`127.0.0.1:39300`)** running purely on-device as the personal developer context engine (indexing code snippets, assets, and workstream events).
2. Routes LLM reasoning to **OpenRouter** with your own API key, or to a **Claude, ChatGPT, or Antigravity subscription** you already pay for through the official CLI.
3. Requires **no Pieces cloud account, no login, and no monthly subscription**.

If PiecesOS is running, queries are grounded in your real local memory with cited sources. If PiecesOS is closed or starting up, the gateway degrades gracefully instead of crashing.

---

## 2. Architecture

### Mermaid Diagram
```mermaid
flowchart TD
    User["Client / User / CLI\n(POST /ask)"] -->|1. Query| Gateway["Pieces For All Gateway\n(127.0.0.1:39400)"]
    
    subgraph LocalMachine ["Local PC (No Cloud Account Required)"]
        Gateway -->|2. Check Health & Gather Context| PiecesOS["Local PiecesOS\n(127.0.0.1:39300)"]
        PiecesOS -->|Assets & Workstream Events| Gateway
    end
    
    subgraph BYOKCloud ["User-Owned Reasoning (BYOK)"]
        Gateway -->|3. Grounded Prompt + Context Notes| OpenRouter["OpenRouter API\n(User's OPENROUTER_API_KEY)"]
        OpenRouter -->|4. LLM Completion| Gateway
    end
    
    Gateway -->|5. Answer + Cited Sources| User
```

### ASCII Flowchart
```
+--------------------------------------------------------------------------+
|                               LOCAL MACHINE                              |
|                                                                          |
|   +-----------------------+              +---------------------------+   |
|   |   Client App / User   |              |     Local PiecesOS        |   |
|   |     (curl / app)      |              |   (127.0.0.1:39300)       |   |
|   +-----------+-----------+              +-------------+-------------+   |
|               |                                        ^                 |
|       POST /ask {query}                                | 2. Pull context |
|               |                                        | (assets/events) |
|               v                                        v                 |
|   +-----------+----------------------------------------+-------------+   |
|   |                  Pieces For All Gateway (Port 39400)             |   |
|   |      - Reads memory from PiecesOS (no account needed)            |   |
|   |      - Injects context into prompt & formats citations           |   |
|   |      - Survives if PiecesOS is offline (graceful degradation)    |   |
|   +------------------------------------+-----------------------------+   |
+----------------------------------------|---------------------------------+
                                         | 3. Send grounded prompt
                                         |    (Bearer: OPENROUTER_API_KEY)
                                         v
                     +---------------------------------------+
                     |            OpenRouter API             |
                     | (meta-llama, Claude, DeepSeek, etc.)  |
                     +---------------------------------------+
```

---

## 3. Setup

**You need:** Node.js 20.6 or newer, and PiecesOS installed and running on this machine.

```bash
git clone https://github.com/Dysfunction-Junction/pieces-for-all.git
cd pieces-for-all
npm install
npm run setup     # sign in to your subscriptions, add your OpenRouter key, set options
npm run doctor    # checks Node, .env, PiecesOS, your provider, and the port
npm start         # gateway at http://127.0.0.1:39400
```

`npm run setup` walks through everything in one flow and writes `.env` for you. It never reads browser cookies or replays a web session:

| Provider | How you sign in | Notes |
|---|---|---|
| Claude (Pro / Max) | `claude auth login` (setup can run it) | used through the official `claude` CLI, tools disabled |
| ChatGPT (Plus / Pro) | `codex login` (setup can run it) | used through the official `codex` CLI, read-only |
| Google AI Pro (Antigravity) | run `agy` once and sign in | used through the official `agy` CLI, plan mode in a sandbox |
| OpenRouter | paste a key from https://openrouter.ai/keys | pay per token |
| Perplexity, Grok | none | no subscription route; use their model slugs through OpenRouter (`OPENROUTER_MODEL`, see https://openrouter.ai/models) |

Setup also asks (each has a default, press Enter to skip): the PiecesOS URL if it is not on `:39300`, a gateway access token, your name and email shown in Pieces Desktop, whether you run Ollama for semantic search, and on Windows two opt-in features described below.

### Doing it by hand

Copy `.env.example` to `.env` (`copy` on Windows, `cp` elsewhere) and fill in `REASONING_PROVIDER` and, for OpenRouter, `OPENROUTER_API_KEY`. `openrouter` is the default provider. `auto` tries Claude, then Codex, then Antigravity, then the OpenRouter key.

### Settings

Every setting is an environment variable, usually kept in `.env`. The full list with defaults is in `.env.example`. The ones you are most likely to touch:

| Variable | Default | Effect |
|---|---|---|
| `REASONING_PROVIDER` | `openrouter` | `openrouter`, `claude`, `codex`, `antigravity`, or `auto` |
| `OPENROUTER_API_KEY` | none | Your OpenRouter key |
| `OPENROUTER_MODEL` | `meta-llama/llama-3.3-70b-instruct:free` | Model slug |
| `PIECES_BASE_URL` | `http://127.0.0.1:39300` | Where PiecesOS listens |
| `PORT` | `39400` | Gateway port |
| `MEMORY_GATEWAY_TOKEN` | none, required | The gateway does not start without it. Every request and WebSocket needs `Authorization: Bearer <token>` or `x-gateway-token: <token>`. Only the web page at `/ui` opens without it, and the page then asks for it. `npm run setup` creates one, or copies an old `GATEWAY_TOKEN` to this name |
| `MEMORY_GATEWAY_INSECURE_DEV` | none | `1` lets the gateway start without a token, for local development only |
| `PIECES_USER_NAME`, `PIECES_USER_EMAIL` | `Pieces User`, empty | Shown in Pieces Desktop |
| `LOCAL_LTM_FILE` | `data/memories.jsonl` | Local memory file |
| `EXOCORTEX_EMBEDDINGS` | `1` | Set `0` if you do not run Ollama |
| `PIECES_LOCAL_PIPELINES` | `true` | The gateway runs Pieces Desktop's one-click summaries (Standup, recaps) itself with your reasoning provider. PiecesOS can't since the Pieces cloud shut down (it answers error 595). `false` passes them through |
| `PIECES_DEEP_SEARCH` | `false` | Search every asset and summary; slow, can stall PiecesOS on a large library |

**Opt-in Windows features** (off unless set to `true`):

- `ENABLE_DESKTOP_WATCHER` captures the active window, PowerShell history and git repos into local memory. `PIECES_PROJECT_ROOTS` picks the folders scanned (default `~/projects` and `~/Desktop/projects`); `PIECES_USAGE_LOG` sets where activity is logged.
- `PIECES_PORT_GUARDIAN` rewrites Pieces Desktop's port file so Desktop talks to this gateway. This edits another app's config, so leave it off unless you want that. Desktop cannot send the gateway token, so it can use this gateway only with `MEMORY_GATEWAY_INSECURE_DEV=1` and no token.

---

## 4. How to Test & Demo

### A. Health Check
```bash
curl http://127.0.0.1:39400/health
```
Add `-H "Authorization: Bearer <your MEMORY_GATEWAY_TOKEN>"` to this and every other request below. The web page at http://127.0.0.1:39400/ui asks for the token once per tab.

Example response:
```json
{
  "status": "ok",
  "uptimeSeconds": 14,
  "piecesOs": {
    "status": "up",
    "healthy": true,
    "baseUrl": "http://127.0.0.1:39300",
    "version": "12.6.2"
  },
  "openRouter": {
    "keyConfigured": true,
    "model": "meta-llama/llama-3.3-70b-instruct:free"
  },
  "message": "Pieces For All gateway is fully operational."
}
```
*(Notice: The API key is verified as present, but is **never** echoed in logs or responses).*

### B. Ask a Question Grounded in PiecesOS Memory
```bash
curl -X POST http://127.0.0.1:39400/ask \
  -H "Content-Type: application/json" \
  -d "{\"query\": \"What have I been working on regarding the Android proxy?\"}"
```
Example response:
```json
{
  "query": "What have I been working on regarding the Android proxy?",
  "answer": "Based on your saved notes [1] and recent workstream events [2], you worked on resolving the socket timeout in apps/proxy/src/server.ts and verified the Shizuku bridge relay...",
  "sources": [
    {
      "source": "asset",
      "title": "Asset: Proxy Socket Config",
      "content": "setGlobalDispatcher(new Agent({ keepAliveTimeout: 4000 }))"
    },
    {
      "source": "workstream_event",
      "title": "Workstream Event",
      "content": "User inspected proxy logs in Windows Terminal"
    }
  ],
  "grounded": true,
  "piecesConnected": true,
  "model": "meta-llama/llama-3.3-70b-instruct:free"
}
```

### C. Run the Automated Test Suite
```bash
npm test
```
Tests use a temporary home folder and memory file (`test/isolate.ts`), so they do not touch your real data or your `.env`. CI runs the type check and the tests on Linux and Windows for each pull request.

Runs the unit and integration tests covering OpenRouter errors (401, 402, 429, timeouts, cancellation), subscription CLI routing, key privacy, PiecesOS readiness polling, offline fallbacks, DNS-rebinding / Host security, loopback origins, model allowlisting, and grounded response synthesis.

---

## 5. Verification Status & Test Coverage

| Capability | Verification Status | Notes |
|---|---|---|
| **Local PiecesOS Health & Version** | Verified Locally | Tested against loopback `http://127.0.0.1:39300` probe; degrades gracefully when offline |
| **Local Asset Search & Hydration** | Unit-tested (Mocked) | Schema-validated against `/assets/search` and `/asset/{id}` formats with fallback to alternative identifiers |
| **Workstream Event Ingestion** | Unit-tested (Mocked) | Loads a recent identifier window, then batch-fetches those events. Does not snapshot the full event collection |
| **OpenRouter Completions API** | Unit-tested (Mocked) | Follows standard OpenAI-compatible chat completions specification |
| **Error & Quota Handling** | Unit-tested (Mocked) | Clean handling and status mapping for 401 (mapped to 502), 402, 429, and timeouts |
| **Key Privacy** | Unit-tested (Mocked) | Aggressive sanitization ensures zero credential leakage across logs, health, and error payloads |
| **Offline Resilience** | Unit-tested (Mocked) | If PiecesOS is down, `/ask` answers from general knowledge and explicitly flags that local memory was offline |
| **Multibyte UTF-8 Stream Safety** | Unit-tested (Mocked) | Buffer concatenation prevents character corruption across chunk boundaries |
| **Native In-Process Integration** | Proposal / Roadmap | Next evolution would be implementing this natively inside `os_server.exe` |

---

## 6. Honest Known Limits & Architectural Notes for Tsavo

1. **Upstream PiecesOS `/qgpt/*` Bug:**
   - In PiecesOS 12.5.x and 12.6.x, `/qgpt/question` and `/qgpt/relevance` return HTTP 500 or drop model allocations when cloud account bindings are absent.
   - *How this gateway solves it:* It completely bypasses `/qgpt/*` for reasoning. By default it reads a bounded window of recent workstream events (`/workstream_events/identifiers?limit=12`, then batch fetch with `transferables=false`). Full asset search and summary search are off unless `PIECES_DEEP_SEARCH=true`, because those calls keep running inside PiecesOS 12.6.2 after the client times out and can stall or crash `os_server` on a real library. Reasoning goes through OpenRouter.
2. **Cold-Boot Bind Latency:**
   - When launched, PiecesOS `os_server.exe` takes 20–30 seconds to bind port `39300` without emitting a system readiness signal.
   - *How this gateway handles it:* The gateway includes `pollReadiness()` probing on startup (3 attempts, 500ms intervals). When PiecesOS is still binding, the gateway degrades gracefully instead of hanging or crashing, and reconnects as soon as PiecesOS becomes responsive.
3. **The Ideal Future (Calling OpenRouter Natively in PiecesOS):**
   - Today, external companions and IDE plugins query this local gateway.
   - **The Ideal Architecture:** Tsavo and the Pieces engineering team could integrate an OpenRouter adapter directly into `os_server.exe` as a first-class `ModelProvider`.
   - If `os_server` exposed a local configuration setting:
     ```yaml
     model_provider: openrouter
     api_key: env:OPENROUTER_API_KEY
     default_model: meta-llama/llama-3.3-70b-instruct:free
     ```
     PiecesOS could perform relevance filtering, vector embedding lookups, and generation all natively inside its core process—with **zero cloud account dependency** and **no external proxy needed**.

---

## 7. Privacy & Data Governance Note

- **Local Memory Privacy:** PiecesOS assets and workstream events remain stored locally in your local Pieces database.
- **Third-Party Inference Routing:** When you execute a query via `/ask`, the matched local snippets and your question are sent to the selected reasoning provider. OpenRouter receives them over its API. `claude`, `codex`, and `agy` send them through the official CLI for the subscription you already pay for.
- **Model Provider Logging:** Be aware that certain `:free` tier models on OpenRouter may log or train on prompts. For proprietary or sensitive codebases, users should select privacy-first models or paid endpoints with zero-retention policies.

---

## 8. License

MIT
