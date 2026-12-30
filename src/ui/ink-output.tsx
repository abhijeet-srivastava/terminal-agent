import { type Instance, render } from "ink";
import type { AgentEvent } from "../events";
import type { Output } from "../plain-output";
import { App, type ShownLimits } from "./app";
import { addNotice, initialState, reduce, type SavedUi, type UiState } from "./state";

/** Shows a session with Ink. Needs a real terminal. */
export class InkOutput implements Output {
  private state: UiState;
  private readonly ink: Instance;

  constructor(
    private readonly limits: ShownLimits,
    private readonly onCtrlC: () => void,
    saved?: SavedUi,
  ) {
    this.state = initialState(saved);
    // onCtrlC decides what happens, because the first press must not close the screen.
    this.ink = render(this.view(), { exitOnCtrlC: false });
  }

  show(event: AgentEvent): void {
    this.update(reduce(this.state, event));
  }

  line(text: string): void {
    this.update(addNotice(this.state, text));
  }

  /** Leaves the last screen in place and gives the terminal back. */
  async close(): Promise<void> {
    this.ink.unmount();
    await this.ink.waitUntilExit();
  }

  private update(state: UiState): void {
    this.state = state;
    this.ink.rerender(this.view());
  }

  private view() {
    return <App state={this.state} limits={this.limits} onCtrlC={this.onCtrlC} />;
  }
}
