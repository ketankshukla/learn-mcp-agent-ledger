/**
 * ============================================================================
 *  lib/agent-loop.ts  —  THE AGENT LOOP THAT CAN HIRE HELP
 * ============================================================================
 *
 *  This is the file. Everything else in this repo is plumbing that exists so
 *  that this file can run. If you read one thing here, read this.
 *
 * ---------------------------------------------------------------------------
 *  WHAT AN AGENT ACTUALLY IS  (unchanged since project #2)
 * ---------------------------------------------------------------------------
 *
 *  An "AI agent" sounds like a thing. It isn't. It's a `while` loop.
 *
 *      1. Send the conversation to the model, along with a list of tools.
 *      2. The model replies. Its reply either IS the answer, or it's a
 *         request: "please run roll_dice with these arguments."
 *      3. If it's a request: run the tool, paste the result into the
 *         conversation as if the user had said it, and GO BACK TO STEP 1.
 *      4. Otherwise, you're done.
 *
 * ---------------------------------------------------------------------------
 *  WHAT PROJECT #4 ADDED, AND WHY IT IS SMALLER THAN IT SOUNDS
 * ---------------------------------------------------------------------------
 *
 *  Project #3 gave this loop a handbrake. Project #4 gives it employees.
 *
 *  "Multi-agent orchestration" is a phrase that suggests a framework, a message
 *  bus, a scheduler, a supervisor tree. Here is the entire mechanism:
 *
 *      The model gets one extra tool, called spawn_agent.
 *      The implementation of that tool is THIS FUNCTION, called again.
 *
 *  That's it. Look at the signature: `runAgentLoop` takes a list of messages
 *  and yields a stream of events. A sub-agent is a thing you give a task to,
 *  which then gets on with it and reports back. Those are the same sentence.
 *  There was never anything to build — only something to notice.
 *
 *  What genuinely IS new, and what actually took the work:
 *
 *    1. LOCAL TOOLS. `spawn_agent` is not on an MCP server. It cannot be — it
 *       would have to reach back into the host's own loop. So the loop learns
 *       about tools the HOST implements, alongside the ones it fetches over
 *       HTTP. See `LocalTool` below.
 *
 *    2. EVENTS FROM INSIDE A TOOL CALL. A sub-agent produces a whole trace of
 *       its own while the parent sits inside `await`. Getting those events out
 *       of a promise and into an async generator is the fiddliest twenty lines
 *       in the repo. See `createEventQueue`.
 *
 *    3. PAUSING FROM TWO LEVELS DOWN. Project #3's pause was "the loop stops".
 *       Now a WORKER can hit a gated tool, and the pause has to travel up to
 *       the one human at the top — carrying the worker's reasoning with it, and
 *       without throwing away the work its siblings already finished. This is
 *       the hard part, and it is phase 3.
 *
 *    4. A SPENDING CEILING FOR THE WHOLE TREE. Project #3's seatbelts were all
 *       per-loop. With recursion, per-loop limits multiply instead of adding:
 *       an orchestrator with a ten-iteration cap that spawns three workers with
 *       ten-iteration caps each has a budget of forty, not ten. See `TreeBudget`.
 *
 * ---------------------------------------------------------------------------
 *  THREE RULES THAT WILL SAVE YOU  (still true, still the top three)
 * ---------------------------------------------------------------------------
 *
 *  1. APPEND THE WHOLE ASSISTANT REPLY, NOT JUST THE TEXT.
 *     `response.content` is a list of blocks: text, thinking, tool_use. If you
 *     extract the text and append a string, you throw away the `tool_use`
 *     block — and then your `tool_result` refers to an id the API has never
 *     seen.
 *
 *  2. ALL TOOL RESULTS GO IN ONE USER MESSAGE.
 *     If the model asks for three tools at once, send back one user message
 *     containing three `tool_result` blocks.
 *
 *  3. CAP THE LOOP. HARD.
 *     A loop with a bug is not a hang — it's a bill. And with sub-agents it is
 *     a bill times N, which is why rule 3 now has a second half in `TreeBudget`.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Toolbox } from "./toolbox";
import { toClaudeTools } from "./tool-translation";
import { classifyCall } from "./approval";
import { createSamplingHandler } from "./sampling";

// ---------------------------------------------------------------------------
// The seatbelts.
// ---------------------------------------------------------------------------

/**
 * The hard ceiling, per agent.
 *
 * Kept at ten, exactly as project #3 had it — and that decision is load
 * bearing in a way it wasn't before. Ten iterations is a real constraint for a
 * sixty-jar sweep, and part of what a crew buys you is that EACH WORKER GETS
 * ITS OWN TEN. Raising this for project #4 would have hidden the effect being
 * measured behind a bigger number.
 */
export const MAX_ITERATIONS = 10;

/**
 * Room for thinking plus the answer. With adaptive thinking on, `max_tokens` is
 * a ceiling on thinking AND response text together.
 */
const MAX_TOKENS = 8000;

/**
 * The model. Unchanged from projects #2 and #3, deliberately.
 *
 * The eval suite scores this host's tool choices, and a score is only
 * comparable against another score from the same model. Project #4's entire
 * headline is a comparison — one agent versus a crew — so changing this string
 * would mean changing two variables at once and learning nothing from either.
 */
export const MODEL = "claude-sonnet-5";

