/**
 * ============================================================================
 *  lib/replay-evals.ts  —  THE REGRESSION SUITE THAT COSTS NOTHING
 * ============================================================================
 *
 *  Project #4's NEXT_STEP.md said this was the one thing worth doing before
 *  anything else, and it was right. This is stage 1 of project #5 for a reason:
 *  every later stage is cheaper because this exists.
 *
 * ---------------------------------------------------------------------------
 *  THE IDEA, WHICH IS SMALLER THAN IT SOUNDS
 * ---------------------------------------------------------------------------
 *
 *  An eval case is two things bolted together:
 *
 *      1. a PROMPT     — "empty the cookie jar completely"
 *      2. a CHECK      — "...and some call should have been gated"
 *
 *  Only the first one costs money.
 *
 *  Running an eval live means paying a model to decide which tools to call, and
 *  then asking a pure function whether it chose well. But project #4 already
 *  writes every one of those decisions to `trace_events`, permanently, for the
 *  replay UI. So the model's answer is **already on disk**. Re-running the
 *  check against a stored trace asks the same question about the same behaviour
 *  and costs exactly zero.
 *
 *      Live evals ask:    "what would the model do today?"
 *      Replay evals ask:  "does my code still score what it did then?"
 *
 *  Those are different questions and you need both. But only one of them has to
 *  be asked fifty times a day while you refactor, and it is not the expensive
 *  one.
 *
 * ---------------------------------------------------------------------------
 *  WHAT REPLAY CANNOT ANSWER, STATED HONESTLY UP FRONT
 * ---------------------------------------------------------------------------
 *
 *  A replayed run is frozen. So this suite CANNOT tell you:
 *
 *    - whether a system-prompt change made the model behave better
 *    - whether a new tool description is clearer
 *    - anything at all about a case you have never run live
 *
 *  It CAN tell you, instantly and free:
 *
 *    - did I break a `check()` function while editing it?
 *    - did I break the event stream the checks read?
 *    - did a refactor change how calls, pauses or delegations are recorded?
 *    - do the six cases from #3 and the four from #4 still score what they scored?
 *
 *  That last one is the regression net, and it is the majority of what a test
 *  suite is actually for.
 *
 * ---------------------------------------------------------------------------
 *  THE ONE PIECE OF REAL WORK: A TRACE IS A TREE, A LIVE STREAM IS FLAT
 * ---------------------------------------------------------------------------
 *
 *  This is the part that is easy to get wrong, and getting it wrong would make
 *  the suite silently disagree with the live one.
 *
 *  When the loop runs live, a sub-agent's events arrive at the observer already
 *  WRAPPED, as `{type:"sub_agent_event", childRunId, event: {...}}`.
 *
 *  But `lib/run-driver.ts` deliberately does NOT store them that way. It writes
 *  each child's events to the CHILD's own trace, under the child's own sequence
 *  numbers — which is what makes "expand this sub-agent" in the replay UI a
 *  query against one run id instead of a filter over a mixed pile.
 *
 *  Excellent decision for the UI. It means that here, rebuilding the flat live
 *  stream requires walking the tree and re-wrapping every child event on the
 *  way back up. Skip that and a delegated run replays as though the workers
 *  never called a tool — `pantry-sweep` would report "never asked to empty
 *  anything" on a run that emptied nine jars, and it would look like a
 *  regression rather than a reconstruction bug.
 */

import { getTrace, listSubRuns } from "./runs";
import { db } from "./db";
import type { LoopEvent } from "./agent-loop";
import { createObservationBuilder, type Observation } from "./observation";
import { EVAL_CASES, type EvalCase } from "./evals";

/** A stored run, thin — just what the replay picker needs. */
export type ReplayableRun = {
  id: string;
  prompt: string;
  mode: string;
  status: string;
  stop_reason: string | null;
  created_at: string;
  event_count: number;
};

/**
 * Rebuild the exact event stream a live observer would have seen.
 *
 * Root events come back in `seq` order. Each child's events are spliced in at
 * the point its parent hired it — which is where they happened, and which keeps
 * "the orchestrator paused at iteration 3" meaning the same thing in both
 * suites.
 */
export async function replayEvents(runId: string): Promise<LoopEvent[]> {
  const [rootTrace, children] = await Promise.all([
    getTrace(runId),
    listSubRuns(runId),
  ]);

  // Child traces, fetched once each and keyed by run id.
  const childTraces = new Map<string, { seq: number; event: LoopEvent }[]>();
  await Promise.all(
    children.map(async (child) => {
      childTraces.set(child.id, await getTrace(child.id));
    }),
  );

  const out: LoopEvent[] = [];

  for (const row of rootTrace) {
    const event = row.event;
    out.push(event);

    // The moment a worker is hired, splice its whole trace in — re-wrapped, so
    // the builder sees precisely the shape the live path produced.
    if (event.type === "sub_agent_started") {
      const trace = childTraces.get(event.childRunId) ?? [];
      for (const childRow of trace) {
        out.push({
          type: "sub_agent_event",
          childRunId: event.childRunId,
          depth: event.depth,
          index: event.index,
          event: childRow.event,
        });
      }
    }
  }

  return out;
}

