/**
 * ============================================================================
 *  lib/toolbox.ts  —  PHASE 5: one shelf, many servers
 * ============================================================================
 *
 * Connects to every configured MCP server, collects their tools, namespaces
 * them, and hands back a single combined toolbox plus a dispatcher that knows
 * which server each tool actually lives on.
 *
 * This is what makes the app a HOST rather than a client. From the agent
 * loop's point of view there is one flat list of tools; the fact that they
 * come from three different machines on three different domains is this
 * file's problem, not the loop's.
 *
 * ⚠️ SERVER-SIDE ONLY.
 */

import {
  McpConnection,
  mcpResultToText,
  resourceToText,
  type McpEra,
  type McpPrompt,
  type McpResource,
  type McpServerConfig,
  type SamplingHandler,
} from "./mcp-client";
import {
  namespaceTools,
  parseToolName,
  resolveTool,
  type NamespacedTool,
} from "./tool-translation";

export type ServerStatus = {
  key: string;
  label: string;
  url: string;
  ok: boolean;
  toolCount: number;
  /** Tools this server offered that the host chose not to expose. */
  excluded?: string[];
  /** Populated when `ok` is false. */
  error?: string;
  // ---- project #5 ----
  /**
   * Which protocol era this connection negotiated.
   *
   * Surfaced rather than hidden because it is load-bearing: a server on the
   * legacy era **cannot ask this host to think**, no matter what it wants. If
   * sampling silently doesn't happen, this field is the answer to why.
   */
  era?: McpEra;
  resourceCount?: number;
  promptCount?: number;
};

/** A resource, tagged with which server offers it. */
export type NamespacedResource = McpResource & { serverKey: string; serverLabel: string };
/** A prompt, tagged with which server offers it. */
export type NamespacedPrompt = McpPrompt & { serverKey: string; serverLabel: string };

/** Options a caller may thread down into a single tool call. */
export type DispatchOptions = {
  /**
   * What to do when the server asks this host to run a model call.
   *
   * Optional, and its absence is meaningful: a caller that supplies no handler
   * is a host that will not spend. `npm run mcp:list` deliberately passes
   * nothing, which is why listing tools can never cost money.
   */
  onSampling?: SamplingHandler;
};

export type Toolbox = {
  /** Every tool from every server that answered, namespaced. */
  tools: NamespacedTool[];
  /** Per-server connection report — the UI shows this. */
  servers: ServerStatus[];
  // ---- project #5 ----
  /** Everything every server offers to READ. */
  resources: NamespacedResource[];
  /** Every RECIPE every server offers for asking it something. */
  prompts: NamespacedPrompt[];
  /**
   * Run a namespaced tool call against whichever server owns it.
   * Never throws: a failure comes back as text with `isError`, because the
   * model can read text and recover, but it can't recover from an exception.
   */
  dispatch: (
    namespacedName: string,
    args: unknown,
    options?: DispatchOptions,
  ) => Promise<{ text: string; isError: boolean }>;
  /** Read one resource, by uri. Free — no model involved. */
  readResource: (uri: string) => Promise<{ text: string; isError: boolean }>;
  /** Expand one server-supplied prompt template. Free. */
  getPrompt: (
    serverKey: string,
    name: string,
    args?: Record<string, string>,
  ) => Promise<{ text: string; isError: boolean }>;
};

/**
 * Connect to all servers and build the combined toolbox.
 *
 * Note `Promise.allSettled`, not `Promise.all`. If one server is down, the
 * host should still work with the others — an agent that refuses to do
 * anything because a single unrelated server is asleep is a bad agent. The
 * failure is recorded in `servers` and surfaced in the UI.
 */
