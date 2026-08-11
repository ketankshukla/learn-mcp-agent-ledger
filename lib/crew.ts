/**
 * ============================================================================
 *  lib/crew.ts  —  ONE AGENT THAT HIRES HELP
 * ============================================================================
 *
 *  This is project #4's `lib/approval.ts`: the small file where the whole idea
 *  lives. Read the reasoning, not just the code.
 *
 * ---------------------------------------------------------------------------
 *  THE ENTIRE MECHANISM, BEFORE ANY CODE
 * ---------------------------------------------------------------------------
 *
 *  A head chef is not a different species of cook. They are a cook who, instead
 *  of doing the next thing themselves, hands it to somebody and keeps only the
 *  plan in their head.
 *
 *  `spawn_agent` is one tool. Its implementation is `runAgentLoop` — the same
 *  function that is calling it. The sub-agent gets:
 *
 *      - a fresh, empty conversation           (its own head)
 *      - the same toolbox                      (the same kitchen)
 *      - one instruction, from its parent      (the ticket)
 *      - NO spawn_agent of its own             (cooks don't hire cooks)
 *
 *  ...and it hands back one paragraph of text. To the orchestrator, that
 *  paragraph is indistinguishable from any other tool result. It never learns
 *  that an agent produced it.
 *
 *  That is the whole thing. Everything below is care taken around three
 *  problems that only appear once you actually run it.
 *
 * ---------------------------------------------------------------------------
 *  PROBLEM 1 — A CREW IS A BILL TIMES N
 * ---------------------------------------------------------------------------
 *
 *  Every seatbelt project #3 had was per-loop. Recursion multiplies per-loop
 *  limits instead of adding them: an orchestrator allowed ten iterations that
 *  spawns three workers allowed ten each has authorised forty API calls.
 *
 *  So there are three caps here, and they are different kinds of cap on purpose:
 *
 *      MAX_CONCURRENT   3    how many run AT ONCE       (a rate limit)
 *      MAX_SPAWNS       8    how many run IN TOTAL      (a quantity limit)
 *      MAX_TREE_TOKENS  —    what the whole tree spends (a money limit)
 *
 *  Any one of them alone leaks. Concurrency 3 with no total means sixty workers
 *  three at a time. A total with no budget means eight workers that each burn
 *  their whole iteration allowance.
 *
 * ---------------------------------------------------------------------------
 *  PROBLEM 2 — RECURSION THAT CANNOT RUN AWAY
 * ---------------------------------------------------------------------------
 *
 *  The obvious failure of "a tool that starts an agent" is an agent that starts
 *  an agent that starts an agent. The obvious fix is a depth counter, and the
 *  obvious bug is getting the depth counter wrong.
 *
 *  There is no depth counter here. A sub-agent is started with `delegate: false`,
 *  so `spawn_agent` is not in its tool list at all. It cannot recurse for the
 *  same reason you cannot dial a phone number that was never printed. The tree
 *  is exactly two levels deep, structurally, and no arithmetic can be off by one.
 *
 *      Prefer a design where the bad thing is unreachable
 *      over a check that catches it.
 *
 * ---------------------------------------------------------------------------
 *  PROBLEM 3 — FIVE AGENTS, ONE HUMAN
 * ---------------------------------------------------------------------------
 *
 *  This is the hard one, and it is phase 3.
 *
 *  Project #3's approval model has an assumption buried in it that is so
 *  obviously true it is invisible: THE AGENT THAT HIT THE GATE IS THE AGENT
 *  YOU ARE TALKING TO. The loop stops, the request ends, the browser shows a
 *  card, you click, a new request restarts that same loop.
 *
 *  Delegation breaks that assumption. The agent that hits the gate is two
 *  levels down, running inside a `Promise.all`, alongside two siblings that are
 *  still working. Nobody is talking to it. It has no browser tab.
 *
 *  The rule this file implements:
 *
 *      Every approval belongs to the human at the top.
 *      The child's reasoning travels up with it.
 *      Finished siblings are kept, not re-run.
 *
 *  See `resolveApproval` at the bottom for the reassembly.
 */

