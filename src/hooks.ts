import type { TerminalState } from "./session";
import type { ToolCall, ToolResult } from "./tools";


export type PreToolUseDecision =
| {decision:"allowed";}
| {decision:"blocked"; reason: string};

export type PreToolUseInput = {
    toolCall: ToolCall;
};

export type PostToolUseInput = {
    toolCall: ToolCall;
    result: ToolResult;
};

export type SessionStartInput = {
    sessionId: string;
    repo: string;
    task: string;
};

export type SessionEndInput = SessionStartInput & {
    state: TerminalState;
};

export type Hooks = {
    preToolUse(input: PreToolUseInput):Promise<PreToolUseDecision>;
    postToolUse(input: PostToolUseInput):Promise<ToolResult>;
    sessionStart(input: SessionStartInput):Promise<void>;
    sessionEnd(input: SessionEndInput):Promise<void>;
}