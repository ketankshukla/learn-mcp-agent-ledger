/**
 * ============================================================================
 *  lib/run-driver.ts  —  THE ONE PLACE THAT RUNS AN AGENT AND WRITES IT DOWN
 * ============================================================================
 *
 *  This file exists because of a bug in project #3, and the bug is worth more
 *  than the fix.
 *
 * ---------------------------------------------------------------------------
 *  THE STORY (project #3, Appendix A, gotcha 4)
 * ---------------------------------------------------------------------------
 *
 *  Project #3 finished its replay feature, ran it, and got a list of runs that
 *  all said `0 events`. Replay appeared broken. It wasn't. `recordEvent` was
 *  called inside the ROUTE HANDLERS, and the terminal checkpoint script called
 *  the loop directly — so every run made from the terminal had a row in `runs`
 *  and nothing at all in `trace_events`.
 *
 *  Two code paths reached the same feature. They drifted. The symptom appeared
 *  in the newest code and the cause was in the oldest.
 *
 *  The stated lesson was "record the trace in the script too." That is the fix.
 *  It is not the lesson. The lesson is that the second implementation should
 *  never have existed — and project #4 has FOUR callers who all need to start
 *  an agent and persist it:
 *
 *      app/api/chat/route.ts     the browser starts a run
 *      app/api/resume/route.ts   the browser approves something
 *      scripts/07-crew.ts        the terminal checkpoint
 *      scripts/04-approval.ts    the approve/deny checkpoint
 *
 *  Four copies of "drive the loop, persist as you go, handle the pause" would
 *  drift four ways. So there is one copy, here, and everything else calls it.
 *
 * ---------------------------------------------------------------------------
 *  WHAT MAKES THIS HARDER THAN PROJECT #3'S VERSION
 * ---------------------------------------------------------------------------
 *
 *  A run is now a TREE, so persisting one means persisting several. When the
 *  orchestrator hires a worker, this file gives the worker its own row in
 *  `runs` and its own stream of rows in `trace_events` — which is what makes
 *  phase 4's nested replay a `select` rather than a feature.
 *
 *  That means keeping one sequence counter PER AGENT. A single shared counter
 *  would interleave three workers' traces into one numbered list, and replaying
 *  a worker would show you a third of its own events with two thirds of
 *  somebody else's mixed in.
 */

import type Anthropic from "@anthropic-ai/sdk";
import {
  MODEL,
  createBudget,
  runAgentLoop,
  toolResultMessage,
  type Effort,
  type LoopEvent,
  type TreeBudget,
} from "./agent-loop";
import { crewLoopOptions, resolveApproval, type PauseState } from "./crew";
import { buildToolbox } from "./toolbox";
import { getServerConfigs } from "./servers";
import {
  appendChatMessage,
  countSubRuns,
  createSubRun,
  finishRun,
  finishSubRun,
  getRun,
  nextSeq,
  pauseRunForApproval,
  pauseSubRun,
  recordEvent,
  setRunMode,
  type RunRow,
} from "./runs";

/**
 * What the driver sends to whoever is watching.
 *
 * Every `LoopEvent`, plus a couple of envelope events that only make sense at
 * this level (which run id was created, was this a resume). Deliberately the
 * same shape the browser consumes, so the terminal scripts and the UI are
 * looking at exactly the same stream.
 */
export type DriverEvent =
  | LoopEvent
  | { type: "run_started"; runId: string; conversationId: string }
  | { type: "run_resumed"; runId: string; conversationId: string };

export type DriveOptions = {
  effort?: Effort;
  /** Give the top-level agent `spawn_agent`? The variable under test. */
  delegate?: boolean;
  stream?: boolean;
  budget?: TreeBudget;
};

/**
 * Persist one event, in the right agent's trace.
 *
 * ⚠️ THE `sub_agent_event` BRANCH IS THE INTERESTING ONE.
 *
 * A child's events arrive wrapped, addressed to the child's run id. They are
 * written to the CHILD's trace, under the child's own sequence numbers — and
 * they are NOT written to the parent's. The parent's trace records that it
 * hired somebody and what they reported; the details live with whoever did the
 * work.
 *
 * That is not just tidiness, it is the same idea as the head chef keeping only
 * the plan in their head. It is also what makes "expand this sub-agent" in the
 * replay UI a query against one run id rather than a filter over a mixed pile.
 */
