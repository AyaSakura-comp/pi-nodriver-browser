import { readFileSync } from "node:fs";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runBrowserTask, type LlmConfig, type PreviousOpen, type TaskResult, type WorkerLike } from "./browser-agent.ts";

// Planner model when the conversation's own model cannot be called over /chat/completions,
// and the fallback when it cannot produce browser actions.
const DEFAULT_ENDPOINT = "http://127.0.0.1:8090/v1/chat/completions";
const DEFAULT_MODEL = "qwen3.8-flash";

/** OpenAI-style chat endpoint for a Pi model, when its API has one. */
function chatEndpoint(api: string | undefined, baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const base = baseUrl.replace(/\/+$/, "");
  if (api === "openai-completions") return `${base}/chat/completions`;
  if (api === "anthropic-messages") return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  return undefined;
}

function isLocal(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

const DEFAULT_LLM: LlmConfig = { endpoint: DEFAULT_ENDPOINT, model: DEFAULT_MODEL, local: isLocal(DEFAULT_ENDPOINT) };

async function plannerFor(ctx: ExtensionContext): Promise<{ llm: LlmConfig; note: string }> {
  const model = ctx.model;
  if (model && chatEndpoint(model.api, model.baseUrl)) {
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
      return { llm: { endpoint, model: model.id, headers, local: isLocal(endpoint) },
        note: `${model.provider ?? ""}/${model.id}`.replace(/^\//, "") };
    }
  }
  return { llm: DEFAULT_LLM, note: `${DEFAULT_MODEL} (local default)` };
}

export const DESCRIPTION = `Live browser autopilot on the shared, logged-in Chrome. Give a goal (and a start URL when you have one); it opens the page, clicks, types, selects and scrolls by itself, then returns:
- TASK_DONE: answer, with evidence quotes that were found on the final page.
- TASK_UNVERIFIED: an answer whose quotes were not all found on the page; check it before relying on it.
- TASK_NEEDS_INPUT: a login or verification step needs values the goal does not give; reason lists the fields. Ask the user; never invent credentials.
- TASK_NEEDS_CONFIRM: the next step is irreversible (buy, pay, submit an order, delete, log out, or add to cart when not asked). Ask the user; call again with confirm=true only if they agree.
- TASK_BLOCKED: CAPTCHA, anti-bot or app-only wall. Tell the user; do not retry it or work around it (no verification clicks, curl, site APIs or proxies).
- TASK_UNSUPPORTED: a step needs something the autopilot cannot do (a system window, a browser sign-in box, a frame of another site); the site did not refuse. reason says which step is left.
- TASK_STOPPED / TASK_FAILED: not reached; steps show how far it got.
It can upload local files (give each file's absolute path in the goal), answer a page's confirm box, and it reports what a click does outside the page: a download or a printed page comes back as a saved file with its path, a copied text as the text.
Before answering, browser_intent always captures a proof screenshot of the final page, attaches the image so you can inspect it, and returns its [[image: <path>]] marker; always include that proof screenshot marker when replying to the user.`;

export const GUIDELINES = [
  "When the user asks to use the browser or to act on a website (用瀏覽器、打開網站、幫我點/登入/填表/操作), call browser_intent, not research.",
  "browser_intent takes {url?, goal}: put what to find or do and every constraint in the goal (e.g. \"price of the single unit, not a bundle; do not add to cart\"). The autopilot does the clicking; one call per user goal.",
  "Always pass url when the user gives a URL (including short/share links like maps.app.goo.gl or booking.com/Share-...) or asks to open a new page or site; omitting url leaves the browser on the previous task's page without navigating. Omit url only to continue on the exact page this conversation's last browser task ended on (login steps, follow-ups, screenshots).",
  "When the user gives login details or a one-time code for a page the previous call stopped at, call again without url and put them in the goal; they are typed only into the fields that ask for them.",
  "Login details from piweb (🔑) are names like $PIWEB_SECRET_GITHUB_USER / $PIWEB_SECRET_GITHUB_PASS: put the names in the goal as they are; the autopilot types the real values. Never ask the user to type them in chat.",
  "To upload a file, write its absolute local path in the goal (\"upload /home/me/photo.jpg as the print file\"); only paths written in the goal can be uploaded.",
  "Files the task downloaded or saved are listed under 檔案 with their paths: to send one to the user include [[file: <path>]].",
  "TASK_DONE answers are already checked against the page: answer from them right away instead of calling again to re-check.",
  "Every browser_intent result captures a proof screenshot before returning and provides a [[image: <path>]] marker. When answering the user from browser_intent, ALWAYS include that exact [[image: <path>]] marker in your reply as visual proof (or explain plainly if screenshot capture failed).",
];

// What the conversation's model should do with each stop, said where it reads the result
// (seen: after TASK_BLOCKED on Dcard, Qwen asked the autopilot to click the Cloudflare box,
// then tried curl with a browser User-Agent and a reader proxy).
const NEXT: Record<string, string> = {
  TASK_BLOCKED: "Next: tell the user this site blocks automated browsing. Do not ask to click its verification, call browser_intent on it again, or fetch it another way (curl, its API, proxies or reader services).",
  TASK_UNSUPPORTED: "Next: tell the user which step the browser autopilot cannot do (this is the tool's limit: the site did not block anything) and how far it got; the page is left open at that step. Offer what remains: the user does that one step by hand, or another route the reason names. Do not call browser_intent for the same step again.",
  TASK_NEEDS_INPUT: "Next: ask the user for the fields above. Never guess or invent credentials or codes.",
  TASK_NEEDS_CONFIRM: "Next: ask the user. Call again with confirm=true only after they agree to this exact step.",
};

const HEAD: Record<string, string> = {
  TASK_DONE: "✅ 任務完成（證據已在頁面上找到）",
  TASK_UNVERIFIED: "🔍 已有答案，但部分證據在頁面上找不到",
  TASK_NEEDS_INPUT: "🔑 需要使用者提供登入或驗證資料",
  TASK_NEEDS_CONFIRM: "⚠️ 下一步是不可逆操作，需要使用者確認",
  TASK_BLOCKED: "🛑 網站擋下自動瀏覽",
  TASK_UNSUPPORTED: "🧩 自動瀏覽工具做不到這一步（不是網站擋下）",
  TASK_STOPPED: "⏸️ 未完成就停止",
  TASK_FAILED: "❌ 任務失敗",
};

function screenshotMimeType(path: string, bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (/\.png$/i.test(path)) return "image/png";
  return "image/jpeg";
}

export function summary(result: TaskResult, goal: string, planner: string): string {
  const lines = [`${HEAD[result.status] ?? result.status}：${goal}`];
  if (result.answer) lines.push("", result.answer);
  if (result.reason) lines.push("", `原因：${result.reason}`);
  if (NEXT[result.status]) lines.push("", NEXT[result.status]);
  if (result.steps.length) lines.push("", "步驟：", ...result.steps.map((s, i) => `${i + 1}. ${s}`));
  if (result.files?.length) lines.push("", "檔案：", ...result.files.map((file) => `- ${file}`));
  if (result.url) lines.push("", `目前頁面：${result.title || ""} ${result.url}`);
  if (result.screenshot) {
    lines.push(`截圖證明：[[image: ${result.screenshot}]]`);
    lines.push(`回覆要求：回答使用者時，請務必在回覆中附上這張截圖證明（保留原樣標記 [[image: ${result.screenshot}]]）作為佐證。`);
  } else {
    const why = result.screenshot_error ? `（${result.screenshot_error}）` : "（無開啟中的頁面）";
    lines.push(`截圖證明：未能取得${why}；回覆使用者時請如實說明未能附上截圖證明。`);
  }
  const waited = result.wait_ms > 2000 ? `，其中 ${(result.wait_ms / 1000).toFixed(0)}s 在等模型空檔` : "";
  lines.push(`（${(result.elapsed_ms / 1000).toFixed(1)}s${waited}；規劃模型 ${planner}）`);
  return lines.join("\n");
}

export function buildBrowserIntentContent(result: TaskResult, goal: string, planner: string): any[] {
  const content: any[] = [{ type: "text" as const, text: summary(result, goal, planner) }];
  if (result.screenshot) {
    try {
      const bytes = readFileSync(result.screenshot);
      content.push({
        type: "image" as const,
        data: bytes.toString("base64"),
        mimeType: screenshotMimeType(result.screenshot, bytes),
      });
    } catch {}
  }
  return content;
}

export default function registerBrowserIntent(pi: ExtensionAPI, worker: WorkerLike) {
  // One window per conversation: parallel calls would drive the same page at once, so they
  // queue. The window outlives the Pi process (see session_shutdown in index.ts).
  const queues = new Map<string, Promise<unknown>>();
  const lastOpens = new Map<string, PreviousOpen>();

  pi.registerTool({
    name: "browser_intent",
    label: "Browser autopilot",
    description: DESCRIPTION,
    promptGuidelines: GUIDELINES,
    parameters: Type.Object({
      url: Type.Optional(Type.String({ description: "Start URL to open first (exact page, short/share link, site home page, or Google search URL). Always pass url when opening a new link or site; omit only to continue on the exact page this conversation's previous browser_intent call ended on." })),
      goal: Type.String({ description: "What to find or do, with every constraint (e.g. \"price and stock of the single-unit DGX Spark, not a bundle; do not add to cart\")." }),
      confirm: Type.Optional(Type.Boolean({ description: "Only when the user explicitly approved the irreversible step a previous TASK_NEEDS_CONFIRM stopped at." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const goal = params.goal.trim();
      if (!goal) throw new Error("browser_intent needs a goal");
      const url = params.url?.trim() || undefined;
      const { llm, note } = await plannerFor(ctx);
      const started = Date.now();
      const lines = [`🎯 瀏覽任務：${goal}`];
      // piweb shows one progress row per update from details.message (transport/web.ts).
      const show = (message: string) => onUpdate?.({
        content: [{ type: "text", text: lines.length > 14 ? [lines[0], "…", ...lines.slice(-12)].join("\n") : lines.join("\n") }],
        details: { message },
      });
      show(lines[0]);
      const session = `intent-${ctx.sessionManager.getSessionId()}`;
      const task = (queues.get(session) ?? Promise.resolve()).then(async () => {
        const res = await runBrowserTask({
          goal, url, confirm: params.confirm === true, session, worker, llm, fallbackLlm: DEFAULT_LLM,
          previousOpen: lastOpens.get(session),
          // The hard limit counts from the start of this task, not from the wait in the queue. The
          // task ends itself first: after 150 s of its own work, or 300 s on the clock when the
          // engine was busy with other requests.
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(320_000)]),
          onProgress: (line) => {
            const stamped = `${((Date.now() - started) / 1000).toFixed(1)}s ${line}`;
            lines.push(stamped);
            show(stamped);
          },
        });
        if (res.last_open) lastOpens.set(session, res.last_open);
        else lastOpens.delete(session);
        return res;
      });
      const settled = task.catch(() => undefined);
      queues.set(session, settled);
      const result = await task.finally(() => {
        if (queues.get(session) === settled) queues.delete(session);
      });
      const details = { ...result, planner: result.planner_switched ? `${note} → ${DEFAULT_MODEL} (fallback)` : note };
      // Always capture and attach the final proof screenshot (including TASK_DONE) so the
      // conversation agent inspects visual proof before answering and includes [[image: <path>]].
      const content = buildBrowserIntentContent(result, goal, note);
      return { content, details };
    },
  });
}
