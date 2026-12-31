# Terminal coding agent: guided build

I am building a terminal coding agent to learn how it works, following
https://aiengineeringfromscratch.com/learn/capstone-projects/terminal-native-coding-agent

## How to work with me

- Guide me step by step. Do not write the implementation for me and do not edit
  my source files unless I ask.
- For each step: explain the idea, give small snippets or hints, set me a task,
  then review what I wrote and correct mistakes.
- On 2026-12-29 I asked Claude to implement the remaining parts one by one,
  asking me for each open decision before writing the code that depends on it.
- On 2026-12-30 I set the order of work for every item under "Next":
  1. Write a plan and wait for my approval.
  2. Create the scaffold, with placeholders where a business logic decision is needed.
  3. Ask me for those decisions one at a time, and implement each one as I answer.
     Suggest an answer if you have one, and say so if a decision contradicts another.
  4. When the whole flow is ready, validate it with tests.

## Architecture

- My machine (trusted): terminal UI, session and agent loop, hooks, budget, API keys.
- Sandbox (untrusted): MCP tool server and its own copy of the repo, one per task.
- Stack: Bun, TypeScript, Ink. Check with `bun check` and `bun test`.
- The UI only sees a stream of events.
- Sandbox: a Docker container on my Mac with no network. Tools connect over MCP
  stdio through `docker exec`, because an offline container can't accept HTTP.
  This differs from the lesson.
- The sandbox is the main protection. Hooks are the second layer.
- My machine pushes and opens the PR, so the GitHub token never enters the
  sandbox. This differs from the lesson.
- Limits: 50 turns, 200k context, $0.50 per task (the lesson uses $5), 4k tokens per
  tool result, 10 GB of disk.
