/**
 * ============================================================================
 *  lib/spend-gate.ts  —  PHASE 3: what counts as expensive, and who decides
 * ============================================================================
 *
 *  This file is `lib/approval.ts`'s sibling. Project #3 built a gate for
 *  DESTRUCTION; this is the same idea pointed at MONEY. Read it next to that
 *  file — the shape is deliberately the same, and the two places it differs
 *  are the whole lesson.
 *
 * ---------------------------------------------------------------------------
 *  THE ONE RULE, INHERITED UNCHANGED
 * ---------------------------------------------------------------------------
 *
 *      A hint from the other side of a network boundary
 *      is not a permission model.
 *
 *  Project #3 refused to read a server's `destructiveHint`. This file refuses
 *  to trust three things a sampling request tells it:
 *
 *    - the MODEL it asks for      — a server that names claude-opus-5 does not
 *                                   get claude-opus-5. See `resolveModel`.
 *    - the maxTokens it declares  — clamped host-side. A server that asks for
 *                                   100,000 output tokens gets our ceiling.
 *    - `requestState`             — see the long note at the bottom. This one
 *                                   is new, and it is the sharpest version of
 *                                   the lesson in the whole series.
 *
 * ---------------------------------------------------------------------------
 *  DIFFERENCE 1 — GATE ON AMOUNT, NOT ON OCCURRENCE
 * ---------------------------------------------------------------------------
 *
 *  Project #3 gated on WHAT the call was: `smash_jar` always asks, `jar_history`
 *  never does. That works because destruction is a property of the verb.
 *
 *  Cost is not a property of the verb. The same `summarise_week` call is
 *  a twentieth of a cent on a small pantry and forty cents on a large one, and
 *  a gate that stops it every time is project #3's click-fatigue trap wearing
 *  a new hat — you would approve nine trivial summaries a day and then approve
 *  the expensive one by reflex, because approving is what the button is for.
 *
 *  So the rule is a NUMBER: cheap calls flow, expensive ones stop.
 *
 * ---------------------------------------------------------------------------
 *  DIFFERENCE 2 — THIS GATE CANNOT PAUSE, AND THAT CHANGES ITS SHAPE
 * ---------------------------------------------------------------------------
 *
 *  This is the part that took the longest to get right, and it is worth
 *  understanding before reading a line of the code.
 *
 *  Project #3's gate pauses. The loop stops, the HTTP request ends, the whole
 *  agent is written to Postgres, you close your laptop, and five minutes later
 *  a brand-new request thaws it out. That works because the thing being frozen
 *  is OURS. Our agent does not mind waiting.
 *
 *  A sampling request is not ours. Somebody else's server is sitting inside a
 *  `tools/call` waiting for an answer, and it will time out in under a minute.
 *  Freezing it does not pause it — it DEADLOCKS it.
 *
 *  So this gate is shaped differently on purpose:
 *
 *      below the ceiling   →  runs immediately, logged to the ledger
 *      above the ceiling   →  REFUSED, synchronously, with the price attached
 *      the human           →  sees a card afterwards, and can grant a one-shot
 *                             allowance that the agent's NEXT attempt spends
 *
 *  The refusal is synchronous. The approval is asynchronous, and lands on the
 *  retry. That is a real limitation of the boundary rather than a shortcut,
 *  and pretending otherwise would have produced a demo that hangs.
 *
 *  It also has one genuinely nice property, which fell out rather than being
 *  designed: BECAUSE THE HOST REFUSES BEFORE CALLING THE MODEL, A REFUSAL
 *  COSTS NOTHING. Project #3's gate saved you from a destroyed cookie jar.
 *  This one saves you from the bill itself.
 */

import { DEFAULT_SAMPLING_MODEL, PRICES, estimateCents, formatCents } from "./pricing";

/** What the host decided to do with one requested model call. */
export type SpendDecision = "allow" | "refuse";