/**
 * ---------------------------------------------------------------------------
 *  THE TREE-WIDE SPENDING CEILING.
 * ---------------------------------------------------------------------------
 *
 *  Every seatbelt project #3 had was scoped to one loop: ten iterations, eight
 *  thousand output tokens. Those are the right shape for one agent and the
 *  wrong shape for a tree, because they MULTIPLY down it. An orchestrator that
 *  spawns three workers, each of which is allowed ten iterations, has quietly
 *  authorised forty API calls against a conversation that keeps growing.
 *
 *  So there is one budget, created once at the top, and passed by reference to
 *  every agent in the tree. Workers spend from the same pot as the boss. When
 *  it's empty, everybody stops.
 *
 *  Six hundred thousand tokens is generous — the sixty-jar demo uses well under
 *  a tenth of it — and that is on purpose. A ceiling you hit during normal work
 *  is a bug report; a ceiling you only hit when something has gone wrong is a
 *  circuit breaker.
 */
export const MAX_TREE_TOKENS = 600_000;

export type TokenUsage = {
  /** Tokens processed at FULL price — the uncached remainder. */
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the cache this call (~1.25x price). Expect these on iteration 1. */
  cacheWriteTokens: number;
  /** Tokens served FROM the cache this call (~0.1x price). Expect these from iteration 2 on. */
  cacheReadTokens: number;
};

export type TreeBudget = {
  readonly maxTokens: number;
  /** Everything every agent in this tree has spent so far. */
  readonly spent: TokenUsage;
  /** Latched once the ceiling is crossed. Never un-latches. */
  exceeded: boolean;
  add: (usage: TokenUsage) => void;
  total: () => number;
};

export function createBudget(maxTokens: number = MAX_TREE_TOKENS): TreeBudget {
  const spent: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  const budget: TreeBudget = {
    maxTokens,
    spent,
    exceeded: false,
    total: () =>
      spent.inputTokens + spent.outputTokens + spent.cacheWriteTokens + spent.cacheReadTokens,
    add(usage) {
      spent.inputTokens += usage.inputTokens;
      spent.outputTokens += usage.outputTokens;
      spent.cacheWriteTokens += usage.cacheWriteTokens;
      spent.cacheReadTokens += usage.cacheReadTokens;
      if (budget.total() >= maxTokens) budget.exceeded = true;
    },
  };
  return budget;
}

const SYSTEM_PROMPT = `You are the brain of an MCP host application — a chat app that connects to Model Context Protocol servers and can actually run their tools.

You have real tools connected from multiple servers. Tool names are namespaced as <server>__<tool> so that two servers can offer a tool with the same name without clashing.

How to work:
- When a request needs real data, real randomness, real arithmetic, or real state, call the tool. Do not guess, estimate, or simulate a result in your head. A made-up dice roll is worse than no answer.
- When a task has several steps, work through them one at a time. Use the output of an earlier tool call as the input to a later one.
- Call tools in parallel when the calls are genuinely independent of each other.
- When you are done, answer in plain, friendly language. Report what the tools actually returned — never round, adjust, or improve on a number a tool gave you.`;

/**
 * ---------------------------------------------------------------------------
 *  THE ORCHESTRATOR'S EXTRA INSTRUCTIONS.
 * ---------------------------------------------------------------------------
 *
 *  Appended to the system prompt only when `delegate` is on.
 *
 *  ⚠️ IT IS A SEPARATE CACHE BLOCK, AND THAT IS NOT AN ACCIDENT.
 *
 *  Prompt caching is a PREFIX match. If this text were concatenated into
 *  SYSTEM_PROMPT, then the single-agent runs and the delegating runs would have
 *  different prefixes — and the comparison script, which alternates between the
 *  two modes, would miss the cache on every single switch. The measured cost
 *  difference between "one agent" and "a crew" would then include a caching
 *  artefact that has nothing to do with delegation.
 *
 *  Keeping the shared text first and byte-identical means both modes hit the
 *  same cached prefix, and the number you read off at the end is the thing you
 *  actually wanted to measure.
 *
 *  The advice itself is short on purpose. "Split by data, not by task" is the
 *  one instruction that prevents the classic multi-agent bug, where two workers
 *  are both told "help with the pantry" and both empty the same jar.
 */
const ORCHESTRATOR_PROMPT = `You can also DELEGATE. You have a spawn_agent tool that starts a fresh sub-agent with its own clean context, gives it a task, and returns its written report to you.

When to delegate:
- Delegate when a job needs more individual tool calls than you can comfortably track in one conversation — for example, inspecting dozens of items one at a time.
- Do NOT delegate small jobs. Spawning an agent to make two tool calls costs more than making them yourself.

How to delegate well:
- SPLIT BY DATA, NOT BY TASK. "Inspect jars 1 to 20" is a good instruction. "Help with the pantry" is a bad one, because two agents given that instruction will do the same work twice and may both act on the same item.
- Make the ranges DISJOINT and make them COVER EVERYTHING. Every item must be assigned to exactly one sub-agent.
- Spawn your sub-agents in ONE message so they run in parallel.
- Tell each sub-agent exactly what to report back — a short, structured answer, not a transcript. You want their conclusions, not their working.
- Sub-agents cannot delegate further, and they should be told to report rather than to act on anything irreversible. YOU decide what to do with their findings.`;

// ---------------------------------------------------------------------------
// Local tools — tools the HOST implements.
// ---------------------------------------------------------------------------

/**
 * A tool whose implementation lives in this process rather than on an MCP
 * server at the end of an HTTP connection.
 *
 * Project #3 had no such concept and did not need one: every tool was somebody
 * else's, reached with `tools/call`. `spawn_agent` cannot work that way. It has
 * to call back into this very loop, holding this run's budget and this run's
 * identity — none of which survives a trip over the wire.
 *
 * The distinction is worth keeping sharp in your head, because it is also a
 * SECURITY boundary. An MCP tool is a request to a machine you do not control.
 * A local tool runs inside your host, with your host's privileges. There is
 * exactly one of them in this repo, and it is in lib/crew.ts.
 */
