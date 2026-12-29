import type { GitRun, PushResult, PushState } from "../shared/types";
import { describeError, gitPush } from "./git-ops.ts";

/** A push that did not end as a result — it threw — said as one. */
const failed = (err: unknown): PushResult => ({
  ok: false,
  error: err instanceof Error ? err.message : String(err),
  message: null,
  needsUpstream: false,
  rejected: null,
});

/** What is said of a repository this daemon has not pushed in. */
const nothingStarted = (): PushState => ({ running: false, startedAt: null, result: null });

/**
 * The pushes this daemon started, one to a repository at a time. A push can take minutes —
 * a pre-push hook that checks every plugin the push changes — longer than a call into the
 * daemon may wait, so it is not waited for: `start` answers at once, and `state` says how the
 * push is going and, once it has ended, how it came out. A push asked for while one is going
 * joins that one. What is here is this daemon's own: a push from a terminal, or one started
 * before the plugin was reloaded, is not seen.
 */
export class PushJobs {
  /** By repository root, and by the path the push was asked for: the same entry under both. */
  private readonly states = new Map<string, PushState>();
  private readonly run: GitRun;
  private readonly push: typeof gitPush;

  constructor(run: GitRun, push: typeof gitPush = gitPush) {
    this.run = run;
    this.push = push;
  }

  /** Starts a push of the repository at `cwd`, unless one is going; answers at once. */
  async start(cwd: string, setUpstream: boolean, force: boolean): Promise<PushState> {
    let root: string;
    try {
      root = (await this.run(["rev-parse", "--show-toplevel"], cwd)).trim();
    } catch (err) {
      // Not a repository, or a folder that is not there: what gitPush would have said, said now.
      return { running: false, startedAt: null, result: failed(new Error(describeError(err))) };
    }
    const going = this.states.get(root);
    if (going?.running) return going;
    const state: PushState = { running: true, startedAt: Date.now(), result: null };
    this.states.set(root, state);
    this.states.set(cwd, state);
    void this.push(this.run, cwd, setUpstream, force).then(
      (result) => this.end(state, result),
      (err) => this.end(state, failed(err)),
    );
    return state;
  }

  /** How the repository's last push is going or came out; that nothing was started, when none was. */
  state(cwd: string): PushState {
    return this.states.get(cwd) ?? nothingStarted();
  }

  private end(state: PushState, result: PushResult): void {
    state.running = false;
    state.result = result;
  }
}
