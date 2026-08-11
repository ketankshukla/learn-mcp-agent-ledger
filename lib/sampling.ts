/**
 * ============================================================================
 *  lib/sampling.ts  —  THE HOST SIDE: when a server asks you to think
 * ============================================================================
 *
 *  `lib/mcp-client.ts` knows how to RECEIVE a sampling request. This file
 *  decides what to do about one, and it is where every thread of the project
 *  ties together:
 *
 *      the spend gate   decides whether to spend anything at all
 *      the TreeBudget   is where the money comes from        (project #4)
 *      the ledger       is where the draw is written down     (project #5)
 *      the trace        is how you watch it happen live       (project #3)
 *
 *  Read it as four steps, in order. They are numbered in the code.
 *
 * ---------------------------------------------------------------------------
 *  THE ONE DESIGN DECISION WORTH DEFENDING: WHOSE WALLET IS THIS?
 * ---------------------------------------------------------------------------
 *
 *  A server's model call could plausibly be billed three ways:
 *
 *    1. its own budget, per server        — tidy, and wrong: the money is not
 *                                           the server's, so a per-server pot
 *                                           implies an ownership that does not
 *                                           exist. It also means a server can
 *                                           be "in budget" while your run is
 *                                           already broke.
 *
 *    2. untracked, outside the tree       — how it works if you don't think
 *                                           about it. Your `MAX_TREE_TOKENS`
 *                                           ceiling then guards everything
 *                                           except the one spender you don't
 *                                           control.
 *
 *    3. THE SAME TreeBudget the agents draw from, tagged with who asked  ← this
 *
 *  Option 3 is the one that makes the seatbelt mean what it says. Project #4
 *  built one wallet shared by reference across an agent tree so that "the whole
 *  run stops at 600,000 tokens" was TRUE rather than approximately true. A
 *  server's draw goes on that same tab, or the sentence quietly becomes "600k
 *  plus whatever the servers felt like."
 *
 *      One wallet, many spenders, every draw labelled.
 *
 *  The label is the new work, and it is what `ledger_entries.server_key` is.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { LoopEvent, TokenUsage, TreeBudget } from "./agent-loop";
import type { SamplingHandler, SamplingOutcome, SamplingParams } from "./mcp-client";
import { classifySpend, passThroughRequestState } from "./spend-gate";
import { ceilingFor, consumeGrant, openGrantFor, recordDraw } from "./ledger";
import { costInCents, formatCents } from "./pricing";

/** Flatten a sampling request's messages into plain text for the model call. */
function toAnthropicMessages(params: SamplingParams): Anthropic.MessageParam[] {
  return params.messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content?.text === "string"
        ? message.content.text
        : JSON.stringify(message.content ?? ""),
  }));
}

/** How many characters the server wants to send. The gate's estimate input. */
function promptSize(params: SamplingParams): number {
  const body = params.messages
    .map((m) => (typeof m.content?.text === "string" ? m.content.text : JSON.stringify(m.content)))
    .join("");
  return body.length + (params.systemPrompt?.length ?? 0);
}

/** The model name the server hinted at, if any. A preference — see resolveModel. */
function hintedModel(params: SamplingParams): string | undefined {
  const hint = params.modelPreferences?.hints?.find((h) => typeof h.name === "string");
  return hint?.name;
}

export type SamplingHandlerOptions = {
  /** The shared wallet. Draws go on the same tab the agents draw from. */
  budget: TreeBudget;
  /** Push an event into the live trace, so a server's spend is watchable. */
  emit: (event: LoopEvent) => void;
  /** Which run this belongs to, for the ledger. */
  runId?: string;
  apiKey?: string;
  /** Labels for nicer cards. Keyed by server key. */
  serverLabels?: Record<string, string>;
  /**
   * Skip the database entirely.
   *
   * The eval suite and the terminal checkpoints run against a real Neon
   * instance normally, but the GATE ITSELF must be testable without one — a
   * safety control you can only exercise with a database attached is a safety
   * control that stops being exercised.
   */
  noPersist?: boolean;
  /** Fixed ceiling, bypassing the lookup. Used by the checkpoint script's demo. */
  ceilingOverride?: number;
};

/**
 * Build the handler for ONE run.
 *
 * Per-run rather than a module-level singleton, for exactly the reason
 * `createCrewTools` is per-run in project #4: the counter below is per-run
 * state, and a module-level one would mean the twelfth sampling request of the
 * day failing for the first user of the evening.
 */