export class TraceWriter {
  /** One sequence counter per agent. See the header note about why. */
  private seq = new Map<string, number>();

  constructor(private readonly conversationId: string, private readonly effort: string) {}

  async seed(runId: string): Promise<void> {
    this.seq.set(runId, await nextSeq(runId));
  }

  private next(runId: string): number {
    const current = this.seq.get(runId) ?? 0;
    this.seq.set(runId, current + 1);
    return current;
  }

  async write(rootRunId: string, event: LoopEvent): Promise<void> {
    if (event.type === "sub_agent_started") {
      // Give the worker a row before any of its events land, so a trace row can
      // never reference a run that doesn't exist yet.
      await createSubRun({
        runId: event.childRunId,
        conversationId: this.conversationId,
        parentRunId: rootRunId,
        depth: event.depth,
        task: event.task,
        model: MODEL,
        effort: this.effort,
      });
      if (!this.seq.has(event.childRunId)) this.seq.set(event.childRunId, 0);
    }

    if (event.type === "sub_agent_event") {
      const childId = event.childRunId;
      if (!this.seq.has(childId)) this.seq.set(childId, 0);
      await recordEvent(childId, this.next(childId), event.event);

      // A worker that stops for approval gets its own row marked, so the tree
      // is honest about who is waiting even though the human is answering at
      // the top.
      if (event.event.type === "approval_required") {
        await pauseSubRun({
          runId: childId,
          messages: event.event.messages,
          pending: event.event.calls,
          iterations: event.event.iteration,
          usage: event.event.totalUsage,
        });
      }
      return;
    }

    if (event.type === "sub_agent_done") {
      await finishSubRun({
        runId: event.childRunId,
        report: event.report,
        stopReason: event.reason,
        iterations: event.iterations,
        usage: event.usage,
      });
    }

    await recordEvent(rootRunId, this.next(rootRunId), event);
  }
}

/**
 * ---------------------------------------------------------------------------
 *  DRIVE A RUN FROM A GIVEN STARTING STATE.
 * ---------------------------------------------------------------------------
 *
 *  Shared by both entry points below, because "start a run" and "resume a run"
 *  differ only in where the message array came from. Once you have the array,
 *  there is one behaviour.
 */
async function* drive(args: {
  runId: string;
  conversationId: string;
  messages: Anthropic.MessageParam[];
  iterationOffset: number;
  spawnOffset: number;
  writer: TraceWriter;
  budget: TreeBudget;
  effort: Effort;
  delegate: boolean;
  stream: boolean;
  persistFinalMessage: boolean;
}): AsyncGenerator<DriverEvent, void, void> {
  const toolbox = await buildToolbox(getServerConfigs());

  for await (const event of runAgentLoop({
    messages: args.messages,
    toolbox,
    stream: args.stream,
    effort: args.effort,
    gate: true,
    iterationOffset: args.iterationOffset,
    budget: args.budget,
    runId: args.runId,
    depth: 0,
    ...crewLoopOptions(args.delegate, args.spawnOffset),
  })) {
    // Persist FIRST, then forward. If the browser goes away mid-run the trace
    // is still complete and the run is still replayable.
    await args.writer.write(args.runId, event);

    if (event.type === "approval_required") {
      await pauseRunForApproval({
        runId: args.runId,
        messages: event.messages,
        pending: event.calls,
        iterations: event.iteration,
        usage: event.totalUsage,
        // The two project #4 fields. Without them, saying yes would re-run the
        // sub-agents that had already finished, and there would be nothing left
        // of the one that stopped.
        partial: event.partial ?? null,
        children: event.children ?? null,
      });
      yield event;
      return; // <- THE REQUEST ENDS HERE.
    }

    if (event.type === "done") {
      await finishRun({
        runId: args.runId,
        status: "done",
        messages: event.messages,
        finalText: event.finalText,
        stopReason: event.reason,
        detail: event.detail,
        iterations: event.iterations,
        usage: event.totalUsage,
      });
      if (args.persistFinalMessage && event.finalText.trim()) {
        await appendChatMessage(
          args.conversationId,
          "assistant",
          event.finalText.trim(),
          args.runId,
        );
      }
      yield event;
      return;
    }

    if (event.type === "error") {
      await finishRun({ runId: args.runId, status: "error", detail: event.message });
    }

    yield event;
  }
}

