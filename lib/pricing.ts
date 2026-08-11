/**
 * ============================================================================
 *  lib/pricing.ts  —  WHAT A TOKEN COSTS
 * ============================================================================
 *
 *  Projects #2, #3 and #4 measured spend in TOKENS. That was the right unit
 *  then: one model, one agent, one bill, and "83,000 tokens" is directly
 *  comparable to "99,000 tokens."
 *
 *  Project #5 cannot use it, for a reason worth stating plainly.
 *
 *      A ceiling has to be denominated in something the human
 *      already has an opinion about.
 *
 *  Nobody has an intuition for whether 4,000 tokens is a lot to let a server
 *  spend. Everybody has an intuition about two cents. And once a SECOND model
 *  is in play — Haiku for the cheap work, Sonnet for the judgement — tokens
 *  stop being comparable at all: 10,000 Haiku tokens and 10,000 Sonnet tokens
 *  are the same number and three times the price.
 *
 *  So the ledger is denominated in cents, and this file is the conversion.
 *
 * ---------------------------------------------------------------------------
 *  ⚠️ A PRICE TABLE IS A DATED FACT, NOT A CONSTANT
 * ---------------------------------------------------------------------------
 *
 *  This is the only file in the repo whose correctness expires. Prices change,
 *  introductory rates lapse, and a hard-coded number that was right in August
 *  is quietly wrong in October — while every downstream calculation keeps
 *  reporting to two decimal places, with total confidence.
 *
 *  That is the same failure shape as project #4's gotcha 3 (a regex that was
 *  right for sixty jars and silently wrong for 240) and gotcha 9 (a division
 *  that was arithmetically perfect and compared two different things). A
 *  plausible wrong number is worse than a crash.
 *
 *  So: every rate below carries the date it was checked, and `PRICES_CHECKED_ON`
 *  is printed by the checkpoint scripts. If you are reading this long after
 *  that date, the numbers are a guess.
 */

/** When these rates were last verified against Anthropic's published pricing. */
export const PRICES_CHECKED_ON = "2026-08-10";

/** Dollars per million tokens, before any cache multiplier. */
export type ModelPrice = {
  model: string;
  label: string;
  inputPerMTok: number;
  outputPerMTok: number;
  /**
   * Some models run a temporary introductory rate. Encoded rather than
   * flattened into the number above, because an intro rate that has quietly
   * lapsed is exactly the kind of stale fact this file exists to make visible.
   */
  introInputPerMTok?: number;
  introOutputPerMTok?: number;
  /** ISO date the introductory rate ends, inclusive. */
  introEndsOn?: string;
};

/**
 * ---------------------------------------------------------------------------
 *  THE TWO CACHE MULTIPLIERS.
 * ---------------------------------------------------------------------------
 *
 *  Writing to the cache costs MORE than ordinary input; reading from it costs
 *  almost nothing. Both matter here, and the second one matters more than it
 *  looks:
 *
 *  Project #4 deliberately put the orchestrator's extra instructions in a
 *  SEPARATE system block so that every agent in the tree shares one cached
 *  prefix. That decision shows up in this file as the 0.1 below — the reason
 *  a nine-worker run does not cost nine times a one-worker run.
 */
export const CACHE_WRITE_MULTIPLIER = 1.25; // 5-minute TTL
export const CACHE_READ_MULTIPLIER = 0.1;

/**
 * The models this host is willing to run on a server's behalf.
 *
 * ⚠️ THIS LIST IS ALSO A SECURITY CONTROL, and that is not incidental.
 *
 * A sampling request names the model it would like. That request arrives over
 * HTTP from a machine you do not control — which is project #3's thesis
 * exactly, so the host does not honour it blindly. A server asking for a model
 * that is not on this list does not get an expensive model; it gets a refusal.
 * See `resolveModel` in lib/spend-gate.ts.
 */
export const PRICES: Record<string, ModelPrice> = {
  "claude-sonnet-5": {
    model: "claude-sonnet-5",
    label: "Claude Sonnet 5",
    inputPerMTok: 3.0,
    outputPerMTok: 15.0,
    // Live at the time of writing. When this lapses the standard rate applies
    // automatically — no code change, no silently stale number.
    introInputPerMTok: 2.0,
    introOutputPerMTok: 10.0,
    introEndsOn: "2026-08-31",
  },
  "claude-haiku-4-5": {
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    inputPerMTok: 1.0,
    outputPerMTok: 5.0,
  },
};

/** The model a sampling request gets when it does not ask for one. */
export const DEFAULT_SAMPLING_MODEL = "claude-haiku-4-5";

export type TokenCounts = {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
};

/**
 * Which rate applies today.
 *
 * ⚠️ THE GATE DELIBERATELY DOES NOT USE THE INTRODUCTORY RATE.
 *
 * A ceiling that is computed with a temporary discount silently loosens the
 * day the discount ends: the same request that cost 1.8¢ in August costs 2.7¢
 * in September and starts tripping a two-cent ceiling that nobody moved.
 *
 * So there are two prices, on purpose:
 *
 *    `standard`  what the GATE reasons about   — pessimistic, stable
 *    `effective` what the LEDGER records       — what you were actually charged
 *
 * Estimate high, bill honestly. A gate that under-estimates is a gate that
 * lets through the one call you wanted it to stop.
 */
