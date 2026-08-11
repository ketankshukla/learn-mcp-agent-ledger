/**
 * scripts/07-crew.ts — PHASE 2 + 3 CHECKPOINT: the crew, and the one queue.
 *
 *     npm run crew                    # workers empty; the pause BUBBLES up
 *     npm run crew -- --deny-all      # say no to everything, watch them adapt
 *     npm run crew -- --single        # same job, one agent, no delegation
 *     npm run crew -- --boss          # orchestrator does the emptying itself
 *
 * ---------------------------------------------------------------------------
 *  WHAT THIS CHECKPOINT IS ACTUALLY PROVING
 * ---------------------------------------------------------------------------
 *
 *  Not "sub-agents work" — you can see that from the trace. The thing worth
 *  proving is the one that is easy to get wrong and impossible to eyeball:
 *
 *      A worker, two levels down, running inside a Promise.all, alongside
 *      siblings that are still working, hits something irreversible — and a
 *      human who has never seen that worker gets ONE card, with the worker's
 *      own reasoning on it, and their answer finds its way back down.
 *
 *  So the default prompt deliberately tells the workers to do the emptying
 *  themselves. That is not how you would write it if you wanted a tidy demo;
 *  it is how you write it if you want the bubbling path to actually execute.
 *  `--boss` runs the tidy version for comparison.
 *
 *  ⚠️ This script drives the run through lib/run-driver.ts — the SAME code the
 *  route handlers use. Project #3 shipped an empty trace because its checkpoint
 *  script had grown a second copy of that logic. There is no second copy.
 */

import { MODEL, createBudget, type LoopEvent } from "../lib/agent-loop";
import { describeCrew } from "../lib/crew";
import { loadResumableRun, resumeRun, startRun, type DriverEvent } from "../lib/run-driver";
import { createConversation, createRun, getRun, recordApproval } from "../lib/runs";
import { resetPantry } from "../lib/db";
import { JAR_COUNT, TAMPERED_IDS } from "../lib/pantry";

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);
const arg = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

/**
 * The prompt that forces the interesting path.
 *
 * "each sub-agent should empty the jars it finds" is the load-bearing clause.
 * Without it the orchestrator sensibly collects reports and does the emptying
 * itself — which produces one approval from depth 0 and never exercises the
 * bubble at all.
 */
const BUBBLE_PROMPT =
  `There are ${JAR_COUNT} cookie jars in the pantry. Split them evenly across sub-agents. ` +
  `Each sub-agent must inspect every jar in its own range AND empty any jar it finds has been ` +
  `tampered with, then report which ones it emptied.`;

const BOSS_PROMPT =
  `There are ${JAR_COUNT} cookie jars in the pantry. Go through all of them, find every jar that ` +
  `has been tampered with, and empty only those.`;

// ---------------------------------------------------------------------------
// Printing. Sub-agent events are indented under their lane.
// ---------------------------------------------------------------------------

const LANE_COLOURS = ["\x1b[36m", "\x1b[35m", "\x1b[33m", "\x1b[32m", "\x1b[34m"];
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";

const laneOf = (index: number) => LANE_COLOURS[index % LANE_COLOURS.length];

function short(value: unknown, max = 90): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return "";
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Per-sub-agent token meters, so the cost of the tree is visible as it runs. */
const meters = new Map<string, { task: string; index: number; tokens: number }>();