export function createSamplingHandler(options: SamplingHandlerOptions): SamplingHandler {
  /** How many requests this run has serviced. Feeds MAX_SAMPLINGS_PER_RUN. */
  let sampled = 0;

  return async function onSampling(request): Promise<SamplingOutcome> {
    const { serverKey, toolName, params, round } = request;
    const serverLabel = options.serverLabels?.[serverKey] ?? serverKey;

    // =================================================================
    // STEP 1 — WHAT WOULD THIS COST, AND ARE WE WILLING?
    //
    // Before anything is spent. That ordering is the entire feature: the
    // gate that decides after the call is a receipt, not a gate.
    // =================================================================
    const ceilingCents = options.ceilingOverride ?? (options.noPersist ? undefined : await ceilingFor(serverKey));

    // An unspent human allowance, if a previous refusal produced one. This is
    // the asynchronous approval landing — see lib/spend-gate.ts.
    const grant = options.noPersist ? null : await openGrantFor(serverKey);

    const verdict = classifySpend(
      {
        serverKey,
        serverLabel,
        toolName,
        requestedModel: hintedModel(params),
        promptChars: promptSize(params),
        requestedMaxTokens: params.maxTokens,
      },
      {
        ceilingCents,
        alreadySampled: sampled,
        grant: grant ?? undefined,
      },
    );

    // =================================================================
    // STEP 2 — THE REFUSAL PATH. Cheap, loud, and written down.
    // =================================================================
    if (verdict.decision === "refuse") {
      options.emit({
        type: "sampling_request",
        serverKey,
        serverLabel,
        toolName,
        estimatedCents: verdict.estimatedCents,
        actualCents: 0,
        decision: "refused",
        reason: verdict.reason,
        model: verdict.model,
        usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
        round,
      });

      if (!options.noPersist) {
        await recordDraw({
          runId: options.runId,
          serverKey,
          serverLabel,
          toolName,
          model: verdict.model,
          estimatedCents: verdict.estimatedCents,
          actualCents: 0,
          decision: "refused",
          reason: verdict.reason,
          round,
        });
      }

      // Note what did NOT happen: no Anthropic client was constructed, no
      // request left this process. **A refusal costs nothing**, which is the
      // strongest argument for gating on the estimate rather than the result.
      return { kind: "refused", reason: verdict.reason };
    }

    // A grant is spent atomically — two sub-agents racing cannot both use it.
    // If somebody else got there first we simply proceed without it, which is
    // safe because the verdict was already `allow`.
    if (verdict.grantId && !options.noPersist) {
      await consumeGrant(verdict.grantId, options.runId);
    }

    // =================================================================
    // STEP 3 — SPEND IT. On the host's key, on the host's chosen model,
    //          with the host's clamp on the output.
    // =================================================================
    const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return {
        kind: "refused",
        reason: "This host has no ANTHROPIC_API_KEY configured, so it cannot run model calls.",
      };
    }

    sampled += 1;

    let text = "";
    let usage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
    };

    try {
      const client = new Anthropic({ apiKey });
      const response = await client.messages.create({
        // ⚠️ `verdict.model`, NOT the model the server asked for. The request
        // carried a preference; the host resolved it against an allowlist.
        model: verdict.model,
        // ⚠️ `verdict.maxTokens`, already clamped. A server asking for 100,000
        // output tokens gets our ceiling and no explanation.
        max_tokens: verdict.maxTokens,
        /**
         * ⚠️ THINKING OFF, DELIBERATELY — AND THIS ONE COST REAL MONEY TO LEARN.
         *
         * The first version of this call omitted `thinking` entirely. On
         * Sonnet 5 that does not mean "no thinking" — adaptive thinking is ON
         * by default, and `max_tokens` is a hard cap on THINKING PLUS ANSWER
         * TOGETHER. So a 1,000-token clamp on a large prompt was spent
         * entirely on reasoning, and the digest came back **empty**: 26,240
         * tokens, six cents, and a blank report that still looked like a
         * successful tool result.
         *
         * The general shape is worth more than the fix, because it is created
         * by this project's own design:
         *
         *     The host clamps output to control COST. The model spends that
         *     same allowance on THINKING first. So a cost control silently
         *     became a thinking budget — and the server that asked has no idea
         *     either number exists.
         *
         * Anything that clamps `max_tokens` on somebody else's behalf has this
         * bug available to it. Turning thinking off makes the clamp mean what
         * the gate thinks it means: room for an answer.
         */
        thinking: { type: "disabled" },
        system: params.systemPrompt,
        messages: toAnthropicMessages(params),
      });

      usage = {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      };

      text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("");

      /**
       * ⚠️ AN EMPTY ANSWER IS A FAILURE, NOT AN ANSWER.
       *
       * Without this check, the truncation above produced a tool result that
       * looked entirely successful — the server dutifully wrapped a blank
       * string in a nice header and handed it to the agent, which would have
       * summarised the summary and reported it to a human.
       *
       * This is project #4's gotcha 4 in a new place: **a failure that doesn't
       * say what failed will be mistaken for data.** Charge for it, log it,
       * and say so — but do not return it as if it were a digest.
       */
      if (text.trim().length === 0) {
        const why =
          response.stop_reason === "max_tokens"
            ? `it hit the ${verdict.maxTokens}-token output clamp before writing anything`
            : `it stopped with reason "${response.stop_reason}"`;
        throw new Error(
          `the model returned no text — ${why}. The tokens were still spent.`,
        );
      }
    } catch (error) {
      const message = `The host's model call failed: ${(error as Error).message}`;

      /**
       * ⚠️ A FAILED CALL CAN STILL HAVE COST MONEY.
       *
       * `usage` is populated before the empty-text check throws, so a
       * truncated response has real tokens attached to it. Recording zero here
       * would make the ledger under-report the bill — and a ledger that
       * under-reports is worse than no ledger, because you would trust it.
       *
       * So: charge the tab, log the real number, and label it a failure. The
       * `decision` column says `refused`; `actual_cents` tells the truth.
       */
      const spentAnyway = costInCents(verdict.model, usage, "effective");
      if (spentAnyway > 0) options.budget.add(usage);

      options.emit({
        type: "sampling_request",
        serverKey,
        serverLabel,
        toolName,
        estimatedCents: verdict.estimatedCents,
        actualCents: spentAnyway,
        decision: "refused",
        reason: message,
        model: verdict.model,
        usage,
        round,
      });

      if (!options.noPersist) {
        await recordDraw({
          runId: options.runId,
          serverKey,
          serverLabel,
          toolName,
          model: verdict.model,
          estimatedCents: verdict.estimatedCents,
          actualCents: spentAnyway,
          decision: "refused",
          reason: message,
          usage,
          round,
        });
      }

      return { kind: "refused", reason: message };
    }

    // =================================================================
    // STEP 4 — PUT IT ON THE TAB, AND WRITE DOWN WHO ASKED.
    // =================================================================

    // The same wallet every agent in this tree draws from. THIS ONE LINE is
    // what keeps MAX_TREE_TOKENS honest once a server can spend.
    options.budget.add(usage);

    const actualCents = costInCents(verdict.model, usage, "effective");

    options.emit({
      type: "sampling_request",
      serverKey,
      serverLabel,
      toolName,
      estimatedCents: verdict.estimatedCents,
      actualCents,
      decision: "allowed",
      reason: verdict.reason,
      model: verdict.model,
      usage,
      round,
    });

    if (!options.noPersist) {
      await recordDraw({
        runId: options.runId,
        serverKey,
        serverLabel,
        toolName,
        model: verdict.model,
        estimatedCents: verdict.estimatedCents,
        actualCents,
        decision: "allowed",
        reason: verdict.reason,
        usage,
        round,
      });
    }

    return {
      kind: "answered",
      result: {
        role: "assistant",
        content: { type: "text", text },
        model: verdict.model,
        stopReason: "endTurn",
      },
    };
  };
}

/** One-line summary of a draw, for terminal checkpoints. */
export function describeDraw(event: Extract<LoopEvent, { type: "sampling_request" }>): string {
  const icon = event.decision === "allowed" ? "💸" : "🛑";
  const price =
    event.decision === "allowed"
      ? `${formatCents(event.actualCents)} actual (est ${formatCents(event.estimatedCents)})`
      : `${formatCents(event.estimatedCents)} estimated — REFUSED, $0.00 spent`;
  return `  ${icon} ${event.serverLabel} → ${event.toolName}  [${event.model}]  ${price}`;
}

/** Re-exported so callers don't need to import the gate directly. */
export { passThroughRequestState };
