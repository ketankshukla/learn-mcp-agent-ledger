"use client";

/**
 * app/Replay.tsx — the rewind button, now with a tree.
 *
 * Pick a past run, step through it. Nothing here calls the model or re-runs a
 * tool; it reads `trace_events` back in order. The step-by-step control exists
 * because the interesting part of a run is usually one specific moment — the
 * pause — and scrolling past it in a wall of text is how you miss it.
 *
 * ---------------------------------------------------------------------------
 *  PHASE 4 — NESTED REPLAY, AND WHY IT WAS ALMOST FREE
 * ---------------------------------------------------------------------------
 *
 * "Expand a parent run to see what each sub-agent actually did" was listed as
 * the STRETCH goal of project #4, and it took one extra `select` and one
 * expandable row.
 *
 * That is not because it was over-estimated. It is because of a decision taken
 * in lib/run-driver.ts: a sub-agent gets a real row in `runs`, with a
 * `parent_run_id`, and its own stream of `trace_events` under its own sequence
 * numbers. It is not a special kind of thing that needs special handling — it
 * is a RUN. So replaying one is the same code path as replaying anything else,
 * and this component recurses into itself exactly the way the agent loop does.
 *
 * The general shape is worth stealing: when the new feature turns out to be an
 * instance of the old one, you get the tooling for free.
 */

import { useCallback, useEffect, useState } from "react";

type RunSummary = {
  id: string;
  status: string;
  prompt: string;
  iterations: number;
  created_at: string;
  approval_count: number;
  event_count: number;
  /** ---- project #4 ---- how many workers this run hired, and what they cost. */
  sub_agent_count: number;
  sub_agent_tokens: number;
  own_tokens: number;
};

/** A sub-agent, as summarised by its parent's detail response. */
type SubAgentRow = {
  id: string;
  task: string | null;
  depth: number;
  status: string;
  stop_reason: string | null;
  final_text: string | null;
  iterations: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  event_count: number;
};

type TraceRow = { seq: number; event: Record<string, unknown> };

type ApprovalRow = {
  tool_name: string;
  args: unknown;
  decision: "approved" | "denied";
  decided_at: string;
  reason: string | null;
};

type RunDetail = {
  run: {
    id: string;
    status: string;
    prompt: string;
    model: string;
    finalText: string | null;
    stopReason: string | null;
    iterations: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    createdAt: string;
    parentRunId: string | null;
    depth: number;
    task: string | null;
  };
  trace: TraceRow[];
  approvals: ApprovalRow[];
  subAgents: SubAgentRow[];
};

