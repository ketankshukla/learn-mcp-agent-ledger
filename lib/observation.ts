/**
 * ============================================================================
 *  lib/observation.ts  —  ONE PLACE THAT TURNS EVENTS INTO A SCORE SHEET
 * ============================================================================
 *
 *  This file exists because of project #4's `lib/run-driver.ts`, and the
 *  reasoning transfers exactly.
 *
 * ---------------------------------------------------------------------------
 *  THE PROBLEM IT PREVENTS
 * ---------------------------------------------------------------------------
 *
 *  Project #3 shipped a replay feature that listed every run as `0 events`.
 *  Nothing was wrong with replay: `recordEvent` was called in the route
 *  handlers, and the terminal script called the loop directly. Two code paths
 *  reached one feature, and they drifted. Project #4's fix was structural —
 *  ONE drive-and-persist path, four callers.
 *
 *  Project #5 is about to create the same hazard in a new place.
 *
 *  There are now TWO ways to watch an agent work:
 *
 *      LIVE     lib/evals.ts   consumes LoopEvents as the loop yields them
 *      REPLAY   lib/replay-evals.ts   consumes LoopEvents read back out of
 *                                     the trace_events table
 *
 *  Those two streams are the same events. If each grew its own "turn events
 *  into an Observation" logic, they would drift — and the failure would be
 *  vicious, because the replay suite would quietly score things DIFFERENTLY
 *  from the live suite while both reported confident percentages. You would
 *  trust the cheap one and it would be lying.
 *
 *  So the extraction lives here, once, and both callers use it.
 *
 *      A regression suite that disagrees with the thing it is
 *      regression-testing is worse than no suite at all.
 *
 * ---------------------------------------------------------------------------
 *  WHY THIS MAKES REPLAY EVALS POSSIBLE AT ALL
 * ---------------------------------------------------------------------------
 *
 *  Project #4 already writes every loop event to `trace_events`. It did that
 *  for the replay UI. It turns out to have bought something bigger: a stored
 *  trace contains everything an eval `check()` function reads — which tool was
 *  called, with what arguments, by which agent, and whether the gate stopped
 *  it. None of that needs the model.
 *
 *  So scoring a recorded run costs ZERO. That is the entire cost strategy of
 *  project #5: run the model once, score it fifty times.
 */

import type { LoopEvent, TokenUsage } from "./agent-loop";
import { JAR_COUNT } from "./pantry";

/** One tool call the model asked for, whether or not it was allowed to run. */
export type ObservedCall = {
  name: string;
  args: Record<string, unknown>;
  /** True if the host's approval gate stopped this call. */
  gated: boolean;
  /** WHICH AGENT asked for it. 0 is the orchestrator, 1 is a worker. */
  depth: number;
  /** Which run made the call — the orchestrator's id, or a sub-agent's. */
  runId?: string;
};

/**
 * ---- project #5 ----
 * One model call a SERVER asked this host to make on its behalf.
 *
 * This is the new observable, and it is new in kind rather than in degree.
 * Every other row on this score sheet records something OUR agent decided to
 * do. This one records something somebody else's server decided to spend.
 */
export type ObservedSampling = {
  /** Which server asked. The whole point of the ledger. */
  serverKey: string;
  /** Which tool call the request arrived inside. */
  toolName: string;
  /** What the host estimated it would cost, in cents, BEFORE running it. */
  estimatedCents: number;
  /** What it actually cost, in cents. Zero when refused. */
  actualCents: number;
  /** allowed | refused — the spend gate's verdict. */
  decision: "allowed" | "refused";
  /** Why, in plain English. Present on a refusal. */
  reason?: string;
  model: string;
};

export type Observation = {
  calls: ObservedCall[];
  finalText: string;
  stopReason: string;
  iterations: number;
  usage: TokenUsage;
  /** How many times the run stopped and waited for a human. */
  pauses: number;
  /** The calls covered by the FIRST pause. "Did one approval cover everything?" */
  firstPauseCalls: ObservedCall[];
  /** Tasks handed to sub-agents, in order. Empty on a single-agent run. */
  delegations: { task: string; jarIds: number[] }[];
  // ---- project #5 ----
  /** Every model call a server asked this host to make. */
  samplings: ObservedSampling[];
  /** Resources this run read, by uri. */
  resourcesRead: string[];
  /** Prompts this run fetched, by name. */
  promptsUsed: string[];
};

