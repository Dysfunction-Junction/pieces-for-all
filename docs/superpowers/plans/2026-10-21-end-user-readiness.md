# End-User Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `pieces-for-all` installable by someone other than its author: no hardcoded personal identity or paths, risky features opt-in, a `doctor` command, and accurate setup docs.

**Architecture:** Replace hardcoded values with two small modules (`src/identity.ts`, `src/paths.ts`) that read env vars and per-install state in `data/`. Flip two default-on features to default-off. Add `scripts/doctor.ts` that reuses `PiecesClient.checkHealth`, and `scripts/setup.ts`, an interactive wizard that shows sign-in status and commands for each subscription CLI and stores the OpenRouter key in `.env`. Rewrite README and `.env.example` last, once behavior is final.

**Tech Stack:** TypeScript (ESM), Node >=20.6, `tsx`, `node:test` via `test/runner.ts`.

**Spec:** Readiness review given in the conversation on 2026-10-21 (blockers 1-5 plus the smaller items: Pieces port discovery, repo hygiene). No separate spec file.

## Global Constraints

- `npx tsc --noEmit` reports 0 errors and `npm test` passes (currently 132/132) after every task.
- No source file contains `micha`, `Michael`, `Hebert`, `Papa-Bear4216`, `dysfunctionjunction`, or any of the fixed IDs `a5a2953d-0bd2-4b59-a10c-208e65d7d29e`, `4050fb02-c724-4d3e-ad65-fa4c5b918ec1`.
- Zero new runtime dependencies (package.json has only devDependencies today).
- Existing env var names keep working: `PIECES_BASE_URL`, `PORT`, `GATEWAY_TOKEN`, `LOCAL_LTM_FILE`, `ENABLE_DESKTOP_WATCHER`, `PIECES_PORT_GUARDIAN`, `PIECES_DEEP_SEARCH`.
- Setup never reads browser cookies or replays web sessions: subscriptions are used only through the vendor's official CLI, which performs its own login. The OpenRouter key is never printed, logged, or committed (`.env` stays gitignored).
- Windows and non-Windows must both start the gateway without errors.

## Review Focus

- `HOME`/`USERPROFILE` both unset: path helpers return `null`, nothing throws, watcher stays off.
- `data/identity.json` is corrupt or unwritable (read-only install dir): identity falls back to an in-memory random ID and the gateway still starts.
- `PIECES_USER_EMAIL` unset: profile endpoints return a valid object with empty `email`, never `undefined`.
- Non-Windows host with `ENABLE_DESKTOP_WATCHER=true`: watcher logs one line and skips, no PowerShell calls.
- Ollama missing on a fresh machine: embeddings are off by default in the written `.env` so memory search still works lexically.
- Setup run twice, or with an existing `.env` containing other keys and comments: only `OPENROUTER_API_KEY` and `REASONING_PROVIDER` lines change; everything else is preserved byte-for-byte.
- Setup input of a pasted key with surrounding whitespace or quotes: trimmed and stored unquoted.
- `PIECES_PROJECT_ROOTS` containing empty segments or trailing separators: ignored, not resolved to the cwd.

---

### Task 1: Per-install identity instead of the author's profile

**Files:**
- Create: `src/identity.ts`
- Create: `test/identity.test.ts`
- Modify: `src/server.ts:343-470` (`getLifetimeSubscription`, `getDefaultUserProfile`, the `existingSubId || ...` fallback at ~462), `src/server.ts:1503` and `:1574` (hardcoded `a5a2953d...`)
- Modify: `test/server.test.ts:1429`, `test/runner.ts` (register the new test file)

**Interfaces:**
- Produces: `export interface Identity { userId: string; subscriptionId: string; name: string; email: string; }` and `export function loadIdentity(options?: { dataDir?: string; env?: NodeJS.ProcessEnv }): Identity` and `export function getIdentity(): Identity` (memoized `loadIdentity()`), all in `src/identity.ts`.
- Produces: `getLifetimeSubscription(subId?: string, userId?: string)` and `getDefaultUserProfile(userId?: string)` keep their names; defaults come from `getIdentity()`.

