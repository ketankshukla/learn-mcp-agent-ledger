/**
 * ============================================================================
 *  scripts/11-resources-prompts.ts  —  PHASE 1 CHECKPOINT: the read-only half
 * ============================================================================
 *
 *      npm run readonly
 *
 *  Connects to every server, reports which PROTOCOL ERA each one negotiated,
 *  and exercises `resources/*` and `prompts/*`.
 *
 *  ⚠️ NO MODEL IS CALLED. This whole script is free.
 *
 *  That is worth saying out loud, because it is the shape of the lesson: three
 *  of MCP's five capabilities cost nothing to use. Only the two that reverse
 *  the arrow — sampling and elicitation — can spend anything, and only one of
 *  those spends money.
 */

import { buildToolbox } from "../lib/toolbox";
import { getServerConfigs } from "../lib/servers";

async function main() {
  console.log("");
  console.log("  ╔══════════════════════════════════════════════════════════════════╗");
  console.log("  ║  RESOURCES + PROMPTS — the half of MCP nobody demos              ║");
  console.log("  ║  no model calls · no cost                                        ║");
  console.log("  ╚══════════════════════════════════════════════════════════════════╝");
  console.log("");

  const toolbox = await buildToolbox(getServerConfigs());

  // -------------------------------------------------------------------
  //  Which era did each server negotiate?
  //
  //  This table is the most useful thing the script prints. A server on the
  //  legacy era CANNOT ask this host to think — not because it doesn't want
  //  to, but because the 2025 transport has no way to deliver the request to a
  //  serverless client. If sampling silently never happens, look here first.
  // -------------------------------------------------------------------
  console.log("  SERVERS");
  console.log("  " + "─".repeat(66));
  for (const server of toolbox.servers) {
    if (!server.ok) {
      console.log(`  ✗ ${server.label}`);
      console.log(`      ${server.error?.slice(0, 90)}`);
      continue;
    }
    const era = server.era === "2026-07-28" ? "2026-07-28 (can ask you to think)" : "legacy 2025 (cannot)";
    console.log(`  ✓ ${server.label}`);
    console.log(
      `      era: ${era}\n` +
        `      ${server.toolCount} tool(s) · ${server.resourceCount ?? 0} resource(s) · ${server.promptCount ?? 0} prompt(s)`,
    );
  }

  // -------------------------------------------------------------------
  //  RESOURCES — things to read.
  // -------------------------------------------------------------------
  console.log("");
  console.log("  RESOURCES  (the server offers, the HOST decides to read)");
  console.log("  " + "─".repeat(66));
  if (toolbox.resources.length === 0) {
    console.log("  (none offered)");
  }
  for (const resource of toolbox.resources) {
    console.log(`  📄 ${resource.uri}`);
    console.log(`      ${resource.title ?? resource.name} — ${resource.serverLabel}`);
    if (resource.description) console.log(`      ${resource.description.slice(0, 100)}`);
  }

  const first = toolbox.resources[0];
  if (first) {
    console.log("");
    console.log(`  READING ${first.uri}`);
    console.log("  " + "─".repeat(66));
    const contents = await toolbox.readResource(first.uri);
    const preview = contents.text.split("\n").slice(0, 8).join("\n  ");
    console.log(`  ${preview}`);
    const lines = contents.text.split("\n").length;
    if (lines > 8) console.log(`  … ${lines - 8} more line(s)`);
  }

  // -------------------------------------------------------------------
  //  PROMPTS — recipes for asking.
  // -------------------------------------------------------------------
  console.log("");
  console.log("  PROMPTS  (the server's own preferred wording)");
  console.log("  " + "─".repeat(66));
  if (toolbox.prompts.length === 0) {
    console.log("  (none offered)");
  }
  for (const prompt of toolbox.prompts) {
    const args = (prompt.arguments ?? []).map((a) => a.name).join(", ") || "no arguments";
    console.log(`  📝 ${prompt.name}  (${args})  — ${prompt.serverLabel}`);
    if (prompt.description) console.log(`      ${prompt.description.slice(0, 100)}`);
  }

  const firstPrompt = toolbox.prompts[0];
  if (firstPrompt) {
    console.log("");
    console.log(`  EXPANDING ${firstPrompt.name}`);
    console.log("  " + "─".repeat(66));
    const expanded = await toolbox.getPrompt(firstPrompt.serverKey, firstPrompt.name, {
      focus: "tampering",
    });
    for (const line of expanded.text.split("\n")) console.log(`  ${line}`);
    console.log("");
    console.log("  ⚠️  Note this arrived as TEXT for the host to look at — it was NOT");
    console.log("     spliced into the model's conversation. A server-supplied prompt is");
    console.log("     an offer. A host that pipes offers straight into its own model has");
    console.log("     built a prompt-injection channel with good manners.");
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
