# Terminal coding agent: guided build

I am building a terminal coding agent to learn how it works, following
https://aiengineeringfromscratch.com/learn/capstone-projects/terminal-native-coding-agent

## How to work with me

- Guide me step by step. Do not write the implementation for me and do not edit
  my source files unless I ask.
- For each step: explain the idea, give small snippets or hints, set me a task,
  then review what I wrote and correct mistakes.
- Finish the low-level design before we start coding.

## Architecture (agreed)

- My machine (trusted): terminal UI, session and agent loop, hooks, budget, API keys.
- Sandbox (untrusted): MCP tool server and one git worktree per task.
- One turn: check limits, plan, PreToolUse hooks, run tool in sandbox,
  shorten output, PostToolUse hooks, repeat until there are no tool calls.
- Tool errors go back to the model as normal results.

## Proposed decisions (I have not objected to any)

- Stack: Bun, TypeScript, Ink. OpenRouter is suggested for models, not confirmed.
- The UI only sees a stream of events.
- The model rewrites the whole plan each time.
- Tools connect over MCP StreamableHTTP. Each result is capped at about 4k tokens.
- The sandbox is the main protection. Hooks are the second layer.
- Limits: 50 turns, 200k context, $5 per task. Summarize old turns at about 150k.
- My machine pushes and opens the PR, so the GitHub token never enters the
  sandbox. This differs from the lesson.

## Crash recovery (designed)

    .agent/<session-id>/
      events.jsonl   every message, tool start and tool finish; append only
      state.json     plan, budget used, sandbox ID, branch, last commit

- Write state.json to a temporary file, then rename it.
- Ignore a half-written last line in events.jsonl.
- Record a tool call before running it and again after it finishes.
- Commit after each turn that changes files, and copy commits to my machine.
- Resume: load both files, reconnect to or recreate the sandbox, give any
  unfinished tool call a result, continue the loop.
- Rerun an interrupted call only if it is idempotent. Otherwise tell the model
  the outcome is unknown and let it check.

## Data types so far

    type Tool<Input> = {
      name: string;
      description: string;
      inputSchema: object;
      onInterrupted: "rerun" | "report_unknown";
      run(input: Input, signal: AbortSignal): Promise<ToolResult>;
    };
    type ToolResult = { ok: boolean; output: string };

- read_file: rerun. edit_file: report_unknown. run_shell: always report_unknown.

## Where we are

Low-level design, part 1 (data types). I still owe answers to these. Ask me for
them and review my answers. Do not answer them for me:

1. Which onInterrupted value fits ripgrep and tree_sitter_symbols?
2. The git tool handles status, diff, commit and push. Does one value work for
   all four? If not, how should the design change?

## Next

1. Rest of the data types: events, plan, messages, tool calls
2. Session states: running, cancelling, completed, failed, cancelled
3. Interfaces: Model, Tool, Hook, Sandbox
4. The loop in pseudocode, including errors and cancellation
5. Storage details
6. Then implementation, starting with 1a: an agent that emits events
   (1b session state, 1c Ctrl-C and SessionEnd, 1d Ink UI)