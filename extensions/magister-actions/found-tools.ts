import { jsonResult } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";

/**
 * Found Magister actions: the finder and the invoker.
 *
 * An action whose contract delivery is "found" is in neither the tool list nor
 * the prompt (gateway/app/actions/schema_delivery.py). The model asks
 * `magister_find` for what it wants to do and gets the best matches with their
 * descriptions, and the best match's input schema; `magister_use` then runs one by name through
 * that action's own tool, so policy, approvals, cards, idempotency and the
 * ledger are exactly those of a direct call. Nothing found enters the tool
 * list, so the provider's cached prefix stays the same for the whole session.
 *
 * Both tools carry `foundToolCatalog`: the run's delivery plan fills it with
 * the found actions that survived this run's tool policy
 * (src/agents/tool-schema-deferral.ts), so neither can reach an action the run
 * denies. A run without both tools ships found actions eagerly instead.
 */

export const FIND_TOOL_NAME = "magister_find";
export const USE_TOOL_NAME = "magister_use";

const FIND_DEFAULT_LIMIT = 4;
const FIND_MAX_LIMIT = 8;
const MAX_QUERY_CHARS = 500;
const TOOL_PREFIX = "magister_";

/** A tool's result, and its progress callback as the agent loop passes it. */
type ToolResult = ReturnType<typeof jsonResult>;

/**
 * A find result as compact JSON. Every find result is new, uncached input on
 * the model's next call, so it carries no indentation and one schema: four
 * pretty-printed schemas a find made chats that needed a found action dearer
 * than tool_describe's single schema (lane A/B on GPT-6.2 Sol, 2026-12-21).
 */
function compactResult(payload: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
}
type ToolUpdate = (update: ToolResult) => void;

type CatalogTool = {
  name: string;
  description?: string;
  parameters?: unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: ToolUpdate,
  ): Promise<ToolResult>;
};

type Catalog = Map<string, CatalogTool>;

/**
 * The Gateway's ranking of `actions` (contract action names) for `query`, best
 * first, or null when it cannot answer; the caller then ranks by keywords.
 */
export type RankActions = (
  query: string,
  actions: readonly string[],
  limit: number,
) => Promise<string[] | null>;

export function actionNameOf(toolName: string): string {
  return toolName.startsWith(TOOL_PREFIX) ? toolName.slice(TOOL_PREFIX.length) : toolName;
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 1);
}

/** Action names ranked by how many of the query's words their name and description hold (name counts double). */
export function rankByKeywords(
  entries: ReadonlyArray<{ action: string; description?: string }>,
  query: string,
  limit: number,
): string[] {
  const wanted = new Set(words(query));
  return entries
    .map((entry) => {
      const name = new Set(words(entry.action));
      const text = new Set(words(entry.description ?? ""));
      let score = 0;
      for (const word of wanted) {
        score += (name.has(word) ? 2 : 0) + (text.has(word) ? 1 : 0);
      }
      return { action: entry.action, score };
    })
    .filter((hit) => hit.score > 0)
    .toSorted((a, b) => b.score - a.score || a.action.localeCompare(b.action))
    .slice(0, limit)
    .map((hit) => hit.action);
}

/**
 * The best `limit` actions among `entries` for `query`: an exact name first,
 * then the Gateway's ranking, then keywords when it cannot answer.
 */
export async function rankActions(
  entries: ReadonlyArray<{ action: string; description?: string }>,
  query: string,
  limit: number,
  rank: RankActions | undefined,
): Promise<string[]> {
  const known = new Set(entries.map((entry) => entry.action));
  const exact = actionNameOf(query.trim().toLowerCase());
  if (known.has(exact)) {
    return [exact];
  }
  let ranked: string[] | null = null;
  try {
    ranked = rank ? await rank(query, [...known], limit) : null;
  } catch {
    ranked = null;
  }
  const answered = (ranked ?? []).filter((name) => known.has(name));
  return answered.length > 0
    ? [...new Set(answered)].slice(0, limit)
    : rankByKeywords(entries, query, limit);
}

function lookup(catalog: Catalog, name: unknown): CatalogTool | undefined {
  if (typeof name !== "string") {
    return undefined;
  }
  const trimmed = name.trim();
  return catalog.get(trimmed) ?? catalog.get(`${TOOL_PREFIX}${trimmed}`);
}

