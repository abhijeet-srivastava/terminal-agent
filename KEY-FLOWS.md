# Key flows, end to end

A map of how a run moves through this project. The architecture summary and the
list of decisions live in `CLAUDE.md`; this document traces the actual code paths.

**Two trust zones.** Everything on the trusted side (your machine) lives in
`index.ts` and `src/`. Everything untrusted (the Docker sandbox) lives in
`sandbox/`. They talk over MCP on stdio, tunneled through `docker exec`.

```
index.ts ── PlainOutput (UI)
   │            ▲
   │            │ AgentEvent stream (the only thing the UI sees)
   ▼            │
Agent (src/agent.ts)
   ├── Model (src/openai-model.ts) ── OpenAI-compatible HTTP + SSE
   ├── Sandbox (src/docker-sandbox.ts) ── MCP client ── docker exec ──► MCP server (sandbox/server.ts)
   │                                                                  └── tools (sandbox/tools.ts)
   ├── Hooks (src/default-hooks.ts)   fail-closed safety checks
   └── Storage (src/storage.ts)        .agent/<session-id>/{events,state}.jsonl + lock
```

---

## 1. Starting a session (`bun index.ts "<task>"`)

1. **`main()` in `index.ts`** parses args, finds the repo with `git rev-parse`,
   makes a session ID (`20261229-143005-3f9a`: time + random suffix, safe as a
   folder and branch name), and installs the SIGINT handler.