- [ ] **Step 1: Write failing tests in `test/identity.test.ts`**
  - `loadIdentity - generates and persists stable IDs`: call twice with the same temp `dataDir`; `userId` and `subscriptionId` are equal across calls, match `/^[0-9a-f-]{36}$/`, and `data/identity.json` exists.
  - `loadIdentity - env overrides name and email`: with `PIECES_USER_NAME="Ada"`, `PIECES_USER_EMAIL="ada@example.com"`, results equal those strings; unset gives `name === "Pieces User"`, `email === ""`.
  - `loadIdentity - corrupt identity.json is replaced`: write `{not json`, call, expect valid UUIDs and no throw.
  - `loadIdentity - unwritable dataDir falls back to memory`: pass a `dataDir` that is a file path; expect valid UUIDs, no throw.
  - `getDefaultUserProfile - contains no author identity`: `JSON.stringify(getDefaultUserProfile())` does not match `/Hebert|Papa-Bear|dysfunctionjunction|micha/i`.

- [ ] **Step 2: Run `npx tsx test/runner.ts` and confirm the new tests fail** (module not found).

- [ ] **Step 3: Implement `src/identity.ts`.** Persist `{userId, subscriptionId}` as JSON in `<repo>/data/identity.json` using `crypto.randomUUID()`; catch every fs error and fall back to in-memory IDs; read name/email from `PIECES_USER_NAME`/`PIECES_USER_EMAIL`.

- [ ] **Step 4: Rewire `src/server.ts`.** Default parameters of `getLifetimeSubscription` and `getDefaultUserProfile` and the literals at ~462, 1503, 1574 use `getIdentity()`. In the profile, drop `picture`, `vanityname`, `descope.descope_id`, the GitHub `profileData`, and the fixed Google `user_id`; keep `providers.iterable` with one `{ type: "google-oauth2", user_id: <userId>, created, updated }` entry so Desktop's `fromJson` shape (see commit `87ceace`) is unchanged. Replace `created` timestamps with `new Date().toISOString()` and drop the fixed `subscription_id`, `product_id`, `price_id` values for generated placeholders derived from `subscriptionId`.

- [ ] **Step 5: Update `test/server.test.ts:1429`** to compare `metaRes.body.metadata.global_id` with `getIdentity().userId`.

- [ ] **Step 6: Run `npx tsc --noEmit && npm test`**; expect 0 errors, all pass.

- [ ] **Step 7: Manual check** (cannot be automated): start the gateway, open Pieces Desktop against it, confirm the model picker and sign-in state still load. If Desktop rejects the profile, restore the single field it needs and add it to the shape test; report which.

- [ ] **Step 8: Commit** `fix(identity): generate per-install identity instead of hardcoded author profile`.

---

### Task 2: Remove hardcoded user paths

**Files:**
- Create: `src/paths.ts`, `test/paths.test.ts`
- Modify: `src/continuous-refiner.ts:32,36,~473`, `src/desktop-collector.ts:67-77,228`, `scripts/ingest-post-sunset.ts:22`, `test/runner.ts`

**Interfaces:**
- Produces in `src/paths.ts`:
  - `userHome(env?: NodeJS.ProcessEnv): string | null` — `USERPROFILE` then `HOME`, else `null`.
  - `usageLogPath(env?): string | null` — `PIECES_USAGE_LOG`, else `<home>/.claude/pieces-usage-log.jsonl`, else `null`.
  - `projectRoots(env?): string[]` — `PIECES_PROJECT_ROOTS` split on `path.delimiter`, empty segments dropped; if unset, `<home>/projects` and `<home>/Desktop/projects`; `[]` when no home.
  - `powershellHistoryPath(env?): string | null` — `APPDATA/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt`, `null` if `APPDATA` unset.
  - `mem0Script(env?): string | null` — `MEM0_SCRIPT` only; no default.

- [ ] **Step 1: Write failing tests** in `test/paths.test.ts` with an injected `env`: each function's env-override case, the default case, and the no-home case returning `null`/`[]`; `projectRoots` with `"a;;b;"` (use `path.delimiter`) returns exactly two entries.

- [ ] **Step 2: Run `npx tsx test/runner.ts`; confirm the new tests fail.**

- [ ] **Step 3: Implement `src/paths.ts`** per the interface above.

- [ ] **Step 4: Replace the hardcoded fallbacks.** `DesktopCollector` constructor uses `usageLogPath()` and `projectRoots()`; when a helper returns `null` the related feature is skipped, not defaulted. `getRecentShellCommands` uses `powershellHistoryPath()` and returns `[]` on `null`. In `continuous-refiner.ts`, `USAGE_LOG` comes from `usageLogPath()` (refiner returns early with a clear log line if `null`) and the Mem0 bridge runs only when `mem0Script()` is non-null. Same for `scripts/ingest-post-sunset.ts`.

- [ ] **Step 5: Run `grep -rn "C:/Users\|micha" src scripts` and confirm no matches**, then `npx tsc --noEmit && npm test`.

- [ ] **Step 6: Commit** `fix(paths): resolve user paths from env, drop hardcoded C:/Users/micha`.

