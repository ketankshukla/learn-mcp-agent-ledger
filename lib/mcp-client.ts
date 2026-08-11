/**
 * ============================================================================
 *  lib/mcp-client.ts  —  TALKING TO AN MCP SERVER, BY HAND
 * ============================================================================
 *
 * WHAT THIS FILE IS
 * -----------------
 * A *client* for the Model Context Protocol. Project #1 built the other half:
 * a **server** that sits there and waits. This is the thing that knocks on its
 * door.
 *
 * The whole protocol is ordinary HTTP POSTs carrying JSON. There is no magic,
 * no SDK required, no websocket. If you can `fetch`, you can speak MCP.
 *
 * Projects #2, #3 and #4 used exactly three of its messages:
 *
 *   1. `initialize`  — "Hi, I speak MCP. What are you?"        (the handshake)
 *   2. `tools/list`  — "What have you got?"                    (read the menu)
 *   3. `tools/call`  — "B4, please, with these settings."      (press a button)
 *
 * ---------------------------------------------------------------------------
 *  WHAT PROJECT #5 ADDS, AND WHY IT IS A BIGGER CHANGE THAN IT LOOKS
 * ---------------------------------------------------------------------------
 *
 * Four projects in, we had used ONE of MCP's five capabilities. This file
 * learns the other four, and they are not all the same size:
 *
 *   `resources/list`, `resources/read`   the server offers things to READ
 *   `prompts/list`,   `prompts/get`      the server offers RECIPES for asking
 *   `sampling/createMessage`             the server asks YOUR HOST to think
 *   `elicitation/create`                 the server asks YOUR USER a question
 *
 * The first four messages are more of the same shape: you ask, it answers.
 * You could add them in an afternoon.
 *
 * The last two REVERSE THE ARROW. The server is no longer a vending machine
 * answering requests; it is a party that can make requests of you. That is a
 * different relationship, and it needed a different transport.
 *
 * ---------------------------------------------------------------------------
 *  ⚠️ THE FINDING THAT SHAPED THIS FILE — VERIFIED ON THE WIRE, NOT RECALLED
 * ---------------------------------------------------------------------------
 *
 * Every tutorial about MCP sampling describes it as a server→client REQUEST:
 * the server pushes `sampling/createMessage` down the open connection, the
 * client answers on the same connection, the tool call resumes.
 *
 * That is real, it is what the 2025-era protocol does, and **it cannot work on
 * a serverless host.** We proved it rather than assuming it — a throwaway
 * server, a curl, and the SDK said so itself:
 *
 *     "Cannot request input (sampling/createMessage): the client on this
 *      2025-era connection did not declare the required capability (no client
 *      capabilities are available on this connection — per-request legacy
 *      serving cannot receive server-to-client requests)"
 *
 * The reason is structural, not a bug. A server→client request needs a
 * CONNECTION to travel down. Vercel does not have connections; it has short-
 * lived functions that may not even be the same machine twice. There is
 * nowhere for the push to go.
 *
 * The 2026-07-28 revision removes the server→client channel entirely and
 * replaces it with **multi-round-trip**: the server returns an `input_required`
 * result carrying the request, the client fulfils it, and the client CALLS THE
 * TOOL AGAIN with the answer attached.
 *
 *     round 1   →  tools/call
 *               ←  {"resultType":"input_required",
 *                   "inputRequests":{"k":{"method":"sampling/createMessage",…}},
 *                   "requestState":"…"}
 *               ·  the host runs the model
 *     round 2   →  tools/call  + params.inputResponses + params.requestState
 *               ←  {"resultType":"complete","content":[…]}
 *
 * A retry needs no connection at all — which is exactly why they changed it.
 * The protocol grew a stateless shape because everything is serverless now.
 *
 * ---------------------------------------------------------------------------
 *  TWO ERAS, AND THIS CLIENT SPEAKS BOTH
 * ---------------------------------------------------------------------------
 *
 * We cannot just move to the new era and forget the old one: project #1's
 * server is still live, still useful, and still speaks 2025. **Your own past
 * projects are third-party services** — project #4's lesson, and it applies to
 * protocol versions as much as to uptime.
 *
 * So `connect()` tries the modern era, and falls back to the legacy handshake
 * if the server does not know it. Which era won is recorded and surfaced in the
 * UI, because "why can't this server ask me to think?" should have a visible
 * answer rather than being a silent absence.
 *
 * THREE THINGS THAT WILL BITE YOU
 * -------------------------------
 *  1. LEGACY ONLY: the `Accept` header must list BOTH `application/json` AND
 *     `text/event-stream`. Omit either and you get a bare `406`.
 *
 *  2. LEGACY ONLY: the reply may be plain JSON *or* a Server-Sent Events
 *     stream. The same server can do either. `JSON.parse()` on an SSE body
 *     throws a very confusing error.
 *
 *  3. MODERN ONLY: every request needs an `Mcp-Method` header matching the
 *     body's method, and an `Mcp-Name` header when the params carry a `name`
 *     or `uri`. Omit them and you get `-32020` telling you, in as many words,
 *     that "the request headers and body disagree" — which is a genuinely good
 *     error message, and still took a round trip to discover.
 */

