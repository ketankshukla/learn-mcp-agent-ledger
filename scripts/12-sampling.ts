/**
 * ============================================================================
 *  scripts/12-sampling.ts  —  PHASE 2 CHECKPOINT: a server asks you to think
 * ============================================================================
 *
 *      npm run sampling                  the demo — a real model call, ~0.1¢
 *      npm run sampling -- --ceiling 0   watch the host refuse — $0.00
 *
 *  This calls the kitchen's `summarise_week` tool directly, with no agent in
 *  the way, so you can watch the multi-round-trip happen a step at a time.
 *
 *  ⚠️ COST: one Haiku call with a few hundred tokens. Well under a cent. The
 *  `--ceiling 0` variant costs exactly nothing, because the host refuses
 *  before the model is ever contacted — which is the whole point.
 */

import { buildToolbox } from "../lib/toolbox";
import { getServerConfigs } from "../lib/servers";
import { createBudget, type LoopEvent } from "../lib/agent-loop";
import { createSamplingHandler, describeDraw } from "../lib/sampling";
import { describeSpendGate } from "../lib/spend-gate";
import { describePrices, formatCents } from "../lib/pricing";
import { isDatabaseConfigured } from "../lib/db";

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const ceilingOverride = flag("ceiling") !== undefined ? Number(flag("ceiling")) : undefined;
const focus = flag("focus") ?? "anything unusual";
/** `--deep` asks the kitchen for the expensive digest. This is what trips a 2¢ ceiling. */
const depth = args.includes("--deep") ? "deep" : "brief";

async function main() {
  console.log("");
  console.log("  ╔══════════════════════════════════════════════════════════════════╗");
  console.log("  ║  SAMPLING — the server asks YOUR HOST to run a model call        ║");
  console.log("  ╚══════════════════════════════════════════════════════════════════╝");
  console.log("");
  console.log(describePrices());
  console.log("");
  console.log(describeSpendGate());
  if (ceilingOverride !== undefined) {
    console.log("");
    console.log(`  ⚙️  CEILING OVERRIDDEN FOR THIS RUN: ${formatCents(ceilingOverride)}`);
  }
  console.log("");

  const toolbox = await buildToolbox(getServerConfigs());
  const kitchen = toolbox.servers.find((s) => s.key === "kitchen");

  if (!kitchen?.ok) {
    console.log(`  ✗ The kitchen server is not reachable: ${kitchen?.error ?? "not configured"}`);
    console.log("    Is `npm run dev` running?\n");
    process.exit(1);
  }

  console.log(`  ✓ ${kitchen.label} — era ${kitchen.era}`);
  console.log("");

  // The shared wallet. Exactly the one an agent would use — a server's draw
  // goes on the same tab, which is the design decision lib/sampling.ts defends.
  const budget = createBudget();
  const draws: Extract<LoopEvent, { type: "sampling_request" }>[] = [];

  const onSampling = createSamplingHandler({
    budget,
    emit: (event) => {
      if (event.type === "sampling_request") {
        draws.push(event);
        console.log(describeDraw(event));
      }
    },
    serverLabels: Object.fromEntries(toolbox.servers.map((s) => [s.key, s.label])),
    ceilingOverride,
    // Terminal checkpoints still write to the ledger when a database is
    // configured — the whole point is that "which server spent what" survives
    // the process that spent it.
    noPersist: !isDatabaseConfigured(),
  });

  console.log(`  CALLING kitchen__summarise_week  { depth: "${depth}" }`);
  console.log("  " + "─".repeat(66));
  console.log("  round 1  →  tools/call");
  console.log("           ←  input_required: 'run this model call for me'");
  console.log("");

  const started = Date.now();
  const result = await toolbox.dispatch(
    "kitchen__summarise_week",
    { focus, depth },
    { onSampling },
  );
  const ms = Date.now() - started;

  console.log("");
  console.log("  RESULT");
  console.log("  " + "─".repeat(66));
  for (const line of result.text.split("\n")) console.log(`  ${line}`);
  console.log("");

  console.log("  THE METER");
  console.log("  " + "─".repeat(66));
  const spentCents = draws.reduce((sum, d) => sum + d.actualCents, 0);
  const refusedCents = draws
    .filter((d) => d.decision === "refused")
    .reduce((sum, d) => sum + d.estimatedCents, 0);

  console.log(`  sampling requests   : ${draws.length}`);
  console.log(`  allowed             : ${draws.filter((d) => d.decision === "allowed").length}`);
  console.log(`  refused             : ${draws.filter((d) => d.decision === "refused").length}`);
  console.log(`  tokens on the tab   : ${budget.total().toLocaleString()}`);
  console.log(`  actually spent      : ${formatCents(spentCents)}`);
  if (refusedCents > 0) {
    console.log(`  refused (not spent) : ${formatCents(refusedCents)}  ← what the ceiling saved you`);
  }
  console.log(`  wall clock          : ${(ms / 1000).toFixed(1)}s`);
  console.log("");

  if (result.isError && draws.some((d) => d.decision === "refused")) {
    console.log("  ╔══════════════════════════════════════════════════════════════════╗");
    console.log("  ║  YOUR HOST TOLD YOUR OWN SERVER NO.                              ║");
    console.log("  ║                                                                  ║");
    console.log("  ║  Note what the meter says: 0 tokens, $0.00. The host refused     ║");
    console.log("  ║  BEFORE contacting the model, so the refusal is free. That is    ║");
    console.log("  ║  the argument for gating on the ESTIMATE rather than the bill.   ║");
    console.log("  ╚══════════════════════════════════════════════════════════════════╝");
    console.log("");
  }
}

main().catch((error) => {
  console.error("\n  Failed:", (error as Error).message, "\n");
  process.exit(1);
});
