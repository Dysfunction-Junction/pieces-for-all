# Agent index

This file is a map. It names checkouts, ports, and the file to open. It does not describe behavior. If a line here and the code disagree, the code wins; then correct this file's path or port.

The launch table is copied from `sovereign-exocortex/apps/daemon/src/mishmash-nodes.ts`. That file is the routing contract. Checkouts sit next to each other. The launcher treats a directory as the repos root when it contains `hermes-api`, `autonomous-triad`, and `pieces-for-all`.

## Family

| Launch id | Directory | Port | Role in the launch table | Mesh entry |
|---|---|---|---|---|
| `exocortexd` | `sovereign-exocortex` | 8788 | gateway | `apps/daemon/src/server.ts` |
| `hermes-api` | `hermes-api` | 3000 | device and phone tasks | `mishmash/delegate.ts` |
| `autonomous-triad` | `autonomous-triad` | 8789 | intent and review | `triad.server` |
| `pieces-for-all` | `pieces-for-all` | 39400 | local memory gateway | `src/server.ts` |
| `agent-mesh-mcp` | `agent-mesh-mcp` | 39401 | local MCP switchboard | `src/mishmash-delegate.ts` |
| `pattern-analyzer` | `pattern-analyzer` | 39402 | pattern lifecycle ranking | `src/mishmash-delegate.ts` |
| `registry-app` | `sovereign-exocortex` | 39403 | Pending approvals and their one-time codes | `apps/daemon/src/approval-staging.ts` |
| `gut-instinct` | `Gut-Instinct` | 39404 | on-device coach contract | `mishmash/delegate.mjs` |
| `tool-registry-heartbeat` | `tool-registry-heartbeat` | 39405 | scheduled tool-inventory tasks | `mishmash/delegate.mjs` |

The home proxy (often `:8787`) and PiecesOS (`:39300`) are separate local processes. They are not checkouts in this table.

## This checkout

Mesh launch id `pieces-for-all`, port 39400, entry [`src/server.ts`](src/server.ts).

| Path | Open when the question is about |
|---|---|
| [`README.md`](README.md) | what the gateway is and how to run it. Confirm routes in `src/server.ts`. |
| [`src/server.ts`](src/server.ts) | HTTP gateway |
| [`src/pieces.ts`](src/pieces.ts) | PiecesOS client. PiecesOS itself is the separate local app, default `:39300` |
| [`src/openrouter.ts`](src/openrouter.ts) | OpenRouter reasoning path |
| [`src/reasoning.ts`](src/reasoning.ts) | reasoning selection |
| [`src/local-ltm.ts`](src/local-ltm.ts) | local long-term memory in this gateway |
| [`package.json`](package.json) | scripts (`start`, `test`, `doctor`) |

`sovereign-exocortex/packages/memory` is a different memory package inside the gateway repo. Do not treat the two as one module.

`docs/internal/` and `docs/superpowers/` are dated notes, not the API.