// ---------------------------------------------------------------------------
// Types — deliberately hand-written rather than imported from the MCP SDK.
//
// Why? Because the point of this file is that MCP is *just JSON*. If you can
// see the exact shape of the messages in TypeScript, the protocol stops being
// mysterious. Importing an SDK type would hide the very thing we're teaching.
// ---------------------------------------------------------------------------

/** A JSON Schema object, as it appears in an MCP `tools/list` response. */
export type JsonSchema = {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
};

/** One tool, exactly as an MCP server describes it. */
export type McpTool = {
  name: string;
  title?: string;
  /** The ONLY thing the model reads when deciding whether to use this tool. */
  description?: string;
  inputSchema: JsonSchema;
};

/**
 * ---- project #5 ----
 * One RESOURCE: a thing the server offers you to read.
 *
 * The distinction from a tool is worth holding onto, because it is easy to
 * blur: a tool is something the model DECIDES to invoke, and a resource is
 * something the HOST decides to put in front of it. Resources are addressed by
 * URI, they are read-only, and — crucially — reading one is not a decision the
 * model gets to make on its own.
 */
export type McpResource = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

/** The contents of one resource. Text or base64 blob. */
export type McpResourceContents = {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
};

/**
 * ---- project #5 ----
 * One PROMPT: a recipe the server offers for asking a good question.
 *
 * The least glamorous capability and quietly the most sensible. The people who
 * wrote the pantry server know how to phrase a pantry question better than
 * your host does — so instead of your host guessing, the server ships the
 * wording. It is a template, with named arguments, that expands into messages.
 */
export type McpPrompt = {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
};

export type McpPromptMessage = {
  role: "user" | "assistant";
  content: { type: string; text?: string; [key: string]: unknown };
};

/** One piece of a tool's answer. Servers can return several. */
export type McpContentBlock = {
  type: string;
  text?: string;
  [key: string]: unknown;
};

/** What comes back from `tools/call`. */
export type McpToolResult = {
  content?: McpContentBlock[];
  /** True when the server is reporting a failure rather than an answer. */
  isError?: boolean;
  structuredContent?: unknown;
};

/**
 * ---- project #5 ----
 * A `sampling/createMessage` request, as it arrives embedded in an
 * `input_required` result.
 *
 * Note what is here and what is NOT. There is no API key, no endpoint, no
 * account. The server is not making a model call; it is asking YOU to make one.
 * Everything it can express is a preference.
 */
export type SamplingParams = {
  messages: {
    role: "user" | "assistant";
    content: { type: string; text?: string; [key: string]: unknown };
  }[];
  /** The server's ceiling on the reply. The host clamps it anyway. */
  maxTokens?: number;
  systemPrompt?: string;
  /**
   * Which model the server would like. ⚠️ A PREFERENCE, NOT AN INSTRUCTION —
   * see `resolveModel` in lib/spend-gate.ts for why the host decides.
   */
  modelPreferences?: {
    hints?: { name?: string }[];
    costPriority?: number;
    speedPriority?: number;
    intelligencePriority?: number;
  };
  [key: string]: unknown;
};

