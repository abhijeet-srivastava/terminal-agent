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
- Limits: 50 turns, 200k context, $5 per task, 4k tokens per tool result.
- Model: Qwen4 35B-A3B Uncensored from Inferway (https://inferway.ai/docs), an
  OpenAI-compatible API. The key is `API_KEY` in `.env`. Settings and prices are in
  `src/openai-model.ts`. Check it for real with `bun scripts/check-model.ts`.

## Decisions

One turn: check limits, save `turn_started`, summarize if needed, call the model,
run each tool call, commit, save the state. One tool call: PreToolUse, save
`tool_start`, run, PostToolUse, shorten, save the tool message.

- Record an event before yielding it.
- `ok: false` is for the model. A thrown error is for the loop.
- A failed tool does not fail the session. A reached limit does.
- Hooks fail closed. PreToolUse crashes: block the call. PostToolUse crashes:
  withhold the output and say the tool ran. SessionStart crashes: fail the session.
- Hide secrets before shortening, so none is cut in half and missed.
- Model errors: retry 3 times (1s, 2s, 4s) if retryable, and discard partial text.
- Reply cut off by the output limit: run none of its tools, ask it to continue.
- Summarize at 150k tokens. Keep the task and the last 5 turns word for word.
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

## Crash recovery

    .agent/<session-id>/       append-only files, one JSON value per line
      events.jsonl   turn_started, usage_changed, tool_start, message,
                     history_summarized, session_ended
      state.jsonl    turn, cost, plan, sandbox ID, branch, last commit;
                     the last line is the current state

- A half-written last line is ignored when reading and removed when reopening.
  Damage anywhere else is an error.
- No `session_ended` and no running process means the session crashed.
- Match tool calls by ID: no `tool_start` means it never ran; `tool_start` without
  a tool message means it was interrupted.
- Interrupted or disconnected calls follow `interruptedPolicies` in `src/agent.ts`.
  Tools not listed count as `report_unknown`.
- Connection lost: reconnect up to 3 times. If the sandbox is gone, the session fails.

## Where we are

Done, with tests: the `Agent` class (`src/agent.ts`), the plan tool
(`src/plan.ts`), file storage (`src/storage.ts`), the model adapter
(`src/openai-model.ts`) and the Docker sandbox (`src/docker-sandbox.ts` on my Mac,
`sandbox/` inside the container). The adapter is tested against a local server, but
not yet against Inferway. Nothing connects the parts yet: `index.ts` is a stub.

## Next

1. Run `bun scripts/check-model.ts` with a real key, and confirm the prices: the
   ones I gave are lower than those in Inferway's catalog on 2026-12-29.
2. `index.ts`: connect the parts and run a first real task with plain text output.
3. Hooks: block dangerous commands, hide secrets in output.
4. Terminal UI with Ink.
5. Resume after a crash.
6. Push and open the PR from my machine.
7. The `tree_sitter_symbols` tool.