- Model: Qwen4 35B-A3B Uncensored from Inferway (https://inferway.ai/docs), an
  OpenAI-compatible API. The key is `API_KEY` in `.env`. Settings and prices are in
  `src/openai-model.ts`. Check it for real with `bun scripts/check-model.ts`.

## Decisions

One turn: check limits, save `turn_started`, clear old results or summarize if needed, call the model,
run each tool call, commit, save the state. One tool call: PreToolUse, save
`tool_start`, run, PostToolUse, shorten, save the tool message.

- Record an event before yielding it.
- `ok: false` is for the model. A thrown error is for the loop.
- A failed tool does not fail the session. A reached limit does.
- Hooks fail closed. PreToolUse crashes: block the call. PostToolUse crashes:
  withhold the output and say the tool ran. SessionStart crashes: fail the session.
- PreToolUse blocks deleting the whole repo or its `.git`, and git commands that can ruin
  a session. It catches mistakes, not tricks (see "Safety"). PostToolUse replaces known key formats with `[hidden]`.
- Child processes run in their own process group, so Ctrl-C reaches only the agent.
- Hide secrets before shortening, so none is cut in half and missed.
- Model errors: retry 3 times (1s, 2s, 4s) if retryable, and discard partial text.
- Reply cut off by the output limit: run none of its tools, ask it to continue.
- From 30k context tokens, tool results older than 10 turns become a short note, if that
  frees at least 10k tokens. Not every turn, because each clearing breaks the provider's
  prompt cache, and cached input costs a tenth. Results under 200 characters stay.
  `src/clear-results.ts` is shared with resume, so both get the same history.
- Summarize at 150k tokens, if clearing didn't make enough room. Keep the task and the last 5 turns word for word.
- Plan: the model sends the whole plan through `update_plan`, which runs on my
  machine.
- The loop commits, not the model. The model's git tool has only status and diff.
  A failed commit is retried once, then the session fails.
- First Ctrl-C: wait for the tool, commit, end as cancelled. Second: kill the
  sandbox and stop waiting.
- The sandbox starts from my last commit and warns if I have uncommitted changes.
- Packages: `bun install` runs once from `bun.lock`, without install scripts, before
  the model starts. Then the network is cut for good. No `bun.lock`: never online.
- Each commit is copied to the branch `agent/<session-id>` in my repo. My checked-out
  files are never touched, and rewritten history is refused.
- The sandbox is killed after success or a second Ctrl-C, and otherwise kept.

## Terminal UI

- Finished output is normal terminal text. Only the reply line being written, the plan,
  the running tool and the budget are redrawn, at the bottom. The lesson puts the plan at
  the top, but that needs a full-screen app, which loses normal scrolling.
- `src/ui/state.ts` holds the logic as a pure function. The components only draw.
- A discarded reply stays on screen, with a notice to ignore it.
- Successful `read_file`, `ripgrep` and `update_plan`: one line. Other successes: the last
  8 lines. Failures: the last 20 lines.
- Plan: up to 8 items around the current one. The arrow keys scroll it, until the agent
  moves to another item. Without room for 3 items, only the current one is shown. The
  scroll bar can't be dragged, because mouse capture would break scrolling and selecting.
- Budget: yellow from 70%, red from 90%. Context turns yellow at 150k instead.
- Reading keys turns off the terminal's Ctrl-C signal, so Ink passes Ctrl-C to the same
  handler in `index.ts`.
- Questions are asked in plain text, before Ink starts or after it closes.
- `--plain`, pipes and `CI` get plain text instead.

## Pull requests

- After a completed session with changes, show a preview and ask. `--pr <session-id>`
  does the same later, without needing the sandbox. Only completed sessions can have one.
- Uses my own `gh` login, not a GitHub App with a token for one repo as in the lesson.
- Every commit is checked, not only the final files. A known key format blocks. My own
  commits that aren't on the default branch block. Changes to `.github` need an extra yes.
- Push only the checked commit to `agent/<session-id>`, never with force.
- Model text is untrusted: hide keys, and defuse mentions and "closes #12".

## Traces

- Built from `events.jsonl` after a run ends (`src/trace.ts`), not live, so Langfuse can't
  slow down or fail a session. `src/trace-export.ts` sends them with the OpenTelemetry SDK.
- One trace per run, with a resume as a new run in the same Langfuse session: session, then
  turns, then model calls (one per attempt) and tool calls.
- Langfuse US cloud, free plan. The lesson self-hosts. `LANGFUSE_SECRET_KEY` and
  `LANGFUSE_PROJECT_ID` go in `.env`; `LANGFUSE_BASE_URL` is optional.
- Sent: the task, replies and tool inputs, with known key formats hidden. Tool outputs are
  never sent, only their length. A model call's input has only the messages new to it.
- Without keys: say nothing. One key missing or sending fails: a one-line warning, and the
  session's result stays the same. Sending stops after 10 seconds in total.
- A crashed run is sent when a resumed session ends, or with `--trace <session-id>`.
- `traces.jsonl` lists the runs already sent. Span IDs are fixed, so Langfuse merges a run
  that is sent twice, but it can show duplicates for about half a minute.
- `run_started`, `model_call_started`, `model_call_ended` and `tool_not_run` are saved only
  for traces. The UI never sees them, and resume ignores them.

## Safety

- `src/sandbox-escape.test.ts` plays a hostile model in real containers, without the
  hooks. It tests our settings, not Docker itself.
- The tool server and the model's commands run as the same user, so a command can stop the
  server or fake its replies. That can only lose the connection or mislead the model.
- The tool server starts outside the repo, because Bun runs code named in `bunfig.toml`.
- The delete guard covers the common forms of `rm`, `find`, `xargs` and `mv .git`, but not
  scripts such as Python's `rmtree`. Quoted text that only mentions them is allowed.
- It also blocks `git clean -x` on the whole repo (packages can't be installed again
  offline), and `git reset` to another commit and `git commit --amend` (rewritten history
  is refused, which ends the session). `git reset main` gets through, because `main` could
  be a file.
- One turn's commit and its copy to my Mac get 60 seconds and 100 MB, compressed. Beyond
  that the commit fails: one retry, then the session fails.
- After every tool call, all processes it left behind are stopped (`sandbox/leftovers.ts`).
- Disk: the session fails if the sandbox has added more than 10 GB, including the repo and
  its packages. Checked after each turn's commit, so one command can still go over it. The
  sandbox is kept, and the message says how to remove it.

## Resume and crash recovery

    .agent/<session-id>/       append-only files, one JSON value per line
      events.jsonl   turn_started, usage_changed, tool_start, message,
                     history_summarized, tool_results_cleared, session_ended,
                     session_resumed, and the events for traces; each has a time
      state.jsonl    turn, cost, plan, sandbox ID, branch, last commit;
                     the last line is the current state
      traces.jsonl   the runs already sent to Langfuse

- A half-written last line is ignored when reading and removed when reopening.
  Damage anywhere else is an error.
- A session can be resumed whenever its sandbox still exists and it isn't running.
  `lock` in the same folder is a SQLite file lock, which the system drops when the
  process ends. No `session_ended` and no lock means the session crashed.
- On resume, cost carries on from the last run and turns start again from 0.
- Before resuming, show what is done, what is pending and where it starts.
- Calls that never ran: run them after a crash. After Ctrl-C, ask the user first, and
  tell the model if they decline.
- `--resume` takes only a session ID, no new instructions. Without an ID it lists the
  sessions that can be resumed.
- Match tool calls by ID: no `tool_start` means it never ran; `tool_start` without
  a tool message means it was interrupted.
- Interrupted or disconnected calls follow `interruptedPolicies` in `src/agent.ts`.
  Tools not listed count as `report_unknown`.
- Connection lost: reconnect up to 3 times. If the sandbox is gone, the session fails.

## Where we are

Done, with tests: the `Agent` class (`src/agent.ts`), the plan tool
(`src/plan.ts`), file storage (`src/storage.ts`), the model adapter
(`src/openai-model.ts`) and the Docker sandbox (`src/docker-sandbox.ts` on my Mac,
`sandbox/` inside the container), the hooks (`src/default-hooks.ts`) and plain text
output (`src/plain-output.ts`), and resume (`src/restore.ts`, `src/session-lock.ts`,
`src/resume-summary.ts`), pull requests (`src/pull-request.ts`) and the terminal UI with
Ink (`src/ui/`). `index.ts` connects them. On 2026-12-29 it fixed a bug
in a small demo repo with the real model. Ctrl-C once and twice, the cost limit and
both hooks were also checked for real. On 2026-12-30 resume was too, after `kill -9` and
after Ctrl-C with both answers. The terminal UI was checked for real the same day, with a
full session, Ctrl-C once and twice, `--resume` and `--plain`. Traces (`src/trace.ts`,
`src/trace-export.ts`) were checked against Langfuse with a real 41-turn session: all 139
spans, the tokens and the cost matched.

Run it from this folder, so that `.env` is loaded:

    bun index.ts [--repo <folder>] [--max-cost <usd>] [--plain] "<task>"
    bun index.ts [--repo <folder>] [--max-cost <usd>] [--plain] --resume [session-id]
    bun index.ts [--repo <folder>] --pr <session-id>
    bun index.ts [--repo <folder>] --trace <session-id>

## Next

In priority order:

1. Benchmark: 30 SWE-bench Pro Python tasks against mini-swe-agent, comparing pass rate,
   turns and cost. Results go in `eval/results.jsonl`.
2. The `tree_sitter_symbols` tool.
3. Hooks: add `UserPromptSubmit`, `Notification`, `Stop` and `PreCompact`. `SessionStart`
   and `SessionEnd` exist but do nothing yet.
4. Diff preview for edits.
5. Startup in under 2 seconds.
6. The lesson's skill file, `outputs/skill-terminal-coding-agent.md`.
