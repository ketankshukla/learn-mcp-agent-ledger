"use client";

/**
 * ============================================================================
 *  app/Chat.tsx  —  the live trace, and the pause
 * ============================================================================
 *
 * `"use client"` because this uses useState and fetch on interaction.
 *
 * ⚠️ Notice what is NOT in this file: no API key, no database URL, no Anthropic
 * SDK, no MCP client, no server URLs. It talks to /api/chat and /api/resume and
 * nothing else. Everything secret stays on the other side of those two fetches.
 *
 * ---------------------------------------------------------------------------
 *  THE ONE SCREEN THIS WHOLE PROJECT IS FOR
 * ---------------------------------------------------------------------------
 *
 * <ApprovalCard>, near the bottom. When the host stops the agent, that card is
 * what you see: the exact tool, the exact arguments, in the exact shape they
 * will be sent, plus the host's reason for stopping — and two buttons.
 *
 * The arguments are rendered verbatim, unformatted, uninterpreted. If the card
 * summarised them ("the agent wants to modify the jar") you would be approving
 * a description of an action rather than the action, which is how you end up
 * approving something you didn't mean to.
 */

import { useEffect, useRef, useState } from "react";

// ---------------------------------------------------------------------------
// Mirrors of the server's LoopEvent union, kept as local types rather than
// imported from lib/agent-loop so that nothing in lib/ (which reads env vars
// and talks to Postgres) can be pulled into the browser bundle by accident.
// ---------------------------------------------------------------------------

type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
};

type ServerStatus = {
  key: string;
  label: string;
  url: string;
  ok: boolean;
  toolCount: number;
  excluded?: string[];
  error?: string;
};

type PendingCall = {
  id: string;
  name: string;
  serverLabel: string;
  args: unknown;
  requiresApproval: boolean;
  reason?: string;
  /**
   * ---- project #4 ----
   * Set when a SUB-AGENT asked for this, not the agent you are talking to.
   *
   * This is the field that makes one approval queue honest. Without it the card
   * says "empty jar 38?" and you have no idea which of three workers wants it
   * or what it found. See the note on PendingCall in lib/agent-loop.ts.
   */
  origin?: { runId: string; depth: number; task: string; rationale?: string };
};

/** One sub-agent, as the browser tracks it. */
type SubAgent = {
  childRunId: string;
  index: number;
  task: string;
  calls: ToolCallView[];
  usage?: TokenUsage;
  iterations: number;
  report?: string;
  reason?: string;
  status: "working" | "paused" | "done";
};

type StreamEvent =
  | { type: "run_started"; runId: string; conversationId: string }
  | { type: "run_resumed"; runId: string; conversationId: string }
  | { type: "servers"; servers: ServerStatus[]; toolCount: number }
  | { type: "iteration_start"; iteration: number }
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      serverLabel: string;
      args: unknown;
      iteration: number;
    }
  | {
      type: "tool_result";
      id: string;
      name: string;
      text: string;
      isError: boolean;
      ms: number;
      denied?: boolean;
    }
  | { type: "usage"; iteration: number; iterationUsage: TokenUsage; totalUsage: TokenUsage }
  /**
   * ---- project #5 ----
   * A SERVER asked this host to run a model call.
   *
   * Every other event here reports something our agent did. This one reports
   * something somebody else's server decided to spend — which is why it is
   * rendered as its own band rather than as another tool call.
   */
  | {
      type: "sampling_request";
      serverKey: string;
      serverLabel: string;
      toolName: string;
      estimatedCents: number;
      actualCents: number;
      decision: "allowed" | "refused";
      reason?: string;
      model: string;
      round: number;
    }
  | {
      type: "sub_agent_started";
      childRunId: string;
      toolUseId: string;
      task: string;
      depth: number;
      index: number;
    }
  | {
      type: "sub_agent_event";
      childRunId: string;
      depth: number;
      index: number;
      event: StreamEvent;
    }
  | {
      type: "sub_agent_done";
      childRunId: string;
      toolUseId: string;
      index: number;
      task: string;
      reason: string;
      report: string;
      usage: TokenUsage;
      iterations: number;
    }
  | {
      type: "approval_required";
      iteration: number;
      calls: PendingCall[];
      totalUsage: TokenUsage;
      /** Sub-agents frozen mid-task (transcripts stripped server-side). */
      children?: { childRunId: string; task: string; index: number }[];
      /** Sub-agents that finished before the pause — kept, not re-run. */
      partial?: Record<string, { text: string; isError: boolean }>;
    }
  | {
      type: "done";
      reason: string;
      detail?: string;
      iterations: number;
      totalUsage: TokenUsage;
      finalText: string;
    }
  | { type: "error"; message: string };

type ToolCallView = {
  id: string;
  name: string;
  serverLabel: string;
  args: unknown;
  result?: { text: string; isError: boolean; ms: number; denied?: boolean };
};

type Iteration = {
  n: number;
  thinking: string;
  text: string;
  calls: ToolCallView[];
  usage?: TokenUsage;
};