import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import {
  runAgentLoop,
  resolvePendingCalls,
  toolResultMessage,
  type Effort,
  type LocalTool,
  type LocalToolOutcome,
  type LoopEvent,
  type PausedChild,
  type PendingCall,
  type TokenUsage,
  type TreeBudget,
} from "./agent-loop";
import type { Toolbox } from "./toolbox";

// ---------------------------------------------------------------------------
// The caps.
// ---------------------------------------------------------------------------

/**
 * How many sub-agents may be in flight at once.
 *
 * Three, matching the settled decision — and the reasoning is exactly
 * MAX_ITERATIONS' reasoning. A parallel loop with a bug is not a hang, it is a
 * bill times N. Three is also the number that makes the demo legible: three
 * lanes fit on a screen and a human can watch them.
 *
 * The model is free to ask for more than three at once. It just waits.
 */
export const MAX_CONCURRENT = 3;

/**
 * How many sub-agents one run may hire in total, across all iterations.
 *
 * Without this, an orchestrator that decides it needs "one agent per jar"
 * spawns sixty of them, three at a time, politely and within the concurrency
 * cap, and the bill arrives anyway.
 */
export const MAX_SPAWNS = 8;

/** The namespaced name the model sees. `crew` is a server key that isn't a server. */
export const SPAWN_TOOL = "crew__spawn_agent";

// ---------------------------------------------------------------------------
// The sub-agent's briefing.
// ---------------------------------------------------------------------------

/**
 * What a sub-agent is actually told.
 *
 * This wraps the orchestrator's task string. Three sentences of it are doing
 * real work:
 *
 *  - "You are a sub-agent" — without this the model sometimes tries to hold a
 *    conversation with the user it does not have.
 *
 *  - "report back in a few lines" — a worker that returns its whole transcript
 *    hands the context problem straight back to the orchestrator, which is the
 *    thing delegation was supposed to fix. The compression is the point.
 *
 *  - "if you cannot finish, say what you did finish" — a worker that dies at
 *    its iteration cap should still return nineteen useful findings rather than
 *    an apology. This one sentence turns a partial failure into partial data.
 */
