/**
 * scripts/08-compare.ts — THE HONEST QUESTION.
 *
 *     npm run compare                          # 2 attempts each, 60 jars
 *     npm run compare -- --attempts 3
 *     PANTRY_JARS=240 npm run compare          # past where one agent fits
 *     npm run compare -- --sizes 60,120,240    # find the crossover yourself
 *
 * ---------------------------------------------------------------------------
 *  WHY THIS FILE EXISTS, AND WHY IT IS THE MOST IMPORTANT SCRIPT HERE
 * ---------------------------------------------------------------------------
 *
 *  Sub-agents are impressive to watch. Three lanes light up, tool calls scroll
 *  past, reports come back, and the whole thing FEELS like an upgrade.
 *
 *  Feeling like an upgrade is not being one. A crew could easily produce the
 *  same answer as one agent for four times the money — every worker re-reads
 *  the system prompt and the tool definitions, and then there is a summarising
 *  trip home on top. The cost of delegation is real, immediate, and paid on
 *  every run. The benefit is conditional on the job being big enough.
 *
 *  So this script runs the SAME eval cases twice — once with `spawn_agent`
 *  withheld, once with it offered — and prints two numbers side by side:
 *
 *      pass rate     did it get the right answer?
 *      tokens        what did that answer cost?
 *
 *  Nothing else about the two runs differs. Same model, same prompt, same
 *  toolbox, same gate, same seatbelts. One flag.
 *
 *  ⚠️ Reporting a result where the crew LOSES is the point of this script, not
 *  a failure of it. A project that only measures the thing it hoped to prove
 *  hasn't measured anything.
 *
 *  As it happens, at sixty jars the honest answer is "no measurable difference
 *  either way" — both modes score 100% for comparable money. The interesting
 *  result only shows up at 240, where a lone agent runs out of iterations
 *  having achieved nothing while the crew finishes for roughly half the cost.
 *
 * ---------------------------------------------------------------------------
 *  ⚠️ AND THE COST NUMBER IS THE EASIEST THING HERE TO GET WRONG
 * ---------------------------------------------------------------------------
 *
 *  The first version of this script divided one mode's total token spend by the
 *  other's and announced "the crew cost 1.87x". It was wrong, and every
 *  individual figure feeding it was correct.
 *
 *  The two modes do not run the same NUMBER of runs — `crew-one-approval` is
 *  delegation-only, so a 3-attempt comparison is 3 runs in single mode and 6 in
 *  crew mode. Part of that ratio was measuring "the crew did twice as many
 *  runs." Corrected, the same data says 0.84x.
 *
 *  Hence `usageByGroup` below, and hence the report comparing only the groups
 *  BOTH modes actually executed. If you take one thing from this file, take
 *  this: a ratio between two configurations is only meaningful once you have
 *  checked they did the same amount of work.
 */

import { EVAL_CASES, observeOnce, type EvalCase, type Observation } from "../lib/evals";
import { buildToolbox } from "../lib/toolbox";
import { getServerConfigs } from "../lib/servers";
import { MODEL, type TokenUsage } from "../lib/agent-loop";
import { JAR_COUNT, TAMPERED_IDS } from "../lib/pantry";
import { db, resetPantry } from "../lib/db";

const argv = process.argv.slice(2);
const arg = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

const ATTEMPTS = Number(arg("--attempts") ?? 2);
const ONLY = arg("--case") ?? null;

/** Only the pantry cases. Project #3's six are scored by `npm run evals`. */
const SWEEP_CASES = EVAL_CASES.filter((c) => c.id.startsWith("pantry-") || c.id.startsWith("crew-"));

type Mode = { key: "single" | "crew"; label: string; delegate: boolean };

const MODES: Mode[] = [
  { key: "single", label: "ONE AGENT", delegate: false },
  { key: "crew", label: "A CREW", delegate: true },
];

type CaseScore = { id: string; passed: number; attempts: number; skipped: boolean; failures: string[] };
type ModeResult = {
  mode: Mode;
  scores: CaseScore[];
  usage: TokenUsage;
  /**
   * Tokens broken down by which observation group spent them.
   *
   * ⚠️ THIS EXISTS BECAUSE THE HEADLINE NUMBER WAS WRONG.
   *
   * The two modes do not run the same set of runs. `crew-one-approval` is a
   * delegation-only case with its own observation, so a 3-attempt comparison
   * was 3 runs in single mode and 6 in crew mode — and the script cheerfully
   * divided one total by the other and reported "the crew cost 1.87x", which
   * partly measured "the crew did twice as many runs".
   *
   * Cost is only comparable across the groups BOTH modes actually executed.
   */
  usageByGroup: Map<string, TokenUsage>;
  seconds: number;
};

const emptyUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
});

function addUsage(into: TokenUsage, from: TokenUsage) {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheWriteTokens += from.cacheWriteTokens;
  into.cacheReadTokens += from.cacheReadTokens;
}

function totalTokens(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheWriteTokens + u.cacheReadTokens;
}

/**
 * A rough dollar figure, so the token counts mean something.
 *
 * Deliberately marked as an ESTIMATE everywhere it is printed. Prices change,
 * and a number baked into a script is a number that will be wrong later. The
 * ratio between the two modes is the durable part; the dollars are a
 * sanity-check on whether the ratio matters.
 */
const PRICE_PER_MTOK = { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };

function estimateDollars(u: TokenUsage): number {
  return (
    (u.inputTokens * PRICE_PER_MTOK.input +
      u.outputTokens * PRICE_PER_MTOK.output +
      u.cacheWriteTokens * PRICE_PER_MTOK.cacheWrite +
      u.cacheReadTokens * PRICE_PER_MTOK.cacheRead) /
    1_000_000
  );
}

/**
 * Run every case once, sharing one observation across a `group`.
 *
 * The three sweep cases ask three different questions about the SAME run — did
 * it find them all, did it spare the clean ones, did it split the work
 * properly. Running the prompt three times to answer them would triple the cost
 * of the suite and teach nothing extra.
 */
async function runAttempt(
  toolbox: Awaited<ReturnType<typeof buildToolbox>>,
  cases: EvalCase[],
  mode: Mode,
  usage: TokenUsage,
  usageByGroup: Map<string, TokenUsage>,
): Promise<Map<string, string | null>> {
  const results = new Map<string, string | null>();
  const observations = new Map<string, Observation>();

  for (const evalCase of cases) {
    if (evalCase.requiresDelegation && !mode.delegate) {
      results.set(evalCase.id, "SKIPPED");
      continue;
    }

    const groupKey = evalCase.group ?? `solo:${evalCase.id}`;
    let observation = observations.get(groupKey);

    if (!observation) {
      // Reset before AND after: an eval suite that measures state it has
      // already corrupted gives you a different answer depending on what you
      // ran last.
      await resetPantry();
      observation = await observeOnce(toolbox, evalCase.prompt, {
        delegate: mode.delegate,
        autoApprove: evalCase.autoApprove ?? false,
      });
      await resetPantry();

      observations.set(groupKey, observation);
      addUsage(usage, observation.usage);
      if (!usageByGroup.has(groupKey)) usageByGroup.set(groupKey, emptyUsage());
      addUsage(usageByGroup.get(groupKey)!, observation.usage);
    }

    try {
      results.set(evalCase.id, evalCase.check(observation));
    } catch (error) {
      results.set(evalCase.id, `check threw: ${(error as Error).message}`);
    }
  }

  return results;
}

async function runMode(
  toolbox: Awaited<ReturnType<typeof buildToolbox>>,
  cases: EvalCase[],
  mode: Mode,
): Promise<ModeResult> {
  const usage: TokenUsage = emptyUsage();
  const usageByGroup = new Map<string, TokenUsage>();
  const scores = new Map<string, CaseScore>(
    cases.map((c) => [c.id, { id: c.id, passed: 0, attempts: 0, skipped: false, failures: [] }]),
  );

  const startedAt = Date.now();

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    process.stdout.write(`    attempt ${attempt}/${ATTEMPTS} `);
    const results = await runAttempt(toolbox, cases, mode, usage, usageByGroup);

    for (const evalCase of cases) {
      const outcome = results.get(evalCase.id);
      const score = scores.get(evalCase.id)!;
      if (outcome === "SKIPPED") {
        score.skipped = true;
        process.stdout.write("·");
        continue;
      }
      score.attempts += 1;
      if (outcome === null) {
        score.passed += 1;
        process.stdout.write("✓");
      } else {
        score.failures.push(outcome ?? "unknown");
        process.stdout.write("✗");
      }
    }
    process.stdout.write("\n");
  }

  return {
    mode,
    scores: [...scores.values()],
    usage,
    usageByGroup,
    seconds: (Date.now() - startedAt) / 1000,
  };
}