---

### Task 3: Risky features opt-in; watcher Windows-only

**Files:**
- Modify: `src/server.ts:~803-806` (portGuardian creation), `src/server.ts:~2279` and `:~2289` (start gates), `test/server.test.ts`, `test/port-guardian.test.ts` only if they depend on defaults

**Interfaces:**
- Consumes: `process.env.ENABLE_DESKTOP_WATCHER`, `process.env.PIECES_PORT_GUARDIAN`, `process.platform`.
- Produces: both features run only when their env var equals `"true"`; the watcher additionally requires `process.platform === "win32"`.

- [ ] **Step 1: Write failing tests in `test/server.test.ts`:**
  - `startServer - port guardian is off by default`: with `PIECES_PORT_GUARDIAN` unset, the server starts and `config.portGuardian` is never started (inject a fake with a `start` counter).
  - `startServer - desktop watcher is off by default`: inject a fake `desktopCollector` with a `start` counter; expect 0 calls when `ENABLE_DESKTOP_WATCHER` is unset, 1 call when `"true"` on win32 (skip that assertion on other platforms).

- [ ] **Step 2: Run them; confirm they fail** (both currently start by default).

- [ ] **Step 3: Change the gates** to `=== "true"`; add a single startup log line per skipped feature naming the env var that enables it. Non-win32 with the watcher enabled logs "Desktop watcher is Windows-only; skipping" and does not start.

- [ ] **Step 4: Run `npx tsc --noEmit && npm test`.**

- [ ] **Step 5: Commit** `fix(defaults): make port guardian and desktop watcher opt-in`.

---

### Task 4: `npm run doctor`

**Files:**
- Create: `scripts/doctor.ts`, `test/doctor.test.ts`
- Modify: `package.json` (add `"doctor": "tsx scripts/doctor.ts"`), `test/runner.ts`

**Interfaces:**
- Consumes: `PiecesClient.checkHealth(timeoutMs, signal): Promise<HealthCheckResult>` from `src/pieces.ts`; `loadEnv` from `src/env.ts`; `subscriptionCommand`/`defaultCredentialCheck` from `src/subscription.ts`.
- Produces: `export interface DoctorCheck { name: string; ok: boolean; detail: string; fix?: string }` and `export async function runDoctor(deps?: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch; envFileExists?: boolean }): Promise<DoctorCheck[]>` in `scripts/doctor.ts`; the CLI entry prints one line per check and exits 1 if any `ok` is false.

Checks, in order: Node >= 20.6; `.env` exists (fix: `copy .env.example .env`); PiecesOS reachable, probing `PIECES_BASE_URL` if set, else `http://127.0.0.1:39300` then `http://127.0.0.1:1000` (fix when none respond: start PiecesOS and wait 30s, or set `PIECES_BASE_URL`); a reasoning provider is usable (`OPENROUTER_API_KEY` set, or the chosen `REASONING_PROVIDER` CLI credentials present); gateway port (`PORT`, default 39400) is free.

- [ ] **Step 1: Write failing tests** in `test/doctor.test.ts` with an injected `fetchFn`: Pieces down returns a failed `PiecesOS` check whose `fix` mentions `PIECES_BASE_URL`; Pieces answering on `:1000` only returns ok with `detail` naming `:1000`; missing key and no CLI provider returns a failed provider check; the happy path returns all `ok`.
- [ ] **Step 2: Run; confirm failure.**
- [ ] **Step 3: Implement `runDoctor` and the CLI entry** guarded so importing the module does not run it.
- [ ] **Step 4: Run `npx tsc --noEmit && npm test`, then `npm run doctor` on this machine;** expect a readable pass/fail list.
- [ ] **Step 5: Commit** `feat(doctor): add npm run doctor for first-run checks`.

---

### Task 5: `npm run setup` wizard (subscription sign-in + OpenRouter key)

**Files:**
- Create: `scripts/setup.ts`, `test/setup.test.ts`
- Modify: `package.json` (add `"setup": "tsx scripts/setup.ts"`), `test/runner.ts`

