# terminal-agent

A terminal-native coding agent, written from scratch in TypeScript with Bun and Ink.

Give it a task. It reads your repository, plans the work, edits files, runs your
project's tests, commits every turn, and opens a pull request when the work is
done — all of it from the command line, with no IDE and no browser.

The model's tools run inside a disposable Docker container that never touches
your working tree, so an agent that misreads your repository cannot damage it.

---

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Tools](#tools)
- [Limits and budget](#limits-and-budget)
- [Requirements](#requirements)
- [Getting started](#getting-started)
- [Usage](#usage)
- [Configuration](#configuration)
- [Session state and crash recovery](#session-state-and-crash-recovery)
- [Pull requests](#pull-requests)
- [Terminal UI](#terminal-ui)
- [Project layout](#project-layout)
- [Testing](#testing)
- [Design principles](#design-principles)
- [Roadmap](#roadmap)
- [Further reading](#further-reading)

---

## Features

**Agent loop.** A `run → act → observe` loop driven by any
OpenAI-compatible chat completions API, with streamed replies, streamed tool
calls, retries and cost accounting.

**Sandboxed execution.** Each session gets its own Docker container holding a
copy of the repository. Tools run there over MCP; your checkout is never read or
written by the model.

**Real git integration.** The agent commits after every turn and copies those
commits to a branch (`agent/<session-id>`) in your repository, without moving
your checked-out files. A pull request can be opened from the session.

**Crash recovery and resume.** Every event is appended to a durable log before
it is shown, so a killed process (or a power cut) leaves a session that can be
continued exactly where it stopped, with its unfinished tool calls settled.

**Safety hooks.** Two fail-closed hooks wrap every tool call: one blocks a
recursive delete of the whole repository, one hides secrets in tool output
before the model or your terminal ever sees them.

**Terminal UI.** An Ink interface that keeps the plan, the running tool and the
budget at the bottom while finished output scrolls away as ordinary terminal
text — so you can still scroll, select and pipe it. Plain-text output is used
automatically for pipes and CI.

## Architecture

Two trust zones. Everything on the trusted side (your machine) owns the keys,
the budget and the git history; everything untrusted (the sandbox) holds nothing
but a copy of the repository.

```
index.ts ── PlainOutput / InkOutput (UI)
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

- **Agent** (`src/agent.ts`) — the loop, the limits, the retry policy, the
  commit after each turn. Yields one stream of events and nothing else.
- **Model adapter** (`src/openai-model.ts`) — one request per reply, streaming,
  reassembling tool calls that arrive in fragments, and reporting usage and cost
  even when the request fails.
- **Sandbox** (`src/docker-sandbox.ts`) — builds the image on demand, runs the
  container, checks that it has no network, copies the repository in and its
  commits out.
- **Hooks** (`src/default-hooks.ts`, `src/hooks.ts`) — the pluggable safety
  layer. See [Design principles](#design-principles).
- **Storage** (`src/storage.ts`, `src/session-lock.ts`) — the append-only session
  log, the snapshot state and the lock that makes a crash detectable.

## Tools

Five tools run inside the sandbox (`sandbox/tools.ts`), and one runs on your
machine:

| Tool          | Where        | What it does                                                             |
| ------------- | ------------ | ------------------------------------------------------------------------ |
| `read_file`   | sandbox      | Reads a text file, in pages, so a long file never floods the context.    |
| `edit_file`   | sandbox      | Replaces one exact occurrence of text, or creates a new file.            |
| `ripgrep`     | sandbox      | Searches file contents with a regular expression.                        |
| `run_shell`   | sandbox      | Runs a bash command, with a timeout and its own process group.           |
| `git`         | sandbox      | `status` and `diff` only. The agent commits, the model never does.       |
| `update_plan` | your machine | Replaces the whole plan. Runs locally, because the sandbox is untrusted. |

Every sandbox tool has a Zod schema (`src/tools.ts`, `sandbox/tools.ts`), so
bad model input comes back as `ok: false` with the validation error instead of
throwing: the model is told what to fix and can correct itself.

A hidden tool, `cancel_running` (`sandbox/protocol.ts`), aborts the command that
is running without ending the original call, so the agent knows when a tool has
_really_ stopped before it moves on.

## Limits and budget

The loop stops itself rather than trusting the model to stop on time.

| Limit                 | Default | Effect when reached                                  |
| --------------------- | ------- | ---------------------------------------------------- |
| `maxTurns`            | 50      | Session fails.                                       |
| `maxCostUsd`          | $0.50   | Session fails. Includes the cost of earlier resumes. |
| `maxContextTokens`    | 200,000 | Session fails.                                       |
| `summarizeAtTokens`   | 150,000 | Older history is summarized into one message first.  |
| `maxToolOutputTokens` | 4,000   | Tool output is shortened, keeping its start and end. |

All five are in `DEFAULT_LIMITS` in `src/agent.ts`. Only `--max-cost` is
changeable from the command line.

History is summarized by asking the model to condense everything between the
task and the last five turns; the task and those turns are kept word for word.
Cutting only at turn boundaries keeps every tool result with the call it answers.

## Requirements

- [Bun](https://bun.com) 1.4.5 or newer (the runtime, the test runner and the
  formatter).
- Docker (or an equivalent OCI runtime) with the `docker` CLI on `PATH`. An
  offline container cannot accept HTTP, so the tools are reached over MCP on
  stdio, tunneled through `docker exec`.
- An API key for any OpenAI-compatible chat completions provider.
- `git`, and `gh` with a logged-in account if you want pull requests.

## Getting started

```bash
bun install
bun check
bun test
```

`bun install` installs the runtime dependencies (`ink`, `react`,
`@modelcontextprotocol/sdk`, `zod`) and the dev dependencies (`@types/bun`,
`@types/react`, `ink-testing-library`, `typescript`).

Add your key to a `.env` file **in the folder you run the agent from** — it is
read from the working directory, not bundled with the project:

```bash
echo 'API_KEY=your-key-here' > .env
```

Check that the model really calls tools before trusting a session:

```bash
bun scripts/check-model.ts
```

## Usage

Run it from a git repository — that repository is what the agent works on:

```bash
bun index.ts [--repo <folder>] [--max-cost <usd>] [--plain] "<task>"
bun index.ts [--repo <folder>] [--max-cost <usd>] [--plain] --resume [session-id]
bun index.ts [--repo <folder>] --pr <session-id>
```

| Option             | Description                                                                  |
| ------------------ | ---------------------------------------------------------------------------- |
| `--repo <folder>`  | The git repository to work on. Defaults to the current folder.               |
| `--max-cost <usd>` | Stop when the session has cost this much, including any earlier resume.      |
| `--plain`          | Plain text instead of the interactive screen. Pipes and `CI` always do this. |
| `--resume [id]`    | Continue a saved session. Without an ID, list the ones you can resume.       |
| `--pr <id>`        | Push a session's branch and open a pull request.                             |

**A task.** The agent starts from your last commit and warns if you have
uncommitted changes, because those are not included.

```bash
bun index.ts "Add a --verbose flag to the CLI and cover it with tests"
```

**Interrupting.** Ctrl-C is a ladder:

1. _First press_ — the model and the running tool are asked to stop, the turn's
   work is committed, and the session ends as `cancelled`. The sandbox is kept.
2. _Second press_ — stop waiting on the sandbox at all and remove the container.
3. _Third press_ — exit, whatever is stuck.

**Exiting.** `0` completed, `1` failed, `130` cancelled, so the agent can be
scripted into a pipeline.

## Configuration

There is no config file. Everything is either a CLI flag, an environment
variable, or a constant in the source.

| Setting                                    | Where                                     | How to change it                                                                              |
| ------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| API key                                    | `.env` in the folder you run from         | `API_KEY=…`                                                                                   |
| Provider, model, max output tokens, prices | `INFERWAY_QWEN` in `src/openai-model.ts`  | Edit that object. It is a plain `OpenAIModelConfig`, so any OpenAI-compatible endpoint works. |
| Limits                                     | `DEFAULT_LIMITS` in `src/agent.ts`        | Edit the constants, or pass `--max-cost`.                                                     |
| Resume behaviour                           | `interruptedPolicies` in `src/agent.ts`   | Per tool: `rerun`, or `report_unknown` when a result cannot be trusted.                       |
| Sandbox image                              | `sandbox/Dockerfile`                      | The image is rebuilt automatically whenever its contents change.                              |
| System prompt                              | `SYSTEM_PROMPT` in `src/system-prompt.ts` | Edit the string.                                                                              |
| Safety checks                              | `createHooks` in `src/default-hooks.ts`   | Add or replace hook functions.                                                                |

The default model is `qwen/qwen4-35b-a3b-uncensored` on Inferway
(<https://inferway.ai/docs>). The sandbox starts from `bun.lock` if it is
committed, so it runs one `bun install --frozen-lockfile --ignore-scripts` while
online and is then cut off for good; a repository with no lockfile is never
online.

## Session state and crash recovery

Each session writes to `.agent/<session-id>/` in your repository (gitignored,
mode `0700`, files `0600`):

```
events.jsonl   turn_started, usage_changed, tool_start, message,
               history_summarized, session_ended, session_resumed
state.jsonl    turn, cost, plan, sandbox ID, branch, base commit, last commit;
               the last complete line is the current state
lock           a SQLite file lock, taken for as long as the session runs
```

The rules that make this work:

- **Record before yield.** Anything a resume needs is appended and `datasync`ed
  before the UI sees it, because an async generator can pause at a `yield` and
  never be resumed.
- A half-written last line is ignored when reading and removed when reopening;
  damage anywhere else is an error.
- `lock` is a SQLite lock rather than a saved process ID, because the OS drops
  it however the process dies — which is exactly the crash detection needed. No
  `session_ended` and no lock means the session crashed.
- Cost carries on from the last run; the turn count starts again from `0`.
- Calls are matched by ID: no `tool_start` means the tool never ran; a
  `tool_start` with no tool message means it was interrupted. `interruptedPolicies`
  decides what happens then — read-only tools run again, tools that change
  something report "it may have run, check first".
- After Ctrl-C you are asked about the calls that never ran; after a crash they
  simply run.
- On resume you are shown what is done, what is pending and where it starts,
  before any model call.

```bash
bun index.ts --resume              # list the sessions you can resume
bun index.ts --resume 20261229-143005-3f9a
```

A session can be resumed while its sandbox still exists. If the container is
gone, resume fails and says so.

## Pull requests

Opening one is separate from running the agent, and it happens on your machine
with your own `git` and `gh` logins — so the GitHub token never enters the
sandbox. After a completed session with changes you are offered one; `--pr`
does the same later.

```bash
bun index.ts --pr 20261229-143005-3f9a
```

**Every commit is checked, not only the final files**, because a secret added
and removed again still ends up in the history:

| Problem         | Detects                                                | Can you continue?               |
| --------------- | ------------------------------------------------------ | ------------------------------- |
| `secrets`       | A known key format added anywhere in the range         | No                              |
| `own_commits`   | Your commits that are not on the default branch yet    | No                              |
| `github_folder` | Changes to `.github`, where a workflow can use secrets | Yes, with an extra confirmation |

Only the checked commit is pushed, never with force, so commits others added to
the branch are never lost. An already-open pull request is reused rather than
duplicated.

Model text is untrusted: before it is published, secrets are hidden, and
`@mentions` and "closes #12" are defused so the agent cannot notify people or
close issues on your behalf.

## Terminal UI

Finished output is normal terminal text. Only the reply line being written, the
plan, the running tool and the budget are redrawn, at the bottom — so terminal
scrolling, selecting and `less` all keep working.

- The plan shows up to eight items around the current one; the arrow keys
  scroll it, until the agent moves to another item.
- Successful `read_file`, `ripgrep` and `update_plan` take one line. Other
  successes show the last 8 lines, failures the last 20 — because test runners
  and compilers print their summary last.
- The budget line goes yellow at 70% and red at 90%. Context turns yellow at
  the summarize threshold instead, because a high value is normal there.
- Everything untrusted passes through `printable()` (`src/plain-output.ts`),
  which removes terminal control characters, so tool output cannot repaint your
  terminal.
- `--plain`, a pipe, or `CI` gets `PlainOutput` instead of Ink. Questions are
  then asked in plain text.

## Project layout

```
index.ts                CLI: arguments, the sandbox lifecycle, Ctrl-C, resume, pull requests
src/
  agent.ts              the loop, limits, retries, commits, cancellation
  openai-model.ts       the model adapter: streaming, usage, cost, retries
  docker-sandbox.ts     image build, container lifecycle, MCP over docker exec
  detached-transport.ts MCP transport in its own process group
  default-hooks.ts      the built-in safety hooks (delete guard, secret hiding)
  hooks.ts              the hook interface
  plan.ts               update_plan, which runs on the trusted side
  storage.ts            append-only session log and state
  session-lock.ts       the lock that makes a crash detectable
  restore.ts            rebuilds a session from its event log
  resume-summary.ts     what the user is shown before a resume
  pull-request.ts       the pre-publish checks, and the publish itself
  plain-output.ts       plain-text UI, and the untrusted-text helpers
  events.ts             the event stream the UI sees
  model.ts, tools.ts, message.ts, sandbox.ts, session.ts, state.ts   the interfaces
  ui/                   the Ink screen: app.tsx, plan-box.tsx, state.ts, ink-output.tsx
sandbox/
  server.ts             the MCP tool server, inside the container
  tools.ts              the five sandbox tools
  run-command.ts        commands with their own process group, timeouts and output caps
  Dockerfile            the sandbox image
scripts/
  check-model.ts        one real request, to verify the model's tool calling
CLAUDE.md               the working notes: architecture, decisions, status
KEY-FLOWS.md            the same flows, traced through the code, end to end
```

## Testing

```bash
bun test                 # the whole suite
bun test src/agent       # one file
bun check                # type check with `bun x tsc --noEmit`
bun fmt                  # format the code
bun scripts/check-model.ts   # one real request against the model (needs API_KEY)
```

The suite covers the agent loop (limits, retries, cut-off replies, cancellation,
resume), the model adapter (streaming, usage estimation, every error class), the
hooks, the storage layer, the pull-request checks, and both UIs. The Docker
sandbox tests use real containers and skip themselves when Docker is not
running, so `bun test` passes on a machine without it.

## Design principles

- **The sandbox is the boundary; hooks are the second layer.** The container is
  what stops a hostile command, not a pattern matcher — hooks catch mistakes,
  not tricks.
- **Hooks fail closed.** A `PreToolUse` hook that crashes blocks the call; a
  `PostToolUse` hook that crashes withholds the output and says the tool may
  have run.
- **`ok: false` is for the model, a thrown error is for the loop.** A failed tool
  never fails the session; a reached limit does.
- **Everything from the sandbox is untrusted.** Control characters are stripped,
  output is shortened, secrets are replaced, and an untrusted tool cannot
  replace `update_plan`.
- **Secrets are hidden before output is shortened**, so none is cut in half and
  missed.
- **Child processes run in their own process group**, so Ctrl-C reaches only the
  agent — not the commit it was in the middle of.
- **The loop commits, not the model.** The model's git tool is read-only, and
  rewritten history is refused when commits are copied back.

## Roadmap

- OpenTelemetry traces for every tool call, with tokens and cost per turn.
- A benchmark against a baseline agent on a set of SWE-bench-style tasks.
- A `tree_sitter_symbols` tool for structural code search.
- Safety tests that try to escape the sandbox and to get past the delete guard.
- More hooks: `UserPromptSubmit`, `Notification`, `Stop`, `PreCompact`.
- A diff preview for edits, and a startup time under two seconds.

## Further reading

- [`KEY-FLOWS.md`](KEY-FLOWS.md) — the same flows traced through the code, start
  to finish: starting a session, one turn, one tool call, resume, and a pull
  request.
- [`CLAUDE.md`](CLAUDE.md) — the architecture summary, the decisions taken and
  what has been checked for real.
- [`src/system-prompt.ts`](src/system-prompt.ts) — the whole prompt the model
  gets.

## License

Private project — no license file yet.