/** What a host hands back for a sampling request. */
export type SamplingResult = {
  role: "assistant";
  content: { type: "text"; text: string };
  model: string;
  stopReason?: string;
};

/**
 * What the HOST decides to do about one sampling request.
 *
 * `refused` is a first-class outcome rather than an exception, because a
 * refusal is a normal, expected, correct thing for a host to do — it is the
 * entire point of project #5 — and modelling it as an error would push it into
 * a `catch` block alongside genuine transport failures.
 */
export type SamplingOutcome =
  | { kind: "answered"; result: SamplingResult }
  | { kind: "refused"; reason: string };

/** Called by this client whenever a server asks the host to think. */
export type SamplingHandler = (request: {
  /** The server-assigned key this request is filed under. */
  key: string;
  params: SamplingParams;
  serverKey: string;
  toolName: string;
  /** Which round of the multi-round-trip this is. 1 is the first ask. */
  round: number;
}) => Promise<SamplingOutcome>;

/** How to reach one MCP server. */
export type McpServerConfig = {
  /**
   * Short, stable key used to namespace this server's tools so two servers
   * can both have a tool called `search` without colliding. See lib/servers.ts.
   *
   * ---- project #5 ----
   * It is now also the key the LEDGER is grouped by, and the key a spend
   * ceiling is looked up by. "Which server cost me money" is answerable
   * because this string already existed.
   */
  key: string;
  /** Human-friendly name, shown in the UI. */
  label: string;
  /** The endpoint, e.g. https://example.vercel.app/api/mcp */
  url: string;
  /**
   * Optional shared bearer token. The HOST holds this — never the browser.
   * (See lib/servers.ts for where it comes from.)
   */
  bearerToken?: string;
  /**
   * Tool names (as the SERVER calls them, un-namespaced) that this host
   * refuses to put in front of the model, even though the server advertises
   * them. See the long comment in lib/servers.ts: a host curates its toolbox.
   */
  excludeTools?: string[];
};

/** Which protocol era a connection ended up on. */
export type McpEra = "2026-07-28" | "legacy";

// ---------------------------------------------------------------------------
// Protocol constants — the exact strings, verified against the SDK on disk.
// ---------------------------------------------------------------------------

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const LEGACY_PROTOCOL_VERSION = "2025-06-18";

/**
 * The per-request envelope keys.
 *
 * These are what make the modern era stateless: instead of a handshake
 * establishing who you are once, EVERY request re-states it. That is more
 * bytes on the wire and no session to lose — which is the right trade when
 * your "session" would otherwise have to survive a function cold-start.
 */
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

const CLIENT_INFO = { name: "learn-mcp-agent-ledger", version: "1.0.0" };

/**
 * ⚠️ THE MOST IMPORTANT OBJECT IN THIS FILE.
 *
 * This is the host declaring, on every single request, that it is willing to
 * run model calls on the server's behalf. Delete `sampling` and every
 * sampling request from every server fails with `-32021` — verified, not
 * assumed.
 *
 * Which means the danger this whole project is about is OPT-IN. A host that
 * never sends this line cannot be asked to spend anything, ever. That is worth
 * knowing before you copy this file into something of your own: the safest
 * configuration is one character shorter than the useful one.
 */
const CLIENT_CAPABILITIES = { sampling: {}, elicitation: {} };

// ---------------------------------------------------------------------------
// The one low-level function everything else is built on.
// ---------------------------------------------------------------------------

/**
 * A JSON-RPC 2.0 error, as returned in the `error` field of an MCP response.
 * We throw this rather than returning it so callers can't forget to check.
 */
export class McpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly serverKey?: string,
  ) {
    super(message);
    this.name = "McpError";
  }
}

/**
 * Read an MCP response body, whichever of the two shapes it arrived in.
 *
 * Plain JSON:
 *     {"jsonrpc":"2.0","id":1,"result":{...}}
 *
 * Server-Sent Events:
 *     event: message
 *     data: {"jsonrpc":"2.0","id":1,"result":{...}}
 *
 * SSE exists so a server can push progress updates during a slow tool call and
 * *then* send the result. That means the payload we want is the LAST `data:`
 * line, not the first — earlier ones may be progress notifications.
 *
 * The modern era always replies in plain JSON, so this only earns its keep on
 * legacy connections. It stays because those connections still exist.
 */
