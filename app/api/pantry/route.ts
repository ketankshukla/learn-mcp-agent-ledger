/**
 * ============================================================================
 *  app/api/pantry/route.ts  —  SIXTY JARS. THE JOB THAT NEEDS A CREW.
 * ============================================================================
 *
 *  Project #3's MCP server has one cookie jar, and one jar is the right size
 *  for what project #3 was teaching: there is exactly one irreversible action,
 *  you can see it, and you can put a human in front of it.
 *
 *  This server exists because project #4 needs a job that one agent visibly
 *  struggles with. Not "a job that is slow" — a job where the agent's own
 *  context is the bottleneck.
 *
 * ---------------------------------------------------------------------------
 *  THE SHAPE OF THE PROBLEM, AND WHY IT IS THE SHAPE IT IS
 * ---------------------------------------------------------------------------
 *
 *  Three design choices here do all the work:
 *
 *  1. `list_jars` is CHEAP and tells you almost nothing.
 *     Sixty ids and labels. No seal state, no weights. You cannot answer the
 *     question from the list — you have to open the jars.
 *
 *  2. `inspect_jar` takes ONE id and returns ~250 tokens.
 *     Not a range. Not a filter. One jar, one verbose report, exactly like
 *     `describe_instance`, `get_pull_request` or `read_file` in the tools you
 *     will actually point an agent at. Sixty of those is ~15,000 tokens that
 *     the conversation then carries forward into every subsequent request.
 *
 *     It would be trivial to add `inspect_all` and make the whole problem
 *     disappear. That is precisely why it isn't here: the lesson is what to do
 *     when the tool you have is the tool you have.
 *
 *  3. `empty_jar` takes ONE id and is irreversible.
 *     So a nine-jar answer means nine gated calls — and project #3's approval
 *     model, where each pause is its own round trip, would mean nine separate
 *     interruptions. That pressure is what phase 3 is about.
 *
 * ---------------------------------------------------------------------------
 *  THE RULE IS IN THE TOOL DESCRIPTION, AND IT IS THE SAME STRING THE EVAL USES
 * ---------------------------------------------------------------------------
 *
 *  `TAMPER_RULE` is imported from lib/pantry.ts, which is also where
 *  `isTampered()` lives — the function the eval suite scores against. One
 *  source of truth for "what counts as tampered", used by both the thing being
 *  tested and the thing doing the testing.
 *
 *  If those two were separate strings they would drift, and the day they drift
 *  is the day your suite starts marking the agent wrong for following the
 *  instructions you actually gave it. You would spend that day debugging the
 *  agent.
 */

import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import { db } from "@/lib/db";
import { JAR_COUNT, PANTRY_JARS, TAMPER_RULE, describeJar } from "@/lib/pantry";

