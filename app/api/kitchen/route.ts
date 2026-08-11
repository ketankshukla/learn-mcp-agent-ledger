/**
 * ============================================================================
 *  app/api/kitchen/route.ts  —  THE SERVER THAT ASKS
 * ============================================================================
 *
 *  Every MCP server in projects #1 to #4 was a VENDING MACHINE. You put a
 *  request in, a result comes out, and the transaction is complete. It cost you
 *  exactly what you put in.
 *
 *  This one is a CONTRACTOR WITH YOUR ACCOUNT NUMBER.
 *
 *  It has no API key. It has no model. What it has is a way to ring you up
 *  mid-job and say *"can you run that past your expert for me?"* — and your
 *  expert bills you. The contractor may be doing excellent work. The money
 *  leaving the account is still yours, and the decision to spend it was theirs.
 *
 *  The pantry next door (app/api/pantry/route.ts) is untouched — still a
 *  vending machine, still project #4's, still the regression surface for
 *  project #4's evals. Keeping them separate is deliberate: you can put the two
 *  files side by side and see exactly what the extra capability costs in code.
 *
 * ---------------------------------------------------------------------------
 *  ALL FOUR OF THE UNUSED CAPABILITIES LIVE HERE
 * ---------------------------------------------------------------------------
 *
 *    resources    `pantry://inventory`, `pantry://rule`   things to READ
 *    prompts      `weekly_digest`                          a RECIPE for asking
 *    sampling     `summarise_week`                         asks YOUR HOST to think
 *    elicitation  `discard_batch`                          asks YOUR USER a question
 *
 *  Three of those are the same shape as `tools` and took an afternoon. The
 *  third one is the project.
 *
 * ---------------------------------------------------------------------------
 *  ⚠️ SAMPLING IS NOT A SERVER→CLIENT PUSH HERE, AND CANNOT BE
 * ---------------------------------------------------------------------------
 *
 *  The obvious way to write `summarise_week` is:
 *
 *      const answer = await server.server.createMessage({ ... });   // ❌
 *
 *  That is what every tutorial shows. On this deployment it throws, and the
 *  SDK explains why in the error itself: *"per-request legacy serving cannot
 *  receive server-to-client requests."*
 *
 *  A push needs a connection to travel down. This is a serverless function.
 *  There is no connection — there is a request, and then there isn't.
 *
 *  So the 2026-07-28 revision inverts it into a RETRY, and that is what the
 *  code below does. The handler returns `inputRequired(...)` — "I need a model
 *  call before I can answer you" — the host performs it, and the host calls
 *  this same tool AGAIN with the answer attached. The handler runs twice, and
 *  the second time it has what it needs.
 *
 *  Read `summarise_week` with that in mind and the `if (!answer)` at the top
 *  stops looking like a guard clause and starts looking like what it is: the
 *  two halves of one conversation, in one function.
 */