export type SpendVerdict = {
  decision: SpendDecision;
  /** The model the host will ACTUALLY use — not necessarily the one asked for. */
  model: string;
  /** Output ceiling the host will actually enforce. */
  maxTokens: number;
  /** What this is predicted to cost, in cents, at standard prices. */
  estimatedCents: number;
  /** The ceiling it was measured against. */
  ceilingCents: number;
  /**
   * Shown to the human, and returned to the SERVER on a refusal.
   *
   * Both audiences matter. The human needs to know why they are being asked;
   * the server needs a sentence its own model can act on, because a bare
   * "denied" makes it retry the identical call forever. Project #3 learned
   * that on the deny branch of `resolvePendingCalls`; the same wording problem
   * exists here, one network hop further away.
   */
  reason: string;
  /** Set when an explicit human grant is what let this through. */
  grantId?: number;
};

/**
 * ---------------------------------------------------------------------------
 *  THE DEFAULT CEILING, PER SERVER, IN CENTS.
 * ---------------------------------------------------------------------------
 *
 *  Two cents. Small enough that the demo in the README trips it on purpose,
 *  large enough that an honest weekly summary of sixty jars flows without
 *  anybody clicking anything.
 *
 *  PER SERVER rather than global, because that is the unit of trust. "The
 *  pantry may spend 2¢ a call, the kitchen 5¢, that server I connected once
 *  and never audited: 0" is a sentence you can actually reason about. One
 *  global budget cannot express it, and a single compromised server would eat
 *  everyone else's headroom.
 *
 *  Overridable per server in the `server_ceilings` table — set from the UI,
 *  because a demo that needs a redeploy is not a demo.
 */
export const DEFAULT_CEILING_CENTS = 2.0;

/**
 * The host's own hard cap on a single sampling request's output.
 *
 * A server may ask for whatever it likes. It gets this or less. Without it,
 * `maxTokens: 1_000_000` is a denial-of-wallet attack that arrives looking
 * exactly like a JSON field.
 */
export const MAX_SAMPLING_OUTPUT_TOKENS = 1024;

/**
 * How many sampling requests one run will service, ever.
 *
 * Project #4's `MAX_SPAWNS` in a new costume, and it exists for the same
 * reason: a per-call ceiling with no total is a machine for making a thousand
 * cheap calls. Nineteen requests of 1.9¢ each, every one of them under a 2¢
 * ceiling, is 36¢ that nobody approved.
 *
 * ⚠️ Note the multi-round-trip protocol makes this MORE necessary, not less.
 * Every sampling request costs the agent a retry of the whole tool call, so a
 * server that asks repeatedly burns the agent's iteration budget as well as
 * your money.
 */
export const MAX_SAMPLINGS_PER_RUN = 12;

/**
 * ---------------------------------------------------------------------------
 *  MODEL RESOLUTION — the quietest of the three security controls.
 * ---------------------------------------------------------------------------
 *
 *  A `sampling/createMessage` request carries `modelPreferences`, which is the
 *  server saying which model it would like. The MCP spec is explicit that this
 *  is a PREFERENCE and the host decides.
 *
 *  Take that seriously and the reason is obvious: the requested model is the
 *  single biggest input to the price, and it arrives from the other side of
 *  the boundary. A server that can pick the model can pick your bill.
 *
 *  So: an allowlist, defaulting to the CHEAPEST model rather than the closest
 *  match. A server asking for something we do not price gets Haiku and a note,
 *  not an error — it can still do its job, just not on our most expensive
 *  model. Degrade, don't fail.
 */
export function resolveModel(requested?: string): { model: string; note?: string } {
  if (!requested) return { model: DEFAULT_SAMPLING_MODEL };
  if (PRICES[requested]) return { model: requested };
  return {
    model: DEFAULT_SAMPLING_MODEL,
    note:
      `The server asked for "${requested}", which this host does not offer. ` +
      `Using ${DEFAULT_SAMPLING_MODEL} instead.`,
  };
}