export function ratesFor(model: string, on: Date = new Date()): {
  standard: { input: number; output: number };
  effective: { input: number; output: number };
  introActive: boolean;
} {
  const price = PRICES[model];
  if (!price) {
    // An unknown model is priced as the most expensive one we know about.
    // Failing EXPENSIVE is failing closed: the gate over-estimates, asks, and
    // a human decides — rather than waving through something unpriceable.
    const worst = Object.values(PRICES).reduce((a, b) =>
      b.inputPerMTok > a.inputPerMTok ? b : a,
    );
    return {
      standard: { input: worst.inputPerMTok, output: worst.outputPerMTok },
      effective: { input: worst.inputPerMTok, output: worst.outputPerMTok },
      introActive: false,
    };
  }

  const standard = { input: price.inputPerMTok, output: price.outputPerMTok };

  const introActive =
    price.introEndsOn !== undefined &&
    price.introInputPerMTok !== undefined &&
    on <= new Date(`${price.introEndsOn}T23:59:59Z`);

  return {
    standard,
    effective: introActive
      ? { input: price.introInputPerMTok!, output: price.introOutputPerMTok! }
      : standard,
    introActive: Boolean(introActive),
  };
}

/**
 * Turn a token count into cents.
 *
 * `basis: "standard"` for anything the gate decides on; `"effective"` for
 * anything written to the ledger. See the note in `ratesFor`.
 */
export function costInCents(
  model: string,
  tokens: TokenCounts,
  basis: "standard" | "effective" = "effective",
  on: Date = new Date(),
): number {
  const rate = ratesFor(model, on)[basis];

  const dollars =
    (tokens.inputTokens / 1_000_000) * rate.input +
    (tokens.outputTokens / 1_000_000) * rate.output +
    (tokens.cacheWriteTokens / 1_000_000) * rate.input * CACHE_WRITE_MULTIPLIER +
    (tokens.cacheReadTokens / 1_000_000) * rate.input * CACHE_READ_MULTIPLIER;

  return dollars * 100;
}

/**
 * ---------------------------------------------------------------------------
 *  THE ESTIMATE. What the gate actually reads.
 * ---------------------------------------------------------------------------
 *
 *  The gate has to decide BEFORE the call, and before the call nobody knows
 *  what the output will be. So this is a forecast, and it is deliberately
 *  pessimistic in both terms:
 *
 *    input   — measured, roughly. 4 characters per token is the standard
 *              rule of thumb. It is wrong for code and wrong for non-English,
 *              which is why nothing here pretends to more than one decimal.
 *
 *    output  — assume the server uses ALL of maxTokens. It usually will not.
 *              But `maxTokens` is the only ceiling that actually binds, and a
 *              gate that reasons about the typical case is a gate that gets
 *              surprised by the atypical one.
 *
 *  Being wrong in the expensive direction means the gate occasionally stops
 *  something it could have allowed. Being wrong in the cheap direction means
 *  it allows something it should have stopped. Those are not symmetrical.
 *
 *  ⚠️ Deliberately NOT using the token-counting API, and it is a real tradeoff.
 *  `messages.count_tokens` would give an exact input figure — but it is a
 *  network round trip on the hot path of a gate whose entire job is to be
 *  cheaper than the thing it is gating. Four-characters-per-token is free and
 *  errs high on English prose. Swap it in if your inputs are code.
 */
export function estimateCents(args: {
  model: string;
  /** Every character the server wants to send to the model. */
  promptChars: number;
  /** The server's declared output ceiling. */
  maxTokens: number;
  on?: Date;
}): number {
  const inputTokens = Math.ceil(args.promptChars / 4);
  return costInCents(
    args.model,
    {
      inputTokens,
      outputTokens: args.maxTokens,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
    },
    // The GATE reasons in standard prices. See ratesFor.
    "standard",
    args.on,
  );
}

/** "0.42¢" / "2.1¢" / "$1.34" — for cards and terminal output. */
export function formatCents(cents: number): string {
  if (cents >= 100) return `$${(cents / 100).toFixed(2)}`;
  if (cents >= 1) return `${cents.toFixed(1)}¢`;
  return `${cents.toFixed(2)}¢`;
}

/** Human-readable price table, for the checkpoint scripts and the landing page. */
export function describePrices(on: Date = new Date()): string {
  const lines = Object.values(PRICES).map((price) => {
    const { effective, introActive } = ratesFor(price.model, on);
    const flag = introActive ? `  (introductory, until ${price.introEndsOn})` : "";
    return `    ${price.model.padEnd(18)} $${effective.input.toFixed(2)}/M in  $${effective.output.toFixed(2)}/M out${flag}`;
  });
  return (
    `  Model prices (checked ${PRICES_CHECKED_ON} — see lib/pricing.ts):\n` +
    lines.join("\n") +
    `\n    cache write ${CACHE_WRITE_MULTIPLIER}x input · cache read ${CACHE_READ_MULTIPLIER}x input`
  );
}