function parseMcpBody(raw: string): unknown {
  const trimmed = raw.trim();

  // Not SSE framing? Then it's plain JSON. Easy path.
  if (!trimmed.startsWith("event:") && !trimmed.startsWith("data:")) {
    return JSON.parse(trimmed);
  }

  // SSE. Strip the framing and keep the last data payload.
  const dataLines = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0);

  if (dataLines.length === 0) {
    throw new McpError(
      `MCP replied with an SSE stream containing no data lines: ${raw.slice(0, 200)}`,
    );
  }

  return JSON.parse(dataLines[dataLines.length - 1]);
}

/** An `input_required` result, exactly as it appears on the wire. */
type InputRequiredResult = {
  resultType: "input_required";
  inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
  /**
   * ⚠️ Opaque server state. We echo it back byte for byte and never read it.
   * See the note at the bottom of lib/spend-gate.ts about why the SERVER must
   * treat this as attacker-controlled input when it comes home.
   */
  requestState?: string;
};

function isInputRequired(result: unknown): result is InputRequiredResult {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { resultType?: string }).resultType === "input_required"
  );
}

// ---------------------------------------------------------------------------
// The connection.
// ---------------------------------------------------------------------------

/**
 * A live conversation with one MCP server.
 *
 * Usage:
 *     const conn = new McpConnection({ key: "kitchen", label: "...", url: "..." });
 *     await conn.connect();          // negotiate an era
 *     const tools = await conn.listTools();
 *     const result = await conn.callTool("summarise_week", {}, { onSampling });
 */
export class McpConnection {
  /**
   * Some LEGACY MCP servers are *stateful*: they hand you a session id on
   * `initialize` and expect it echoed on every later request. Some are
   * *stateless* and never send one. You must handle both — hence
   * `| undefined` rather than a required field.
   *
   * The modern era has no sessions at all, which is the point of it.
   */
  private sessionId: string | undefined;

  /** Monotonic JSON-RPC request id. Every request needs a unique one. */
  private nextId = 1;

  private connected = false;

  /** Which era this connection settled on. Surfaced in the UI. */
  private negotiatedEra: McpEra = MODERN_PROTOCOL_VERSION;

  /** What the server said it can do. Populated on connect. */
  private serverCapabilities: Record<string, unknown> = {};

  constructor(readonly config: McpServerConfig) {}

  get era(): McpEra {
    return this.negotiatedEra;
  }

  get capabilities(): Record<string, unknown> {
    return this.serverCapabilities;
  }

  /** Headers every request needs. */
  private headers(method?: string, name?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // ⚠️ BOTH values. Drop either on a legacy server and you get a bare 406
      // with no hint why. Harmless on the modern era.
      Accept: "application/json, text/event-stream",
    };

    if (this.negotiatedEra === MODERN_PROTOCOL_VERSION) {
      // ⚠️ The 2026-07-28 transport requires the method — and, when the params
      // carry a name or uri, that too — to be repeated in HTTP headers. It
      // lets a proxy route and authorize a call without parsing the body,
      // which is a sensible design and a completely silent failure if you
      // forget it. `-32020`, "the request headers and body disagree".
      if (method) headers["Mcp-Method"] = method;
      if (name) headers["Mcp-Name"] = name;
    } else {
      // Servers use this to negotiate behaviour. Harmless if ignored.
      headers["MCP-Protocol-Version"] = LEGACY_PROTOCOL_VERSION;
      if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    }

    // Shared-secret auth. This runs SERVER-SIDE ONLY — the token comes from an
    // env var in a route handler and never reaches the browser.
    if (this.config.bearerToken) {
      headers["Authorization"] = `Bearer ${this.config.bearerToken}`;
    }

