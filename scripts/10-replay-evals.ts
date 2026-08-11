/**
 * ============================================================================
 *  scripts/10-replay-evals.ts  —  THE $0 REGRESSION SUITE
 * ============================================================================
 *
 *      npm run evals:replay
 *      npm run evals:replay -- --depth 3     look further back
 *      npm run evals:replay -- --case gate-fires
 *
 *  Reads runs you have ALREADY paid for out of `trace_events`, rebuilds what
 *  the model did, and re-runs the `check()` functions against it.
 *
 *  No model is called. No tool is called. No network. Nothing is spent.
 *
 *  Run it after every refactor. Run it fifty times a day. The live suite
 *  (`npm run evals`) answers a different and more expensive question — see the
 *  header of lib/replay-evals.ts for exactly which questions each one can and
 *  cannot answer.
 */

import { EVAL_CASES } from "../lib/evals";
import { runReplaySuite } from "../lib/replay-evals";
import { isDatabaseConfigured } from "../lib/db";

const args = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const only = flag("case");
const depth = Number(flag("depth") ?? 1);

async function main() {
  console.log("");
  console.log("  ╔══════════════════════════════════════════════════════════════════╗");
  console.log("  ║  REPLAY EVALS — scoring runs you already paid for                ║");
  console.log("  ║  cost of this command: $0.00                                     ║");
  console.log("  ╚══════════════════════════════════════════════════════════════════╝");
  console.log("");

  if (!isDatabaseConfigured()) {
    console.log("  DATABASE_URL is not set, and replay reads stored traces from Postgres.");
    console.log("  Run `npx vercel env pull .env.local` (or paste a Neon URL into it),");
    console.log("  then `npm run db:init`.\n");
    process.exit(1);
  }

  const cases = only ? EVAL_CASES.filter((c) => c.id === only) : EVAL_CASES;
  if (cases.length === 0) {
    console.log(`  No case with id "${only}". Known cases:`);
    for (const c of EVAL_CASES) console.log(`    ${c.id}`);
    process.exit(1);
  }

  const report = await runReplaySuite({ cases, depth });

  const width = Math.max(...report.results.map((r) => r.caseId.length)) + 2;

  for (const result of report.results) {
    const icon =
      result.outcome === "pass"
        ? "✅"
        : result.outcome === "fail"
          ? "❌"
          : result.outcome === "skipped"
            ? "⏭️ "
            : "⚪";

    const when = result.when
      ? new Date(result.when).toISOString().replace("T", " ").slice(0, 16)
      : "";
    const mode = result.mode ? `[${result.mode}]`.padEnd(9) : "".padEnd(9);

    console.log(`  ${icon} ${result.caseId.padEnd(width)} ${mode} ${when}`);
    if (result.detail) {
      // Every non-pass says WHY. Project #4's gotcha 4: a failure message that
      // doesn't say what failed will eventually be mistaken for data.
      console.log(`     └─ ${result.detail}`);
    }
  }

  console.log("");
  console.log("  ────────────────────────────────────────────────────────────────");

  if (report.scored === 0) {
    console.log("  NOTHING TO SCORE. No stored run matched any case's prompt.");
    console.log("  This is not a failure — it means the tapes don't exist yet.");
    console.log("  Run `npm run evals` once, then this command is free forever.");
  } else {
    const pct = Math.round((report.passed / report.scored) * 100);
    console.log(`  SCORE: ${pct}%   (${report.passed}/${report.scored} scored)`);
    // ⚠️ Counted and printed SEPARATELY from the score, on purpose. A case with
    // no stored tape scored nothing, and "nothing" must never quietly round to
    // zero — that is project #4's gotcha 4 in a new costume.
    if (report.noData > 0) {
      console.log(`  ${report.noData} case(s) had no stored run — NOT counted as failures.`);
    }
    if (report.skipped > 0) {
      console.log(`  ${report.skipped} case(s) skipped (needed a delegated run, none stored).`);
    }
  }
  console.log("  ────────────────────────────────────────────────────────────────");
  console.log("");
  console.log("  Tokens spent by this command: 0");
  console.log("");

  // A red suite must exit non-zero or CI will cheerfully ignore it.
  //
  // ⚠️ `process.exitCode`, NOT `process.exit()`. The latter tears the process
  // down while the Neon driver still has HTTP handles open, and libuv aborts
  // with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` — printed
  // AFTER a perfectly good report, which makes a passing suite look broken.
  // Setting the code and letting the event loop drain is the fix.
  process.exitCode = report.scored > 0 && report.passed < report.scored ? 1 : 0;
}

main().catch((error) => {
  console.error("\n  Replay failed:", (error as Error).message, "\n");
  process.exitCode = 1;
});