export default function Replay() {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);

  /** Used by the refresh button. */
  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch("/api/runs");
      const data = await res.json();
      if (data.error) return setError(data.error);
      setRuns(data.runs);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  /**
   * Load once on mount.
   *
   * The fetch lives inside the effect (rather than calling `loadRuns`) with a
   * `cancelled` flag, so a component that unmounts mid-request doesn't try to
   * set state afterwards. React's lint rule pushed for this shape and it is
   * genuinely the right one — the old version had a real (if rare) bug.
   */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/runs");
        const data = await res.json();
        if (cancelled) return;
        if (data.error) setError(data.error);
        else setRuns(data.runs);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function open(id: string) {
    setDetail(null);
    setStep(0);
    try {
      const res = await fetch(`/api/runs?id=${id}`);
      const data = await res.json();
      if (data.error) return setError(data.error);
      setDetail(data);
      setStep(data.trace.length); // start fully expanded
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (error) {
    return (
      <div className="rounded-3xl border border-red-500/30 bg-red-950/30 px-6 py-5 text-sm text-red-200">
        {error}
      </div>
    );
  }

  if (!runs) {
    return (
      <div className="rounded-3xl border border-white/10 bg-slate-950/60 px-6 py-8 text-center text-sm text-slate-500">
        loading past runs…
      </div>
    );
  }

  if (runs.length === 0) {
    return (
      <div className="rounded-3xl border border-white/10 bg-slate-950/60 px-6 py-8 text-center text-sm text-slate-500">
        No runs recorded yet. Send something in the demo above, then come back — it&apos;ll be
        here.
      </div>
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
      {/* ---- the list of past runs ---- */}
      <div className="max-h-[34rem] space-y-2 overflow-y-auto rounded-3xl border border-white/10 bg-slate-950/60 p-3">
        <div className="flex items-center justify-between px-2 py-1">
          <span className="font-mono text-xs uppercase tracking-wider text-slate-500">
            past runs
          </span>
          <button
            onClick={loadRuns}
            className="rounded px-2 py-0.5 text-xs text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
          >
            refresh
          </button>
        </div>
        {runs.map((run) => (
          <button
            key={run.id}
            onClick={() => open(run.id)}
            className={`w-full rounded-2xl border px-4 py-3 text-left transition ${
              detail?.run.id === run.id
                ? "border-amber-400/50 bg-amber-400/10"
                : "border-white/10 bg-white/5 hover:border-amber-400/30 hover:bg-amber-400/5"
            }`}
          >
            <div className="truncate text-sm text-slate-200">{run.prompt}</div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
              <span>{new Date(run.created_at).toLocaleString()}</span>
              <span>·</span>
              <span>{run.event_count} events</span>
              {run.approval_count > 0 && (
                <>
                  <span>·</span>
                  <span className="text-amber-400">
                    {run.approval_count} decision{run.approval_count > 1 ? "s" : ""}
                  </span>
                </>
              )}
              {run.sub_agent_count > 0 && (
                <>
                  <span>·</span>
                  <span className="text-sky-400">👥 {run.sub_agent_count}</span>
                </>
              )}
              {run.status === "awaiting_approval" && (
                <span className="rounded bg-amber-400/20 px-1.5 py-0.5 font-semibold text-amber-300">
                  still paused
                </span>
              )}
            </div>
          </button>
        ))}
      </div>

      {/* ---- the replay itself ---- */}
      <div className="max-h-[34rem] overflow-y-auto rounded-3xl border border-white/10 bg-slate-950/60 p-5">
        {!detail ? (
          <div className="flex h-full items-center justify-center text-sm text-slate-500">
            Pick a run on the left.
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-white/10 pb-4 text-xs text-slate-400">
              <span className="font-mono text-slate-500">{detail.run.id.slice(0, 8)}</span>
              <span>{detail.run.model}</span>
              <span>{detail.run.iterations} iterations</span>
              <span>
                {detail.run.inputTokens} in / {detail.run.outputTokens} out
              </span>
              {detail.run.cacheReadTokens > 0 && (
                <span className="text-emerald-400">
                  {detail.run.cacheReadTokens.toLocaleString()} cached
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => setStep(0)}
                className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300 transition hover:bg-white/10"
              >
                ⏮ start
              </button>
              <button
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300 transition hover:bg-white/10"
              >
                ◀ back
              </button>
              <button
                onClick={() => setStep((s) => Math.min(detail.trace.length, s + 1))}
                className="rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-900 transition hover:bg-amber-300"
              >
                step ▶
              </button>
              <button
                onClick={() => setStep(detail.trace.length)}
                className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300 transition hover:bg-white/10"
              >
                all ⏭
              </button>
              <span className="ml-auto font-mono text-xs text-slate-500">
                {step} / {detail.trace.length}
              </span>
            </div>

            <div className="space-y-1.5 font-mono text-xs">
              {detail.trace.slice(0, step).map((row) => (
                <TraceLine key={row.seq} seq={row.seq} event={row.event} />
              ))}
            </div>

            {/* ---- PHASE 4: the sub-agents, expandable ---- */}
            {detail.subAgents.length > 0 && (
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
                <div className="mb-3 font-mono text-xs uppercase tracking-wider text-slate-500">
                  👥 {detail.subAgents.length} sub-agent
                  {detail.subAgents.length === 1 ? "" : "s"} — expand to see what each one did
                </div>
                <div className="space-y-2">
                  {detail.subAgents.map((sub) => (
                    <SubAgentReplay key={sub.id} sub={sub} />
                  ))}
                </div>
              </div>
            )}

            {step >= detail.trace.length && detail.approvals.length > 0 && (
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
                <div className="mb-2 font-mono text-xs uppercase tracking-wider text-slate-500">
                  who decided what
                </div>
                {detail.approvals.map((a, i) => (
                  <div key={i} className="text-xs text-slate-300">
                    <span
                      className={
                        a.decision === "approved"
                          ? "font-semibold text-emerald-400"
                          : "font-semibold text-amber-400"
                      }
                    >
                      {a.decision.toUpperCase()}
                    </span>{" "}
                    <code className="text-amber-300">{a.tool_name}</code>{" "}
                    <span className="text-sky-300">{JSON.stringify(a.args)}</span>
                    <span className="ml-2 text-slate-600">
                      {new Date(a.decided_at).toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {step >= detail.trace.length && detail.run.finalText && (
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4 text-sm leading-relaxed whitespace-pre-wrap text-slate-200">
                {detail.run.finalText}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * One sub-agent, collapsed until you ask.
 *
 * Collapsed by DEFAULT, and that is the design point rather than a space
 * saving. Delegation exists so that the details of twenty jar inspections
 * don't have to be in anybody's head — not the orchestrator's, and not yours.
 * The summary line is what you normally need; the full trace is there for the
 * ten percent of the time when "trust me" isn't good enough.
 *
 * The fetch is lazy for the same reason: three workers' traces is 150+ rows
 * that most visits never look at.
 */
function SubAgentReplay({ sub }: { sub: SubAgentRow }) {
  const [trace, setTrace] = useState<TraceRow[] | null>(null);
  const [loading, setLoading] = useState(false);

  const tokens =
    sub.input_tokens + sub.output_tokens + sub.cache_write_tokens + sub.cache_read_tokens;

  async function expand(open: boolean) {
    if (!open || trace || loading) return;
    setLoading(true);
    try {
      // The SAME endpoint the parent used. A sub-agent is just a run.
      const res = await fetch(`/api/runs?id=${sub.id}`);
      const data = await res.json();
      setTrace(data.trace ?? []);
    } catch {
      setTrace([]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <details
      className="rounded-xl border border-white/10 bg-slate-950/60"
      onToggle={(e) => expand((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-xs">
        <span className="font-semibold text-sky-300">{sub.task ?? "sub-agent"}</span>
        <span
          className={
            sub.status === "done"
              ? "text-emerald-400"
              : sub.status === "awaiting_approval"
                ? "text-amber-400"
                : "text-slate-500"
          }
        >
          {sub.status}
        </span>
        <span className="ml-auto flex gap-3 font-mono text-[11px] text-slate-500">
          <span>{sub.iterations} iter</span>
          <span>{sub.event_count} events</span>
          <span>{tokens.toLocaleString()} tok</span>
        </span>
      </summary>

      <div className="space-y-2 border-t border-white/10 px-3.5 py-3">
        {sub.final_text && (
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-slate-300">
            <span className="font-semibold text-sky-300">report → </span>
            {sub.final_text}
          </p>
        )}
        {loading && <div className="text-xs text-slate-600">loading its trace…</div>}
        {trace && (
          <div className="max-h-64 space-y-1 overflow-y-auto font-mono text-[11px]">
            {trace.map((row) => (
              <TraceLine key={row.seq} seq={row.seq} event={row.event} />
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

function TraceLine({ seq, event }: { seq: number; event: Record<string, unknown> }) {
  const type = String(event.type);
  const n = <span className="mr-2 text-slate-700">{String(seq).padStart(3, "0")}</span>;

  if (type === "iteration_start") {
    return (
      <div className="pt-2 text-amber-400">
        {n}— iteration {String(event.iteration)} —
      </div>
    );
  }

  if (type === "tool_call") {
    return (
      <div className="text-slate-300">
        {n}
        <span className="text-slate-500">-&gt; CALL </span>
        <span className="text-amber-300">{String(event.name)}</span>{" "}
        <span className="text-sky-300">{JSON.stringify(event.args)}</span>
      </div>
    );
  }

  if (type === "tool_result") {
    const isError = Boolean(event.isError);
    return (
      <div className={isError ? "text-red-300" : "text-emerald-300"}>
        {n}
        <span className="text-slate-500">&lt;- </span>
        {String(event.text).replace(/\n/g, " ").slice(0, 120)}
      </div>
    );
  }

  if (type === "sub_agent_started") {
    return (
      <div className="pt-1 text-sky-400">
        {n}👷 hired sub-agent #{Number(event.index) + 1} — {String(event.task)}
      </div>
    );
  }

  if (type === "sub_agent_done") {
    return (
      <div className="text-sky-400">
        {n}✅ #{Number(event.index) + 1} reported back ({String(event.reason)},{" "}
        {String(event.iterations)} iterations)
      </div>
    );
  }

  if (type === "approval_required") {
    const calls = (event.calls ?? []) as {
      name: string;
      args: unknown;
      requiresApproval: boolean;
      reason?: string;
      origin?: { task: string; rationale?: string };
    }[];
    return (
      <div className="my-2 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2.5">
        <div className="font-semibold text-amber-200">⏸ PAUSED FOR A HUMAN</div>
        {calls.map((c, i) => (
          <div key={i} className="mt-1">
            <span className="text-amber-300">{c.name}</span>{" "}
            <span className="text-sky-300">{JSON.stringify(c.args)}</span>
            {c.requiresApproval && (
              <span className="ml-2 rounded bg-amber-400/20 px-1 text-[10px] font-semibold text-amber-200">
                GATED
              </span>
            )}
            {/* ---- project #4: which sub-agent asked, preserved in the trace ----
                A pause that records only WHAT was approved is half an audit
                log. Six months later "who wanted this?" is the question. */}
            {c.origin && (
              <div className="mt-0.5 font-sans text-[11px] leading-relaxed text-sky-300/80">
                asked by sub-agent &ldquo;{c.origin.task}&rdquo;
                {c.origin.rationale ? ` — ${c.origin.rationale}` : ""}
              </div>
            )}
            {c.reason && (
              <div className="mt-0.5 font-sans text-[11px] leading-relaxed text-amber-100/70">
                {c.reason}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  if (type === "done") {
    return (
      <div className="pt-2 text-slate-400">
        {n}done — {String(event.reason)}
      </div>
    );
  }

  if (type === "error") {
    return (
      <div className="text-red-300">
        {n}ERROR {String(event.message)}
      </div>
    );
  }

  if (type === "usage") {
    const u = event.iterationUsage as { inputTokens: number; outputTokens: number };
    return (
      <div className="text-slate-600">
        {n}
        {u?.inputTokens} in / {u?.outputTokens} out
      </div>
    );
  }

  if (type === "servers") {
    return (
      <div className="text-slate-600">
        {n}connected — {String(event.toolCount)} tools
      </div>
    );
  }

  // text / thinking chunks: too granular to list individually.
  return null;
}