    return headers;
  }

  /**
   * Attach the per-request envelope on the modern era.
   *
   * This is the whole of "who am I and what can I do", re-sent every time. On
   * legacy connections it is omitted — that information was established once,
   * during the handshake, and lives in the session.
   */
  private withEnvelope(params: Record<string, unknown> = {}): Record<string, unknown> {
    if (this.negotiatedEra !== MODERN_PROTOCOL_VERSION) return params;
    const existingMeta = (params._meta as Record<string, unknown>) ?? {};
    return {
      ...params,
      _meta: {
        ...existingMeta,
        [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
        [META_CLIENT_INFO]: CLIENT_INFO,
        [META_CLIENT_CAPABILITIES]: CLIENT_CAPABILITIES,
      },
    };
  }

  /**
   * Send one JSON-RPC request and return its `result`.
   * Throws McpError on a protocol-level failure.
   */
  private async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const body = this.withEnvelope(params ?? {});

    // `name` for tools and prompts, `uri` for resources — whichever the params
    // happen to carry.
    const routingName =
      (typeof body.name === "string" && body.name) ||
      (typeof body.uri === "string" && body.uri) ||
      undefined;

    const response = await fetch(this.config.url, {
      method: "POST",
      headers: this.headers(method, routingName),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: body }),
    });

    // The session id arrives in a HEADER, not the body. Easy to miss.
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession) this.sessionId = returnedSession;

    const raw = await response.text();

    if (!response.ok) {
      // 401 here means the bearer token was wrong or missing.
      // 406 means the Accept header was wrong (see above).
      throw new McpError(
        `${this.config.key}: HTTP ${response.status} from ${this.config.url} — ${raw.slice(0, 300)}`,
        response.status,
        this.config.key,
      );
    }

    const parsed = parseMcpBody(raw) as {
      result?: T;
      error?: { code: number; message: string };
    };

    if (parsed.error) {
      throw new McpError(
        `${this.config.key}: ${parsed.error.message}`,
        parsed.error.code,
        this.config.key,
      );
    }

    return parsed.result as T;
  }

  /**
   * Send a JSON-RPC *notification* — a message with no `id`, to which the
   * server sends no reply. Used for `notifications/initialized`.
   */
  private async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await fetch(this.config.url, {
      method: "POST",
      headers: this.headers(method),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
    });
  }

  /**
   * STEP 1 — the handshake, or the absence of one.
   *
   * ---------------------------------------------------------------------
   *  ERA NEGOTIATION, AND WHY IT IS A TRY/CATCH RATHER THAN A CONFIG FLAG
   * ---------------------------------------------------------------------
   *
   *  We could put `era: "legacy"` in lib/servers.ts next to project #1's URL
   *  and be done. We don't, for the reason project #4 wrote down in part 7:
   *  **your own past projects are third-party services.** You do not get to
   *  know what version somebody else is running — you get to ask.
   *
   *  So: try `server/discover`, which only the modern era answers. If that
   *  fails for any reason, fall back to `initialize`. One extra round trip on
   *  legacy servers, and it is worth it — the alternative is a hard-coded fact
   *  about somebody else's deployment that silently rots.
   */
  async connect(): Promise<{ name: string; version: string; era: McpEra }> {
    // ---- Try the modern era first. --------------------------------------
    this.negotiatedEra = MODERN_PROTOCOL_VERSION;
    try {
      const result = await this.rpc<{
        supportedVersions?: string[];
        capabilities?: Record<string, unknown>;
      }>("server/discover");

      this.serverCapabilities = result.capabilities ?? {};
      this.connected = true;
      return { name: this.config.label, version: MODERN_PROTOCOL_VERSION, era: "2026-07-28" };
    } catch {
      // Not a modern server, or it doesn't implement discover. Fall through.
      // Deliberately swallowed: a failure here is a NEGOTIATION OUTCOME, not
      // an error. The legacy attempt below is what decides whether this server
      // is reachable at all, and its error is the one worth surfacing.
    }

    // ---- Fall back to the 2025-era handshake. ---------------------------
    this.negotiatedEra = "legacy";
    this.sessionId = undefined;
    this.nextId = 1;

    const result = await this.rpc<{
      protocolVersion: string;
      capabilities?: Record<string, unknown>;
      serverInfo: { name: string; version: string };
    }>("initialize", {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      // Declared, and on this era it will not be honoured for sampling — see
      // the header note. Sent anyway, because it costs nothing and it is true.
      capabilities: CLIENT_CAPABILITIES,
      clientInfo: CLIENT_INFO,
    });

    await this.notify("notifications/initialized");
    this.serverCapabilities = result.capabilities ?? {};
    this.connected = true;

    return { ...result.serverInfo, era: "legacy" };
  }

  private async ensureConnected() {
    if (!this.connected) await this.connect();
  }

  /** STEP 2 — read the menu. */
  async listTools(): Promise<McpTool[]> {
    await this.ensureConnected();
    const result = await this.rpc<{ tools: McpTool[] }>("tools/list");
    return result.tools ?? [];
  }

  // -------------------------------------------------------------------
  //  ---- project #5: the read-only half of the protocol ----
  //
  //  Both of these are ordinary request/response messages. They are in this
  //  file to make one point: three of MCP's five capabilities are the SAME
  //  SHAPE as the one you already knew. The protocol is not five hard things.
  //  It is four easy things and one that reverses an arrow.
  // -------------------------------------------------------------------

  /** Everything this server offers you to read. */
  async listResources(): Promise<McpResource[]> {
    await this.ensureConnected();
    try {
      const result = await this.rpc<{ resources: McpResource[] }>("resources/list");
      return result.resources ?? [];
    } catch (error) {
      // A server with no resources answers `-32601 Method not found` rather
      // than an empty list. That is not a failure — it is a server that
      // doesn't do this. Treat it as "none" so one plain server cannot make
      // the whole toolbox look broken. (Same instinct as `Promise.allSettled`
      // in lib/toolbox.ts.)
      if (error instanceof McpError && error.code === -32601) return [];
      throw error;
    }
  }

  /** Read one resource by URI. */
  async readResource(uri: string): Promise<McpResourceContents[]> {
    await this.ensureConnected();
    const result = await this.rpc<{ contents: McpResourceContents[] }>("resources/read", { uri });
    return result.contents ?? [];
  }

  /** Every recipe this server offers for asking it something. */
  async listPrompts(): Promise<McpPrompt[]> {
    await this.ensureConnected();
    try {
      const result = await this.rpc<{ prompts: McpPrompt[] }>("prompts/list");
      return result.prompts ?? [];
    } catch (error) {
      if (error instanceof McpError && error.code === -32601) return [];
      throw error;
    }
  }

  /** Expand one prompt template into messages. */
  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<{ description?: string; messages: McpPromptMessage[] }> {
    await this.ensureConnected();
    const result = await this.rpc<{ description?: string; messages: McpPromptMessage[] }>(
      "prompts/get",
      { name, arguments: args },
    );
    return { description: result.description, messages: result.messages ?? [] };
  }

  /**
   * ===================================================================
   *  STEP 3 — press a button. Now with the arrow that points back.
   * ===================================================================
   *
   *  Note what does NOT happen here: we don't validate `args`. The server's
   *  Zod schema does that for free and returns a readable error the model can
   *  act on. Duplicating validation client-side would only let the two drift.
   *
   *  What DOES happen, and is new: if the server answers `input_required`
   *  instead of a result, this loops. It fulfils whatever the server asked
   *  for — running a model call, which costs money and therefore goes past the
   *  spend gate — and calls the tool again with the answer attached.
   *
   *  ⚠️ THE LOOP IS BOUNDED, and that bound is a seatbelt, not a formality.
   *  Every round is a real HTTP request AND potentially a real model call. A
   *  server that answers `input_required` unconditionally would otherwise be
   *  an infinite loop that bills you on every pass. `MAX_ROUNDS` is the same
   *  instinct as `MAX_ITERATIONS` in the agent loop, one layer down.
   */
  async callTool(
    name: string,
    args: unknown,
    options: {
      onSampling?: SamplingHandler;
      /** Called when a server asks the USER something. Phase 4. */
      onElicit?: (request: {
        key: string;
        params: Record<string, unknown>;
        serverKey: string;
        toolName: string;
      }) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>;
    } = {},
  ): Promise<McpToolResult> {
    await this.ensureConnected();

    const MAX_ROUNDS = 4;

    let inputResponses: Record<string, unknown> | undefined;
    let requestState: string | undefined;

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const params: Record<string, unknown> = { name, arguments: args };
      // ⚠️ TOP-LEVEL members of `params`, not inside `_meta`. Verified on the
      // wire; the SDK lifts them out of `params` before the handler sees them.
      if (inputResponses) params.inputResponses = inputResponses;
      if (requestState !== undefined) params.requestState = requestState;

      const result = await this.rpc<McpToolResult | InputRequiredResult>("tools/call", params);

      if (!isInputRequired(result)) return result as McpToolResult;

      // -----------------------------------------------------------------
      //  THE ARROW POINTS BACK. The server wants something from us.
      // -----------------------------------------------------------------
      const requests = result.inputRequests ?? {};
      requestState = result.requestState;
      const responses: Record<string, unknown> = {};

      for (const [key, request] of Object.entries(requests)) {
        if (request.method === "sampling/createMessage") {
          if (!options.onSampling) {
            // We advertised `sampling` in our capabilities and then had no
            // handler. That is our bug, not the server's, and it must be loud
            // — a silent skip here would look exactly like a server that
            // decided not to ask.
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    `The server "${this.config.key}" asked this host to run a model call, but no ` +
                    `sampling handler was supplied to callTool(). This is a host bug.`,
                },
              ],
            };
          }

          const outcome = await options.onSampling({
            key,
            params: request.params as unknown as SamplingParams,
            serverKey: this.config.key,
            toolName: name,
            round,
          });

          // ⚠️ THE REFUSAL PATH, and it is the whole demo.
          //
          // There is no "declined" shape for a sampling result — elicitation
          // has one, sampling does not. So the host refuses by simply NOT
          // RETRYING: we abandon the multi-round-trip and hand the agent a
          // tool result explaining what happened.
          //
          // Which means a refusal costs exactly one HTTP round trip and zero
          // tokens. The cheapest thing this host can do is say no.
          if (outcome.kind === "refused") {
            return {
              isError: true,
              content: [{ type: "text", text: outcome.reason }],
            };
          }

          responses[key] = outcome.result;
          continue;
        }

        if (request.method === "elicitation/create") {
          if (!options.onElicit) {
            responses[key] = { action: "decline" };
            continue;
          }
          responses[key] = await options.onElicit({
            key,
            params: request.params,
            serverKey: this.config.key,
            toolName: name,
          });
          continue;
        }

        // `roots/list` and anything else we don't implement. Declining beats
        // throwing: the server asked politely for something optional and can
        // carry on without it.
        responses[key] = {};
      }

      inputResponses = responses;
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `The server "${this.config.key}" kept asking for more input and never returned a ` +
            `result (${MAX_ROUNDS} rounds). Stopped deliberately rather than looping.`,
        },
      ],
    };
  }
}

/**
 * Flatten an MCP tool result into the plain string the Claude API wants back
 * as a `tool_result`.
 *
 * MCP returns `content: [{type:"text", text:"..."}, ...]` — a list of typed
 * parts, because a tool could return an image or embedded resource too. The
 * Claude API's `tool_result` block takes a string (or its own block list). For
 * a teaching project, joining the text parts is exactly right.
 */
export function mcpResultToText(result: McpToolResult): string {
  const parts = (result.content ?? [])
    .map((block) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`))
    .filter(Boolean);

  if (parts.length === 0) {
    // A tool that legitimately returns nothing still needs to say *something*,
    // or the model is left staring at an empty string wondering what happened.
    return result.isError ? "(tool reported an error with no message)" : "(no output)";
  }

  return parts.join("\n");
}

/** Flatten resource contents into text the model can read. */
export function resourceToText(contents: McpResourceContents[]): string {
  const parts = contents.map((c) => c.text ?? (c.blob ? `[binary ${c.mimeType ?? "blob"}]` : ""));
  return parts.filter(Boolean).join("\n") || "(empty resource)";
}