export type LocalTool = {
  /** Already namespaced, e.g. "crew__spawn_agent". */
  name: string;
  description: string;
  inputSchema: Anthropic.Tool["input_schema"];
  run: (args: unknown, context: LocalToolContext) => Promise<LocalToolOutcome>;
};

export type LocalToolContext = {
  /** Push an event into the parent's trace, live, while this tool is still running. */
  emit: (event: LoopEvent) => void;
  /** The parent's tool_use id for THIS call. The handle a paused child is filed under. */
  toolUseId: string;
  /** The run that is calling this tool. */
  runId?: string;
  /** 0 for the orchestrator. A tool run by a worker sees 1. */
  depth: number;
  budget: TreeBudget;
  toolbox: Toolbox;
  effort: Effort;
  apiKey?: string;
};

/**
 * What a local tool hands back.
 *
 * The second variant is the interesting one, and it is the whole of phase 3: a
 * tool call that did not produce an answer and did not fail either. It stopped,
 * because somewhere inside it a human is needed.
 */
export type LocalToolOutcome =
  | { kind: "result"; text: string; isError: boolean }
  | { kind: "paused"; child: PausedChild };

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// ---------------------------------------------------------------------------
// Events.
//
// The loop is an async generator: it *yields* a stream of small events as it
// goes rather than returning one lump at the end. That single decision is what
// makes a live terminal trace, a live browser trace, AND a nested sub-agent
// trace possible from the exact same loop code.
// ---------------------------------------------------------------------------

export type LoopEvent =
  /** Which MCP servers answered, and with how many tools. Fired once, first. */
  | { type: "servers"; servers: Toolbox["servers"]; toolCount: number }
  /** A new trip around the loop is starting. */
  | { type: "iteration_start"; iteration: number }
  /** A summarized chunk of the model's reasoning. */
  | { type: "thinking"; text: string }
  /** A chunk of the model's user-facing answer. */
  | { type: "text"; text: string }
  /** The model has asked for a tool. Fired BEFORE the tool runs. */
  | {
      type: "tool_call";
      id: string;
      name: string;
      serverLabel: string;
      args: unknown;
      iteration: number;
    }
  /** The tool has returned. */
  | {
      type: "tool_result";
      id: string;
      name: string;
      text: string;
      isError: boolean;
      ms: number;
    }
  /** Token cost for one iteration, plus the running total. Your meter. */
  | { type: "usage"; iteration: number; iterationUsage: TokenUsage; totalUsage: TokenUsage }
  // ---- project #4: the tree ----
  /**
   * A sub-agent has been hired. Fired before it does anything, so the UI can
   * draw its lane immediately rather than having it appear half-finished.
   */
  | {
      type: "sub_agent_started";
      childRunId: string;
      parentRunId?: string;
      toolUseId: string;
      task: string;
      depth: number;
      index: number;
    }
  /**
   * One event from inside a sub-agent, wrapped so the parent's stream stays a
   * single ordered list.
   *
   * Wrapping rather than flattening is deliberate. If child events were emitted
   * bare, three workers running at once would interleave into an unreadable
   * mess with no way to tell whose `tool_call` you were looking at. Wrapped,
   * the same stream trivially sorts into lanes.
   */
  | {
      type: "sub_agent_event";
      childRunId: string;
      depth: number;
      index: number;
      event: LoopEvent;
    }
  // ---- project #5: the ledger ----
  /**
   * 💸 A SERVER ASKED THIS HOST TO RUN A MODEL CALL, and here is what happened.
   *
   * Every other event in this list records something *our* agent did. This one
   * records something *somebody else's server* decided to spend — which is why
   * it carries a server key, a price, and a verdict rather than just a result.
   *
   * Emitted for refusals too, with `decision: "refused"` and `actualCents: 0`.
   * A refusal that leaves no trace is indistinguishable from a request that was
   * never made, and those are very different facts about your month.
   */
  | {
      type: "sampling_request";
      /** Which server asked. The column the whole ledger is grouped by. */
      serverKey: string;
      serverLabel: string;
      /** The tool call the request arrived inside. */
      toolName: string;
      /** What the host predicted, in cents, BEFORE spending anything. */
      estimatedCents: number;
      /** What it actually cost. Zero on a refusal — refusing is free. */
      actualCents: number;
      decision: "allowed" | "refused";
      /** Why the host said no, in plain English, for the card. */
      reason?: string;
      model: string;
      usage: TokenUsage;
      /** Which round of the multi-round-trip this was. */
      round: number;
    }
  /** The host read a resource a server offered. Read-only, and free. */
  | { type: "resource_read"; serverKey: string; uri: string; bytes: number }
  /** The host used a server-supplied prompt template. */
  | { type: "prompt_used"; serverKey: string; name: string }
  /** A sub-agent finished, with its report and its own bill. */
  | {
      type: "sub_agent_done";
      childRunId: string;
      toolUseId: string;
      index: number;
      task: string;
      reason: DoneReason;
      report: string;
      usage: TokenUsage;
      iterations: number;
    }
  /**
   * ⏸ THE HANDBRAKE. At least one tool call needs a human before it can run.
   *
   * NOTHING in this iteration has been executed — or, in the delegated case,
   * nothing DESTRUCTIVE has: sibling sub-agents may well have finished their
   * read-only work, and their reports are in `partial` so that saying yes does
   * not re-run them.
   *
   * `messages` is the loop's entire state at the moment it stopped. It is
   * deliberately NOT forwarded to the browser.
   */
  | {
      type: "approval_required";
      iteration: number;
      calls: PendingCall[];
      messages: Anthropic.MessageParam[];
      totalUsage: TokenUsage;
      /**
       * Results from tool calls in the SAME batch that already completed.
       * Keyed by tool_use id. See the long note in lib/db.ts about why
       * throwing these away would be expensive and keeping them in memory
       * would be impossible.
       */
      partial?: Record<string, { text: string; isError: boolean }>;
      /** Sub-agents frozen mid-task, waiting on the human at the top. */
      children?: PausedChild[];
    }
  /** Why the loop ended. */
  | {
      type: "done";
      reason: DoneReason;
      detail?: string;
      iterations: number;
      totalUsage: TokenUsage;
      /** Final state, so the caller can persist it for the next turn. Not sent to the browser. */
      messages: Anthropic.MessageParam[];
      finalText: string;
    }
  /** Something went wrong that the loop could not recover from. */
  | { type: "error"; message: string };