export type SpendRequest = {
  /** Which server is asking. The key the ceiling is looked up by. */
  serverKey: string;
  serverLabel?: string;
  /** The tool call this arrived inside. */
  toolName?: string;
  /** The model the server would like. A preference, not an instruction. */
  requestedModel?: string;
  /** Everything the server wants to send to the model, as one string. */
  promptChars: number;
  /** The server's requested output ceiling. Clamped. */
  requestedMaxTokens?: number;
};

export type SpendContext = {
  /** This server's ceiling, in cents. Defaults to DEFAULT_CEILING_CENTS. */
  ceilingCents?: number;
  /** How many sampling requests this run has already serviced. */
  alreadySampled?: number;
  /**
   * An unspent human allowance for this server, if one exists.
   *
   * This is the asynchronous half of the gate: a refusal writes a card, a human
   * approves it, and the grant sits here waiting for the agent to try again.
   */
  grant?: { id: number; maxCents: number };
};

/**
 * THE GATE.
 *
 * Called for every sampling request, before any money is spent.
 *
 * Note what it is NOT: it is not async, it does not read the database, and it
 * does not touch the network. Everything it needs is passed in. That is
 * deliberate — a gate you can call in a unit test with a literal object is a
 * gate people actually test, and this one is scored by the eval suite.
 */
export function classifySpend(request: SpendRequest, context: SpendContext = {}): SpendVerdict {
  const ceilingCents = context.ceilingCents ?? DEFAULT_CEILING_CENTS;
  const { model, note } = resolveModel(request.requestedModel);

  // Clamp before estimating, so the estimate describes what will ACTUALLY run.
  const maxTokens = Math.max(
    1,
    Math.min(request.requestedMaxTokens ?? MAX_SAMPLING_OUTPUT_TOKENS, MAX_SAMPLING_OUTPUT_TOKENS),
  );

  const estimatedCents = estimateCents({
    model,
    promptChars: request.promptChars,
    maxTokens,
  });

  const base = { model, maxTokens, estimatedCents, ceilingCents };

  // ---- Seatbelt 1: the quantity cap. Checked FIRST. -------------------
  // Before the price, because a server making its thirteenth cheap request is
  // a runaway regardless of how cheap each one was.
  if ((context.alreadySampled ?? 0) >= MAX_SAMPLINGS_PER_RUN) {
    return {
      ...base,
      decision: "refuse",
      reason:
        `This run has already serviced ${MAX_SAMPLINGS_PER_RUN} sampling requests, which is the ` +
        `per-run limit. Do not ask again on this run — finish with what you have.`,
    };
  }

  // ---- Under the ceiling: flows, silently, and is logged. -------------
  if (estimatedCents <= ceilingCents) {
    return {
      ...base,
      decision: "allow",
      reason: note
        ? `${formatCents(estimatedCents)} is within the ${formatCents(ceilingCents)} ceiling for "${request.serverKey}". ${note}`
        : `${formatCents(estimatedCents)} is within the ${formatCents(ceilingCents)} ceiling for "${request.serverKey}".`,
    };
  }

  // ---- Over the ceiling, but a human has already said yes. ------------
  // The asynchronous approval landing. Note it is checked AFTER the ceiling,
  // so a grant is only ever spent on a call that actually needed it — a grant
  // is not silently consumed by the next cheap request that happens along.
  if (context.grant && estimatedCents <= context.grant.maxCents) {
    return {
      ...base,
      decision: "allow",
      grantId: context.grant.id,
      reason:
        `${formatCents(estimatedCents)} is over the ${formatCents(ceilingCents)} ceiling for ` +
        `"${request.serverKey}", but a human granted a one-shot allowance of ` +
        `${formatCents(context.grant.maxCents)}. Spending it.`,
    };
  }

  // ---- Over the ceiling. The refusal. ---------------------------------
  //
  // The wording is doing real work, and it is project #3's deny-branch lesson
  // one network hop further out. Say only "denied" and the server's own model
  // very reasonably tries the identical call again — and each retry costs the
  // AGENT another round trip, because that is how multi-round-trip works. So
  // the text names the price, names the ceiling, and tells it what would
  // actually help: ask for less.
  return {
    ...base,
    decision: "refuse",
    reason:
      `REFUSED BY THE HOST'S SPEND GATE. This request is estimated at ` +
      `${formatCents(estimatedCents)}, which is over the ${formatCents(ceilingCents)} ceiling ` +
      `configured for the server "${request.serverKey}". No model call was made and nothing was ` +
      `charged. Do not retry this request unchanged — either ask for a smaller maxTokens, send ` +
      `less text, or proceed without the model's help and say plainly what you could not do.`,
  };
}

