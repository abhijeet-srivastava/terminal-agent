/**
 * Not listed as a tool. MCP's own cancellation makes the client stop waiting at
 * once, but the agent must know when the tool has really stopped. So it calls this,
 * and keeps waiting for the original call to return.
 */
export const CANCEL_RUNNING = "cancel_running";