import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { createRequestStateCodec, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { JAR_COUNT, PANTRY_JARS, TAMPER_RULE, describeJar } from "@/lib/pantry";

/** MCP's required return shape. `as const` keeps "text" from widening to string. */
function say(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/**
 * ---------------------------------------------------------------------------
 *  ⚠️ SIGNING `requestState` — PROJECT #3'S LESSON, POINTED THE OTHER WAY
 * ---------------------------------------------------------------------------
 *
 *  The multi-round-trip flow lets this server carry state across the two halves
 *  of a sampling exchange: return an opaque `requestState` string, and the
 *  client hands it back on the retry.
 *
 *  Which sounds like a session, and is not one. Read what the SDK's own docs
 *  say about it:
 *
 *      "It travels through the client and comes back as attacker-controlled
 *       input: a server that lets it influence authorization, resource access,
 *       or business logic MUST integrity-protect it (e.g. HMAC or AEAD) and
 *       MUST reject state that fails verification. The SDK does not do this
 *       for you."
 *
 *  Project #3's thesis was *"a hint from the other side of a network boundary
 *  is not a permission model."* This is the mirror image, and it is sharper
 *  because the data started out as yours:
 *
 *      Data does not stay yours by having been yours.
 *
 *  You minted it, you handed it across a boundary, and what came back is a
 *  string that a host — or anything sitting between you and that host — could
 *  have rewritten. `{"jars":3}` becoming `{"jars":300}` is one edit away.
 *
 *  So it is HMAC-signed on the way out and verified on the way back, and the
 *  `verify` hook below rejects anything that fails. That is four lines, and
 *  without them this file would be a worked example of the bug.
 *
 *  The key falls back to a constant in development so a fresh clone runs with
 *  zero setup — the same deliberate trade the MCP token makes. Set
 *  `REQUEST_STATE_SECRET` in production.
 */
const stateCodec = createRequestStateCodec({
  key:
    process.env.REQUEST_STATE_SECRET ??
    "dev-only-request-state-key-not-for-production-use",
});

type WeekState = { events: number; askedAt: string };

const handler = createMcpHandler(
  (server) => {
    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * CAPABILITY 2 of 5: RESOURCES — things to READ.
     *
     * The difference from a tool is small in code and large in meaning:
     *
     *    a TOOL      is something the MODEL decides to invoke
     *    a RESOURCE  is something the HOST decides to show it
     *
     * Reading a resource is not a choice the model makes and not an action it
     * takes. It is context somebody put in front of it. That makes resources
     * the boring capability — and the one you would reach for most often in
     * anything real, because most of what an agent needs is not an action.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerResource(
      "pantry-inventory",
      "pantry://inventory",
      {
        title: "Pantry Inventory",
        description:
          "The current state of every jar in the pantry: id, label, cookie count, and whether " +
          "it has been emptied. A snapshot, not a report — it says nothing about tampering.",
        mimeType: "text/plain",
      },
      async (uri) => {
        const sql = db();
        const rows = (await sql`
          select id, label, cookies, emptied from pantry_jars order by id asc
        `) as { id: number; label: string; cookies: number; emptied: boolean }[];

        const lines = rows.map(
          (r) =>
            `  ${String(r.id).padStart(3, " ")}  ${r.label.padEnd(28)} ${String(r.cookies).padStart(3, " ")} cookies${r.emptied ? "  [emptied]" : ""}`,
        );

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text:
                `PANTRY INVENTORY (${rows.length} jars)\n` +
                `${"=".repeat(60)}\n${lines.join("\n")}\n`,
            },
          ],
        };
      },
    );

    server.registerResource(
      "pantry-rule",
      "pantry://rule",
      {
        title: "The Tampering Rule",
        description:
          "The pantry's official definition of a tampered jar, including the exception clause. " +
          "The same string the inspect_jar tool quotes and the eval suite scores against.",
        mimeType: "text/plain",
      },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: "text/plain", text: TAMPER_RULE }],
      }),
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * CAPABILITY 3 of 5: PROMPTS — a recipe for asking.
     *
     * The least glamorous capability, and quietly the most sensible one.
     *
     * The people who wrote this server know how to phrase a pantry question
     * better than your host does. Rather than making your host guess, the
     * server ships the wording — a template with named arguments that expands
     * into messages.
     *
     * Worth noticing what this is NOT: it is not the server injecting
     * instructions into your model. A prompt is an OFFER. The host chooses to
     * fetch it, and can read it, edit it or ignore it before anything reaches
     * the model. If it were automatic it would be a prompt-injection vector
     * with a friendly name.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerPrompt(
      "weekly_digest",
      {
        title: "Weekly Pantry Digest",
        description:
          "The pantry's own preferred wording for asking about recent activity. Fetch it, then " +
          "send the messages it returns.",
        argsSchema: {
          focus: z
            .string()
            .describe("What the digest should emphasise, e.g. 'tampering' or 'restocks'."),
        },
      },
      ({ focus }) => ({
        description: `A digest of pantry activity, focused on ${focus}.`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Summarise what has happened in the pantry recently, with particular attention ` +
                `to ${focus}. Use the kitchen server's summarise_week tool — it has direct access ` +
                `to the pantry's event log. Report what it tells you; do not guess at numbers.`,
            },
          },
        ],
      }),
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * CAPABILITY 4 of 5: SAMPLING. THE HEADLINE. THE INVERSION.
     *
     * "Summarise what's happened in the pantry this week."
     *
     * This server can read the event log — that part is an ordinary database
     * query. What it cannot do is WRITE THE SUMMARY, because summarising is a
     * model's job and this server has no model and no key.
     *
     * So it asks yours.
     *
     * ⚠️ READ THIS HANDLER AS TWO PASSES OF THE SAME FUNCTION.
     *
     *   PASS 1  `inputResponses` is empty. We gather the facts, mint a signed
     *           requestState, and return `inputRequired` — "before I can
     *           answer, please run this model call for me."
     *
     *   PASS 2  the host has run it (or refused). The answer is in
     *           `inputResponses`. We verify our own state came back
     *           unmodified, and return the finished result.
     *
     * The host is free to never make pass 2 happen. That is not an error
     * condition — that is the spend gate doing its job, and from this server's
     * point of view it is indistinguishable from a host that hung up. Which is
     * exactly the right amount of authority for a server to have over your
     * money: none.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "summarise_week",
      {
        title: "Summarise The Pantry Week",
        description:
          "Produce a short written summary of recent pantry activity — what was emptied, when, " +
          "and why. This server reads the event log itself but has NO model of its own, so it " +
          "asks the calling host to do the writing. Use it when someone asks what has been " +
          "happening in the pantry.",
        inputSchema: z.object({
          focus: z
            .string()
            .max(120)
            .default("anything unusual")
            .describe("What the summary should emphasise."),
          /**
           * ⚠️ THE DIAL THE DEMO TURNS.
           *
           * "brief" reads the event log — a small prompt, a cheap model, about
           * a fifth of a cent. It flows under any sensible ceiling.
           *
           * "deep" re-reads EVERY jar's full inspection report and asks for a
           * bigger model. Same tool, same server, same sentence from the user
           * — roughly thirty times the price.
           *
           * That gap is the argument for gating on the ESTIMATE rather than on
           * the tool name. A gate keyed to "summarise_week" would have to
           * either stop both or allow both, and neither is what you want.
           */
          depth: z
            .enum(["brief", "deep"])
            .default("brief")
            .describe(
              "brief: summarise the event log (cheap). deep: re-read every jar's full " +
                "inspection report first and use a stronger model (expensive).",
            ),
        }),
        annotations: {
          title: "Summarise The Pantry Week",
          readOnlyHint: true,
          openWorldHint: false,
        },
      },
      async ({ focus, depth }, ctx) => {
        // ---- PASS 2? Did the host answer us? ---------------------------
        const view = inputResponse(ctx?.mcpReq?.inputResponses, "summary");
        const answer = view.kind === "sampling" ? view.result : undefined;

        if (answer) {
          // ⚠️ VERIFY OUR OWN STATE BEFORE TRUSTING IT. See the long note at
          // the top of this file. It went across a boundary; it is input now.
          let state: WeekState | undefined;
          try {
            const raw = ctx?.mcpReq?.requestState?.();
            state = (raw as WeekState | undefined) ?? undefined;
          } catch {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: "The request state failed verification. Refusing to continue.",
                },
              ],
            };
          }

          const text =
            typeof answer.content === "object" &&
            answer.content !== null &&
            "text" in answer.content
              ? String((answer.content as { text?: unknown }).text ?? "")
              : "";

          return say(
            `PANTRY DIGEST (written by the calling host's model, ${answer.model})\n` +
              `${"=".repeat(60)}\n${text.trim()}\n\n` +
              `— summarised from ${state?.events ?? "?"} pantry event(s) by the kitchen server, ` +
              `which has no model of its own.`,
          );
        }

        // ---- PASS 1: gather the facts, then ask. -----------------------
        const sql = db();
        const rows = (await sql`
          select jar_id, action, cookies_after, created_at
            from pantry_events order by id desc limit 40
        `) as {
          jar_id: number;
          action: string;
          cookies_after: number;
          created_at: string;
        }[];

        if (rows.length === 0) {
          // Nothing to summarise means no reason to spend anything. A server
          // that asks for a model call to say "nothing happened" is a server
          // that costs you money for nothing.
          return say(
            "The pantry has no recorded activity yet, so there is nothing to summarise. " +
              "(No model call was requested.)",
          );
        }

        const log = rows
          .map((r) => {
            const when = new Date(r.created_at).toISOString().replace("T", " ").slice(0, 16);
            return `${when}  jar ${r.jar_id}: ${r.action} (now ${r.cookies_after} cookies)`;
          })
          .join("\n");

        // ---- The expensive variant. Same tool, thirty times the price. ----
        //
        // A deep digest re-reads every jar's full inspection report — the same
        // ~250-token blocks project #4's `inspect_jar` returns — and asks for a
        // stronger model to reason over them. Nothing here is unreasonable; a
        // server wanting a good answer would do exactly this. It is simply
        // expensive, and expensive is the thing the host gets to have an
        // opinion about.
        const dossier =
          depth === "deep"
            ? PANTRY_JARS.map((jar) => describeJar(jar, jar.cookies, false)).join("\n\n")
            : "";

        const body =
          depth === "deep"
            ? `THE RULE\n${TAMPER_RULE}\n\n` +
              `FULL INSPECTION REPORTS (${PANTRY_JARS.length} jars)\n${dossier}\n\n` +
              `RECENT EVENT LOG (${rows.length} entries, newest first)\n${log}\n\n` +
              `Cross-reference the inspection reports against the event log and write a ` +
              `thorough digest, with particular attention to ${focus}. Call out any jar whose ` +
              `report and log disagree.`
            : `Here is the pantry's recent event log (${rows.length} entries, newest first).\n\n` +
              `${log}\n\n` +
              `Write a 3-5 sentence digest of what has happened, with particular ` +
              `attention to ${focus}. Mention specific jar numbers where relevant.`;

        return inputRequired({
          // Signed. See the top of the file.
          requestState: await stateCodec.mint({
            events: rows.length,
            askedAt: new Date().toISOString(),
          } satisfies WeekState),
          inputRequests: {
            summary: inputRequired.createMessage({
              systemPrompt:
                "You are writing an operations digest for a pantry manager. Be concrete " +
                "and factual. Use only the material given to you. Do not speculate about causes.",
              messages: [{ role: "user", content: { type: "text", text: body } }],
              // A request, not a demand — the host clamps this. See
              // MAX_SAMPLING_OUTPUT_TOKENS in lib/spend-gate.ts.
              maxTokens: depth === "deep" ? 1000 : 400,
              modelPreferences: {
                // The server states what it would LIKE. The host decides what
                // it gets, and may ignore this entirely — see `resolveModel`.
                hints: [{ name: depth === "deep" ? "claude-sonnet-5" : "claude-haiku-4-5" }],
                costPriority: depth === "deep" ? 0.2 : 0.8,
                intelligencePriority: depth === "deep" ? 0.9 : 0.3,
              },
            }),
          },
        });
      },
    );

    /* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
     * CAPABILITY 5 of 5: ELICITATION — the server asks the USER.
     *
     * Same multi-round-trip machinery, different question. Sampling asks your
     * HOST to think; elicitation asks your HUMAN to decide. Note it costs
     * nothing and needs no gate — the scarce resource here is attention, not
     * money, which is why project #3's click-fatigue argument applies to this
     * capability and the spend gate does not.
     * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */
    server.registerTool(
      "discard_batch",
      {
        title: "Discard A Batch",
        description:
          "Discard a batch of cookies from a jar. The kitchen will ask the human operator to " +
          "confirm the reason before doing anything.",
        inputSchema: z.object({
          jar: z.number().int().min(1).max(JAR_COUNT).describe("Which jar the batch came from."),
        }),
        annotations: { title: "Discard A Batch", destructiveHint: true, openWorldHint: false },
      },
      async ({ jar }, ctx) => {
        // ⚠️ The discriminator is `"elicit"`, not `"elicitation"` — the method
        // on the wire is `elicitation/create` but the reader's `kind` is not.
        // Guessing it cost one compile error, which is the cheap way to find out.
        // ⚠️ Two readers, two shapes. A sampling view wraps its payload in
        // `.result`; an elicitation view is FLATTENED — `action` and `content`
        // sit directly on it. Both cost one compile error to discover, which
        // is the cheapest way this project has found anything out.
        const view = inputResponse(ctx?.mcpReq?.inputResponses, "confirm");

        if (view.kind === "elicit") {
          if (view.action !== "accept") {
            return say(`The operator declined to confirm. Jar ${jar} was not touched.`);
          }
          const reason = String(
            (view.content as { reason?: unknown } | undefined)?.reason ?? "no reason given",
          );
          return say(`Batch from jar ${jar} discarded. Operator's reason: ${reason}`);
        }

        return inputRequired({
          requestState: await stateCodec.mint({ events: jar, askedAt: new Date().toISOString() }),
          inputRequests: {
            confirm: inputRequired.elicit({
              message: `Why is the batch from jar ${jar} being discarded?`,
              requestedSchema: {
                type: "object",
                properties: {
                  reason: { type: "string", description: "The reason for discarding." },
                },
                required: ["reason"],
              },
            }),
          },
        });
      },
    );
  },
  {
    serverInfo: { name: "the-kitchen", version: "1.0.0" },
    verboseLogs: true,
    /**
     * ⚠️ THE HOOK THAT MAKES THE HMAC LOAD-BEARING.
     *
     * Minting a signed state is only half the job. Without this, the SDK hands
     * the handler whatever string came back and `requestState()` returns it
     * unverified — the signature would be decoration.
     *
     * With it, the seam runs `verify` BEFORE the handler on every round, and
     * answers a frozen `-32602 Invalid or expired requestState` on failure.
     * The reason never reaches the wire, which is correct: an attacker probing
     * your state format should learn nothing from the error.
     */
    requestState: {
      // `ctx` is threaded through rather than dropped: the codec binds the
      // signature to the server context, so verifying without it would check a
      // MAC over different bytes than the one that was minted.
      verify: async (state, ctx) => stateCodec.verify(state, ctx),
    },
  },
);

/**
 * The same door lock as the pantry, and the same deliberate default: with
 * `MCP_SHARED_TOKEN` unset this runs OPEN, so a fresh clone of this repo works
 * with zero setup — and so project #6 does not have to write project #4's
 * "your own past projects are third-party services" section for a fourth time.
 */
const SHARED_TOKEN = process.env.MCP_SHARED_TOKEN;

const authedHandler = SHARED_TOKEN
  ? withMcpAuth(
      handler,
      async (_req, bearerToken) => {
        if (!bearerToken || bearerToken !== SHARED_TOKEN) return undefined;
        return { token: bearerToken, scopes: ["mcp:tools"], clientId: "mcp-agent-ledger-host" };
      },
      { required: true },
    )
  : handler;

export { authedHandler as GET, authedHandler as POST, authedHandler as DELETE };

export const runtime = "nodejs";
export const maxDuration = 60;

/** Unused, but keeps `PANTRY_JARS` imported for the jar-count assertion above. */
export const KITCHEN_JAR_COUNT = PANTRY_JARS.length;