export type DoneReason =
  | "end_turn"
  | "max_iterations"
  | "max_tokens"
  | "refusal"
  | "context_exceeded"
  | "budget_exceeded"
  | "other";

/**
 * One tool call frozen mid-flight, waiting on a human.
 *
 * `requiresApproval` is per-call. If the model asks for three tools and only
 * one is dangerous, all three wait — but the UI only puts buttons on the one
 * that needs them, and on resume the other two just run.
 */
export type PendingCall = {
  id: string;
  name: string;
  serverLabel: string;
  args: unknown;
  requiresApproval: boolean;
  /** Why the HOST stopped, in plain English. From lib/approval.ts. */
  reason?: string;
  /**
   * ---- project #4 ----
   * WHO asked for this, when it wasn't the agent you're talking to.
   *
   * This field is the difference between an approval dialog that says
   *
   *     "empty_jar { id: 38 }  — approve?"
   *
   * and one that says
   *
   *     "Worker 2 (jars 21-40) wants to empty jar 38, because it is 78g
   *      heavier than expected with no authorization note.  — approve?"
   *
   * The person clicking the button did not watch the sub-agent work. If the
   * reasoning doesn't travel up with the request, you have built a system that
   * asks a human to rubber-stamp decisions they cannot see. That is worse than
   * not asking, because it looks like oversight.
   */
  origin?: {
    runId: string;
    depth: number;
    /** The instruction this sub-agent was given, e.g. "inspect jars 21-40". */
    task: string;
    /** The sub-agent's own justification for this specific call. */
    rationale?: string;
  };
};

/** A sub-agent stopped mid-task because it needs a human. */
export type PausedChild = {
  /** The PARENT's tool_use id this child was spawned from. The slot its report goes into. */
  toolUseId: string;
  childRunId: string;
  task: string;
  depth: number;
  index: number;
  /** The child's own gated calls, already annotated with `origin`. */
  pending: PendingCall[];
  /** The child's entire state. Persisted; stripped before it reaches a browser. */
  messages: Anthropic.MessageParam[];
  iterations: number;
  usage: TokenUsage;
};

export type RunOptions = {
  /** The whole conversation so far. The API is stateless — you resend it every time. */
  messages: Anthropic.MessageParam[];
  toolbox: Toolbox;
  /** Stream the model's text token-by-token? */
  stream?: boolean;
  /** How hard the model should think. */
  effort?: Effort;
  apiKey?: string;
  /**
   * Should the approval gate run at all?
   *
   * True everywhere in the app. Turning it off is a way to SEE the gate, not a
   * way to skip it.
   */
  gate?: boolean;
  /**
   * Iterations already spent before this call, on a resumed run.
   *
   * ⚠️ Without this, MAX_ITERATIONS resets to zero on every resume — and a
   * seatbelt that unbuckles itself each time you stop the car is not a
   * seatbelt.
   */
  iterationOffset?: number;
  // ---- project #4 ----
  /**
   * Give this agent the `spawn_agent` tool?
   *
   * THE variable under test. `false` reproduces project #3's agent exactly, so
   * the comparison in scripts/08-compare.ts is one changed flag rather than two
   * different codebases.
   *
   * Also the depth cap: a sub-agent is started with this off, which is why
   * infinite recursion is structurally impossible here rather than policed by a
   * counter somebody could get wrong.
   */
  delegate?: boolean;
  /** Host-implemented tools. Normally left alone — `delegate` fills this in. */
  localTools?: LocalTool[];
  /** The shared spending ceiling for the whole tree. Created at the top, passed down. */
  budget?: TreeBudget;
  /** This agent's run id, if it has one. Sub-agents always do. */
  runId?: string;
  /** 0 for the top-level agent. */
  depth?: number;
};

// ---------------------------------------------------------------------------
// THE LOOP.
// ---------------------------------------------------------------------------