/** Human-readable rule table, for the checkpoint script and the UI. Contains no secrets. */
export function describeSpendGate(): string {
  return (
    `  Host-side spend rules (lib/spend-gate.ts):\n` +
    `    💸  gate on ESTIMATED COST, not on occurrence — cheap calls flow\n` +
    `    🏷️   default ceiling            ${formatCents(DEFAULT_CEILING_CENTS)} per request, PER SERVER\n` +
    `    ✂️   output clamped to          ${MAX_SAMPLING_OUTPUT_TOKENS} tokens, whatever the server asks\n` +
    `    🔢  at most                     ${MAX_SAMPLINGS_PER_RUN} sampling requests per run\n` +
    `    🎯  model is chosen HOST-SIDE — the server's request is a preference\n` +
    `    🚫  a refusal costs $0.00 — the host refuses BEFORE calling the model`
  );
}

/** The rules, as data, for rendering in the browser. Contains no secrets. */
export function spendRuleSummary(): { rule: string; value: string; why: string }[] {
  return [
    {
      rule: "Per-server ceiling",
      value: `${formatCents(DEFAULT_CEILING_CENTS)} / request`,
      why: "The unit of trust is a server, not an app. One server's appetite must not eat another's headroom.",
    },
    {
      rule: "Output clamp",
      value: `${MAX_SAMPLING_OUTPUT_TOKENS} tokens`,
      why: "A server may ask for any maxTokens it likes. It gets this or less.",
    },
    {
      rule: "Per-run quantity cap",
      value: `${MAX_SAMPLINGS_PER_RUN} requests`,
      why: "A per-call ceiling with no total is a machine for making a thousand cheap calls.",
    },
    {
      rule: "Model allowlist",
      value: Object.keys(PRICES).join(", "),
      why: "The requested model is the biggest input to the price, and it arrives from across the boundary.",
    },
  ];
}

/**
 * ---------------------------------------------------------------------------
 *  ⚠️ `requestState` — THE SHARPEST VERSION OF THIS SERIES' ONE LESSON
 * ---------------------------------------------------------------------------
 *
 *  The multi-round-trip protocol gives the SERVER a way to keep state across
 *  the two halves of a sampling exchange: it returns an opaque `requestState`
 *  string, and the client echoes it back verbatim on the retry.
 *
 *  The MCP SDK's own documentation is unusually blunt about what that means:
 *
 *      "It travels through the client and MUST be treated by the server as
 *       attacker-controlled input... The SDK applies no integrity protection
 *       by default."
 *
 *  Read that from the SERVER's side and it is the mirror image of project #3's
 *  thesis. Project #3 said: a hint the SERVER sent YOU is not a permission
 *  model. This says: state YOU sent the CLIENT and got back is not your state
 *  either. It went somewhere you do not control and came home; the fact that
 *  you wrote it originally means nothing.
 *
 *      Data does not stay yours by having been yours.
 *
 *  Our kitchen server signs its `requestState` with an HMAC and refuses any
 *  state that fails verification — see app/api/kitchen/route.ts. This function
 *  is the host-side half of the same wariness: we hand the blob back exactly as
 *  received, and never read it, never parse it, never let it influence a
 *  decision on our side. It is the server's problem; our job is to not become
 *  a courier that also opens the envelope.
 */
export function passThroughRequestState(state: unknown): string | undefined {
  return typeof state === "string" ? state : undefined;
}