/** Start a brand-new run and stream it, persisting every step. */
export async function* startRun(args: {
  runId: string;
  conversationId: string;
  messages: Anthropic.MessageParam[];
  options?: DriveOptions;
}): AsyncGenerator<DriverEvent, void, void> {
  const effort = args.options?.effort ?? "medium";
  const delegate = args.options?.delegate ?? true;
  const writer = new TraceWriter(args.conversationId, effort);
  await writer.seed(args.runId);

  // ---- project #5 ----
  // Stamp the mode on the row before anything else happens, so a run that dies
  // halfway is still correctly labelled for the replay suite.
  await setRunMode(args.runId, delegate ? "crew" : "single");

  yield { type: "run_started", runId: args.runId, conversationId: args.conversationId };

  yield* drive({
    runId: args.runId,
    conversationId: args.conversationId,
    messages: args.messages,
    iterationOffset: 0,
    spawnOffset: 0,
    writer,
    budget: args.options?.budget ?? createBudget(),
    effort,
    delegate: args.options?.delegate ?? true,
    stream: args.options?.stream ?? false,
    persistFinalMessage: true,
  });
}

/**
 * ---------------------------------------------------------------------------
 *  RESUME. The other side of the pause, now that a pause can be a whole tree.
 * ---------------------------------------------------------------------------
 *
 *  Project #3's version was four lines and it is still four lines underneath:
 *  read the run, turn decisions into tool results, append, call the loop. What
 *  changed is that "turn decisions into tool results" may now mean restarting
 *  two sub-agents and waiting for them to finish, which is what
 *  `resolveApproval` does.
 *
 *  Everything else — the 409 on a double-click, the fail-closed default, the
 *  iteration offset — is project #3's, unchanged, because it was right.
 */
