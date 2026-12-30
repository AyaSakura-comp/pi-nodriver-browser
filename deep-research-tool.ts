/**
 * Registers the `deep_research` tool beside `research` in the nodriver-browser Pi extension.
 *
 * Triggered when the user asks for 「深度搜尋」 / 「深度研究」 / "deep research":
 * - Runs multi-hop BFS keyword digging with a Priority Queue (default depth 6,
 *   configurable 1-15 via prompt) over the existing shared browser research worker.
 * - Continuously builds and updates a session-scoped multi-topic RAG stored under
 *   Pi's own session directory (continuing the same topic RAG or opening a new one
 *   automatically via LLM topic routing).
 * - Streams both step progress (`details.message` for PiWeb / Piscord) and live
 *   crawled site snapshots (`details.research` for PiWeb's drifting site line & Pi CLI).
 */
import { keyText, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { LlmConfig } from "./browser-agent.ts";
import {
  DEFAULT_BREADTH,
  DEFAULT_MAX_DEPTH,
  MAX_BREADTH,
  MAX_DEPTH,
  MIN_DEPTH,
  chatEndpoint,
  isLocalUrl,
  resolveFallbackLlm,
  runDeepResearch,
  type DeepResearchResult,
  type ResearchWorkerLike,
} from "./deep-research.ts";
import type { EmbedConfig } from "./deep-research-rag.ts";
import { siteLines, type ResearchView } from "./research-activity.ts";

export { resolveFallbackLlm };

export async function resolvePlannerLlm(ctx: ExtensionContext): Promise<{ llm: LlmConfig; fallback: LlmConfig; note: string }> {
  const fallback = resolveFallbackLlm();
  const envEndpoint = process.env.DEEP_RESEARCH_LLM_ENDPOINT?.trim();
  const envModel = process.env.DEEP_RESEARCH_LLM_MODEL?.trim();
  if (envEndpoint && envModel) {
    return {
      llm: { endpoint: envEndpoint, model: envModel, local: isLocalUrl(envEndpoint) },
      fallback,
      note: `${envModel} (env override)`,
    };
  }

  const model = ctx.model;
  if (model && model.api === "openai-completions" && chatEndpoint(model.api, model.baseUrl)) {
    let baseUrl = model.baseUrl;
    let headers: Record<string, string> = { ...(model.headers || {}) };
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (auth.ok) {
        if (auth.baseUrl) baseUrl = auth.baseUrl;
        if (auth.headers) headers = { ...headers, ...auth.headers } as Record<string, string>;
        if (auth.apiKey && auth.apiKey !== "not-needed" && !headers.Authorization && !headers.authorization) {
          headers.Authorization = `Bearer ${auth.apiKey}`;
        }
      }
    } catch {}
    const endpoint = chatEndpoint(model.api, baseUrl);
    if (endpoint) {
      return {
        llm: { endpoint, model: model.id, headers, local: isLocalUrl(endpoint) },
        fallback,
        note: `${model.provider ?? ""}/${model.id}`.replace(/^\//, ""),
      };
    }
  }

  return { llm: fallback, fallback, note: `${fallback.model} (local default)` };
}

function resolveEmbedConfig(): EmbedConfig | undefined {
  const endpoint = process.env.DEEP_RESEARCH_EMBED_URL?.trim();
  if (!endpoint) return undefined;
  return {
    endpoint,
    model: process.env.DEEP_RESEARCH_EMBED_MODEL?.trim() || "embeddinggemma2",
  };
}

export const DEEP_RESEARCH_DESCRIPTION =
  "Multi-hop Deep Research beside `research` — ONLY use when the user asks for 深度搜尋 / 深度研究 / 深度調查 / \"deep research\" or an exhaustive multi-layer investigation. " +
  "Maintains a Priority Queue of follow-up keyword queries driven by what the crawler returns, expands breadth-first (BFS) downward to `max_depth` (default 6, adjustable 1-15 via prompt), " +
  "continuously builds and updates a session-scoped multi-topic RAG (automatically continuing the same topic's RAG or opening a fresh topic RAG for a new topic, persisting for this Pi session), " +
  "and walks back up the BFS tree to deliver a consolidated, source-cited evidence packet.";

export const DEEP_RESEARCH_GUIDELINES = [
  "Trigger `deep_research` ONLY when the user explicitly requests 深度搜尋, 深度研究, 深度調查, \"deep research\", or multi-hop exhaustive research. For regular web lookups, keep using `research`.",
  "Default `max_depth` is 6 (5-10 range). Whenever the user specifies a depth in their prompt (e.g. 「深度 8」, 「挖 10 層」, 「depth 5」, 「淺一點 3 層」), pass that integer in `max_depth` (clamped 1-15).",
  "Pass 2-4 concise, non-duplicate keyword queries in `seed_queries` (2-6 plain keywords each, concrete YYYY-MM-DD dates when time-sensitive) to jump-start depth 0 of the Priority Queue.",
  "Session RAG topic handling is automatic: omit `rag_topic` by default so the tool semantically continues the existing topic RAG when investigating the same subject, or creates a new topic RAG for a different subject. Pass `rag_topic: \"new\"` only if the user explicitly asks to start a fresh RAG topic.",
  "After `deep_research` returns its consolidated RAG evidence packet, write the comprehensive source-cited report directly from it — do NOT run redundant follow-up `research`/`crawl`/`google_search` calls unless the user asks.",
];

export default function registerDeepResearch(
  pi: ExtensionAPI,
  worker: ResearchWorkerLike,
  options: {
    placeMapRule?: () => string;
    currentYearQuery?: (query: string, asked: string) => string;
    getUserAsked?: (sessionId: string) => string;
  } = {},
) {
  const hostClock = () => ({ iso: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });

  pi.registerTool({
    name: "deep_research",
    label: "Deep Research (BFS + PQ + Session RAG)",
    description: DEEP_RESEARCH_DESCRIPTION,
    promptGuidelines: DEEP_RESEARCH_GUIDELINES,
    parameters: Type.Object({
      topic: Type.String({
        minLength: 1,
        maxLength: 2000,
        description: "The core question or research objective to investigate deeply across multiple BFS hops.",
      }),
      seed_queries: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
          minItems: 1,
          maxLength: 4,
          description: "Optional 1-4 initial keyword queries (2-6 keywords each) to seed depth 0 of the Priority Queue.",
        }),
      ),
      max_depth: Type.Optional(
        Type.Integer({
          minimum: MIN_DEPTH,
          maximum: MAX_DEPTH,
          description: `Maximum BFS depth / waves (default ${DEFAULT_MAX_DEPTH}; range ${MIN_DEPTH}-${MAX_DEPTH}; adjust whenever the user's prompt specifies a depth).`,
        }),
      ),
      breadth: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_BREADTH,
          description: `Number of top-priority queries popped from the Priority Queue per BFS wave in parallel (default ${DEFAULT_BREADTH}; range 1-${MAX_BREADTH}).`,
        }),
      ),
      rag_topic: Type.Optional(
        Type.String({
          maxLength: 80,
          description: "Optional override: omit for automatic same-topic vs new-topic RAG routing; pass \"new\" to force a fresh topic RAG or an existing topic ID to continue it.",
        }),
      ),
    }),
    renderResult(result, { expanded }, theme) {
      const details = result.details as
        | {
            research?: ResearchView;
            topicTitle?: string;
            topicAction?: string;
            wavesCompleted?: number;
            maxDepthRequested?: number;
            totalDocs?: number;
            totalChunks?: number;
            remainingQueueCount?: number;
          }
        | undefined;
      const header: string[] = [];
      if (details?.topicTitle) {
        const tag = details.topicAction === "continued" ? "續建 RAG" : "新建 RAG";
        header.push(
          theme.fg(
            "toolTitle",
            `🧠 深度搜尋 [${tag}] ${details.topicTitle} · 深度 ${details.wavesCompleted ?? 0}/${details.maxDepthRequested ?? DEFAULT_MAX_DEPTH} · RAG ${details.totalDocs ?? 0} 頁 / ${details.totalChunks ?? 0} 片段 · PQ 剩 ${details.remainingQueueCount ?? 0}`,
          ),
        );
      }
      const view = details?.research;
      const sites = view
        ? siteLines(view, (state, text) =>
            theme.fg(state === "loading" ? "accent" : state === "ok" ? "success" : state === "count" ? "toolTitle" : "error", text),
          )
        : [];
      const lines = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").split("\n");
      const preview = expanded ? lines : lines.slice(0, 12);
      const more = lines.length - preview.length;
      return new Text(
        [
          ...header,
          ...sites,
          ...(lines.join("").trim() ? preview.map((line) => theme.fg("toolOutput", line)) : []),
          ...(more > 0 ? [theme.fg("muted", `... (${more} more lines, ${keyText("app.tools.expand")} to expand)`)] : []),
        ].join("\n"),
        0,
        0,
      );
    },
    async execute(_callId, params, signal, onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionDir = typeof ctx.sessionManager.getSessionDir === "function" ? ctx.sessionManager.getSessionDir() : undefined;
      const asked = options.getUserAsked?.(sessionId) || params.topic;
      const normalizeYear = options.currentYearQuery ?? ((q: string) => q);
      const seedQueries = (params.seed_queries ?? []).map((q) => normalizeYear(q.trim(), asked)).filter(Boolean);

      const { llm, fallback, note } = await resolvePlannerLlm(ctx);
      const embedConfig = resolveEmbedConfig();

      // Cap retrieved RAG evidence to fit cleanly inside the remaining context window.
      let finalEvidenceTokenBudget = 10_000;
      try {
        const usage = ctx.getContextUsage?.();
        if (usage?.tokens != null && Number.isFinite(usage.contextWindow)) {
          const room = Math.floor((usage.contextWindow - usage.tokens - 20_000) / 2);
          if (room > 0) finalEvidenceTokenBudget = Math.max(2_500, Math.min(12_000, room));
        }
      } catch {}

      const progressLines: string[] = [`🔎 深度搜尋啟動：${params.topic.trim()}`];
      let latestView: ResearchView | undefined;
      const pushUpdate = (message?: string, view?: ResearchView) => {
        if (view) latestView = view;
        if (message) progressLines.push(message);
        const text =
          progressLines.length > 16
            ? [progressLines[0], "…", ...progressLines.slice(-14)].join("\n")
            : progressLines.join("\n");
        onUpdate?.({
          content: [{ type: "text", text }],
          details: {
            ...(message ? { message } : {}),
            ...(latestView ? { research: latestView } : {}),
          },
        });
      };
      pushUpdate(progressLines[0]);

      const result: DeepResearchResult = await runDeepResearch({
        question: params.topic.trim(),
        seedQueries,
        maxDepth: params.max_depth ?? DEFAULT_MAX_DEPTH,
        breadth: params.breadth ?? DEFAULT_BREADTH,
        ragTopic: params.rag_topic?.trim() || undefined,
        sessionId,
        sessionDir,
        clock: hostClock(),
        worker,
        llm,
        fallbackLlm: fallback,
        embedConfig,
        signal,
        finalEvidenceTokenBudget,
        onProgress: (line, view) => pushUpdate(line || undefined, view),
      });

      const mapRule = options.placeMapRule?.() ?? "";
      const finalPacket = mapRule ? `${result.packet}\n${mapRule.trim()}\n` : result.packet;

      const { packet: _packet, ...meta } = result;
      return {
        content: [{ type: "text" as const, text: finalPacket }],
        details: {
          ...meta,
          planner: note,
          research: result.view,
        },
      };
    },
  });
}