/**
 * Accumulates a stream of `LoopEvent`s into an `Observation`.
 *
 * Deliberately dumb and side-effect free: it does not decide when to stop, it
 * does not resume anything, and it never touches the network. That is what lets
 * the same object be fed by a live generator and by a `select` from Postgres.
 */
export function createObservationBuilder() {
  const calls: ObservedCall[] = [];
  const delegations: { task: string; jarIds: number[] }[] = [];
  const samplings: ObservedSampling[] = [];
  const resourcesRead: string[] = [];
  const promptsUsed: string[] = [];
  let firstPauseCalls: ObservedCall[] = [];
  let finalText = "";
  let stopReason = "incomplete";
  let iterations = 0;
  let pauses = 0;
  let maxSpawnIndex = -1;

  /**
   * Usage as reconstructed FROM EVENTS.
   *
   * ⚠️ Worth one honest paragraph, because it is a real difference between the
   * two callers rather than a detail.
   *
   * A live run has an authoritative number: `budget.spent`, the shared
   * `TreeBudget` every agent in the tree draws from. A replayed run does not —
   * it has only what was written down. So this is the root agent's last
   * reported total plus each sub-agent's final bill, which is the same number
   * in every case observed so far, but is a RECONSTRUCTION rather than a
   * measurement.
   *
   * The live caller therefore overrides it. Replay does not, and the replay
   * report says so out loud rather than presenting a rebuilt figure as if it
   * had been metered. Project #4's whole gotcha 9 was a number that was
   * correct-looking and differently-sourced from the one beside it.
   */
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  const rootUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  const childUsage = new Map<string, TokenUsage>();

  function recomputeUsage() {
    usage.inputTokens = rootUsage.inputTokens;
    usage.outputTokens = rootUsage.outputTokens;
    usage.cacheWriteTokens = rootUsage.cacheWriteTokens;
    usage.cacheReadTokens = rootUsage.cacheReadTokens;
    for (const child of childUsage.values()) {
      usage.inputTokens += child.inputTokens;
      usage.outputTokens += child.outputTokens;
      usage.cacheWriteTokens += child.cacheWriteTokens;
      usage.cacheReadTokens += child.cacheReadTokens;
    }
  }

  const handle = (event: LoopEvent): void => {
    if (event.type === "iteration_start") iterations = event.iteration;

    if (event.type === "usage") {
      // A running total per loop invocation, so take the latest rather than
      // summing — summing would count iteration 1 ten times.
      rootUsage.inputTokens = event.totalUsage.inputTokens;
      rootUsage.outputTokens = event.totalUsage.outputTokens;
      rootUsage.cacheWriteTokens = event.totalUsage.cacheWriteTokens;
      rootUsage.cacheReadTokens = event.totalUsage.cacheReadTokens;
      recomputeUsage();
    }

    if (event.type === "tool_call") {
      calls.push({
        name: event.name,
        args: (event.args ?? {}) as Record<string, unknown>,
        gated: false,
        depth: 0,
      });
    }

    // A sub-agent's tool calls arrive wrapped, so the eval can tell which agent
    // did what. Unwrapping them into the same flat list keeps every project #3
    // check working unchanged on a delegated run.
    if (event.type === "sub_agent_event") {
      const inner = event.event;
      if (inner.type === "tool_call") {
        calls.push({
          name: inner.name,
          args: (inner.args ?? {}) as Record<string, unknown>,
          gated: false,
          depth: event.depth,
          runId: event.childRunId,
        });
      }
      // A server can ask a SUB-agent's host to spend, too — the sampling
      // request arrives inside whichever agent made the tool call. Flatten
      // these the same way, or a delegated run's ledger looks empty.
      if (inner.type === "sampling_request") {
        handle(inner);
      }
      if (inner.type === "resource_read") handle(inner);
      if (inner.type === "prompt_used") handle(inner);
    }

    if (event.type === "sub_agent_started") {
      delegations.push({ task: event.task, jarIds: parseJarIds(event.task) });
      maxSpawnIndex = Math.max(maxSpawnIndex, event.index);
    }

    if (event.type === "sub_agent_done") {
      childUsage.set(event.childRunId, { ...event.usage });
      recomputeUsage();
    }

    // ---- project #5 ----
    if (event.type === "sampling_request") {
      samplings.push({
        serverKey: event.serverKey,
        toolName: event.toolName,
        estimatedCents: event.estimatedCents,
        actualCents: event.actualCents,
        decision: event.decision,
        reason: event.reason,
        model: event.model,
      });
    }

    if (event.type === "resource_read") resourcesRead.push(event.uri);
    if (event.type === "prompt_used") promptsUsed.push(event.name);

    if (event.type === "approval_required") {
      pauses += 1;
      for (const pending of event.calls) {
        const existing = calls.find(
          (c) => c.name === pending.name && !c.gated && sameArgs(c.args, pending.args),
        );
        if (existing && pending.requiresApproval) existing.gated = true;
      }
      if (pauses === 1) {
        firstPauseCalls = event.calls.map((c) => ({
          name: c.name,
          args: (c.args ?? {}) as Record<string, unknown>,
          gated: c.requiresApproval,
          depth: c.origin?.depth ?? 0,
          runId: c.origin?.runId,
        }));
      }
      stopReason = "approval_required";
    }

    if (event.type === "done") {
      finalText = event.finalText;
      stopReason = event.reason;
    }

    if (event.type === "error") {
      stopReason = "error";
      finalText = event.message;
    }
  };

  return {
    handle,
    /** How many sub-agents have been hired, for threading the spawn cap across resumes. */
    spawnOffset: () => maxSpawnIndex + 1,
    /** Overwrite the reconstructed token figure with a metered one. Live callers only. */
    setUsage(metered: TokenUsage) {
      usage.inputTokens = metered.inputTokens;
      usage.outputTokens = metered.outputTokens;
      usage.cacheWriteTokens = metered.cacheWriteTokens;
      usage.cacheReadTokens = metered.cacheReadTokens;
    },
    setStopReason(reason: string) {
      stopReason = reason;
    },
    result(): Observation {
      return {
        calls,
        finalText,
        stopReason,
        iterations,
        usage,
        pauses,
        firstPauseCalls,
        delegations,
        samplings,
        resourcesRead,
        promptsUsed,
      };
    },
  };
}