**Interfaces:**
- Consumes: `defaultCredentialCheck(provider: SubscriptionProvider): boolean` and `subscriptionCommand(provider)` from `src/subscription.ts`.
- Produces in `scripts/setup.ts`:
  - `export interface ProviderGuide { id: "claude" | "codex" | "antigravity" | "openrouter"; label: string; loginCommand: string | null; url: string; signedIn: boolean | null; note: string }`
  - `export function providerGuides(deps?: { credentialCheck?: (p: SubscriptionProvider) => boolean }): ProviderGuide[]`
  - `export function upsertEnv(content: string, updates: Record<string, string>): string` — replaces an existing `KEY=` line or appends; leaves every other line untouched.
  - `export function normalizeKey(raw: string): string` — trims whitespace and one pair of surrounding quotes.
  - `export async function runSetup(deps?: { ask?: (q: string) => Promise<string>; envPath?: string; spawnLogin?: (cmd: string) => Promise<number>; log?: (s: string) => void }): Promise<void>`

Guide content (fixed by this plan; confirm each command against the installed CLI's `--help` during implementation and correct the table if it differs):

| id | Sign-in | Link | Used via |
|---|---|---|---|
| claude | run `claude`, then `/login` in the CLI (Claude Pro/Max) | https://claude.ai | official `claude` CLI |
| codex | `codex login` (ChatGPT Plus/Pro) | https://chatgpt.com | official `codex` CLI |
| antigravity | run `agy` once and sign in with Google (Google AI Pro) | https://antigravity.google | official `agy` CLI |
| openrouter | paste API key | https://openrouter.ai/keys | `OPENROUTER_API_KEY` |

Perplexity and Grok: no official subscription CLI is supported by the gateway. The wizard lists them under "via OpenRouter", showing the model slugs to put in `OPENROUTER_MODEL` (verify current slugs at https://openrouter.ai/models; do not hardcode guesses), and says they bill per token, not through a subscription.

**Settings asked in the same flow** (after sign-in and the OpenRouter key; each has a default shown in brackets, Enter keeps it, and only changed answers are written):

| Order | Variable | Question | Default |
|---|---|---|---|
| 1 | `REASONING_PROVIDER` | Which provider answers? | `auto` if any CLI signed in, else `openrouter` |
| 2 | `OPENROUTER_API_KEY` | Paste key (hidden) | keep existing |
| 3 | `OPENROUTER_MODEL` | Model slug (only if provider is `openrouter` or `auto`) | `meta-llama/llama-3.3-70b-instruct:free` |
| 4 | `PIECES_BASE_URL` | PiecesOS URL; wizard probes `:39300` then `:1000` and offers the one that answers | `http://127.0.0.1:39300` |
| 5 | `GATEWAY_TOKEN` | Generate a random token? (recommended) | yes, `crypto.randomBytes(24).toString("hex")`; shown once in the output as the token clients must send |
| 6 | `PIECES_USER_NAME`, `PIECES_USER_EMAIL` | Name and email shown in Pieces Desktop | blank / `Pieces User` |
| 7 | `EXOCORTEX_EMBEDDINGS`, `OLLAMA_URL`, `EXOCORTEX_EMBED_MODEL` | Use local Ollama embeddings for memory search? Currently ON by default; wizard checks `OLLAMA_URL` (default in `src/embeddings.ts`) and, if unreachable, writes `EXOCORTEX_EMBEDDINGS=0` | on only if Ollama answers |
| 8 | `ENABLE_DESKTOP_WATCHER`, `PIECES_PROJECT_ROOTS` | Windows only: capture active window, shell history and git repos into local memory? If yes, ask project folders | off |
| 9 | `PIECES_PORT_GUARDIAN` | Move Pieces Desktop to the gateway port by rewriting its `.port.txt`? | off, with a one-line warning |

Not asked (left to `.env.example` comments as advanced): `PORT`, `OPENROUTER_ALLOWED_MODELS`, `OPENROUTER_BASE_URL`, `CLAUDE_MODEL`, `CODEX_MODEL`, `ANTIGRAVITY_MODEL`, `LOCAL_LTM_FILE`, `PIECES_DEEP_SEARCH`, `MAX_*_SNIPPETS`, `EXOCORTEX_EMBED_MIN_COSINE`, `PIECES_USAGE_LOG`, `MEM0_SCRIPT`. The wizard asks `PORT` only if the default 39400 is in use.

- [ ] **Step 1: Write failing tests** in `test/setup.test.ts`:
  - `upsertEnv - replaces existing key and preserves comments and other lines` (input with a comment, `PORT=1`, `OPENROUTER_API_KEY=old`; only that line changes).
  - `upsertEnv - appends missing key with trailing newline`.
  - `normalizeKey - strips whitespace and quotes` (`'  "sk-or-v1-abc" '` becomes `sk-or-v1-abc`).
  - `providerGuides - reports signedIn from credential check`: stub returns true for `claude` only; guide `claude.signedIn === true`, `codex.signedIn === false`; `openrouter.signedIn === null`.
  - `runSetup - writes key and provider, never logs the key`: scripted `ask` answers (provider `openrouter`, key `sk-or-v1-secret`); resulting `.env` contains both lines; no string passed to `log` contains `secret`.
  - `runSetup - creates .env from .env.example when missing`.
  - `runSetup - empty key answer leaves existing key unchanged`.
  - `runSetup - generates GATEWAY_TOKEN of 48 hex chars when accepted and keeps an existing one`.
  - `runSetup - writes EXOCORTEX_EMBEDDINGS=0 when Ollama probe fails` (stub `fetchFn` rejecting).
  - `runSetup - offers :1000 when only it answers` (stub `fetchFn`; add `fetchFn` to deps).
  - `runSetup - unanswered optional questions write nothing`.
- [ ] **Step 2: Run `npx tsx test/runner.ts`; confirm the new tests fail.**
- [ ] **Step 3: Implement `scripts/setup.ts`.** Flow: print the guide table with signed-in status and link; for each subscription CLI not signed in, offer to run its `loginCommand` via `spawnLogin` (inherit stdio, so the CLI opens its own browser login); ask which `REASONING_PROVIDER` to use (default `auto` if any CLI is signed in, else `openrouter`); ask for the OpenRouter key with the input hidden when stdin is a TTY (skip prompt on Enter); write via `upsertEnv`, creating `.env` from `.env.example` if absent; finish by printing "Next: npm run doctor". The CLI entry is guarded so importing the module does not run it.
- [ ] **Step 4: Run `npx tsc --noEmit && npm test`**, then `npm run setup` against a scratch copy of `.env` and confirm `.env` diff shows only the two keys.
- [ ] **Step 5: Commit** `feat(setup): add npm run setup wizard for subscription sign-in and OpenRouter key`.

---

### Task 6: Docs and repo hygiene

**Files:**
- Modify: `README.md` (sections 3, 4C, 5), `.env.example`
- Move: `ANTIGRAVITY_BRIEF.md`, `HERMES_HANDOFF_2026-10-20.md`, `RESULT.md` to `docs/internal/`; `scripts/_probe_*.py`, `scripts/_live_probe.mjs` to `scripts/dev/`
- Modify: `.gitignore` (add `data/identity.json` is already covered by `data/`; confirm only)

- [ ] **Step 1: Rewrite README section 3** to: install Node >=20.6, `npm install`, `npm run setup` (replaces the manual `.env` copy and key entry; document the manual route as a fallback), `npm run doctor`, `npm start`. State that PiecesOS must be installed and running, the default URL, and `PIECES_BASE_URL`.
- [ ] **Step 2: Fix README facts:** test count becomes "run `npm test`" (no number); add a short "Optional features" table for `ENABLE_DESKTOP_WATCHER`, `PIECES_PORT_GUARDIAN`, `PIECES_DEEP_SEARCH`, `LOCAL_LTM_FILE`, `PIECES_USER_NAME`, `PIECES_USER_EMAIL`, `PIECES_USAGE_LOG`, `PIECES_PROJECT_ROOTS`, `MEM0_SCRIPT`, each with default and one-line effect.
- [ ] **Step 3: Extend `.env.example`** with every variable in that table plus `REASONING_PROVIDER`, `CLAUDE_MODEL`, `CODEX_MODEL`, `ANTIGRAVITY_MODEL`, commented out with defaults.
- [ ] **Step 4: `git mv` the files listed above;** run `grep -rn "ANTIGRAVITY_BRIEF\|RESULT.md\|_probe_" README.md package.json scripts src test` and fix any reference.
- [ ] **Step 5: Final verification:** `npx tsc --noEmit && npm test`, and a fresh-clone smoke test: clone to a temp dir, `npm install`, `copy .env.example .env`, `npm run doctor`, `npm start`, `curl http://127.0.0.1:39400/health`, expecting `status: "ok"`.
- [ ] **Step 6: Commit** `docs: first-run setup, env reference, and repo cleanup`.

---

## Self-Review

- Coverage: blockers 1 (Task 1), 2 (Task 2), 3-4 (Task 3), 5 (Tasks 5-6), and the smaller items (port discovery in Task 4, hygiene in Task 5) each map to a task.
- Types: `Identity`/`getIdentity` (Task 1), `projectRoots`/`usageLogPath`/`powershellHistoryPath`/`mem0Script` (Task 2), `runDoctor`/`DoctorCheck` (Task 4) are referenced with identical names elsewhere.
- Known gap: Task 1 Step 7 needs a human with Pieces Desktop; if Desktop requires a populated GitHub or Descope block, that surfaces there, not in unit tests.