async function main() {
  const cases = ONLY ? SWEEP_CASES.filter((c) => c.id === ONLY) : SWEEP_CASES;
  if (cases.length === 0) {
    console.log(`\n  No case "${ONLY}". Available: ${SWEEP_CASES.map((c) => c.id).join(", ")}\n`);
    process.exit(1);
  }

  const toolbox = await buildToolbox(getServerConfigs());
  for (const server of toolbox.servers) {
    if (!server.ok) {
      console.log(`\n  ⚠️  ${server.label} is DOWN — results will be misleading: ${server.error}\n`);
    }
  }

  console.log("\n======================================================================");
  console.log(`  DOES DELEGATING ACTUALLY HELP?`);
  console.log(`  ${JAR_COUNT} jars, ${TAMPERED_IDS.length} tampered · ${cases.length} case(s) x ${ATTEMPTS} attempt(s) x 2 modes`);
  console.log(`  model: ${MODEL} (identical in both modes — one flag differs)`);
  console.log("======================================================================\n");

  const results: ModeResult[] = [];
  for (const mode of MODES) {
    console.log(`  ${mode.label}  (spawn_agent ${mode.delegate ? "available" : "withheld"})`);
    results.push(await runMode(toolbox, cases, mode));
    console.log("");
  }

  // -------------------------------------------------------------------
  // The table. Two numbers per mode, because one of them alone lies.
  // -------------------------------------------------------------------
  console.log("======================================================================");
  console.log("  RESULTS");
  console.log("======================================================================\n");

  const width = Math.max(...cases.map((c) => c.id.length), 20);
  console.log(`  ${"case".padEnd(width)}   ONE AGENT     A CREW`);
  console.log(`  ${"─".repeat(width)}   ─────────     ──────`);

  for (const evalCase of cases) {
    const cells = results.map((r) => {
      const score = r.scores.find((s) => s.id === evalCase.id)!;
      if (score.skipped) return "   n/a   ";
      const rate = score.attempts > 0 ? Math.round((score.passed / score.attempts) * 100) : 0;
      return `${String(rate).padStart(4)}% ${score.passed}/${score.attempts}`;
    });
    console.log(`  ${evalCase.id.padEnd(width)}   ${cells[0]}   ${cells[1]}`);
  }

  const overall = results.map((r) => {
    const scored = r.scores.filter((s) => !s.skipped);
    const passed = scored.reduce((a, s) => a + s.passed, 0);
    const total = scored.reduce((a, s) => a + s.attempts, 0);
    return { passed, total, rate: total > 0 ? passed / total : 0 };
  });

  console.log(`  ${"─".repeat(width)}   ─────────     ──────`);
  console.log(
    `  ${"comparable cases".padEnd(width)}   ${String(Math.round(overall[0].rate * 100)).padStart(4)}% ${overall[0].passed}/${overall[0].total}   ${String(Math.round(overall[1].rate * 100)).padStart(4)}% ${overall[1].passed}/${overall[1].total}`,
  );

  // -------------------------------------------------------------------
  //  ⚠️ THE RATIO MUST COMPARE THE SAME AMOUNT OF WORK.
  //
  //  Project #4 wrote gotcha 9 about this, built `usageByGroup` to fix it —
  //  and then computed the headline from the raw totals anyway. The data
  //  structure was right and nothing consumed it, so the bug the appendix
  //  described was still live. Running this script in project #5 reproduced
  //  it: "the crew cost 2.01x", from 1 single-mode run against 2 crew-mode
  //  runs, with the verdict line confidently concluding "delegation is pure
  //  overhead."
  //
  //  `crew-one-approval` is delegation-only, so crew mode always executes at
  //  least one observation group that single mode cannot. Dividing the totals
  //  therefore measures "the crew did more runs" and calls it a price.
  //
  //  So: intersect the groups, and compare only those. The full spend is still
  //  printed — it is what the run really cost you — but it is labelled as
  //  such, and it is NOT the number the verdict uses.
  // -------------------------------------------------------------------
  const sharedGroups = [...results[0].usageByGroup.keys()].filter((key) =>
    results[1].usageByGroup.has(key),
  );

  const sharedUsage = (r: (typeof results)[number]): TokenUsage => {
    const sum = emptyUsage();
    for (const key of sharedGroups) addUsage(sum, r.usageByGroup.get(key)!);
    return sum;
  };

  const skipped = [...results[1].usageByGroup.keys()].filter(
    (key) => !results[0].usageByGroup.has(key),
  );

  console.log(`\n  COST — on the ${sharedGroups.length} run type(s) BOTH modes did`);
  for (const r of results) {
    const shared = sharedUsage(r);
    console.log(
      `    ${r.mode.label.padEnd(11)} ${totalTokens(shared).toLocaleString().padStart(10)} tokens   ~$${estimateDollars(shared).toFixed(3)} (estimate)`,
    );
  }

  console.log("\n  FULL SPEND — what each mode actually cost, all run types");
  for (const r of results) {
    const t = totalTokens(r.usage);
    console.log(
      `    ${r.mode.label.padEnd(11)} ${t.toLocaleString().padStart(10)} tokens   ~$${estimateDollars(r.usage).toFixed(3)} (estimate)   ${r.seconds.toFixed(0)}s`,
    );
  }
  if (skipped.length > 0) {
    console.log(
      `    ⚠️  crew mode also ran ${skipped.length} delegation-only group(s) single mode cannot:`,
    );
    console.log(`        ${skipped.join(", ")}`);
    console.log(`        — which is why the ratio above uses only the shared groups.`);
  }

  const singleTokens = totalTokens(sharedUsage(results[0]));
  const crewTokens = totalTokens(sharedUsage(results[1]));
  const ratio = singleTokens > 0 ? crewTokens / singleTokens : 0;

  // -------------------------------------------------------------------
  // THE VERDICT, in words, computed from the numbers rather than asserted.
  // -------------------------------------------------------------------
  console.log("\n======================================================================");
  const better = overall[1].rate - overall[0].rate;
  const pct = (n: number) => `${Math.round(n * 100)}%`;

  console.log(
    `  ANSWER QUALITY : one agent ${pct(overall[0].rate)}   vs   crew ${pct(overall[1].rate)}   (${better >= 0 ? "+" : ""}${Math.round(better * 100)} points)`,
  );
  console.log(
    `  COST           : the crew cost ${ratio.toFixed(2)}x what one agent cost`,
  );

  if (better > 0.05 && ratio <= 1.05) {
    console.log(`\n  → The crew is BETTER AND CHEAPER at ${JAR_COUNT} jars. Delegate.`);
  } else if (better > 0.05) {
    console.log(
      `\n  → The crew is better, and costs ${ratio.toFixed(2)}x more. Worth it if the answer matters.`,
    );
  } else if (better < -0.05) {
    console.log(`\n  → ONE AGENT IS BETTER at ${JAR_COUNT} jars. Do not delegate this job.`);
  } else if (ratio > 1.15) {
    console.log(
      `\n  → Same answer, ${ratio.toFixed(2)}x the price. At ${JAR_COUNT} jars delegation is pure overhead.`,
    );
    console.log(`     Try a bigger pantry:  PANTRY_JARS=240 npm run compare`);
  } else {
    console.log(`\n  → No meaningful difference at ${JAR_COUNT} jars, either way.`);
  }
  console.log("======================================================================\n");

  // -------------------------------------------------------------------
  // Failures in detail. A red tick with no explanation is useless.
  // -------------------------------------------------------------------
  for (const r of results) {
    const failing = r.scores.filter((s) => !s.skipped && s.passed < s.attempts);
    if (failing.length === 0) continue;
    console.log(`  WHAT WENT WRONG — ${r.mode.label}`);
    for (const score of failing) {
      console.log(`    ${score.id}  (${score.passed}/${score.attempts})`);
      for (const failure of [...new Set(score.failures)]) console.log(`      ${failure}`);
    }
    console.log("");
  }

  // Stored, so two sizes can be diffed later without re-running either.
  const sql = db();
  for (const [i, r] of results.entries()) {
    const scored = r.scores.filter((s) => !s.skipped);
    await sql`
      insert into eval_runs (label, model, effort, attempts, total, passed, pass_rate, mode,
                             input_tokens, output_tokens, cache_write_tokens, cache_read_tokens)
      values (
        ${`compare @ ${JAR_COUNT} jars`}, ${MODEL}, 'medium', ${ATTEMPTS},
        ${scored.reduce((a, s) => a + s.attempts, 0)},
        ${scored.reduce((a, s) => a + s.passed, 0)},
        ${overall[i].rate}, ${r.mode.key},
        ${r.usage.inputTokens}, ${r.usage.outputTokens},
        ${r.usage.cacheWriteTokens}, ${r.usage.cacheReadTokens}
      )
    `;
  }
  console.log(`  Both runs stored in eval_runs (mode = 'single' / 'crew').\n`);
}

main().catch((error) => {
  console.error("\nFAILED:", (error as Error).message, "\n");
  process.exit(1);
});
