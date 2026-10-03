# Pieces for All (Prototype)

> **Local Memory + Bring-Your-Own-Key LLM Reasoning for PiecesOS**
> *Decentralized architecture combining local memory context with user-owned OpenRouter reasoning.*

---

## 1. What This Is

Following the sunset of Pieces cloud services on September 28, 2026, founder Tsavo Knott articulated a compelling future for Pieces:
> *"Pieces OS running locally, with your own key through something like OpenRouter doing the LLM reasoning, and no account or subscription needed."*

**Pieces for All** is a working, local prototype of that exact vision. It acts as a lightweight local gateway (`127.0.0.1:39400`) that:
1. Keeps **PiecesOS (`127.0.0.1:39300`)** running purely on-device as the personal developer context engine (indexing code snippets, assets, and workstream events).
2. Routes all LLM reasoning to **OpenRouter** using the user's **own API key** (`OPENROUTER_API_KEY`).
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

## 3. 3-Step Setup

### Step 1: Install Dependencies
```bash
git clone <repo-url> pieces-for-all
cd pieces-for-all
npm install
```

### Step 2: Set Your OpenRouter Key
Create a `.env` file (or set environment variables in your terminal):
```bash
# Windows PowerShell:
$env:OPENROUTER_API_KEY="sk-or-v1-your-key-here"

# Linux / macOS:
export OPENROUTER_API_KEY="sk-or-v1-your-key-here"
```
*(Optional configuration: set `OPENROUTER_MODEL` to your preferred model, `GATEWAY_TOKEN` for bearer token authentication, or `OPENROUTER_ALLOWED_MODELS` to restrict models).*

### Step 3: Run the Gateway
```bash
npm start
```
The gateway will start on `http://127.0.0.1:39400`.

---

## 4. How to Test & Demo

### A. Health Check
```bash
curl http://127.0.0.1:39400/health
```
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
Runs 47 unit & integration tests covering OpenRouter errors (401, 402, 429, timeouts, cancellation), key privacy, PiecesOS readiness polling, offline fallbacks, DNS-rebinding / Host security, loopback origins, model allowlisting, and grounded response synthesis.

---

## 5. Verification Status & Test Coverage

| Capability | Verification Status | Notes |
|---|---|---|
| **Local PiecesOS Health & Version** | Verified Locally | Tested against loopback `http://127.0.0.1:39300` probe; degrades gracefully when offline |
| **Local Asset Search & Hydration** | Unit-tested (Mocked) | Schema-validated against `/assets/search` and `/asset/{id}` formats with fallback to alternative identifiers |
| **Workstream Event Ingestion** | Unit-tested (Mocked) | Verifies keyword scoring, recency sorting, and snippet extraction |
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
   - *How this gateway solves it:* It completely bypasses `/qgpt/*` for reasoning. It uses PiecesOS strictly for data retrieval (`/assets`, `/assets/search`, `/workstream_events`, `/workstream_summaries`) and executes the reasoning via OpenRouter.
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
- **Third-Party Inference Routing:** When you execute a query via `/ask`, the matched local snippets and your question are transmitted to OpenRouter.
- **Model Provider Logging:** Be aware that certain `:free` tier models on OpenRouter may log or train on prompts. For proprietary or sensitive codebases, users should select privacy-first models or paid endpoints with zero-retention policies.

---

## 8. License

MIT
