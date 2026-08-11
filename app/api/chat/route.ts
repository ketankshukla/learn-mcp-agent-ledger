/**
 * ============================================================================
 *  app/api/chat/route.ts  —  start a run
 * ============================================================================
 *
 * ⚠️ THE SECURITY POINT
 * ---------------------
 * `ANTHROPIC_API_KEY` and `DATABASE_URL` are read HERE, inside a route handler
 * that runs on the server and is never sent to the browser. That is the entire
 * reason this file exists separately from the chat component. A browser cannot
 * keep a secret; a key in a client component is compiled into the bundle,
 * served to every visitor, and scraped within hours.
 *
 * ---------------------------------------------------------------------------
 *  WHY THIS FILE GOT SHORTER IN PROJECT #4
 * ---------------------------------------------------------------------------
 *
 * Project #3's version of this handler drove the agent loop itself: it called
 * `runAgentLoop`, wrote each event to Postgres, watched for the pause, and
 * persisted the run. About seventy lines of real logic.
 *
 * All of that now lives in lib/run-driver.ts, and this file does three things:
 * work out which conversation this is, start the driver, and turn its events
 * into bytes on a wire.
 *
 * That was not a tidiness exercise. Project #3 shipped an empty trace because
 * a route handler and a terminal script had each grown their own copy of the
 * "drive and persist" logic and one of them forgot a step. Project #4 has four
 * callers who need that logic. One copy, four callers.
 *
 * ---------------------------------------------------------------------------
 *  THE REQUEST CAN STILL END WITHOUT THE RUN BEING FINISHED
 * ---------------------------------------------------------------------------
 *
 * When the driver yields `approval_required`, the HTTP response completes and
 * the serverless function is free to be frozen or destroyed. The agent's whole
 * state — now including any sub-agents frozen mid-task — is a row in Postgres,
 * and the only thing that can restart it is a fresh POST to /api/resume.
 *
 * Holding the connection open and awaiting a click would work in development,
 * work for fast clicks in staging, and time out in production for exactly the
 * decisions people thought hardest about.
 */

import { MODEL } from "@/lib/agent-loop";
import { startRun, stripState } from "@/lib/run-driver";
import { isDatabaseConfigured } from "@/lib/db";
import {
  appendChatMessage,
  conversationExists,
  createConversation,
  createRun,
  finishRun,
  getConversationHistory,
} from "@/lib/runs";
import type Anthropic from "@anthropic-ai/sdk";

/** Node runtime: the MCP client fetches arbitrary hosts and we talk to Postgres. */
export const runtime = "nodejs";
/**
 * The loop makes several API calls, and with a crew it makes several agents'
 * worth of them. Sixty seconds is the platform ceiling on this plan — which is
 * exactly why the pause has to end the request rather than wait inside it.
 */
export const maxDuration = 60;

type ChatRequestBody = {
  conversationId?: string;
  message?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Let the agent hire help? The UI exposes this as a toggle, so you can watch the difference. */
  delegate?: boolean;
};

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return Response.json(
      {
        error:
          "DATABASE_URL is not set. Run `npx vercel env pull .env.local` and restart the dev server.",
      },
      { status: 500 },
    );
  }

  let body: ChatRequestBody;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  const prompt = (body.message ?? "").trim();
  if (!prompt) {
    return Response.json({ error: "No message provided." }, { status: 400 });
  }

  const effort = body.effort ?? "medium";
  const delegate = body.delegate ?? true;

  // The browser sends a conversation ID and one sentence — never the history.
  // The database is the source of truth for what was said, which means a
  // refresh, a second tab, or a different device all see the same conversation.
  let conversationId = body.conversationId ?? "";
  if (!conversationId || !(await conversationExists(conversationId))) {
    conversationId = await createConversation(prompt.slice(0, 80));
  }

  const history = await getConversationHistory(conversationId);
  const messages: Anthropic.MessageParam[] = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user" as const, content: prompt },
  ];

  await appendChatMessage(conversationId, "user", prompt);

  const runId = await createRun({ conversationId, prompt, model: MODEL, effort, messages });

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => {
        controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };

      try {
        for await (const event of startRun({
          runId,
          conversationId,
          messages,
          options: { effort, delegate, stream: true },
        })) {
          send(stripState(event));
        }
      } catch (error) {
        const message = (error as Error).message;
        await finishRun({ runId, status: "error", detail: message }).catch(() => {});
        send({ type: "error", message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      // Stops proxies buffering the response and destroying the point of
      // streaming.
      "X-Accel-Buffering": "no",
    },
  });
}