2. **`DockerSandboxProvider.bootstrap(sessionId)`** (`src/docker-sandbox.ts`):
   - Takes `baseCommit` = your `HEAD`, warns if you have uncommitted changes
     (they are *not* included — the agent starts from the last commit).
   - Builds the image on demand: `sandbox/server.ts` is bundled by `Bun.build`,
     hashed together with `sandbox/Dockerfile`, and tagged
     `terminal-agent-sandbox:<hash>` — the tag changes whenever the contents do.
   - Runs a container: `--cap-drop=ALL`, `no-new-privileges`, 4 GB / 2 CPUs /
     512 pids, labels carrying the branch and base commit so it can be found
     again on resume. Network is `bridge` only if `bun.lock` is in HEAD.
   - `copyRepoIn`: sends a `git bundle` of HEAD in; the container inits a repo,
     fetches the bundle, checks out branch `agent/<session-id>`. Your real
     files are never touched.
   - If there was a lockfile: one `bun install --frozen-lockfile --ignore-scripts`
     (no install scripts, because they'd run code while online), then the
     container is disconnected from every network — offline for good.
3. **`connect`** verifies the container really has no networks, then opens the
   MCP connection through `DetachedTransport` (`src/detached-transport.ts`):
   `docker exec --interactive <id> bun /opt/agent/server.js`, child in its own
   process group so Ctrl-C doesn't kill it mid-commit.
4. **`openSessionStorage`** (`src/storage.ts`) opens `.agent/<id>/events.jsonl`
   and `state.jsonl` (append-only JSONL, `0600`, `datasync` after each append so
   even a power cut keeps a `tool_start`), and `lockSession` (`src/session-lock.ts`)
   takes a SQLite exclusive lock — the OS drops it if the process dies however
   it dies, which is exactly the crash detection needed.
5. **`Agent.run(task)`** (`src/agent.ts`): saves the first state (so even a
   crash in turn 1 can be resumed), fires the `sessionStart` hook, fetches the
   sandbox's tool list, and replaces the sandbox's `update_plan` with the
   trusted one from `src/plan.ts` (the sandbox is untrusted, so it can't swap
   out the agent's own tool).

### Inside the sandbox

`sandbox/server.ts` is an MCP server on stdio. `listTools` exposes the tools
from `sandbox/tools.ts`; each tool's zod schema is checked before it runs
(`defineTool`), so bad model input comes back as `ok: false` with the validation
error — the model gets told what to fix instead of the call throwing. Tools:
`read_file`, `edit_file`, `ripgrep`, `run_shell`, `git` (status/diff only —
the *agent* commits). `run_shell` uses `sandbox/run-command.ts`: each command
gets its own process group, a timeout, and an output buffer that keeps only
~500 KB from each end so an output flood can't eat memory. A hidden tool
`cancel_running` aborts the current work without ending the original call, so
the agent knows when the tool has *really* stopped before it moves on. When the
agent disconnects, the server aborts any running command and exits, so no
command keeps mutating files behind the back of the next connection.

---

## 2. One session (`Agent.runSession` → `runTurn` → tool calls)

The whole session is an `AsyncGenerator<AgentEvent>`; the UI (`PlainOutput` in
`src/plain-output.ts`) only ever sees the yielded events.

### A turn

1. `checkLimits`: turn ≥ 50, cost ≥ limit, or context ≥ 200k → **failed**;
   context ≥ 150k → summarize first, unless clearing makes enough room.
2. Record + yield `turn_started`. (Invariant: **record before yield** — the
   generator may pause at a yield and never be resumed.)
3. If context ≥ 30k and it frees ≥ 10k tokens: `clearResults` replaces tool results
   older than the last 10 turns with a note, and records `tool_results_cleared`.
   If summarizing is still needed: `summarizeHistory` asks the model (with `SUMMARY_PROMPT`, no
   tools) to condense everything between the task and the last 5 turns, then
   history becomes `[task, summary, kept…]` and a `history_summarized` event is
   recorded. Cutting only at turn boundaries keeps every tool result with the
   call it answers.
4. `callModel` → `requestReply` → `streamReply`: one attempt at a complete
   reply, streaming from `OpenAIModel.stream`.
   - The adapter (`src/openai-model.ts`) POSTs to `/chat/completions` with
     `stream_options: include_usage`, reads the SSE stream, reassembles
     fragmentary tool calls by index (`ReplyBuilder`), and always yields a
     `usage_changed` even after an error (the provider bills the input anyway;
     tokens are estimated if usage is missing). `finish_reason: "length"` maps
     to `completed { reason: "output_limit" }`.
   - Failures: if `retryable` (rate_limited, upstream_timeout,
     model_unavailable, HTTP 408/429/5xx, connection errors — but not
     `free_quota_exhausted`), `requestReply` retries up to 3 times at 1s/2s/4s
     (or the provider's `Retry-After`, capped at 60s). Partial text is
     discarded: `reply_discarded` event, and the failed reply is never saved.
   - A cut-off reply runs **none** of its tool calls; a `CUT_OFF_NOTICE` user
     message is added asking the model to continue in smaller steps.
5. Each tool call of the reply goes through `executeToolCall` (below). If the
   reply had no tool calls and wasn't cut off → the session **completed**.
6. Otherwise `commitChanges`: the *agent* commits in the sandbox each turn
   (`sandbox.commitTurn`, hooks path bypassed because the model could add git
   hooks), and copies new commits out to your repo's `agent/<session-id>`
   branch via a git bundle fetch with `fsckObjects=true` — rewritten history
   is refused, your checked-out files are never touched. Comparing against
   `lastCommit` makes a retried commit safe. Then the full state is saved to
   `state.jsonl`.

### One tool call (`executeToolCall`)

1. `preToolUse` hook. **Fails closed**: if the hook throws, the call is blocked.
   The real check (`src/default-hooks.ts`) blocks `run_shell` commands that
   recursively delete the whole repo or its `.git`.
2. If allowed: record + yield `tool_start`. (Its presence in the log means
   "this may have run" — that distinction drives resume.)
3. `update_plan` runs locally (`src/plan.ts`, validates, emits a `plan`
   event); every other tool goes through `sandbox.runTool`, which sends the MCP
   `callTool` with an 11-minute timeout and wires the abort signal to
   `cancel_running`.
4. `postToolUse` hook cleans the result (**fails closed**: on a hook error the
   whole output is withheld, with a message saying the tool may have run). The
   real hook replaces known secret formats (PEM keys, `sk-…`, `ghp_…`, AKIA…,
   named AWS secret keys) with `[hidden]`.
5. Shortening happens **after** cleaning, so a secret can't be cut in half and
   missed: results over ~16k chars keep equal parts of start and end with a
   marker between.
6. `finishToolCall`: add the (cleaned) tool message to history, yield
   `tool_end`.

### Ending and cancellation

`finish` records `session_ended` (completed / failed with reason / cancelled),
runs `sessionEnd`, and kills the sandbox on completion. The SIGINT ladder in
`index.ts` + `Agent.cancel`:

- **1st Ctrl-C**: `abort.abort()` — the model stream and tool calls are asked
  to stop; the current turn's work is committed; the session ends "cancelled".
- **2nd Ctrl-C**: `force.abort()` — `unlessForced` stops waiting on the sandbox
  at all and `sandbox.kill()` removes the container.
- **3rd** (or after the session ended): `process.exit(130)`.

On failure or single-Ctrl-C the sandbox is **kept**, so the session can be
resumed; the exact commands are printed at the end.

---

## 3. Resume and crash recovery (`--resume`)

Two append-only files per session:

```
.agent/<id>/events.jsonl   saved events (turn_started, usage_changed, tool_start,
                           message, history_summarized, tool_results_cleared,
                           session_ended, session_resumed)
.agent/<id>/state.jsonl    full state per save (turn, cost, plan, sandboxId, branch,
                           baseCommit, lastCommit); the last complete line is current
```

`prepareResume` in `index.ts`: takes the SQLite lock **before** reading (so no
other process is still writing), rebuilds the session with
`restoreSession(events)` (`src/restore.ts`), checks the sandbox container still
exists via its label, shows `resumeSummary` (what's done, what's pending, where
it starts), and checks the cost limit.

`restoreSession` replays the event log: messages, plan, usage totals, and the
crucial part — a `Map` of the last reply's tool calls, marked by whether a
`tool_start` was saved:

| Log says | Meaning | Resume behavior (policy in `interruptedPolicies`) |
|---|---|---|
| call + `tool_start` + tool message | done | skip |
| call + `tool_start`, no message | interrupted mid-run | `rerun` tools (read/search/git/plan) run again; `report_unknown` tools (edit_file, run_shell) get a "may have run — check first" result |
| call, no `tool_start` | certainly never ran | run now; if the stop was Ctrl-C, ask the user first (declining yields a "user declined" notice) |

`Agent.resume` then: restores messages/cost/plan, yields `session_resumed`,
settles the last turn's pending calls per that table, commits, and continues
the loop. Cost carries over; **turn count restarts from 0**. A crash is
distinguishable from a clean stop because there's a `lock` file behavior and no
`session_ended` after the last `session_resumed`. `--resume` with no ID lists
the resumable sessions (those with a state, a finished-enough log, and a live
container).

---

## 4. Pull request (`--pr <id>`, or offered after a completed session)

All in `src/pull-request.ts`, on your machine, using **your own** `git` and
`gh` logins — the GitHub token never enters the sandbox.

1. `preparePullRequest`: requires the session ended `completed`, reads the
   saved branch + base commit, fetches origin's default branch, and checks
   **every commit** on the range (`git log -p`), not just the final files:
   - `secrets`: a known key format added anywhere in history → **not
     confirmable** (`canConfirm` is false), nothing pushes.
   - `own_commits`: your commits not on the default branch → **not
     confirmable**.
   - `github_folder`: changes to `.github` (workflows can use repo secrets) →
     confirmable, asks for an extra yes.
2. Builds title (from the task's first line) and body (Task, Result, Plan,
   changed files, turns/cost). Model text is untrusted: `clean()` hides
   secrets, defuses `@mentions` and "closes #12" with zero-width characters.
3. After your confirm, `publishPullRequest` pushes exactly the checked commit
   (`git push origin <commit>:refs/heads/<branch>`, never force), reuses an
   already-open PR if there is one, otherwise `gh pr create`.

---

## Cross-cutting invariants worth remembering

- **Record before yield.** Anything resume needs (`Agent.record`) is appended
  and fsynced before the UI sees it.
- **`ok: false` vs thrown.** A failed *tool* returns `ok: false` (the model
  sees and can react); a *thrown* error means the loop/handles it.
- **Hooks fail closed**; the sandbox is the primary boundary, hooks the second
  layer (they catch mistakes, not tricks).
- **Everything from the sandbox is untrusted**: control characters are stripped
  (`printable`), output is shortened, secrets are replaced, and untrusted tools
  can't replace `update_plan`.
- **Child processes get their own process groups** everywhere (`run-command.ts`,
  `DetachedTransport`, `docker-sandbox.ts`), so Ctrl-C reaches the agent and
  not its helpers.
- The loop commits, not the model; each commit lands on `agent/<session-id>`
  in your repo without touching your checkout.

## Checks

- `bun test` — 152 unit tests pass (the 10 Docker sandbox tests skip when
  Docker isn't running).
- `bun run typecheck` (`bun check`) — no type errors.
- `bun scripts/check-model.ts` — one real request to verify the model's tool
  calling (needs `API_KEY` in `.env`).