export async function buildToolbox(configs: McpServerConfig[]): Promise<Toolbox> {
  const connections = new Map<string, McpConnection>();

  const results = await Promise.allSettled(
    configs.map(async (config) => {
      const conn = new McpConnection(config);
      const tools = await conn.listTools();
      connections.set(config.key, conn);
      // ---- project #5 ----
      // Resources and prompts are fetched alongside tools, and `allSettled`
      // again: a server that offers tools but no resources answers `-32601`,
      // which `listResources` turns into an empty list. One capability being
      // absent must never cost you the ones that are present.
      const [resources, prompts] = await Promise.all([
        conn.listResources().catch(() => []),
        conn.listPrompts().catch(() => []),
      ]);
      return { config, tools, resources, prompts, era: conn.era };
    }),
  );

  const tools: NamespacedTool[] = [];
  const resources: NamespacedResource[] = [];
  const prompts: NamespacedPrompt[] = [];
  const servers: ServerStatus[] = [];

  results.forEach((result, index) => {
    const config = configs[index];

    if (result.status === "fulfilled") {
      for (const resource of result.value.resources) {
        resources.push({ ...resource, serverKey: config.key, serverLabel: config.label });
      }
      for (const prompt of result.value.prompts) {
        prompts.push({ ...prompt, serverKey: config.key, serverLabel: config.label });
      }
      // The host curates. A server advertising a tool is an offer, not an
      // instruction — see the long comment in lib/servers.ts about why the
      // legacy server's `cookie_jar` is dropped here.
      const exclude = new Set(config.excludeTools ?? []);
      const offered = result.value.tools;
      const kept = offered.filter((tool) => !exclude.has(tool.name));
      const dropped = offered
        .filter((tool) => exclude.has(tool.name))
        .map((tool) => tool.name);

      const namespaced = namespaceTools(config.key, config.label, kept);
      tools.push(...namespaced);
      servers.push({
        key: config.key,
        label: config.label,
        url: config.url,
        ok: true,
        toolCount: namespaced.length,
        excluded: dropped.length > 0 ? dropped : undefined,
        era: result.value.era,
        resourceCount: result.value.resources.length,
        promptCount: result.value.prompts.length,
      });
    } else {
      servers.push({
        key: config.key,
        label: config.label,
        url: config.url,
        ok: false,
        toolCount: 0,
        error: (result.reason as Error)?.message ?? String(result.reason),
      });
    }
  });

  async function dispatch(
    namespacedName: string,
    args: unknown,
    options: DispatchOptions = {},
  ) {
    // 1. Which server does this belong to?
    const parsed = parseToolName(namespacedName);
    const entry = resolveTool(tools, namespacedName);

    if (!parsed || !entry) {
      // The model asked for a tool that doesn't exist. This genuinely happens
      // — usually a near-miss on the name. Telling it so, in plain English,
      // lets it correct itself on the next iteration.
      return {
        text: `No tool named "${namespacedName}" is connected. Available tools: ${tools
          .map((t) => t.namespacedName)
          .join(", ")}`,
        isError: true,
      };
    }

    const conn = connections.get(entry.serverKey);
    if (!conn) {
      return {
        text: `The server "${entry.serverLabel}" is not connected right now.`,
        isError: true,
      };
    }

    // 2. Call it under its ORIGINAL name. The server has never heard of our
    //    namespace prefix and would reject `cookiejar__roll_dice`.
    //
    //    ---- project #5 ----
    //    `onSampling` rides along. If the server answers `input_required`
    //    instead of a result, the client handles the whole multi-round-trip
    //    inside this one call — which is why nothing above this line, and
    //    nothing in the agent loop, had to learn what sampling is.
    try {
      const result = await conn.callTool(entry.originalName, args, {
        onSampling: options.onSampling,
      });
      return { text: mcpResultToText(result), isError: Boolean(result.isError) };
    } catch (error) {
      // A transport-level failure (network, 401, 500). Hand it back as text
      // so the model can decide whether to try something else.
      return {
        text: `Calling ${namespacedName} failed: ${(error as Error).message}`,
        isError: true,
      };
    }
  }

  /**
   * ---- project #5 ----
   * Read one resource. Note it is addressed by URI, not by server — a URI is
   * globally unique, which is the point of using them.
   */
  async function readResource(uri: string) {
    const entry = resources.find((r) => r.uri === uri);
    const conn = entry ? connections.get(entry.serverKey) : undefined;
    if (!entry || !conn) {
      return {
        text: `No resource with uri "${uri}" is available. Offered: ${
          resources.map((r) => r.uri).join(", ") || "none"
        }`,
        isError: true,
      };
    }
    try {
      return { text: resourceToText(await conn.readResource(uri)), isError: false };
    } catch (error) {
      return { text: `Reading ${uri} failed: ${(error as Error).message}`, isError: true };
    }
  }

  /**
   * Expand a server's prompt template into text.
   *
   * ⚠️ Returned as TEXT for the host to look at — deliberately not spliced
   * straight into the model's conversation. A server-supplied prompt is an
   * OFFER, and a host that pipes offers directly into its own model has built
   * a prompt-injection channel with good manners.
   */
  async function getPrompt(serverKey: string, name: string, args: Record<string, string> = {}) {
    const conn = connections.get(serverKey);
    if (!conn) return { text: `No server "${serverKey}" is connected.`, isError: true };
    try {
      const result = await conn.getPrompt(name, args);
      const text = result.messages
        .map((m) => `[${m.role}] ${m.content.text ?? JSON.stringify(m.content)}`)
        .join("\n\n");
      return { text: result.description ? `${result.description}\n\n${text}` : text, isError: false };
    } catch (error) {
      return { text: `Getting prompt ${name} failed: ${(error as Error).message}`, isError: true };
    }
  }

  return { tools, servers, resources, prompts, dispatch, readResource, getPrompt };
}