const FIND_DESCRIPTION =
  "Finds the Magister actions that are not in your tool list (ads, analytics views, AI visibility, " +
  "social publishing, content and blog posts, email, workflows, competitor research, images and more). " +
  "Describe what you want to do in plain words; it returns the best matches with their descriptions " +
  "and the best match's input schema (an exact tool name returns that one's). Run one with " +
  "magister_use. Search before saying Magister cannot do something.";

const USE_DESCRIPTION =
  "Runs a Magister action that magister_find returned, by its exact tool name, with arguments " +
  "matching its input schema. Permissions, approvals and results are the same as calling the " +
  "action directly. A tool already in your tool list is called directly, not through this.";

export function createFindTool(params: { rank?: RankActions }) {
  const catalog: Catalog = new Map();
  return {
    name: FIND_TOOL_NAME,
    label: "Find Magister actions",
    description: FIND_DESCRIPTION,
    foundToolCatalog: catalog,
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: MAX_QUERY_CHARS }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: FIND_MAX_LIMIT })),
    }),
    async execute(_callId: string, args: { query: string; limit?: number }) {
      const query = typeof args?.query === "string" ? args.query.trim() : "";
      if (!query) {
        throw new Error("magister_find needs a query: what you want to do, in plain words.");
      }
      const limit = Math.max(1, Math.min(args.limit ?? FIND_DEFAULT_LIMIT, FIND_MAX_LIMIT));
      if (catalog.size === 0) {
        return compactResult({
          tools: [],
          message: "Every Magister action this chat may use is already in your tool list.",
        });
      }
      const entries = [...catalog.values()].map((tool) => ({
        action: actionNameOf(tool.name),
        description: tool.description,
      }));
      const ranked = await rankActions(
        entries,
        query.slice(0, MAX_QUERY_CHARS),
        limit,
        params.rank,
      );
      const tools = ranked
        .map((action) => lookup(catalog, action))
        .filter((tool): tool is CatalogTool => !!tool)
        .map((tool, index) => ({
          tool: tool.name,
          description: tool.description ?? "",
          ...(index === 0 ? { input_schema: tool.parameters ?? {} } : {}),
        }));
      return compactResult(
        tools.length > 0
          ? {
              tools,
              next:
                'Run the first with magister_use: {"tool": "<tool>", "arguments": {...}}. ' +
                "For another one, call magister_find with its exact tool name to get its input schema.",
            }
          : {
              tools: [],
              message:
                "No Magister action matched. Try other words for the outcome you want; the tools already in your tool list are not searched.",
            },
      );
    },
  };
}

export function createUseTool(params: { sharedPromptGuidance?: string }) {
  const catalog: Catalog = new Map();
  return {
    name: USE_TOOL_NAME,
    label: "Run a Magister action",
    description: USE_DESCRIPTION,
    foundToolCatalog: catalog,
    foundToolInvoker: true as const,
    ...(params.sharedPromptGuidance ? { sharedPromptGuidance: params.sharedPromptGuidance } : {}),
    parameters: Type.Object({
      tool: Type.String({ minLength: 1, maxLength: 128 }),
      arguments: Type.Optional(Type.Object({}, { additionalProperties: true })),
    }),
    async execute(
      callId: string,
      args: { tool: string; arguments?: Record<string, unknown> },
      signal?: AbortSignal,
      onUpdate?: ToolUpdate,
    ) {
      const tool = lookup(catalog, args?.tool);
      if (!tool) {
        throw new Error(
          `"${String(args?.tool ?? "")}" is not a Magister action magister_use can run here. ` +
            "Find one with magister_find; a tool already in your tool list is called directly.",
        );
      }
      const result = await tool.execute(callId, args.arguments ?? {}, signal, onUpdate);
      const error = (result?.details as { error?: { code?: unknown } } | undefined)?.error;
      if (error?.code !== "validation_error") {
        return result;
      }
      // The arguments did not fit: give the schema back, so one retry fixes it.
      const schema = {
        type: "text" as const,
        text: `${tool.name}'s input schema: ${JSON.stringify(tool.parameters ?? {})}`,
      };
      return { ...result, content: [...result.content, schema] };
    },
  };
}