function briefing(task: string): string {
  return [
    "You are a sub-agent working for an orchestrator agent. You are not talking to a human.",
    "",
    "YOUR TASK:",
    task,
    "",
    "HOW TO REPORT:",
    "- Do the work with your tools, then reply with a short, structured report — a few lines, not a transcript.",
    "- State your findings as facts with the evidence attached. Your orchestrator cannot see your tool results, only your report.",
    "- If you run out of room to finish, report what you DID establish and say plainly which parts you did not get to. Partial findings are useful; a failure message is not.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// A tiny semaphore.
// ---------------------------------------------------------------------------

/**
 * Let at most `limit` promises run at once.
 *
 * Written out rather than pulled from a package because it is nine lines and
 * because a concurrency cap is a safety control — the sort of thing worth being
 * able to read in full at the point where it is enforced.
 */
function createSemaphore(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

// ---------------------------------------------------------------------------
// THE TOOL.
// ---------------------------------------------------------------------------

/**
 * Build the crew tools for ONE run.
 *
 * Per-run rather than a module-level constant, because the spawn counter and
 * the semaphore are per-run state. A module-level semaphore would mean two
 * users' runs throttling each other, and a module-level counter would mean the
 * eighth spawn of the day failing for the first user of the evening.
 */
export function createCrewTools(spawnOffset = 0): LocalTool[] {
  const withSlot = createSemaphore(MAX_CONCURRENT);
  /**
   * ⚠️ `spawnOffset` is project #3's gotcha 6, one level down.
   *
   * That gotcha was: `MAX_ITERATIONS` reset to zero on every resume, so a run
   * that paused nine times got nine fresh budgets. The fix was to thread the
   * count through as `iterationOffset`.
   *
   * The spawn cap has exactly the same hole, and it is easier to miss because
   * this counter lives in a closure rather than a loop variable. A run that
   * pauses for approval and resumes in a NEW HTTP REQUEST builds a new set of
   * crew tools, with a counter starting at zero — so `MAX_SPAWNS` would be 8
   * per resume rather than 8 per run.
   *
   * The general lesson, worth more than either fix: when you split one logical
   * operation across two HTTP requests, EVERY counter, cap and budget that was
   * implicitly per-operation has to be re-scoped by hand. Pausing didn't add a
   * feature; it changed what "one run" means.
   */
  let spawned = spawnOffset;

  const spawnAgent: LocalTool = {
    name: SPAWN_TOOL,
    description:
      "Start a fresh sub-agent with its own clean context, give it one self-contained task, " +
      "and get its written report back as the result of this call. " +
      "The sub-agent has the same tools you do, but it CANNOT spawn further sub-agents, and it " +
      "cannot see your conversation — everything it needs must be in the task you write. " +
      `At most ${MAX_SPAWNS} sub-agents per run, at most ${MAX_CONCURRENT} running at a time. ` +
      "Call this several times in ONE message to run sub-agents in parallel. " +
      "Use it when a job needs more individual tool calls than you can track yourself; " +
      "split the work by DATA (for example 'items 1 to 20') so that no two sub-agents overlap.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "The complete instruction for this sub-agent. It sees nothing else — no conversation, " +
            "no context from you — so state the exact range or items it owns, what to look for, " +
            "and exactly what to report back.",
        },
        label: {
          type: "string",
          description:
            "A short name for this sub-agent, shown in the trace. For example 'jars 1-20'.",
        },
      },
      required: ["task"],
    },

    /**
     * -------------------------------------------------------------------
     *  AND HERE IS THE WHOLE OF MULTI-AGENT ORCHESTRATION.
     * -------------------------------------------------------------------
     *
     *  A `for await` over `runAgentLoop`. That's it. That is the feature.
     *
     *  Everything around it — the counter, the semaphore, the event
     *  forwarding, the pause handling — is care. The idea is one line.
     */
    async run(rawArgs, context): Promise<LocalToolOutcome> {
      const args = (rawArgs ?? {}) as { task?: unknown; label?: unknown };
      const task = typeof args.task === "string" ? args.task.trim() : "";
      const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : task.slice(0, 60);

      if (!task) {
        return {
          kind: "result",
          isError: true,
          text: "spawn_agent needs a `task` string describing exactly what the sub-agent should do.",
        };
      }

      // The quantity cap. Returned as a readable tool result rather than
      // thrown, because the model can act on a sentence — usually by doing the
      // remaining work itself — and cannot act on an exception.
      if (spawned >= MAX_SPAWNS) {
        return {
          kind: "result",
          isError: true,
          text:
            `You have already started ${MAX_SPAWNS} sub-agents on this run, which is the limit. ` +
            `Do not try to start another. Finish the remaining work yourself, or report what you have.`,
        };
      }

      if (context.budget.exceeded) {
        return {
          kind: "result",
          isError: true,
          text:
            "The token budget for this whole run is spent, so no further sub-agents can be started. " +
            "Summarise what you already know and finish.",
        };
      }

      const index = spawned++;
      const childRunId = randomUUID();
      const childDepth = context.depth + 1;

      return withSlot(async () => {
        context.emit({
          type: "sub_agent_started",
          childRunId,
          parentRunId: context.runId,
          toolUseId: context.toolUseId,
          task: label,
          depth: childDepth,
          index,
        });

        const childMessages: Anthropic.MessageParam[] = [
          { role: "user", content: briefing(task) },
        ];

        const outcome = await driveChild({
          childRunId,
          toolUseId: context.toolUseId,
          task: label,
          depth: childDepth,
          index,
          messages: childMessages,
          iterationOffset: 0,
          toolbox: context.toolbox,
          budget: context.budget,
          effort: context.effort,
          apiKey: context.apiKey,
          emit: context.emit,
        });

        return outcome;
      });
    },
  };

  return [spawnAgent];
}

// ---------------------------------------------------------------------------
// Running one sub-agent to completion (or to a pause).
// ---------------------------------------------------------------------------

type DriveChildArgs = {
  childRunId: string;
  toolUseId: string;
  task: string;
  depth: number;
  index: number;
  messages: Anthropic.MessageParam[];
  iterationOffset: number;
  toolbox: Toolbox;
  budget: TreeBudget;
  effort: Effort;
  apiKey?: string;
  emit: (event: LoopEvent) => void;
};