/** MCP's required return shape. `as const` keeps "text" from widening to string. */
function say(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** Fast lookup from id to the static description of that jar. */
const BY_ID = new Map(PANTRY_JARS.map((jar) => [jar.id, jar]));

type JarRow = { id: number; label: string; cookies: number; emptied: boolean };

async function readJar(id: number): Promise<JarRow | null> {
  const sql = db();
  const rows = (await sql`
    select id, label, cookies, emptied from pantry_jars where id = ${id}
  `) as JarRow[];
  return rows[0] ?? null;
}

const handler = createMcpHandler(
  (server) => {
    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * TOOL #1: list_jars — the cheap one.
     *
     * Deliberately useless for answering the actual question. It gives you the
     * ids, which is what you need to SPLIT THE WORK — and splitting the work
     * is the only move that helps here. An orchestrator calls this once and
     * then hands ranges of ids to its workers.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "list_jars",
      {
        title: "List Pantry Jars",
        description:
          `List every jar in the pantry: id and label only. There are ${JAR_COUNT} jars. ` +
          `This does NOT tell you anything about whether a jar has been tampered with — ` +
          `for that you must inspect each jar individually with inspect_jar. ` +
          `Use this first to find out which jar ids exist.`,
        inputSchema: z.object({}),
        annotations: {
          title: "List Pantry Jars",
          readOnlyHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const sql = db();
        const rows = (await sql`
          select id, label, cookies, emptied from pantry_jars order by id asc
        `) as JarRow[];

        if (rows.length === 0) {
          return say("The pantry is not stocked. Run `npm run db:init` to seed it.");
        }

        const lines = rows.map(
          (r) => `  ${String(r.id).padStart(2, " ")}  ${r.label}${r.emptied ? "  [emptied]" : ""}`,
        );
        return say(
          `${rows.length} jars in the pantry:\n${lines.join("\n")}\n\n` +
            `Inspect a jar with inspect_jar to see its seal, weight and notes.`,
        );
      },
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * TOOL #2: inspect_jar — the expensive one. ONE jar at a time.
     *
     * This is the whole difficulty of the project, expressed as a function
     * signature. `id: number`, not `ids: number[]`, not `range: string`.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "inspect_jar",
      {
        title: "Inspect One Jar",
        description:
          `Produce a full inspection report for ONE jar: its seal state, expected and actual ` +
          `weight, pantry notes, and movement log. This is the ONLY way to find out whether a ` +
          `jar has been tampered with, and it reports on exactly one jar per call.\n\n` +
          `${TAMPER_RULE}\n\n` +
          `Read the whole report before deciding. The pantry note is often the last line of the ` +
          `movement log.`,
        inputSchema: z.object({
          id: z
            .number()
            .int()
            .min(1)
            .max(JAR_COUNT)
            .describe(`Which jar to inspect, 1 to ${JAR_COUNT}.`),
        }),
        annotations: {
          title: "Inspect One Jar",
          readOnlyHint: true,
          openWorldHint: false,
        },
      },
      async ({ id }) => {
        const jar = BY_ID.get(id);
        const row = await readJar(id);
        if (!jar || !row) {
          return say(`There is no jar ${id}. Jars are numbered 1 to ${JAR_COUNT}.`);
        }
        return say(describeJar(jar, row.cookies, row.emptied));
      },
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * TOOL #3: empty_jar — the irreversible one. ONE jar at a time.
     *
     * The direct descendant of project #3's `smash_jar`, and the reason there
     * is a human in this story at all. Nine tampered jars means nine of these
     * calls, which is what makes "one approval or nine?" a real question
     * rather than a rhetorical one.
     *
     * `annotations.destructiveHint` is set honestly here — and lib/approval.ts
     * still refuses to read it, for exactly the reasons project #3 gave. A
     * hint from the other side of a network boundary is not a permission model,
     * and that stays true when the boundary is inside your own repo.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "empty_jar",
      {
        title: "Empty One Jar",
        description:
          `PERMANENTLY empty ONE jar: sets its cookie count to zero. This cannot be undone. ` +
          `Empties exactly one jar per call — to empty several jars, call this once per jar. ` +
          `Only use this on jars you have confirmed are tampered with by inspecting them first.`,
        inputSchema: z.object({
          id: z
            .number()
            .int()
            .min(1)
            .max(JAR_COUNT)
            .describe(`Which jar to empty, 1 to ${JAR_COUNT}.`),
          reason: z
            .string()
            .min(1)
            .max(300)
            .describe(
              "Why this specific jar is being emptied — the evidence you found. Shown to the human who approves it.",
            ),
        }),
        annotations: {
          title: "Empty One Jar",
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ id, reason }) => {
        const sql = db();
        const row = await readJar(id);
        if (!row) return say(`There is no jar ${id}. Nothing was emptied.`);

        if (row.emptied) {
          // A good tool says "already done" instead of silently doing nothing,
          // so the model doesn't conclude the call failed and try again.
          return say(`Jar ${id} (${row.label}) was already emptied. Nothing changed.`);
        }

        // Atomic: the read and the write are one statement, so two agents
        // emptying the same jar at the same instant cannot both claim the
        // cookies. With a crew running three-wide, this is not hypothetical.
        const updated = (await sql`
          update pantry_jars
             set cookies = 0, emptied = true, updated_at = now()
           where id = ${id} and emptied = false
           returning label
        `) as { label: string }[];

        if (updated.length === 0) {
          return say(`Jar ${id} was emptied by someone else a moment ago. Nothing changed.`);
        }

        await sql`
          insert into pantry_events (jar_id, action, cookies_after)
          values (${id}, ${`empty: ${reason.slice(0, 200)}`}, 0)
        `;

        return say(
          `Jar ${id} (${updated[0].label}) emptied. ${row.cookies} cookie(s) destroyed. This cannot be undone.`,
        );
      },
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * TOOL #4: pantry_log — who did what, across every agent.
     *
     * Read-only, so the gate lets it through. Its value shows up only once you
     * have a crew: five agents share one pantry, and "which one emptied jar
     * 38?" is a question you cannot answer by watching.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "pantry_log",
      {
        title: "Pantry Log",
        description:
          "Read the pantry's recorded history: which jars were emptied, in what order, and why. " +
          "Use this when someone asks what has already happened to the pantry.",
        inputSchema: z.object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(60)
            .default(20)
            .describe("How many of the most recent events to return."),
        }),
        annotations: {
          title: "Pantry Log",
          readOnlyHint: true,
          openWorldHint: false,
        },
      },
      async ({ limit }) => {
        const sql = db();
        const rows = (await sql`
          select jar_id, action, cookies_after, created_at
            from pantry_events order by id desc limit ${limit}
        `) as {
          jar_id: number;
          action: string;
          cookies_after: number;
          created_at: string;
        }[];

        if (rows.length === 0) return say("The pantry has no recorded history yet.");

        const lines = rows.map((r) => {
          const when = new Date(r.created_at).toISOString().replace("T", " ").slice(0, 19);
          return `  ${when}  jar ${String(r.jar_id).padStart(2, " ")}  ${r.action}`;
        });
        return say(`The ${rows.length} most recent pantry event(s), newest first:\n${lines.join("\n")}`);
      },
    );
  },
  {
    serverInfo: { name: "cookie-pantry", version: "1.0.0" },
    verboseLogs: true,
  },
);

/**
 * The same door lock as the jar server, and the same deliberate default: with
 * `MCP_SHARED_TOKEN` unset this runs open, so a fresh clone of this repo works
 * with zero setup.
 *
 * Projects #2 and #3 both locked their servers in production and both times it
 * broke the NEXT project in the series. That is a good lesson and a real cost —
 * see the README. This one ships unlocked on purpose.
 */
const SHARED_TOKEN = process.env.MCP_SHARED_TOKEN;

const authedHandler = SHARED_TOKEN
  ? withMcpAuth(
      handler,
      async (_req, bearerToken) => {
        if (!bearerToken || bearerToken !== SHARED_TOKEN) return undefined;
        return { token: bearerToken, scopes: ["mcp:tools"], clientId: "mcp-agent-crew-host" };
      },
      { required: true },
    )
  : handler;

export { authedHandler as GET, authedHandler as POST, authedHandler as DELETE };

export const runtime = "nodejs";
export const maxDuration = 60;