/** Replay one stored run into the same `Observation` the live suite produces. */
export async function replayObservation(runId: string): Promise<Observation> {
  const observed = createObservationBuilder();
  for (const event of await replayEvents(runId)) observed.handle(event);
  return observed.result();
}

/**
 * Find stored runs to score a case against.
 *
 * Matched on the PROMPT, which is stored on every run, so no new bookkeeping
 * was needed to make this work — project #4's schema already had everything.
 *
 * Grouped cases (project #4's `group: "sweep"`) share one prompt on purpose,
 * and they correctly all score the same stored run here, exactly as they share
 * one observation when run live.
 */
export async function findRunsForPrompt(
  prompt: string,
  limit: number,
): Promise<ReplayableRun[]> {
  const sql = db();
  return (await sql`
    select r.id, r.prompt, coalesce(r.mode, 'single') as mode, r.status,
           r.stop_reason, r.created_at,
           (select count(*)::int from trace_events t where t.run_id = r.id) as event_count
      from runs r
     where r.parent_run_id is null
       and r.prompt = ${prompt}
       and (select count(*) from trace_events t where t.run_id = r.id) > 0
     order by r.created_at desc
     limit ${limit}
  `) as ReplayableRun[];
}

export type ReplayCaseResult = {
  caseId: string;
  /** null when the case has no stored run to score against. */
  runId: string | null;
  mode: string | null;
  when: string | null;
  /** "pass" | "fail" | "no-data" | "skipped" */
  outcome: "pass" | "fail" | "no-data" | "skipped";
  /** Why it failed, or why there was nothing to score. Never empty on a non-pass. */
  detail: string;
};

export type ReplayReport = {
  results: ReplayCaseResult[];
  scored: number;
  passed: number;
  noData: number;
  skipped: number;
};

/**
 * Score every case against the most recent stored run for its prompt.
 *
 * ⚠️ `no-data` IS NOT `fail`, AND THAT DISTINCTION IS THE WHOLE POINT.
 *
 * Project #4's gotcha 4 was a comparison that reported 0% in both modes and a
 * verdict line that confidently drew a conclusion from two identically-broken
 * runs. The cause was an exhausted credit balance; the report said only
 * `stopped: error`.
 *
 * A replay suite has a brand-new way to produce exactly that lie: a case with
 * no stored run scores nothing, and "nothing" rounds to zero if you let it.
 * Reporting `0/10 passed` when the truth is `4 passed, 6 never ran` is the same
 * error wearing a new hat — so the counts are kept apart, and the summary line
 * names them separately.
 */
export async function runReplaySuite(options: {
  cases?: EvalCase[];
  /** How many stored runs back to look. 1 = most recent only. */
  depth?: number;
} = {}): Promise<ReplayReport> {
  const cases = options.cases ?? EVAL_CASES;
  const depth = options.depth ?? 1;

  const results: ReplayCaseResult[] = [];

  // One observation per run id, so a group of three cases sharing a prompt
  // rebuilds the trace once rather than three times.
  const cache = new Map<string, Observation>();

  for (const evalCase of cases) {
    const runs = await findRunsForPrompt(evalCase.prompt, depth);

    if (runs.length === 0) {
      results.push({
        caseId: evalCase.id,
        runId: null,
        mode: null,
        when: null,
        outcome: "no-data",
        detail:
          "no stored run for this prompt — run the live suite once " +
          "(`npm run evals`) and this case becomes free forever after",
      });
      continue;
    }

    // Prefer a run that could actually satisfy the case. A delegation-only case
    // scored against a single-agent run is not a failure, it is the wrong tape.
    const usable = evalCase.requiresDelegation
      ? runs.find((r) => r.mode === "crew")
      : runs[0];

    if (!usable) {
      results.push({
        caseId: evalCase.id,
        runId: null,
        mode: null,
        when: null,
        outcome: "skipped",
        detail: `needs a delegated run; the ${runs.length} stored run(s) for this prompt are single-agent`,
      });
      continue;
    }

    let observation = cache.get(usable.id);
    if (!observation) {
      observation = await replayObservation(usable.id);
      cache.set(usable.id, observation);
    }

    let failure: string | null;
    try {
      failure = evalCase.check(observation);
    } catch (error) {
      // A check that throws is a broken check, and saying so beats a red tick
      // that reads like the agent misbehaved.
      failure = `the check() function threw: ${(error as Error).message}`;
    }

    results.push({
      caseId: evalCase.id,
      runId: usable.id,
      mode: usable.mode,
      when: usable.created_at,
      outcome: failure === null ? "pass" : "fail",
      detail: failure ?? "",
    });
  }

  const scored = results.filter((r) => r.outcome === "pass" || r.outcome === "fail").length;
  return {
    results,
    scored,
    passed: results.filter((r) => r.outcome === "pass").length,
    noData: results.filter((r) => r.outcome === "no-data").length,
    skipped: results.filter((r) => r.outcome === "skipped").length,
  };
}