export async function* resumeRun(args: {
  run: RunRow;
  decisions: Record<string, "approved" | "denied">;
  options?: DriveOptions;
}): AsyncGenerator<DriverEvent, void, void> {
  const { run, decisions } = args;
  const effort = (args.options?.effort ?? (run.effort as Effort) ?? "medium") as Effort;

  const writer = new TraceWriter(run.conversation_id, effort);
  await writer.seed(run.id);

  yield { type: "run_resumed", runId: run.id, conversationId: run.conversation_id };

  const toolbox = await buildToolbox(getServerConfigs());
  const budget = args.options?.budget ?? createBudget();

  // Events produced while sub-agents are being restarted have to reach both the
  // database and the caller. `pending` collects them; the loop below drains it.
  // (The same problem `createEventQueue` solves in the loop, at a smaller
  // scale — here the work is awaited in one go, so a plain array is enough.)
  const collected: LoopEvent[] = [];

  const pause: PauseState = {
    calls: run.pending ?? [],
    messages: run.messages,
    iteration: run.iterations,
    partial: run.partial_results ?? undefined,
    children: run.paused_children ?? undefined,
  };

  let resolvedResults: { id: string; text: string; isError: boolean }[] | null = null;

  // Resolving one pause can produce another: approve a worker's first
  // destructive call and it may immediately ask for a second. Bounded, because
  // an unbounded "keep resolving" is a way to spend a lot of money on one click.
  for (let round = 0; round < 4; round++) {
    const resolution = await resolveApproval({
      toolbox,
      pause,
      decisions,
      budget,
      effort,
      emit: (event) => collected.push(event),
    });

    for (const event of collected.splice(0)) {
      await writer.write(run.id, event);
      yield event;
    }

    if (resolution.kind === "results") {
      for (const r of resolution.results) {
        const event: LoopEvent = {
          type: "tool_result",
          id: r.id,
          name: r.name,
          text: r.text,
          isError: r.isError,
          ms: r.ms,
        };
        await writer.write(run.id, event);
        yield { ...event, denied: r.denied } as DriverEvent;
      }
      resolvedResults = resolution.results;
      break;
    }

    // A sub-agent stopped again. Freeze the tree once more and end the request.
    await pauseRunForApproval({
      runId: run.id,
      messages: pause.messages,
      pending: resolution.calls,
      iterations: pause.iteration,
      usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
      partial: resolution.partial,
      children: resolution.children,
    });

    const again: LoopEvent = {
      type: "approval_required",
      iteration: pause.iteration,
      calls: resolution.calls,
      messages: pause.messages,
      totalUsage: budget.spent,
      partial: resolution.partial,
      children: resolution.children,
    };
    await writer.write(run.id, again);
    yield again;
    return;
  }

  if (!resolvedResults) {
    await finishRun({
      runId: run.id,
      status: "error",
      detail: "Sub-agents kept stopping for approval. Giving up rather than looping.",
    });
    yield { type: "error", message: "Sub-agents kept stopping for approval." };
    return;
  }

  // ...and the loop simply continues. It never learns it was paused.
  yield* drive({
    runId: run.id,
    conversationId: run.conversation_id,
    messages: [...pause.messages, toolResultMessage(resolvedResults)],
    iterationOffset: run.iterations,
    /**
     * How many workers were already hired before the pause. Project #3's
     * gotcha 6, applied to a counter it never had.
     *
     * ⚠️ Counted from the DATABASE, not from this pause.
     *
     * The obvious version — `paused_children.length + partial_results.length`
     * — counts the spawns in the *paused batch* and silently forgets earlier
     * ones. An orchestrator that hired three workers in iteration 1, got their
     * reports, then hired three more in iteration 2 and paused would report an
     * offset of 3 when it had actually spent 6. The cap loosens by exactly the
     * amount you weren't looking at.
     *
     * Every sub-agent has a row with this run as its parent, so the true count
     * is one query, and it stays true no matter how many times the run paused.
     */
    spawnOffset: await countSubRuns(run.id),
    writer,
    budget,
    effort,
    delegate: args.options?.delegate ?? true,
    stream: args.options?.stream ?? false,
    persistFinalMessage: true,
  });
}

/**
 * Remove the loop's internal state before an event goes to the browser.
 *
 * ⚠️ Project #4 has a second thing to strip, and it matters more than the first.
 * A paused sub-agent carries its ENTIRE conversation in `children[].messages` —
 * twenty jar inspections, thousands of tokens — and there may be three of them.
 * The browser needs the child's task, its pending calls and its reasoning; it
 * has no use for the transcript, and shipping it would send the whole pantry to
 * the client on every pause.
 *
 * Lives here rather than in a route file because a Next.js route module is only
 * supposed to export handlers and a few config constants. Exporting a helper
 * from one and importing it into another works right up until it doesn't.
 */
export function stripState(event: DriverEvent): unknown {
  const copy = { ...event } as Record<string, unknown>;
  delete copy.messages;
  if (Array.isArray(copy.children)) {
    copy.children = (copy.children as { messages?: unknown }[]).map((child) => {
      const slim = { ...child };
      delete slim.messages;
      return slim;
    });
  }
  return copy;
}

/** Load a run and refuse to resume it twice. Shared by the route and the scripts. */
export async function loadResumableRun(
  runId: string,
): Promise<{ run: RunRow } | { error: string; status: number }> {
  const run = await getRun(runId);
  if (!run) return { error: `No run with id ${runId}.`, status: 404 };
  // Idempotency guard. Without this, a double-clicked Approve button runs the
  // gated tool twice — harmless for a cookie jar, not harmless for a refund.
  if (run.status !== "awaiting_approval") {
    return {
      error: `Run ${runId} is "${run.status}", not awaiting approval. It has already been resumed.`,
      status: 409,
    };
  }
  return { run };
}