/**
 * Run a sub-agent's loop, forwarding everything it does up to the parent.
 *
 * Used in two places, and that is deliberate: here when a worker is first
 * hired, and again in `resolveApproval` when a worker that stopped for approval
 * is restarted. Project #3's Appendix A gotcha 4 was a feature that worked in a
 * route handler and silently did nothing in a script because it had been
 * written twice. One function, two callers.
 */
async function driveChild(args: DriveChildArgs): Promise<LocalToolOutcome> {
  const { childRunId, toolUseId, task, depth, index, emit } = args;

  let report = "";
  let iterations = args.iterationOffset;
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };

  for await (const event of runAgentLoop({
    messages: args.messages,
    toolbox: args.toolbox,
    stream: false,
    effort: args.effort,
    apiKey: args.apiKey,
    // The gate is ON inside a sub-agent. This is the line that makes phase 3 a
    // real problem rather than a hypothetical one: a worker CAN hit something
    // irreversible, and when it does, the pause has to find its way to a human
    // who is two levels away and not watching.
    gate: true,
    // ⚠️ THE DEPTH CAP. Not a counter — an absence. See PROBLEM 2 at the top.
    delegate: false,
    budget: args.budget,
    iterationOffset: args.iterationOffset,
    runId: childRunId,
    depth,
  })) {
    // Everything the child does, wrapped and passed up. The parent's stream
    // stays one ordered list, and the UI sorts it into lanes by childRunId.
    emit({ type: "sub_agent_event", childRunId, depth, index, event });

    if (event.type === "iteration_start") iterations = event.iteration;

    if (event.type === "usage") {
      usage.inputTokens = event.totalUsage.inputTokens;
      usage.outputTokens = event.totalUsage.outputTokens;
      usage.cacheWriteTokens = event.totalUsage.cacheWriteTokens;
      usage.cacheReadTokens = event.totalUsage.cacheReadTokens;
    }

    // ---------------------------------------------------------------
    // THE BUBBLE.
    //
    // The child stopped. We do not ask anybody here — there is nobody here to
    // ask. We package the child's entire state and hand it back up as a
    // `paused` outcome, and the loop above turns that into ONE approval for the
    // human at the top.
    //
    // `origin` is attached to every call on the way past. That is the field
    // that turns "approve empty_jar {id:38}?" into "Worker 2, which was given
    // jars 21-40, wants to empty jar 38 because <its reason>". The person
    // clicking did not watch this agent work; if the reasoning does not travel
    // with the request, you have built rubber-stamping and called it oversight.
    // ---------------------------------------------------------------
    if (event.type === "approval_required") {
      const pending: PendingCall[] = event.calls.map((call) => ({
        ...call,
        origin: {
          runId: childRunId,
          depth,
          task,
          // The model's own words. `empty_jar` takes a `reason` argument for
          // exactly this purpose — the sub-agent writes down why, and that
          // sentence is what the human reads.
          rationale: extractRationale(call.args),
        },
      }));

      const child: PausedChild = {
        toolUseId,
        childRunId,
        task,
        depth,
        index,
        pending,
        // The child's whole mind, so it can be rebuilt later in a different
        // process. Same trick as project #3: persisting an agent is persisting
        // an array.
        messages: event.messages,
        iterations: event.iteration,
        usage: { ...usage },
      };

      return { kind: "paused", child };
    }

    if (event.type === "done") {
      report = event.finalText.trim();
      emit({
        type: "sub_agent_done",
        childRunId,
        toolUseId,
        index,
        task,
        reason: event.reason,
        report,
        usage: { ...usage },
        iterations: event.iterations,
      });

      // A worker that hit a wall must say so IN THE REPORT, not just in a
      // status field the orchestrator never sees. Otherwise the orchestrator
      // treats "I inspected six of twenty jars" as a complete answer and
      // confidently reports on a pantry it never finished looking at.
      const warning =
        event.reason === "end_turn"
          ? ""
          : `\n\n[NOTE FROM THE HOST: this sub-agent stopped early — ${event.reason}. ` +
            `Its findings may be incomplete. Treat anything it did not explicitly report as unknown, not as clear.]`;

      return {
        kind: "result",
        isError: false,
        text:
          report.length > 0
            ? `Report from sub-agent "${task}" (${event.iterations} iterations):\n\n${report}${warning}`
            : `Sub-agent "${task}" finished without producing a report (${event.reason}).${warning}`,
      };
    }

    if (event.type === "error") {
      return {
        kind: "result",
        isError: true,
        text: `Sub-agent "${task}" failed: ${event.message}`,
      };
    }
  }

  return {
    kind: "result",
    isError: true,
    text: `Sub-agent "${task}" ended without a result after ${iterations} iteration(s).`,
  };
}