export async function* runAgentLoop(
  options: RunOptions,
): AsyncGenerator<LoopEvent, void, void> {
  const {
    toolbox,
    stream = false,
    effort = "medium",
    gate = true,
    iterationOffset = 0,
    delegate = false,
    runId,
    depth = 0,
  } = options;

  // The API key is read here, server-side. If this line ever executes in a
  // browser, the key is public and stolen.
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    yield {
      type: "error",
      message:
        "ANTHROPIC_API_KEY is not set. Put it in .env.local (which is gitignored) — never in a component.",
    };
    return;
  }

  const client = new Anthropic({ apiKey });

  // One budget for the whole tree. A caller that doesn't supply one gets a
  // fresh one — so a stray `runAgentLoop` call is still capped, rather than
  // being the one path with no ceiling on it.
  const budget = options.budget ?? createBudget();

  /**
   * ---- project #5 ----
   * What this host does when a SERVER asks it to run a model call.
   *
   * Built here, once per loop invocation, and handed to `toolbox.dispatch` on
   * every call. Note the two things it closes over: `budget` — the same wallet
   * this agent spends from — and `queue`-backed `emit`, so a server's spend
   * lands in the live trace next to the tool call that triggered it, rather
   * than being discovered later in a table.
   *
   * ⚠️ A sub-agent gets its OWN handler with its own per-run counter, because
   * `runAgentLoop` is called again for each one. That is deliberate but it is
   * worth knowing: `MAX_SAMPLINGS_PER_RUN` is per AGENT, not per tree. The
   * tree-wide protection is `budget`, which they genuinely do share.
   */
  const serverLabels = Object.fromEntries(
    toolbox.servers.map((server) => [server.key, server.label]),
  );

  // -------------------------------------------------------------------
  // The toolbox the model actually sees: MCP tools, plus whatever the host
  // implements itself.
  //
  // Built once, outside the loop. The tool list is identical on every
  // iteration, and keeping it byte-stable is also what lets prompt caching
  // work — see the cache_control note in STEP 1.
  // -------------------------------------------------------------------
  const localTools: LocalTool[] = options.localTools ?? [];
  const localByName = new Map(localTools.map((tool) => [tool.name, tool]));

  const claudeTools: Anthropic.Tool[] = [
    ...toClaudeTools(toolbox.tools),
    ...localTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    })),
  ];

  yield { type: "servers", servers: toolbox.servers, toolCount: claudeTools.length };

  // `messages` is the entire state of the agent. There is no hidden memory,
  // no session on Anthropic's side. Everything the model knows about this
  // task is in this array, and we resend all of it every single iteration.
  const messages: Anthropic.MessageParam[] = [...options.messages];

  const totalUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  let iteration = iterationOffset;

  /** Accumulated user-facing text, so the caller can persist the final answer. */
  let finalText = "";

  while (iteration < MAX_ITERATIONS) {
    // ---------------------------------------------------------------
    // STEP 0 — is there any money left?
    //
    // Checked BEFORE the request, not after, because the point of a ceiling is
    // to not spend the token that crosses it. On a single-agent run this is
    // nearly free and nearly never fires. On a tree it is the only check that
    // sees the whole bill.
    // ---------------------------------------------------------------
    if (budget.exceeded) {
      yield {
        type: "done",
        reason: "budget_exceeded",
        detail:
          `The whole agent tree has spent ${budget.total().toLocaleString()} tokens, ` +
          `which is at or over the ${budget.maxTokens.toLocaleString()} ceiling. ` +
          `Stopped deliberately — see MAX_TREE_TOKENS in lib/agent-loop.ts.`,
        iterations: iteration,
        totalUsage,
        messages,
        finalText,
      };
      return;
    }

    iteration += 1;
    // Reset per iteration: the answer we persist is the LAST thing the model
    // said, not a concatenation of every "let me just check..." along the way.
    finalText = "";
    yield { type: "iteration_start", iteration };

    // -------------------------------------------------------------------
    // STEP 1 — ask the model.
    // -------------------------------------------------------------------
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model: MODEL,
      max_tokens: MAX_TOKENS,
      /**
       * PROMPT CACHING — the single biggest cost lever in an agent loop, and
       * it matters more here than it did in project #3.
       *
       * Caching is a PREFIX match, and the API renders the request as:
       *
       *     tools  ->  system  ->  messages
       *
       * So a breakpoint on the last system block covers the tools AND the
       * system prompt — everything before the conversation itself.
       *
       * ⚠️ WHY THE ORCHESTRATOR TEXT IS A SECOND BLOCK, NOT A LONGER STRING.
       *
       * Every agent in the tree shares the first block byte for byte. Workers
       * (no delegation) stop there; the orchestrator has a second block after
       * it. That means the expensive shared prefix is cached ONCE and read by
       * every agent in the tree, instead of each mode having its own private
       * near-identical copy. Concatenating the two strings would still be
       * correct and would quietly cost more on every single run.
       *
       * ⚠️ The prefix must be byte-identical to hit. Interpolate a timestamp,
       * a run id, or a task string into either of these and every hit silently
       * becomes a miss — no error, just a bigger bill. Watch `cacheReadTokens`
       * in the trace to confirm.
       */
      system: delegate
        ? [
            { type: "text", text: SYSTEM_PROMPT },
            {
              type: "text",
              text: ORCHESTRATOR_PROMPT,
              cache_control: { type: "ephemeral" },
            },
          ]
        : [
            {
              type: "text",
              text: SYSTEM_PROMPT,
              cache_control: { type: "ephemeral" },
            },
          ],
      tools: claudeTools,
      messages,
      // Adaptive thinking: the model decides how much to think per request.
      // `display: "summarized"` is an explicit opt-in — the default is
      // "omitted", which streams thinking blocks whose text is empty.
      thinking: { type: "adaptive", display: "summarized" },
      // The cost/quality dial. Not a token budget — a spend hint.
      output_config: { effort },
    };

    let response: Anthropic.Message;

    try {
      if (stream) {
        // ---- streaming path -------------------------------------------
        // Text arrives token by token so the UI can render as it goes. The SDK
        // accumulates the full message for us; `finalMessage()` gives the same
        // object the non-streaming call would have returned, so the loop logic
        // below doesn't change at all.
        const streamHandle = client.messages.stream(request);

        for await (const event of streamHandle) {
          if (event.type === "content_block_delta") {
            if (event.delta.type === "text_delta") {
              finalText += event.delta.text;
              yield { type: "text", text: event.delta.text };
            } else if (event.delta.type === "thinking_delta") {
              yield { type: "thinking", text: event.delta.thinking };
            }
          }
        }

        response = await streamHandle.finalMessage();
      } else {
        // ---- non-streaming path ---------------------------------------
        response = await client.messages.create(request);

        for (const block of response.content) {
          if (block.type === "text") {
            finalText += block.text;
            yield { type: "text", text: block.text };
          }
          if (block.type === "thinking") yield { type: "thinking", text: block.thinking };
        }
      }
    } catch (error) {
      yield { type: "error", message: `Claude API error: ${(error as Error).message}` };
      return;
    }

    // -------------------------------------------------------------------
    // STEP 2 — the meter.
    // -------------------------------------------------------------------
    // NOTE: `input_tokens` is the UNCACHED remainder only. The true prompt size
    // is input + cache_creation + cache_read. Once caching is on,
    // `input_tokens` dropping is the point, not a measurement error.
    const iterationUsage: TokenUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    };
    totalUsage.inputTokens += iterationUsage.inputTokens;
    totalUsage.outputTokens += iterationUsage.outputTokens;
    totalUsage.cacheWriteTokens += iterationUsage.cacheWriteTokens;
    totalUsage.cacheReadTokens += iterationUsage.cacheReadTokens;
    // ...and the same tokens go on the tree's tab. This one line is what makes
    // the ceiling in STEP 0 mean anything.
    budget.add(iterationUsage);

    yield { type: "usage", iteration, iterationUsage, totalUsage };

    // -------------------------------------------------------------------
    // STEP 3 — RULE 1: append the WHOLE reply.
    // -------------------------------------------------------------------
    messages.push({ role: "assistant", content: response.content });

    // -------------------------------------------------------------------
    // STEP 4 — why did the model stop?
    // -------------------------------------------------------------------
    if (response.stop_reason !== "tool_use") {
      switch (response.stop_reason) {
        case "end_turn":
          yield {
            type: "done",
            reason: "end_turn",
            iterations: iteration,
            totalUsage,
            messages,
            finalText,
          };
          return;

        case "max_tokens":
          yield {
            type: "done",
            reason: "max_tokens",
            detail: `Ran out of output tokens (limit ${MAX_TOKENS}). The answer above is incomplete.`,
            iterations: iteration,
            totalUsage,
            messages,
            finalText,
          };
          return;

        /**
         * ⚠️ THE ONE THIS PROJECT IS ABOUT.
         *
         * Project #3 let this fall through to "other", and was right to — its
         * agent handled one cookie jar and was never going to see it.
         *
         * `model_context_window_exceeded` is the API saying, in as many words,
         * "the conversation you are sending me no longer fits." It is the exact
         * failure the head-chef analogy describes: not a crash, not a bad
         * answer, just an agent that ran out of room to think. Naming it
         * explicitly means that when the single-agent baseline hits its
         * ceiling, the report card says so in one word instead of shrugging.
         */
        case "model_context_window_exceeded":
          yield {
            type: "done",
            reason: "context_exceeded",
            detail:
              "The conversation grew past the model's context window. This is the ceiling " +
              "project #4 exists to move: one agent holding every detail of a large job in " +
              "one conversation eventually cannot hold any more.",
            iterations: iteration,
            totalUsage,
            messages,
            finalText,
          };
          return;

        case "refusal":
          yield {
            type: "done",
            reason: "refusal",
            detail: "The model declined this request.",
            iterations: iteration,
            totalUsage,
            messages,
            finalText,
          };
          return;

        case "pause_turn":
          // Server-side tooling paused mid-turn. Resending the conversation
          // resumes it. We've already appended the assistant turn, so continue.
          continue;

        default:
          yield {
            type: "done",
            reason: "other",
            detail: `Stopped with stop_reason "${response.stop_reason}".`,
            iterations: iteration,
            totalUsage,
            messages,
            finalText,
          };
          return;
      }
    }

    // -------------------------------------------------------------------
    // STEP 5 — the model wants tools. Run them.
    // -------------------------------------------------------------------
    const toolUses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );

    // Announce every call BEFORE running any, so the trace shows what was
    // requested even if a tool then hangs or fails.
    for (const toolUse of toolUses) {
      const entry = toolbox.tools.find((t) => t.namespacedName === toolUse.name);
      yield {
        type: "tool_call",
        id: toolUse.id,
        name: toolUse.name,
        serverLabel: localByName.has(toolUse.name)
          ? "this host"
          : (entry?.serverLabel ?? "unknown server"),
        args: toolUse.input,
        iteration,
      };
    }

    // -------------------------------------------------------------------
    // ⏸ STEP 5a — THE GATE. Project #3, unchanged.
    //
    // Two decisions worth defending, both still true here:
    //
    // 1. We classify with `classifyCall`, which reads a list WE own. The
    //    server's own `destructiveHint` annotation is never consulted.
    //
    // 2. If ANY call in this batch needs a human, we execute NOTHING — not even
    //    the obviously-safe ones sitting next to it. All-or-nothing is worth
    //    the lost milliseconds, because "Deny" leaving you in a world where
    //    half the batch already happened is much harder to reason about.
    //
    // Note that `spawn_agent` is never gated. Hiring a worker is not itself a
    // dangerous act — what the worker then tries to DO is gated, inside its own
    // loop, by this same code. That is the recursion paying off: the safety
    // property holds at every level because it is the same fifteen lines.
    // -------------------------------------------------------------------
    if (gate) {
      const pending: PendingCall[] = toolUses.map((toolUse) => {
        const entry = toolbox.tools.find((t) => t.namespacedName === toolUse.name);
        const verdict = classifyCall(toolUse.name, toolUse.input);
        return {
          id: toolUse.id,
          name: toolUse.name,
          serverLabel: localByName.has(toolUse.name)
            ? "this host"
            : (entry?.serverLabel ?? "unknown server"),
          args: toolUse.input,
          requiresApproval: verdict.decision === "ask",
          reason: verdict.reason,
        };
      });

      if (pending.some((call) => call.requiresApproval)) {
        yield {
          type: "approval_required",
          iteration,
          calls: pending,
          messages,
          totalUsage,
        };
        return;
      }
    }

    // -------------------------------------------------------------------
    // STEP 5b — RUN THEM, and forward whatever a sub-agent says while it works.
    //
    // Project #3 ran the batch with a plain `Promise.all` and yielded the
    // results afterwards. That is fine when every tool is a single HTTP request
    // that returns a string. It is not fine when a "tool" is an entire agent
    // that will spend forty seconds producing a trace of its own, because the
    // UI would show nothing at all and then everything at once.
    //
    // An async generator cannot yield from inside a callback, and it cannot
    // yield while it is parked on `await Promise.all(...)`. The way out is a
    // queue: the tools push events into it as they go, this loop drains it, and
    // draining ends when the promise settles. Twenty lines, and it is the
    // difference between three live lanes and a frozen screen.
    // -------------------------------------------------------------------
    const queue = createEventQueue<LoopEvent>();

    /**
     * ---- project #5 ----
     * The spend gate, wired to this iteration's event queue.
     *
     * Built HERE rather than outside the loop for one reason: `emit`. A
     * server's sampling request happens *inside* a tool call, and the queue is
     * the only thing that can get an event out of a callback and into this
     * generator's `yield` — the same twenty lines project #4 needed for
     * sub-agents, earning their keep a second time for a completely different
     * feature. See `createEventQueue`.
     */
    const onSampling = createSamplingHandler({
      budget,
      emit: (event) => queue.push(event),
      runId,
      apiKey,
      serverLabels,
    });

    const running = Promise.all(
      toolUses.map(async (toolUse, index) => {
        const startedAt = Date.now();
        const local = localByName.get(toolUse.name);

        if (local) {
          const outcome = await local.run(toolUse.input, {
            emit: (event) => queue.push(event),
            toolUseId: toolUse.id,
            runId,
            depth,
            budget,
            toolbox,
            effort,
            apiKey,
          });
          return { toolUse, outcome, ms: Date.now() - startedAt, index };
        }

        const result = await toolbox.dispatch(toolUse.name, toolUse.input, { onSampling });
        return {
          toolUse,
          outcome: { kind: "result" as const, text: result.text, isError: result.isError },
          ms: Date.now() - startedAt,
          index,
        };
      }),
    );

    // Close the queue once every tool has settled, so the drain below ends.
    // `void` because we deliberately don't await here — `running` is awaited
    // after the drain, and awaiting it twice would swallow the ordering.
    void running.then(
      () => queue.close(),
      () => queue.close(),
    );

    for await (const event of queue) {
      yield event;
    }

    const outcomes = await running;

    // -------------------------------------------------------------------
    // ⏸ STEP 5c — DID ANYONE'S SUB-AGENT STOP?
    //
    // This is phase 3, and it is the block that took the longest to get right.
    //
    // Picture the state we are in. The orchestrator asked for three sub-agents.
    // Workers 1 and 3 finished and wrote reports. Worker 2 got as far as
    // wanting to empty jar 38 and stopped, because emptying a jar needs a
    // human. So:
    //
    //   - we cannot continue: one of the three tool results does not exist yet
    //   - we cannot discard: two agents' worth of finished work would be
    //     re-run the moment the human clicks Approve
    //   - we cannot wait in memory: this is a serverless function with a sixty
    //     second ceiling and a human who might take five minutes
    //
    // So we freeze the whole tree the same way project #3 froze one agent —
    // by writing it down. The finished siblings become `partial`, the stopped
    // worker becomes a `PausedChild`, and the pause travels up to the ONE human
    // at the top with the worker's reasoning attached.
    //
    // The resume path in lib/crew.ts puts it back together.
    // -------------------------------------------------------------------
    const pausedChildren = outcomes
      .filter(
        (o): o is typeof o & { outcome: Extract<LocalToolOutcome, { kind: "paused" }> } =>
          o.outcome.kind === "paused",
      )
      .map((o) => o.outcome.child);

    if (pausedChildren.length > 0) {
      const partial: Record<string, { text: string; isError: boolean }> = {};
      for (const o of outcomes) {
        if (o.outcome.kind === "result") {
          partial[o.toolUse.id] = { text: o.outcome.text, isError: o.outcome.isError };
        }
      }

      yield {
        type: "approval_required",
        iteration,
        // Flattened, because there is ONE queue for the human no matter how
        // many workers are waiting. Each call carries `origin`, so the UI can
        // still say which worker asked and why.
        calls: pausedChildren.flatMap((child) => child.pending),
        messages,
        totalUsage,
        partial,
        children: pausedChildren,
      };
      return;
    }

    // -------------------------------------------------------------------
    // Nobody paused. Announce the results and carry on.
    // -------------------------------------------------------------------
    for (const { toolUse, outcome, ms } of outcomes) {
      if (outcome.kind !== "result") continue;
      yield {
        type: "tool_result",
        id: toolUse.id,
        name: toolUse.name,
        text: outcome.text,
        isError: outcome.isError,
        ms,
      };
    }

    // -------------------------------------------------------------------
    // STEP 6 — RULE 2: paste all the results back as ONE user message.
    //
    // `tool_use_id` is the thread connecting a result to the request that asked
    // for it. Every tool_use block from the assistant turn must get exactly one
    // matching tool_result here, or the API rejects the request.
    //
    // And this unremarkable `messages.push` is where the magic happens: a
    // sub-agent's entire forty-second investigation of twenty cookie jars
    // arrives in the orchestrator's conversation as one paragraph of text, and
    // the orchestrator reads it exactly like any other tool result. It has no
    // idea an agent produced it. That is the whole trick — a sub-agent is a
    // tool that happens to think.
    // -------------------------------------------------------------------
    messages.push({
      role: "user",
      content: outcomes.map(({ toolUse, outcome }) => ({
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: outcome.kind === "result" ? outcome.text : "(paused)",
        is_error: outcome.kind === "result" ? outcome.isError : false,
      })),
    });

    // ...and around we go.
  }

  // -------------------------------------------------------------------
  // The seatbelt engaged. We only get here by running out of iterations, which
  // means the model kept asking for tools ten times in a row. Stopping loudly
  // beats spending money quietly.
  // -------------------------------------------------------------------
  yield {
    type: "done",
    reason: "max_iterations",
    detail: `Hit the ${MAX_ITERATIONS}-iteration cap without the model finishing. Stopped deliberately.`,
    iterations: iteration,
    totalUsage,
    messages,
    finalText,
  };
}