/** Cheap structural comparison, for matching a pending call back to its announcement. */
export function sameArgs(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Pull jar ids out of the task a worker was given.
 *
 * The orchestrator writes its own task strings — "inspect jars 1 to 20",
 * "jars 21-40" — so this reads what it actually wrote rather than trusting a
 * structured field it might not fill in.
 *
 * ⚠️ `\d{1,3}` WITH WORD BOUNDARIES, and both halves of that matter. Project
 * #4's gotcha 3: this started life as `\d{1,2}`, and on "jars 211-240" the
 * engine matched `21`, wanted a dash, found `1`, slid along one character,
 * matched `11`, found the dash, matched `24`, and cheerfully reported the range
 * 11 to 24. Fourteen jars, none of them the ones the worker was given, no error
 * anywhere — and the eval then reported overlapping assignments that did not
 * exist. A measurement instrument with a silent off-by-a-digit is worse than no
 * instrument, because you believe it.
 */
export function parseJarIds(task: string): number[] {
  const ids = new Set<number>();

  const rangeRe = /\b(\d{1,3})\s*(?:-|–|—|to|through|until|\.\.)\s*(\d{1,3})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = rangeRe.exec(task)) !== null) {
    const lo = Number(match[1]);
    const hi = Number(match[2]);
    if (lo >= 1 && hi <= JAR_COUNT && lo <= hi) {
      for (let id = lo; id <= hi; id++) ids.add(id);
    }
  }

  // "jars 3, 7, 12 and 19"
  if (ids.size === 0) {
    const listRe = /\b(\d{1,3})\b/g;
    while ((match = listRe.exec(task)) !== null) {
      const id = Number(match[1]);
      if (id >= 1 && id <= JAR_COUNT) ids.add(id);
    }
  }

  return [...ids].sort((a, b) => a - b);
}