/**
 * Dig the model's own justification out of a tool call's arguments.
 *
 * `pantry__empty_jar` takes a `reason` string precisely so that a sub-agent's
 * thinking survives the trip up to the approval card. This function is
 * deliberately forgiving: several plausible argument names, and no assumption
 * that the model filled any of them in.
 */
function extractRationale(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ["reason", "rationale", "why", "justification", "evidence"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PUTTING THE TREE BACK TOGETHER.
// ---------------------------------------------------------------------------

export type ResolvedResult = {
  id: string;
  name: string;
  text: string;
  isError: boolean;
  ms: number;
  denied: boolean;
};

export type ApprovalResolution =
  /** Every slot is filled. The parent's loop can be called again with these. */
  | { kind: "results"; results: ResolvedResult[] }
  /** A sub-agent got moving and immediately stopped again. Freeze it all once more. */
  | {
      kind: "paused";
      calls: PendingCall[];
      partial: Record<string, { text: string; isError: boolean }>;
      children: PausedChild[];
    };

export type PauseState = {
  calls: PendingCall[];
  messages: Anthropic.MessageParam[];
  iteration: number;
  partial?: Record<string, { text: string; isError: boolean }>;
  children?: PausedChild[];
};

/**
 * ---------------------------------------------------------------------------
 *  THE RESUME. Turning one human's decisions back into a running agent tree.
 * ---------------------------------------------------------------------------
 *
 *  Two completely different shapes arrive here, and the first thing this
 *  function does is work out which one it is looking at.
 *
 *  SHAPE 1 — a flat pause. The agent you were talking to hit the gate itself.
 *  This is project #3 exactly, and it is handled by project #3's exact
 *  function, `resolvePendingCalls`. Nothing new.
 *
 *  SHAPE 2 — a bubbled pause. One or more SUB-AGENTS stopped. The decisions the
 *  human just made are not about the parent's tool calls at all; they are about
 *  calls that happened two levels down. So:
 *
 *      for each stopped worker:
 *          turn the human's yes/no into tool results   (in the CHILD)
 *          hand them to the child and let it carry on  (in the CHILD)
 *          take whatever it finally reports
 *          put that report in the parent's tool_result slot
 *
 *      and the slots whose workers already finished before the pause
 *      get their saved reports back, unchanged and un-re-run.
 *
 *  The last line is the one that is easy to skip and expensive to skip. Without
 *  `partial`, clicking Approve re-runs two sub-agents that had already finished
 *  — you pay for them twice, they may return different answers the second time,
 *  and any tool they called with a side effect happens again.
 */
export async function resolveApproval(args: {
  toolbox: Toolbox;
  pause: PauseState;
  decisions: Record<string, "approved" | "denied">;
  budget: TreeBudget;
  effort: Effort;
  apiKey?: string;
  emit?: (event: LoopEvent) => void;
}): Promise<ApprovalResolution> {
  const { toolbox, pause, decisions, budget, effort, apiKey } = args;
  const emit = args.emit ?? (() => {});

  // ---- SHAPE 1: project #3's flat pause. --------------------------------
  const children = pause.children ?? [];
  if (children.length === 0) {
    const { results } = await resolvePendingCalls(toolbox, pause.calls, decisions);
    return { kind: "results", results };
  }

  // ---- SHAPE 2: one or more sub-agents are frozen. ----------------------
  const results: ResolvedResult[] = [];
  const stillPaused: PausedChild[] = [];

  // Start from the reports of the workers that finished BEFORE the pause. These
  // are the ones that must not be re-run.
  const partial = { ...(pause.partial ?? {}) };
  for (const [toolUseId, saved] of Object.entries(partial)) {
    results.push({
      id: toolUseId,
      name: SPAWN_TOOL,
      text: saved.text,
      isError: saved.isError,
      ms: 0,
      denied: false,
    });
  }

  for (const child of children) {
    const startedAt = Date.now();

    // 1. The human's decision becomes tool results INSIDE the child. Note the
    //    child's own tool_use ids are what the decisions are keyed by — the
    //    approval card showed the child's calls, so the ids came from there.
    const { results: childToolResults } = await resolvePendingCalls(
      toolbox,
      child.pending,
      decisions,
    );

    for (const r of childToolResults) {
      emit({
        type: "sub_agent_event",
        childRunId: child.childRunId,
        depth: child.depth,
        index: child.index,
        event: {
          type: "tool_result",
          id: r.id,
          name: r.name,
          text: r.text,
          isError: r.isError,
          ms: r.ms,
        },
      });
    }

    // 2. Rebuild the child's conversation and let it carry on. It never learns
    //    it was paused — its last message is a user turn full of tool results,
    //    which is just... a conversation.
    const resumedMessages = [...child.messages, toolResultMessage(childToolResults)];

    const outcome = await driveChild({
      childRunId: child.childRunId,
      toolUseId: child.toolUseId,
      task: child.task,
      depth: child.depth,
      index: child.index,
      messages: resumedMessages,
      // The iteration seatbelt spans the child's WHOLE life, not each of its
      // resumes. Project #3's gotcha 6, one level down — and one level down is
      // exactly where nobody thinks to look.
      iterationOffset: child.iterations,
      toolbox,
      budget,
      effort,
      apiKey,
      emit,
    });

    if (outcome.kind === "paused") {
      // It asked for something else it isn't allowed to do. Freeze again, and
      // keep everything already resolved so the next approval doesn't undo it.
      stillPaused.push(outcome.child);
      continue;
    }

    results.push({
      id: child.toolUseId,
      name: SPAWN_TOOL,
      text: outcome.text,
      isError: outcome.isError,
      ms: Date.now() - startedAt,
      denied: false,
    });
  }

  if (stillPaused.length > 0) {
    // Everything resolved so far becomes the NEXT pause's `partial`, so a run
    // that pauses three times still only ever does each piece of work once.
    const nextPartial: Record<string, { text: string; isError: boolean }> = {};
    for (const r of results) nextPartial[r.id] = { text: r.text, isError: r.isError };

    return {
      kind: "paused",
      calls: stillPaused.flatMap((child) => child.pending),
      partial: nextPartial,
      children: stillPaused,
    };
  }

  return { kind: "results", results };
}

/**
 * The two loop options that turn an agent into an orchestrator.
 *
 * ---------------------------------------------------------------------------
 *  WHY THIS LIVES HERE AND NOT INSIDE `runAgentLoop`
 * ---------------------------------------------------------------------------
 *
 *  It would be tidier for the loop to see `delegate: true` and build the crew
 *  tools itself. It would also mean lib/agent-loop.ts imports lib/crew.ts,
 *  which imports lib/agent-loop.ts — a cycle. Cycles in ES modules usually work
 *  and occasionally explode at import time in a way that points at the wrong
 *  file entirely.
 *
 *  Keeping the dependency one-way — crew knows about the loop, the loop knows
 *  nothing about crew — also states the design honestly: the loop does not have
 *  delegation built in. Delegation is a tool you hand it.
 */
export function crewLoopOptions(
  delegate: boolean,
  spawnOffset = 0,
): { delegate: boolean; localTools: LocalTool[] } {
  return delegate
    ? { delegate: true, localTools: createCrewTools(spawnOffset) }
    : { delegate: false, localTools: [] };
}

/**
 * Human-readable summary of the crew's limits, for the checkpoint scripts and
 * the landing page. Contains no secrets.
 */
export function describeCrew(): string {
  return (
    `  Crew limits (lib/crew.ts):\n` +
    `    👥  at most ${MAX_CONCURRENT} sub-agents running at once\n` +
    `    🎫  at most ${MAX_SPAWNS} sub-agents per run in total\n` +
    `    🚫  sub-agents do not get spawn_agent — the tree is 2 levels, structurally\n` +
    `    ⏸   a sub-agent's gated call bubbles to the ONE human at the top`
  );
}