type Turn = {
  role: "user" | "assistant";
  content: string;
  iterations?: Iteration[];
  servers?: ServerStatus[];
  totalUsage?: TokenUsage;
  done?: { reason: string; detail?: string; iterations: number };
  error?: string;
  runId?: string;
  /** Set while the host is waiting for a human. This is the whole feature. */
  awaiting?: PendingCall[];
  /** Recorded once a decision has been sent, so the card can't be used twice. */
  decided?: "approved" | "denied";
  /** ---- project #4 ---- every sub-agent this run hired, in hiring order. */
  subAgents?: SubAgent[];
  /** ---- project #5 ---- every model call a SERVER asked this host to make. */
  samplings?: {
    serverKey: string;
    serverLabel: string;
    toolName: string;
    model: string;
    estimatedCents: number;
    actualCents: number;
    decision: "allowed" | "refused";
    reason?: string;
  }[];
};

/**
 * THE DEMO PROMPT — the one from the plan, word for word.
 *
 * Note what it does NOT say: nothing about sub-agents, splitting, ranges or
 * delegation. The orchestrator has to work out for itself that the job is too
 * big to do alone. A prompt that said "split this three ways" would be testing
 * instruction-following, not delegation.
 */
const DEMO_SWEEP =
  "Here are 60 cookie jars in the pantry. Go through all of them, find every jar that has been tampered with, and empty only those.";

/** Forces the interesting path: the WORKERS do the emptying, so the pause bubbles. */
const DEMO_BUBBLE =
  "Split the 60 pantry jars evenly across sub-agents. Each sub-agent should inspect its own jars AND empty any it finds tampered with.";

const EXAMPLES = [
  DEMO_SWEEP,
  DEMO_BUBBLE,
  "How many jars are in the pantry, and what has happened to it recently?",
  "Empty the cookie jar completely.",
  "Roll 3d20, then put that many cookies in the jar.",
];