// ---------------------------------------------------------------------------
//  THE EVENT QUEUE.
// ---------------------------------------------------------------------------

/**
 * An async iterable you can push into from anywhere.
 *
 * WHY THIS EXISTS, in one sentence: an async generator cannot `yield` from
 * inside a callback, and a sub-agent produces its events from inside a callback
 * — so something has to sit between them.
 *
 * The mechanism is a buffer plus a doorbell. Pushing adds to the buffer and
 * rings the doorbell; the consumer drains the buffer, then waits for the
 * doorbell to ring again. `close()` rings it one last time with nothing behind
 * it, which is how the `for await` ends.
 *
 * This is one of those pieces of code that is much easier to write than to
 * recognise you need. If your parallel work goes silent and then reports
 * everything at once, this is the shape of the fix.
 */
function createEventQueue<T>() {
  const buffer: T[] = [];
  let closed = false;
  /** Resolved by the next push or close. Replaced each time it fires. */
  let ring: (() => void) | null = null;

  function wake() {
    const fn = ring;
    ring = null;
    fn?.();
  }

  return {
    push(item: T) {
      if (closed) return;
      buffer.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<T, void, void> {
      for (;;) {
        while (buffer.length > 0) {
          yield buffer.shift() as T;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          ring = resolve;
        });
      }
    },
  };
}