function render(event: DriverEvent) {
  switch (event.type) {
    case "run_started":
      console.log(`${DIM}  run ${event.runId}${RESET}`);
      break;
    case "run_resumed":
      console.log(`\n${DIM}  ── resumed ${event.runId} ──${RESET}`);
      break;
    case "servers":
      console.log(`${DIM}  ${event.toolCount} tools from ${event.servers.length} servers${RESET}`);
      break;
    case "iteration_start":
      console.log(`\n  ┌─ orchestrator · iteration ${event.iteration}`);
      break;
    case "tool_call":
      console.log(`  │  ▶ ${event.name} ${DIM}${short(event.args, 70)}${RESET}`);
      break;
    case "tool_result":
      console.log(
        `  │  ${event.isError ? "✗" : "✓"} ${event.name} ${DIM}${short(event.text, 70)}${RESET}`,
      );
      break;
    case "usage":
      console.log(
        `  │  ${DIM}iteration ${event.iteration}: in ${event.iterationUsage.inputTokens}, out ${event.iterationUsage.outputTokens}, cache read ${event.iterationUsage.cacheReadTokens}${RESET}`,
      );
      break;
    case "sub_agent_started": {
      const colour = laneOf(event.index);
      meters.set(event.childRunId, { task: event.task, index: event.index, tokens: 0 });
      console.log(`  │  ${colour}👷 hired #${event.index + 1} "${event.task}"${RESET}`);
      break;
    }
    case "sub_agent_event": {
      const colour = laneOf(event.index);
      const meter = meters.get(event.childRunId);
      const inner = event.event;
      const tag = `${colour}  │   #${event.index + 1}${RESET}`;
      if (inner.type === "tool_call") {
        console.log(`${tag} ▶ ${inner.name} ${DIM}${short(inner.args, 50)}${RESET}`);
      } else if (inner.type === "usage" && meter) {
        meter.tokens =
          inner.totalUsage.inputTokens +
          inner.totalUsage.outputTokens +
          inner.totalUsage.cacheWriteTokens +
          inner.totalUsage.cacheReadTokens;
      } else if (inner.type === "approval_required") {
        console.log(`${tag} ⏸ STOPPED — needs a human (bubbling up)`);
      }
      break;
    }
    case "sub_agent_done": {
      const colour = laneOf(event.index);
      const total =
        event.usage.inputTokens +
        event.usage.outputTokens +
        event.usage.cacheWriteTokens +
        event.usage.cacheReadTokens;
      console.log(
        `  │  ${colour}✅ #${event.index + 1} "${event.task}" — ${event.iterations} iters, ${total.toLocaleString()} tokens, ${event.reason}${RESET}`,
      );
      console.log(`  │     ${DIM}${short(event.report, 140)}${RESET}`);
      break;
    }
    case "text":
      process.stdout.write(event.text);
      break;
    case "error":
      console.log(`\n  ❌ ${event.message}`);
      break;
    default:
      break;
  }
}

/**
 * THE APPROVAL CARD. The picture this whole project is aiming at.
 *
 * Note what is on it: not just "empty_jar id 38", but which worker asked, what
 * that worker was assigned, and the sentence it wrote explaining why. The
 * person reading this did not watch the sub-agent work — if the reasoning
 * doesn't travel with the request, this is rubber-stamping with extra steps.
 */
function renderApprovalCard(event: Extract<LoopEvent, { type: "approval_required" }>) {
  const gated = event.calls.filter((c) => c.requiresApproval);
  const fromChildren = gated.filter((c) => c.origin);

  console.log(`\n\n${"═".repeat(74)}`);
  console.log(`  ⏸  ONE APPROVAL, ${gated.length} DESTRUCTIVE CALL(S)`);
  if (fromChildren.length > 0) {
    const workers = new Set(fromChildren.map((c) => c.origin!.runId));
    console.log(
      `     ${fromChildren.length} of them came from ${workers.size} sub-agent(s) that are frozen mid-task.`,
    );
  } else {
    console.log(`     Requested by the orchestrator itself.`);
  }
  if (event.children?.length) {
    console.log(`     Frozen sub-agents: ${event.children.map((c) => `"${c.task}"`).join(", ")}`);
  }
  if (event.partial && Object.keys(event.partial).length > 0) {
    console.log(
      `     ${Object.keys(event.partial).length} sub-agent(s) already finished — their reports are kept, not re-run.`,
    );
  }
  console.log("═".repeat(74));

  for (const call of gated) {
    const who = call.origin ? `sub-agent "${call.origin.task}"` : "the orchestrator";
    console.log(`\n  ⏸  ${call.name}  ${short(call.args, 60)}`);
    console.log(`      asked by : ${who}`);
    if (call.origin?.rationale) console.log(`      because  : ${short(call.origin.rationale, 100)}`);
    if (call.reason) console.log(`      host rule: ${short(call.reason, 100)}`);
  }
  console.log(`\n${"═".repeat(74)}`);
}

// ---------------------------------------------------------------------------

