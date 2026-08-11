/**
 * ============================================================================
 *  scripts/13-spend-gate.ts  —  PHASE 3 CHECKPOINT: the ledger
 * ============================================================================
 *
 *      npm run ledger                       who spent what
 *      npm run ledger -- --ceiling kitchen 2    set a server's ceiling, in cents
 *      npm run ledger -- --grant kitchen 10     approve one over-ceiling call
 *      npm run ledger -- --rules                just print the rules
 *
 *  Reads the `ledger_entries` table and answers the question project #4 could
 *  not: **which server cost me money, and why.**
 *
 *  ⚠️ NO MODEL IS CALLED. This script only reads and writes rows.
 */

import {
  listCeilings,
  pendingRefusals,
  recentDraws,
  setCeiling,
  spendByServer,
  grantAllowance,
} from "../lib/ledger";
import { describeSpendGate, DEFAULT_CEILING_CENTS } from "../lib/spend-gate";
import { describePrices, formatCents } from "../lib/pricing";
import { isDatabaseConfigured } from "../lib/db";

const args = process.argv.slice(2);

function pairAfter(name: string): [string, number] | null {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return null;
  const key = args[i + 1];
  const value = Number(args[i + 2]);
  if (!key || !Number.isFinite(value)) return null;
  return [key, value];
}

async function main() {
  console.log("");
  console.log("  ╔══════════════════════════════════════════════════════════════════╗");
  console.log("  ║  THE LEDGER — which server spent what, and why                   ║");
  console.log("  ╚══════════════════════════════════════════════════════════════════╝");
  console.log("");

  if (args.includes("--rules")) {
    console.log(describePrices());
    console.log("");
    console.log(describeSpendGate());
    console.log("");
    return;
  }

  if (!isDatabaseConfigured()) {
    console.log("  DATABASE_URL is not set, so there is no ledger to read.\n");
    process.exit(1);
  }

  // ---- Mutations first, so the report below reflects them. -------------
  const ceiling = pairAfter("ceiling");
  if (ceiling) {
    await setCeiling(ceiling[0], ceiling[1], "set from scripts/13-spend-gate.ts");
    console.log(`  ⚙️  Ceiling for "${ceiling[0]}" set to ${formatCents(ceiling[1])} per request.`);
    console.log("");
  }

  const grant = pairAfter("grant");
  if (grant) {
    const id = await grantAllowance({
      serverKey: grant[0],
      maxCents: grant[1],
      reason: "granted from scripts/13-spend-gate.ts",
    });
    console.log(
      `  ✅ Granted "${grant[0]}" a ONE-SHOT allowance of ${formatCents(grant[1])} (grant #${id}).`,
    );
    console.log(`     It will be spent by the next request that needs it, and only once.`);
    console.log("");
  }

  // ---- The headline table. ---------------------------------------------
  const byServer = await spendByServer();

  console.log("  SPEND BY SERVER");
  console.log("  " + "─".repeat(70));
  if (byServer.length === 0) {
    console.log("  (nothing yet — run `npm run sampling`)");
  } else {
    console.log(
      `  ${"server".padEnd(12)} ${"allowed".padStart(8)} ${"refused".padStart(8)} ` +
        `${"spent".padStart(10)} ${"refused value".padStart(14)}`,
    );
    for (const row of byServer) {
      console.log(
        `  ${row.server_key.padEnd(12)} ${String(row.allowed).padStart(8)} ` +
          `${String(row.refused).padStart(8)} ${formatCents(row.spent_cents).padStart(10)} ` +
          `${formatCents(row.refused_cents).padStart(14)}`,
      );
    }
    const total = byServer.reduce((sum, r) => sum + r.spent_cents, 0);
    const saved = byServer.reduce((sum, r) => sum + r.refused_cents, 0);
    console.log("  " + "─".repeat(70));
    console.log(
      `  ${"TOTAL".padEnd(12)} ${"".padStart(17)} ${formatCents(total).padStart(10)} ${formatCents(saved).padStart(14)}`,
    );
    console.log("");
    console.log(
      `  The right-hand column is what the ceilings refused. A ledger with no`,
    );
    console.log(
      `  refusals in it looks exactly like a ledger whose gate is switched off.`,
    );
  }

  // ---- Ceilings. -------------------------------------------------------
  console.log("");
  console.log("  CEILINGS");
  console.log("  " + "─".repeat(70));
  const ceilings = await listCeilings();
  if (ceilings.length === 0) {
    console.log(`  (none set — every server uses the default ${formatCents(DEFAULT_CEILING_CENTS)})`);
  }
  for (const row of ceilings) {
    console.log(`  ${row.server_key.padEnd(14)} ${formatCents(row.ceiling_cents).padStart(8)} per request`);
  }

  // ---- Recent draws. ---------------------------------------------------
  console.log("");
  console.log("  RECENT DRAWS  (newest first)");
  console.log("  " + "─".repeat(70));
  const draws = await recentDraws(12);
  if (draws.length === 0) console.log("  (none)");
  for (const draw of draws) {
    const when = new Date(draw.created_at).toISOString().replace("T", " ").slice(0, 16);
    const icon = draw.decision === "allowed" ? "💸" : "🛑";
    const price =
      draw.decision === "allowed"
        ? `${formatCents(draw.actual_cents)} spent`
        : `${formatCents(draw.estimated_cents)} refused`;
    console.log(
      `  ${icon} ${when}  ${draw.server_key.padEnd(10)} ${(draw.tool_name ?? "").padEnd(16)} ` +
        `${draw.model.padEnd(18)} ${price}`,
    );
  }

  // ---- Refusals nobody has answered. -----------------------------------
  const pending = await pendingRefusals(5);
  if (pending.length > 0) {
    console.log("");
    console.log("  ⏸  REFUSALS AWAITING A HUMAN");
    console.log("  " + "─".repeat(70));
    for (const refusal of pending) {
      console.log(`  ${refusal.server_key} wanted ${formatCents(refusal.estimated_cents)} on ${refusal.model}`);
      console.log(`     for ${refusal.tool_name}`);
      console.log(
        `     → approve with:  npm run ledger -- --grant ${refusal.server_key} ${Math.ceil(refusal.estimated_cents)}`,
      );
    }
  }

  console.log("");
  console.log("  ────────────────────────────────────────────────────────────────");
  console.log("  Tokens spent by this command: 0");
  console.log("  ────────────────────────────────────────────────────────────────");
  console.log("");
}

main().catch((error) => {
  console.error("\n  Failed:", (error as Error).message, "\n");
  process.exit(1);
});