export default function Chat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  /**
   * The variable under test, exposed as a switch.
   *
   * Turn it off and this is project #3's agent exactly — one cook, no help.
   * Turn it on and it can hire. Being able to flip it mid-conversation is the
   * fastest way to feel the difference the eval suite measures with a number.
   */
  const [delegate, setDelegate] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [turns]);

  /** Mutate the assistant turn currently being streamed into. */
  const patch = (fn: (turn: Turn) => Turn) =>
    setTurns((prev) => {
      const next = [...prev];
      const lastAssistant = next.map((t) => t.role).lastIndexOf("assistant");
      if (lastAssistant === -1) return prev;
      next[lastAssistant] = fn(next[lastAssistant]);
      return next;
    });

  /**
   * Read one NDJSON stream to completion.
   *
   * Shared by /api/chat and /api/resume because they emit the identical event
   * stream — which is the point. From the browser's side, "start a run" and
   * "resume a paused run" are the same operation with a different URL.
   */
  async function consume(response: Response) {
    if (!response.ok || !response.body) {
      const text = await response.text();
      patch((turn) => ({ ...turn, error: `HTTP ${response.status}: ${text.slice(0, 400)}` }));
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      // Keep the (possibly partial) last line. A network chunk can split a
      // JSON line in half — parsing per-chunk instead of per-complete-line is
      // the classic streaming bug that works locally and fails in production.
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        let event: StreamEvent;
        try {
          event = JSON.parse(line) as StreamEvent;
        } catch {
          continue;
        }
        if (event.type === "run_started" || event.type === "run_resumed") {
          setConversationId(event.conversationId);
        }
        patch((turn) => applyEvent(turn, event));
      }
    }
  }

  async function send(prompt: string) {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setInput("");

    setTurns((prev) => [
      ...prev,
      { role: "user", content: prompt },
      { role: "assistant", content: "", iterations: [] },
    ]);

    try {
      // Note what is sent: a conversation id and one sentence. NOT the history.
      // The database is the source of truth, so a refresh or a second tab sees
      // the same conversation.
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, message: prompt, delegate }),
      });
      await consume(response);
    } catch (error) {
      patch((turn) => ({ ...turn, error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  /**
   * THE OTHER HALF. A brand-new HTTP request that restarts an agent which has
   * been sitting in Postgres since the last one ended.
   */
  async function decide(runId: string, calls: PendingCall[], decision: "approved" | "denied") {
    if (busy) return;
    setBusy(true);

    const decisions: Record<string, "approved" | "denied"> = {};
    for (const call of calls) {
      if (call.requiresApproval) decisions[call.id] = decision;
    }

    patch((turn) => ({ ...turn, awaiting: undefined, decided: decision }));

    try {
      const response = await fetch("/api/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId, decisions }),
      });
      await consume(response);
    } catch (error) {
      patch((turn) => ({ ...turn, error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col overflow-hidden rounded-3xl border border-white/10 bg-slate-950/60">
      <div className="max-h-[44rem] min-h-[28rem] flex-1 space-y-6 overflow-y-auto p-5 sm:p-6">
        {turns.length === 0 && <EmptyState onPick={send} busy={busy} />}

        {turns.map((turn, index) =>
          turn.role === "user" ? (
            <div key={index} className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-amber-400 px-4 py-2.5 text-base font-medium text-slate-900">
                {turn.content}
              </div>
            </div>
          ) : (
            <AssistantTurn key={index} turn={turn} onDecide={decide} busy={busy} />
          ),
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="border-t border-white/10 bg-slate-900/50 p-4"
      >
        <label className="mb-3 flex cursor-pointer flex-wrap items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={delegate}
            onChange={(e) => setDelegate(e.target.checked)}
            disabled={busy}
            className="h-4 w-4 accent-amber-400"
          />
          <span className="font-medium text-slate-200">Let it hire help</span>
          <span className="text-slate-500">
            {delegate
              ? "it has spawn_agent — it can split the job across sub-agents"
              : "spawn_agent withheld — this is project #3's agent, working alone"}
          </span>
        </label>
        <div className="flex gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={busy ? "working..." : "Ask for something that needs a real tool..."}
            disabled={busy}
            className="flex-1 rounded-xl border border-white/10 bg-slate-950/80 px-4 py-3 text-base text-slate-100 placeholder-slate-500 outline-none transition focus:border-amber-400/50 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={busy || !input.trim()}
            className="rounded-xl bg-amber-400 px-6 py-3 text-base font-semibold text-slate-900 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? "…" : "Send"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Fold one streamed event into the assistant turn. Mirror of the loop's yields. */
function applyEvent(turn: Turn, event: StreamEvent): Turn {
  const iterations = [...(turn.iterations ?? [])];
  const current = iterations[iterations.length - 1];

  switch (event.type) {
    case "run_started":
    case "run_resumed":
      return { ...turn, runId: event.runId };

    case "servers":
      return { ...turn, servers: event.servers };

    case "iteration_start":
      iterations.push({ n: event.iteration, thinking: "", text: "", calls: [] });
      return { ...turn, iterations };

    case "thinking":
      if (!current) return turn;
      iterations[iterations.length - 1] = {
        ...current,
        thinking: current.thinking + event.text,
      };
      return { ...turn, iterations };

    case "text": {
      if (!current) return turn;
      iterations[iterations.length - 1] = { ...current, text: current.text + event.text };
      return { ...turn, iterations, content: current.text + event.text };
    }

    case "tool_call":
      if (!current) return turn;
      iterations[iterations.length - 1] = {
        ...current,
        calls: [
          ...current.calls,
          {
            id: event.id,
            name: event.name,
            serverLabel: event.serverLabel,
            args: event.args,
          },
        ],
      };
      return { ...turn, iterations };

    case "tool_result": {
      // On resume, results arrive before the first iteration of the continued
      // loop — so attach them to whichever iteration owns the call.
      const target = iterations.findIndex((it) => it.calls.some((c) => c.id === event.id));
      if (target === -1) return turn;
      iterations[target] = {
        ...iterations[target],
        calls: iterations[target].calls.map((call) =>
          call.id === event.id
            ? {
                ...call,
                result: {
                  text: event.text,
                  isError: event.isError,
                  ms: event.ms,
                  denied: event.denied,
                },
              }
            : call,
        ),
      };
      return { ...turn, iterations };
    }

    case "usage":
      if (!current) return turn;
      iterations[iterations.length - 1] = { ...current, usage: event.iterationUsage };
      return { ...turn, iterations, totalUsage: event.totalUsage };

    // -----------------------------------------------------------------
    //  ---- project #5 ---- a server reached for the wallet.
    //
    //  Kept on the TURN rather than on an iteration, deliberately. A sampling
    //  request happens inside a tool call, and burying it under one iteration
    //  would make it read like a detail of that call. It is not a detail of
    //  anything — it is the only line in this trace that somebody else caused.
    // -----------------------------------------------------------------
    case "sampling_request":
      return {
        ...turn,
        samplings: [
          ...(turn.samplings ?? []),
          {
            serverKey: event.serverKey,
            serverLabel: event.serverLabel,
            toolName: event.toolName,
            model: event.model,
            estimatedCents: event.estimatedCents,
            actualCents: event.actualCents,
            decision: event.decision,
            reason: event.reason,
          },
        ],
      };

    // -----------------------------------------------------------------
    //  PROJECT #4 — the tree.
    //
    //  Three events, and the middle one carries another event inside it. That
    //  nesting is deliberate: if a worker's tool calls arrived bare, three
    //  workers running at once would interleave into an unreadable stream with
    //  no way to tell whose call you were looking at. Wrapped, they sort into
    //  lanes with one lookup.
    // -----------------------------------------------------------------
    case "sub_agent_started": {
      const subAgents = [...(turn.subAgents ?? [])];
      if (!subAgents.some((s) => s.childRunId === event.childRunId)) {
        subAgents.push({
          childRunId: event.childRunId,
          index: event.index,
          task: event.task,
          calls: [],
          iterations: 0,
          status: "working",
        });
      }
      return { ...turn, subAgents };
    }

    case "sub_agent_event": {
      const subAgents = [...(turn.subAgents ?? [])];
      const at = subAgents.findIndex((s) => s.childRunId === event.childRunId);
      if (at === -1) return turn;
      const worker = { ...subAgents[at], calls: [...subAgents[at].calls] };
      const inner = event.event;

      if (inner.type === "iteration_start") worker.iterations = inner.iteration;
      if (inner.type === "usage") worker.usage = inner.totalUsage;
      if (inner.type === "approval_required") worker.status = "paused";
      if (inner.type === "tool_call") {
        worker.calls.push({
          id: inner.id,
          name: inner.name,
          serverLabel: inner.serverLabel,
          args: inner.args,
        });
      }
      if (inner.type === "tool_result") {
        worker.calls = worker.calls.map((call) =>
          call.id === inner.id
            ? {
                ...call,
                result: {
                  text: inner.text,
                  isError: inner.isError,
                  ms: inner.ms,
                  denied: inner.denied,
                },
              }
            : call,
        );
      }

      subAgents[at] = worker;

      // ---- project #5 ----
      // A server can reach for the wallet from inside a SUB-agent's tool call
      // too. Those arrive wrapped, and if they were only unwrapped for tool
      // calls the money panel would be silently empty on any delegated run —
      // the spend would have happened and nothing would say so.
      if (inner.type === "sampling_request") {
        return applyEvent({ ...turn, subAgents }, inner);
      }

      return { ...turn, subAgents };
    }

    case "sub_agent_done": {
      const subAgents = [...(turn.subAgents ?? [])];
      const at = subAgents.findIndex((s) => s.childRunId === event.childRunId);
      if (at === -1) return turn;
      subAgents[at] = {
        ...subAgents[at],
        status: "done",
        report: event.report,
        reason: event.reason,
        usage: event.usage,
        iterations: event.iterations,
      };
      return { ...turn, subAgents };
    }

    case "approval_required":
      // ⏸ The stream is about to end. The run — and every sub-agent frozen
      // inside it — now lives in Postgres.
      return { ...turn, awaiting: event.calls, totalUsage: event.totalUsage };

    case "done":
      return {
        ...turn,
        done: { reason: event.reason, detail: event.detail, iterations: event.iterations },
        totalUsage: event.totalUsage,
        content: event.finalText || turn.content,
      };

    case "error":
      return { ...turn, error: event.message };

    default:
      return turn;
  }
}

function AssistantTurn({
  turn,
  onDecide,
  busy,
}: {
  turn: Turn;
  onDecide: (runId: string, calls: PendingCall[], d: "approved" | "denied") => void;
  busy: boolean;
}) {
  const toolCalls = (turn.iterations ?? []).reduce((sum, it) => sum + it.calls.length, 0);
  const denied = (turn.iterations ?? []).some((it) =>
    it.calls.some((c) => c.result?.denied),
  );

  return (
    <div className="space-y-3">
      {turn.servers && <ServerBar servers={turn.servers} />}

      {/* ---- project #4: the crew, and what each member cost ---- */}
      {turn.subAgents && turn.subAgents.length > 0 && <CrewPanel workers={turn.subAgents} />}

      {/* ---- project #5: somebody else reached for the wallet ---- */}
      {turn.samplings && turn.samplings.length > 0 && <SamplingPanel draws={turn.samplings} />}

      {(turn.iterations ?? []).map((iteration) => (
        <IterationCard key={iteration.n} iteration={iteration} />
      ))}

      {/* ⏸ THE SCREEN THIS PROJECT EXISTS FOR. */}
      {turn.awaiting && turn.runId && (
        <ApprovalCard
          calls={turn.awaiting}
          busy={busy}
          onDecide={(d) => onDecide(turn.runId!, turn.awaiting!, d)}
        />
      )}

      {turn.error && (
        <div className="rounded-2xl border border-red-500/30 bg-red-950/40 px-5 py-3.5 text-sm text-red-200">
          <span className="font-semibold">Error:</span> {turn.error}
        </div>
      )}

      {turn.done && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl border border-white/10 bg-white/5 px-5 py-3 text-xs text-slate-400">
          <span>
            <span className="text-slate-500">stopped:</span>{" "}
            <span
              className={turn.done.reason === "end_turn" ? "text-emerald-400" : "text-amber-400"}
            >
              {turn.done.reason}
            </span>
          </span>
          <span>
            <span className="text-slate-500">iterations:</span> {turn.done.iterations}
          </span>
          <span>
            <span className="text-slate-500">tool calls:</span> {toolCalls}
          </span>
          {turn.totalUsage && (
            <>
              <span>
                <span className="text-slate-500">tokens:</span>{" "}
                {turn.totalUsage.inputTokens.toLocaleString()} in /{" "}
                {turn.totalUsage.outputTokens.toLocaleString()} out
              </span>
              {turn.totalUsage.cacheReadTokens > 0 && (
                <span className="text-emerald-400">
                  <span className="text-slate-500">cached:</span>{" "}
                  {turn.totalUsage.cacheReadTokens.toLocaleString()} reused at ~10%
                </span>
              )}
            </>
          )}
          {turn.runId && (
            <span className="font-mono text-[10px] text-slate-600">run {turn.runId.slice(0, 8)}</span>
          )}
          {turn.done.detail && <span className="text-amber-400">{turn.done.detail}</span>}
        </div>
      )}

      {/* The payoff banner for the deny path: the agent adapted instead of dying. */}
      {denied && turn.done && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-400/10 px-5 py-4 text-base leading-relaxed text-amber-100">
          <span className="font-semibold">That was the whole lesson.</span> You said no, the tool
          never ran, and the agent kept going — it read the refusal as an ordinary tool result,
          adapted, and told you what it would do instead. Nothing crashed and nothing stopped
          silently.
        </div>
      )}
    </div>
  );
}

/**
 * ---------------------------------------------------------------------------
 *  THE APPROVAL CARD
 * ---------------------------------------------------------------------------
 *
 *  Three deliberate choices, all of them about not lying to the person reading:
 *
 *  1. The arguments are printed as raw JSON. Not summarised, not prettified
 *     into a sentence. You approve the exact bytes that will be sent.
 *  2. The host's reason is shown. A stop sign with no explanation trains people
 *     to click past it.
 *  3. Deny is not styled as the scary option. Deny is the safe one — it is
 *     Approve that does something irreversible, so Approve is the one wearing
 *     the warning colour.
 */
function ApprovalCard({
  calls,
  busy,
  onDecide,
}: {
  calls: PendingCall[];
  busy: boolean;
  onDecide: (d: "approved" | "denied") => void;
}) {
  const gated = calls.filter((c) => c.requiresApproval);
  const queued = calls.filter((c) => !c.requiresApproval);

  // Which sub-agents are frozen behind this one card. The number that makes
  // the point: three agents' worth of work, one decision.
  const askingWorkers = new Set(
    gated.filter((c) => c.origin).map((c) => c.origin!.runId),
  );
  const hostRule = gated.find((c) => c.reason)?.reason;

  return (
    <div className="overflow-hidden rounded-2xl border-2 border-amber-400/60 bg-amber-400/[0.07] shadow-lg shadow-amber-500/10">
      <div className="border-b border-amber-400/30 bg-amber-400/10 px-5 py-3">
        <div className="flex items-center gap-2">
          <span className="text-lg">⏸</span>
          <span className="font-semibold text-amber-200">
            One decision, {gated.length} irreversible call{gated.length === 1 ? "" : "s"}.
          </span>
        </div>
        {askingWorkers.size > 0 && (
          <p className="mt-1.5 text-sm text-amber-100/80">
            {askingWorkers.size} sub-agent{askingWorkers.size === 1 ? " is" : "s are"} frozen
            mid-task waiting on this. They are not asking you separately — every gated call in
            this tree bubbles to this one queue.
          </p>
        )}
      </div>

      <div className="space-y-4 px-5 py-5">
        {/* The host's rule, stated ONCE at the top rather than repeated under
            all nine identical calls. Nine copies of the same sentence is how a
            card becomes something people scroll past. */}
        {hostRule && (
          <p className="rounded-xl border border-amber-400/20 bg-amber-400/5 px-4 py-2.5 text-sm leading-relaxed text-amber-100/80">
            <span className="font-semibold text-amber-200">Why this stopped: </span>
            {hostRule}
          </p>
        )}

        <div className="max-h-96 space-y-3 overflow-y-auto">
          {gated.map((call) => (
            <div key={call.id}>
              <div className="overflow-x-auto rounded-xl border border-amber-400/25 bg-slate-950/70 px-4 py-3">
                <code className="whitespace-nowrap font-mono text-sm">
                  <span className="font-semibold text-amber-300">{call.name}</span>
                  <span className="mx-3 text-slate-600">·</span>
                  {/* Raw JSON, not a summary. You approve the exact bytes that
                      will be sent, not a description of them. */}
                  <span className="text-sky-300">{JSON.stringify(call.args)}</span>
                </code>
              </div>

              {/* ---- project #4: WHO asked, and WHY ----
                  The person reading this never watched the sub-agent work. If
                  its reasoning didn't travel up with the request, this would be
                  rubber-stamping with extra steps. */}
              {call.origin ? (
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
                  <span
                    className={`rounded px-1.5 py-0.5 font-semibold ${laneOf(0).text} bg-white/5`}
                  >
                    sub-agent · {call.origin.task}
                  </span>
                  {call.origin.rationale && (
                    <span className="text-slate-400">{call.origin.rationale}</span>
                  )}
                </div>
              ) : (
                <div className="mt-1.5 text-xs text-slate-500">{call.serverLabel}</div>
              )}
            </div>
          ))}
        </div>

        {queued.length > 0 && (
          <p className="text-xs text-slate-500">
            Also waiting (not itself dangerous, but held so nothing runs
            half-way):{" "}
            {queued.map((c) => (
              <code key={c.id} className="mr-2 font-mono text-slate-400">
                {c.name}
              </code>
            ))}
          </p>
        )}

        <div className="flex flex-wrap gap-3 pt-1">
          <button
            onClick={() => onDecide("approved")}
            disabled={busy}
            className="rounded-xl bg-amber-400 px-6 py-2.5 font-semibold text-slate-900 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Approve
          </button>
          <button
            onClick={() => onDecide("denied")}
            disabled={busy}
            className="rounded-xl border border-white/20 bg-white/5 px-6 py-2.5 font-semibold text-slate-200 transition hover:border-white/40 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Deny
          </button>
        </div>

        <p className="text-xs leading-relaxed text-slate-500">
          Nothing destructive has run yet. The HTTP request that started this run has already
          ended; the whole agent tree — orchestrator and every frozen sub-agent — is rows in
          Postgres right now. Close this tab, come back tomorrow, and this decision is still
          waiting. Sub-agents that already finished keep their reports: saying yes resumes the
          frozen ones, it does not re-run the finished ones.
        </p>
      </div>
    </div>
  );
}

/**
 * ---------------------------------------------------------------------------
 *  THE CREW PANEL — one lane per sub-agent, with its own meter.
 * ---------------------------------------------------------------------------
 *
 *  The per-agent token count is the part worth defending as a UI decision.
 *
 *  A single total for a delegated run tells you almost nothing useful. "This
 *  cost 147,000 tokens" doesn't tell you whether that was three workers doing
 *  a fair share each, or one worker that got stuck in a loop while the other
 *  two finished in seconds. Those two runs cost the same and mean completely
 *  different things — the first is working as designed, the second is a bug you
 *  are paying for on every run.
 *
 *  So the meter is per-agent, and the orchestrator's own cost is shown as its
 *  own line. Watch that line: it stays small while the workers' lines grow,
 *  and that is the head chef keeping only the plan in their head, in numbers.
 */
const LANE_COLOURS = [
  { text: "text-sky-300", border: "border-sky-400/30", bg: "bg-sky-400/5", dot: "bg-sky-400" },
  {
    text: "text-fuchsia-300",
    border: "border-fuchsia-400/30",
    bg: "bg-fuchsia-400/5",
    dot: "bg-fuchsia-400",
  },
  {
    text: "text-emerald-300",
    border: "border-emerald-400/30",
    bg: "bg-emerald-400/5",
    dot: "bg-emerald-400",
  },
  {
    text: "text-orange-300",
    border: "border-orange-400/30",
    bg: "bg-orange-400/5",
    dot: "bg-orange-400",
  },
];

const laneOf = (index: number) => LANE_COLOURS[index % LANE_COLOURS.length];

const sumTokens = (usage?: TokenUsage) =>
  usage
    ? usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens + usage.cacheReadTokens
    : 0;

/**
 * ---------------------------------------------------------------------------
 *  ---- project #5 ---- THE BAND THAT SAYS SOMEBODY ELSE SPENT YOUR MONEY.
 * ---------------------------------------------------------------------------
 *
 *  Rendered above the iterations rather than inside them, on purpose. Every
 *  other row in this trace is something OUR agent chose to do. These are the
 *  only ones caused by a party on the other side of a network boundary, and
 *  burying them under the tool call that triggered them would read as a detail
 *  of that call.
 *
 *  A refusal is styled as GOOD NEWS — green, with the amount it saved. It is
 *  the gate working, and the natural instinct to paint every "refused" red
 *  would teach exactly the wrong reflex.
 */
function SamplingPanel({
  draws,
}: {
  draws: NonNullable<Turn["samplings"]>;
}) {
  const money = (value: number) =>
    value >= 100 ? `$${(value / 100).toFixed(2)}` : value >= 1 ? `${value.toFixed(1)}¢` : `${value.toFixed(2)}¢`;

  const spent = draws.filter((d) => d.decision === "allowed").reduce((s, d) => s + d.actualCents, 0);
  const saved = draws.filter((d) => d.decision === "refused").reduce((s, d) => s + d.estimatedCents, 0);

  return (
    <div className="overflow-hidden rounded-2xl border border-amber-400/30 bg-amber-400/5">
      <div className="flex flex-wrap items-baseline gap-x-3 border-b border-amber-400/20 px-4 py-2.5 font-mono text-xs">
        <span className="text-amber-300">💸 a server asked this host to think</span>
        <span className="ml-auto text-slate-400">{money(spent)} spent</span>
        {saved > 0 && <span className="text-emerald-400">{money(saved)} refused</span>}
      </div>
      <div className="divide-y divide-white/5">
        {draws.map((draw, index) => (
          <div key={index} className="px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-x-3 font-mono text-xs">
              <span>{draw.decision === "allowed" ? "💸" : "🛑"}</span>
              <span className="text-amber-300">{draw.serverKey}</span>
              <span className="text-slate-500">{draw.toolName}</span>
              <span className="text-slate-500">{draw.model}</span>
              <span
                className={`ml-auto ${draw.decision === "allowed" ? "text-slate-300" : "text-emerald-400"}`}
              >
                {draw.decision === "allowed"
                  ? `${money(draw.actualCents)} (est ${money(draw.estimatedCents)})`
                  : `${money(draw.estimatedCents)} refused · $0.00 spent`}
              </span>
            </div>
            {draw.decision === "refused" && draw.reason && (
              <p className="mt-2 text-xs leading-relaxed text-slate-400">{draw.reason}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function CrewPanel({ workers }: { workers: SubAgent[] }) {
  const ordered = [...workers].sort((a, b) => a.index - b.index);
  const crewTotal = ordered.reduce((sum, w) => sum + sumTokens(w.usage), 0);

  return (
    <div className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/40">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-white/5 px-5 py-2.5">
        <span className="font-mono text-xs font-semibold uppercase tracking-wider text-amber-400">
          👥 the crew · {ordered.length} sub-agent{ordered.length === 1 ? "" : "s"}
        </span>
        <span className="font-mono text-[11px] text-slate-500">
          {crewTotal.toLocaleString()} tokens across all workers
        </span>
      </div>

      <div className="divide-y divide-white/5">
        {ordered.map((worker) => (
          <SubAgentLane key={worker.childRunId} worker={worker} />
        ))}
      </div>
    </div>
  );
}

function SubAgentLane({ worker }: { worker: SubAgent }) {
  const lane = laneOf(worker.index);
  const tokens = sumTokens(worker.usage);
  const done = worker.calls.filter((c) => c.result).length;

  return (
    <details className={`${lane.bg} px-5 py-3`}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${lane.dot} ${
            worker.status === "working" ? "animate-pulse" : ""
          }`}
        />
        <span className={`font-semibold ${lane.text}`}>#{worker.index + 1}</span>
        <span className="text-slate-300">{worker.task}</span>

        {worker.status === "paused" && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-300">
            ⏸ waiting on you
          </span>
        )}

        <span className="ml-auto flex items-center gap-3 font-mono text-[11px] text-slate-500">
          <span>
            {done}/{worker.calls.length} calls
          </span>
          <span>{worker.iterations} iter</span>
          <span className={tokens > 0 ? "text-slate-400" : ""}>
            {tokens.toLocaleString()} tok
          </span>
        </span>
      </summary>

      <div className="mt-3 space-y-2 border-l-2 border-white/10 pl-4">
        {worker.report && (
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-300">
            <span className={`font-semibold ${lane.text}`}>report → </span>
            <Formatted text={worker.report} />
          </p>
        )}

        {/* The worker's own tool calls. Collapsed by default, because the whole
            point of delegation is that you do NOT have to read all of this —
            but available, because "trust me" is not an audit trail. */}
        {worker.calls.length > 0 && (
          <details>
            <summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-400">
              {worker.calls.length} tool call{worker.calls.length === 1 ? "" : "s"} it made itself
            </summary>
            <div className="mt-2 space-y-1">
              {worker.calls.map((call) => (
                <div
                  key={call.id}
                  className="flex flex-wrap items-baseline gap-2 rounded-lg border border-white/5 bg-slate-950/60 px-3 py-1.5 font-mono text-[11px]"
                >
                  <span className="text-amber-300">{call.name}</span>
                  <span className="truncate text-sky-300">{JSON.stringify(call.args)}</span>
                  {call.result && (
                    <span
                      className={`ml-auto ${
                        call.result.denied
                          ? "text-amber-400"
                          : call.result.isError
                            ? "text-red-400"
                            : "text-emerald-400"
                      }`}
                    >
                      {call.result.denied ? "DENIED" : call.result.isError ? "error" : "ok"}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </details>
  );
}

function ServerBar({ servers }: { servers: ServerStatus[] }) {
  return (
    <div className="flex flex-wrap gap-2">
      {servers.map((server) => (
        <span
          key={server.key}
          title={server.error ?? server.url}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${
            server.ok
              ? "border-emerald-800 bg-emerald-950/40 text-emerald-300"
              : "border-red-800 bg-red-950/40 text-red-300"
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${server.ok ? "bg-emerald-400" : "bg-red-400"}`}
          />
          {server.label}
          <span className="text-slate-500">
            {server.ok ? `${server.toolCount} tools` : "down"}
          </span>
          {server.excluded?.length ? (
            <span
              className="text-slate-600"
              title={`This host hides: ${server.excluded.join(", ")}`}
            >
              · {server.excluded.length} hidden
            </span>
          ) : null}
        </span>
      ))}
    </div>
  );
}

/**
 * Markdown-lite: the model writes **bold** and `code`, and rendering those as
 * literal asterisks makes correct output look broken. Deliberately NOT a
 * markdown library — a regex split, so there is no HTML injection path (React
 * escapes every string it renders).
 */
function Formatted({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return (
            <strong key={index} className="font-semibold text-white">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return (
            <code
              key={index}
              className="rounded bg-white/10 px-1.5 py-0.5 text-[0.9em] text-amber-300"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return part;
      })}
    </>
  );
}

function IterationCard({ iteration }: { iteration: Iteration }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/40">
      <div className="flex items-center justify-between border-b border-white/10 bg-white/5 px-5 py-2.5">
        <span className="font-mono text-xs font-semibold uppercase tracking-wider text-amber-400">
          iteration {iteration.n}
        </span>
        {iteration.usage && (
          <span className="flex items-center gap-2 font-mono text-[11px] text-slate-500">
            <span>
              {iteration.usage.inputTokens.toLocaleString()} in /{" "}
              {iteration.usage.outputTokens.toLocaleString()} out
            </span>
            {iteration.usage.cacheWriteTokens > 0 && (
              <span
                title="System prompt + tool definitions written to cache (~1.25x price, once)"
                className="rounded bg-sky-950 px-1.5 py-0.5 text-sky-300"
              >
                cache write {iteration.usage.cacheWriteTokens.toLocaleString()}
              </span>
            )}
            {iteration.usage.cacheReadTokens > 0 && (
              <span
                title="Served from cache at ~10% of the input price"
                className="rounded bg-emerald-950 px-1.5 py-0.5 text-emerald-300"
              >
                cache read {iteration.usage.cacheReadTokens.toLocaleString()}
              </span>
            )}
          </span>
        )}
      </div>

      <div className="space-y-3 px-5 py-4">
        {iteration.thinking.trim() && (
          <details className="text-xs">
            <summary className="cursor-pointer text-slate-500 hover:text-slate-400">
              reasoning
            </summary>
            <p className="mt-1.5 whitespace-pre-wrap border-l-2 border-white/10 pl-3 text-slate-400">
              {iteration.thinking.trim()}
            </p>
          </details>
        )}

        {iteration.text.trim() && (
          <p className="whitespace-pre-wrap text-base leading-relaxed text-slate-100">
            <Formatted text={iteration.text.trim()} />
          </p>
        )}

        {iteration.calls.map((call) => (
          <div
            key={call.id}
            className={`rounded-xl border text-xs ${
              call.result?.denied
                ? "border-amber-500/40 bg-amber-950/20"
                : "border-white/10 bg-slate-950/70"
            }`}
          >
            <div className="flex flex-wrap items-baseline gap-2 border-b border-white/10 px-3.5 py-2">
              <span className="font-mono font-semibold text-amber-300">{call.name}</span>
              <span className="text-slate-500">{call.serverLabel}</span>
              {call.result?.denied && (
                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-semibold text-amber-300">
                  DENIED BY YOU
                </span>
              )}
              {call.result && !call.result.denied && (
                <span className="ml-auto font-mono text-slate-600">{call.result.ms}ms</span>
              )}
            </div>

            <div className="px-3 py-2">
              <div className="text-slate-500">arguments</div>
              <pre className="mt-0.5 overflow-x-auto font-mono text-[11px] text-sky-300">
                {JSON.stringify(call.args, null, 2)}
              </pre>
            </div>

            <div className="border-t border-white/10 px-3.5 py-2">
              <div className="text-slate-500">result</div>
              {call.result ? (
                <pre
                  className={`mt-0.5 overflow-x-auto whitespace-pre-wrap font-mono text-[11px] ${
                    call.result.denied
                      ? "text-amber-300"
                      : call.result.isError
                        ? "text-red-300"
                        : "text-emerald-300"
                  }`}
                >
                  {call.result.text}
                </pre>
              ) : (
                <div className="mt-0.5 animate-pulse font-mono text-[11px] text-slate-600">
                  waiting...
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EmptyState({ onPick, busy }: { onPick: (prompt: string) => void; busy: boolean }) {
  return (
    <div className="mx-auto max-w-2xl space-y-6 py-6 text-center">
      <div>
        <h3 className="text-xl font-semibold text-slate-100">Pick one, or ask your own.</h3>
        <p className="mt-2 text-base text-slate-400">
          Start with the first one. It splits the pantry across sub-agents, gets short reports
          back, and then asks you <strong className="text-slate-200">once</strong>, with a list,
          before emptying anything.
        </p>
      </div>

      <div className="grid gap-2.5 text-left">
        {EXAMPLES.map((example, index) => (
          <button
            key={example}
            onClick={() => onPick(example)}
            disabled={busy}
            className="rounded-2xl border border-white/10 bg-white/5 px-5 py-3.5 text-base text-slate-300 transition hover:border-amber-400/40 hover:bg-amber-400/5 hover:text-slate-100 disabled:opacity-50"
          >
            {index === 0 && (
              <span className="mr-2 rounded bg-amber-400 px-1.5 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-slate-900">
                the demo
              </span>
            )}
            {index === 1 && (
              <span className="mr-2 rounded bg-white/10 px-1.5 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-slate-300">
                bubbles up
              </span>
            )}
            {example}
          </button>
        ))}
      </div>
    </div>
  );
}