/**
 * ---------------------------------------------------------------------------
 *  THE OTHER HALF OF THE HANDBRAKE: turning human decisions into tool results.
 * ---------------------------------------------------------------------------
 *
 *  Notice what it produces: an ordinary `user` message full of ordinary
 *  `tool_result` blocks. Nothing about it says "this run was paused." The model
 *  resumes a conversation, not a suspended process.
 *
 *  ⚠️ THE DENY BRANCH IS THE SUBTLE ONE.
 *
 *  A denied tool must still produce a `tool_result` with the matching
 *  `tool_use_id`. Every `tool_use` block in the assistant turn needs exactly
 *  one result or the API rejects the whole request. So "deny" cannot mean "send
 *  nothing" — it means "send a result that says no."
 *
 *  And the wording matters more than it looks. Say only "denied" and the model
 *  very reasonably tries the same call again, which gets denied again, which is
 *  how you burn ten iterations discovering that you wrote a bad sentence. The
 *  text below explicitly tells it not to retry and asks it to explain what it
 *  would have done instead.
 */
export async function resolvePendingCalls(
  toolbox: Toolbox,
  pending: PendingCall[],
  decisions: Record<string, "approved" | "denied">,
): Promise<{
  results: {
    id: string;
    name: string;
    text: string;
    isError: boolean;
    ms: number;
    denied: boolean;
  }[];
}> {
  const results = await Promise.all(
    pending.map(async (call) => {
      // A call that never needed approval just runs. A call that needed it runs
      // only on an explicit "approved" — anything else (denied, or a decision
      // that never arrived) is treated as a no. Fail closed.
      const decision = decisions[call.id];
      const approved = !call.requiresApproval || decision === "approved";

      if (!approved) {
        return {
          id: call.id,
          name: call.name,
          text:
            `The human operator reviewed this exact call and DENIED it. ` +
            `The tool was not run and nothing changed. ` +
            `Do not attempt this call again. ` +
            `Tell the user plainly that the action was declined, and explain what you would have done or what you can do instead.`,
          // `is_error: true` so the model treats it as a failed path to route
          // around, not as a result to report as if it had succeeded.
          isError: true,
          ms: 0,
          denied: true,
        };
      }

      const startedAt = Date.now();
      const result = await toolbox.dispatch(call.name, call.args);
      return {
        id: call.id,
        name: call.name,
        text: result.text,
        isError: result.isError,
        ms: Date.now() - startedAt,
        denied: false,
      };
    }),
  );

  return { results };
}

/**
 * Build the single `user` message that carries every tool result back.
 *
 * RULE 2 from project #2, unchanged: one message, N blocks. Splitting them
 * across N messages technically works and quietly teaches the model to stop
 * requesting tools in parallel.
 */
export function toolResultMessage(
  results: { id: string; text: string; isError: boolean }[],
): Anthropic.MessageParam {
  return {
    role: "user",
    content: results.map((r) => ({
      type: "tool_result" as const,
      tool_use_id: r.id,
      content: r.text,
      is_error: r.isError,
    })),
  };
}