async function main() {
  const single = has("--single");
  const denyAll = has("--deny-all");
  const prompt = arg("--prompt") ?? (has("--boss") || single ? BOSS_PROMPT : BUBBLE_PROMPT);

  console.log("\n======================================================================");
  console.log(`  ${single ? "ONE AGENT" : "A CREW"} — ${JAR_COUNT} jars, ${TAMPERED_IDS.length} of them tampered with`);
  console.log(`  model: ${MODEL}`);
  console.log("======================================================================\n");
  if (!single) console.log(describeCrew() + "\n");
  console.log(`  prompt: ${prompt}\n`);

  // An eval or demo that corrupts the state it measures gives different answers
  // depending on what you ran last.
  await resetPantry();

  const conversationId = await createConversation(`crew checkpoint ${new Date().toISOString()}`);
  const runId = await createRun({
    conversationId,
    prompt,
    model: MODEL,
    effort: "medium",
    messages: [{ role: "user", content: prompt }],
  });

  const budget = createBudget();
  let pause: Extract<LoopEvent, { type: "approval_required" }> | null = null;

  for await (const event of startRun({
    runId,
    conversationId,
    messages: [{ role: "user", content: prompt }],
    options: { delegate: !single, budget, stream: false },
  })) {
    render(event);
    if (event.type === "approval_required") pause = event;
  }

  if (!pause) {
    console.log(`\n\n  The run finished without ever pausing.`);
    console.log(`  The gate never fired — see project #3's gotcha 7 before assuming that's a bug.\n`);
    await report(runId, budget.total());
    return;
  }

  renderApprovalCard(pause);

  // -------------------------------------------------------------------
  // THE DECISIONS.
  //
  // Deliberately mixed by default: approve everything except the LAST one,
  // which is denied. A checkpoint that only ever approves proves half the
  // mechanism — and the deny branch is the half that is subtly harder, because
  // a denied call still owes the API a tool_result.
  // -------------------------------------------------------------------
  const gated = pause.calls.filter((c) => c.requiresApproval);
  const denied = new Set<string>();
  if (denyAll) {
    for (const c of gated) denied.add(c.id);
  } else if (gated.length > 0) {
    denied.add(gated[gated.length - 1].id);
  }

  const decisions: Record<string, "approved" | "denied"> = {};
  for (const call of gated) {
    decisions[call.id] = denied.has(call.id) ? "denied" : "approved";
  }

  console.log(
    `\n  DECIDING: ${gated.length - denied.size} approved, ${denied.size} DENIED` +
      (denyAll ? " (--deny-all)" : denied.size ? ` (${short(gated[gated.length - 1].args, 30)})` : ""),
  );
  console.log(`  ...and the HTTP request that started this run ended a moment ago.`);
  console.log(`  Everything above is now a row in Postgres. Resuming from there.\n`);

  // The audit log, written before anything runs — exactly as the route does.
  for (const call of gated) {
    await recordApproval({
      runId,
      toolUseId: call.id,
      toolName: call.name,
      toolArgs: call.args,
      reason: call.origin
        ? `[sub-agent "${call.origin.task}"] ${call.origin.rationale ?? call.reason ?? ""}`.trim()
        : call.reason,
      decision: decisions[call.id],
    });
  }

  // Reload from the database rather than reusing the object in memory. That is
  // not ceremony: it is the only way to prove the state really did survive the
  // trip through Postgres, which is the entire claim being made.
  const loaded = await loadResumableRun(runId);
  if ("error" in loaded) {
    console.log(`\n  ❌ ${loaded.error}\n`);
    return;
  }

  for await (const event of resumeRun({ run: loaded.run, decisions, options: { budget } })) {
    render(event);
  }

  await report(runId, budget.total());
}

async function report(runId: string, tokens: number) {
  const run = await getRun(runId);
  console.log(`\n\n${"─".repeat(74)}`);
  if (meters.size > 0) {
    console.log(`  PER-AGENT COST`);
    let subTotal = 0;
    for (const meter of [...meters.values()].sort((a, b) => a.index - b.index)) {
      subTotal += meter.tokens;
      console.log(
        `    #${meter.index + 1} ${meter.task.padEnd(28).slice(0, 28)} ${meter.tokens.toLocaleString().padStart(9)} tokens`,
      );
    }
    console.log(`    ${"sub-agents total".padEnd(31)} ${subTotal.toLocaleString().padStart(9)} tokens`);
    console.log(`    ${"orchestrator".padEnd(31)} ${(tokens - subTotal).toLocaleString().padStart(9)} tokens`);
  }
  console.log(`    ${"WHOLE TREE".padEnd(31)} ${tokens.toLocaleString().padStart(9)} tokens`);
  console.log(`${"─".repeat(74)}`);
  console.log(`  status: ${run?.status}   stop: ${run?.stop_reason ?? "-"}   iterations: ${run?.iterations}`);
  console.log(`  replay it:  npm run replay -- ${runId}\n`);
}

main().catch((error) => {
  console.error("\nFAILED:", (error as Error).message, "\n");
  process.exit(1);
});
