import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_DEPTH,
  QueryPriorityQueue,
  parseJsonObject,
  resolveFallbackLlm,
  runDeepResearch,
  type ResearchWorkerLike,
} from "../deep-research.ts";
import { SessionRagStore, canonicalUrl, chunkText } from "../deep-research-rag.ts";
import { register } from "./fixtures/extension.mjs";

const tempDirs: string[] = [];
function makeTempDir(prefix = "pi-dr-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("SessionRagStore isolates by sessionId, deduplicates URLs, upgrades snippets to pages, and retrieves via BM25+RRF", async () => {
  const sessionDir = makeTempDir("pi-rag-");
  const storeA = new SessionRagStore(sessionDir, "sess-1");
  const topic = storeA.createTopic("Strix Halo XDNA2", "NPU architecture");

  // 1. Ingest a snippet first, then upgrade the same URL (with utm params) to full page_extract.
  const r1 = await topic.ingest([
    {
      url: "https://amd.example.com/xdna2?utm_source=search#top",
      title: "AMD XDNA2 Overview",
      text: "XDNA2 offers 50 TOPS INT8 on Strix Halo.",
      kind: "search_snippet",
      depth: 0,
      nodeId: "n1",
      query: "Strix Halo XDNA2",
    },
  ]);
  assert.equal(r1.docsAdded, 1);
  assert.equal(r1.totalChunks, 1);

  const r2 = await topic.ingest([
    {
      url: "https://amd.example.com/xdna2",
      title: "AMD XDNA2 Technical Brief",
      text: "XDNA2 architecture in Ryzen AI MAX+ 395 features 32 AIE2P tiles arranged in an 8x4 array. Each tile supports BF16 and INT8 matrix operations with high local SRAM bandwidth.",
      kind: "page_extract",
      depth: 0,
      nodeId: "n1",
      query: "Strix Halo XDNA2",
    },
    {
      // Attempting to downgrade back to snippet must be skipped.
      url: "https://amd.example.com/xdna2?fbclid=abc",
      title: "AMD XDNA2",
      text: "Short snippet",
      kind: "search_snippet",
      depth: 1,
      nodeId: "n2",
      query: "XDNA2",
    },
    {
      url: "https://docs.example.org/mlir-aie",
      title: "MLIR-AIE IRON Compiler",
      text: "IRON and Peano LLVM-AIE compile C++ kernels directly to XDNA2 AIE2P ELF binaries with ObjectFIFO DMA dataflow.",
      kind: "page_extract",
      depth: 1,
      nodeId: "n2",
      query: "XDNA2 MLIR-AIE Peano",
    },
  ]);
  assert.equal(r2.docsUpgraded, 1);
  assert.equal(r2.docsAdded, 1);
  assert.equal(r2.docsSkipped, 1);
  assert.equal(r2.totalDocs, 2);

  // 2. Reopen from disk in a fresh SessionRagStore for the SAME sessionId -> persisted!
  const reopened = new SessionRagStore(sessionDir, "sess-1").openTopic(topic.state.id);
  assert.ok(reopened);
  assert.equal(reopened.documents.length, 2);
  assert.equal(reopened.documents[0].kind, "page_extract");
  assert.equal(canonicalUrl("https://AMD.EXAMPLE.COM/xdna2/?utm_medium=x#sec"), "https://amd.example.com/xdna2");

  const hits = await reopened.retrieve(["Peano ObjectFIFO DMA", "32 AIE2P tiles"]);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].chunk.url, "https://docs.example.org/mlir-aie");

  // 3. Different sessionId (e.g. after /pi new) is completely isolated.
  const storeB = new SessionRagStore(sessionDir, "sess-2");
  assert.equal(storeB.listTopics().length, 0);
});

test("SessionRagStore fuses dense embeddings when embedConfig is provided and degrades gracefully on error", async () => {
  const sessionDir = makeTempDir("pi-rag-vec-");
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const inputs: string[] = body.input ?? [];
      return new Response(
        JSON.stringify({
          data: inputs.map((text, index) => ({
            index,
            embedding: text.includes("semantic-match") ? [1, 0, 0] : [0, 1, 0],
          })),
        }),
      );
    }) as typeof fetch;

    const store = new SessionRagStore(sessionDir, "sess-vec", {
      endpoint: "http://127.0.0.1:9999/v1/embeddings",
      model: "test-embed",
    });
    const topic = store.createTopic("Vec Topic");
    await topic.ingest([
      { url: "https://a.test/1", title: "Other", text: "unrelated document text", kind: "page_extract", depth: 0, nodeId: "n1", query: "q" },
      { url: "https://b.test/2", title: "Target", text: "semantic-match passage without lexical overlap", kind: "page_extract", depth: 0, nodeId: "n1", query: "q" },
    ]);
    assert.ok(topic.chunks.every((c) => Array.isArray(c.embedding) && c.embedding.length === 3));

    const hits = await topic.retrieve(["semantic-match"]);
    assert.equal(hits[0].chunk.url, "https://b.test/2");

    // Simulate embedding server down: retrieval still works via BM25 without throwing.
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
    const bm25Hits = await topic.retrieve(["unrelated document"]);
    assert.equal(bm25Hits[0].chunk.url, "https://a.test/1");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("chunkText splits long CJK and English text into overlapping verbatim chunks", () => {
  const longText = Array.from({ length: 25 }, (_, i) => `第${i + 1}段關於東京地鐵與山手線的時刻表說明。`).join("\n");
  const parts = chunkText(longText, 240, 60);
  assert.ok(parts.length >= 3);
  // Every chunk preserves verbatim sentences and carries overlap into the next chunk.
  assert.ok(parts[0].includes("第1段"));
  assert.ok(parts.at(-1)!.includes("第25段"));
});

test("QueryPriorityQueue orders BFS level-first by descending priority, deduplicates near-duplicates, and reprioritizes", () => {
  const pq = new QueryPriorityQueue([], ["already searched query"], 1);
  assert.equal(pq.enqueue({ query: "already searched query", angle: "dup", depth: 0, parentId: null, priority: 99 }), undefined);

  const q1 = pq.enqueue({ query: "XDNA2 tile architecture", angle: "arch", depth: 0, parentId: null, priority: 70 })!;
  const q2 = pq.enqueue({ query: "XDNA2 memory bandwidth", angle: "mem", depth: 0, parentId: null, priority: 95 })!;
  const q3 = pq.enqueue({ query: "Peano compiler flags", angle: "comp", depth: 1, parentId: q1.id, priority: 99 })!;
  // Near-duplicate of q2 must be rejected.
  assert.equal(pq.enqueue({ query: "XDNA2 memory bandwidth", angle: "dup", depth: 1, parentId: q1.id, priority: 99 }), undefined);

  // Boost q1 above q2 before popping depth-0 frontier.
  assert.equal(pq.reprioritize(q1.id, 98, "critical"), true);

  // Breadth 2 at targetDepth 0 picks depth-0 items (q1 P98+8, q2 P95+8) BEFORE depth-1 q3 P99.
  const wave0 = pq.popWave(0, 2, 5);
  assert.deepEqual(
    wave0.map((w) => w.id),
    [q1.id, q2.id],
  );
  pq.markDone(wave0.map((w) => w.id));

  // Add a lower-priority deferred D1 item and a high-priority D2 child:
  // targetDepth=2 digs into D2 over deferred D1, unless D1 is explicitly reprioritized much higher.
  const d1Deferred = pq.enqueue({ query: "XDNA2 power consumption idle", angle: "power", depth: 1, parentId: q1.id, priority: 75 })!;
  const d2Child = pq.enqueue({ query: "Peano VLIW instruction slot latency", angle: "vliw", depth: 2, parentId: q3.id, priority: 86 })!;

  const wave1 = pq.popWave(1, 1, 5);
  assert.deepEqual(wave1.map((w) => w.id), [q3.id]);
  pq.markDone(wave1.map((w) => w.id));

  const wave2 = pq.popWave(2, 1, 5);
  assert.deepEqual(wave2.map((w) => w.id), [d2Child.id], "Beam-BFS digs down into D2 over lower-priority deferred D1");
  pq.markDone(wave2.map((w) => w.id));

  // Remaining deferred D1 item stays in PQ and pops cleanly as fallback.
  const wave3 = pq.popWave(3, 1, 5);
  assert.deepEqual(wave3.map((w) => w.id), [d1Deferred.id]);
});

test("parseJsonObject handles think tags, code fences, and prose around JSON", () => {
  assert.deepEqual(
    parseJsonObject('<think>reasoning</think>\nHere you go:\n```json\n{"decision":"continue","topic_id":"t1"}\n```\nthanks'),
    { decision: "continue", topic_id: "t1" },
  );
});

test("runDeepResearch executes multi-hop BFS with PQ expansion, artifact RAG ingestion, bottom-up backtrack, and topic routing across turns", async () => {
  const sessionDir = makeTempDir("pi-dr-e2e-");
  const artifactDir = makeTempDir("pi-dr-art-");
  const llmReplies: string[] = [];
  const workerCalls: Array<{ queries: string[]; depthTag: string }> = [];

  // Mock worker returning realistic evidence.jsonl artifacts per wave.
  let waveNo = 0;
  const worker: ResearchWorkerLike = {
    async research(params, _sid, _signal, _onEv, onActivity) {
      waveNo++;
      workerCalls.push({ queries: params.queries, depthTag: `w${waveNo}` });
      onActivity?.({
        done: false,
        searches: params.queries.map((q) => ({ query: q, engine: "4get", state: "done", results: 2 })),
        pages: [{ url: `https://site${waveNo}.example.com/p1`, title: `Wave ${waveNo} Page`, state: "ok" }],
      });

      const artifactPath = join(artifactDir, `evidence-${waveNo}.jsonl`);
      const records = params.queries.map((q, idx) =>
        JSON.stringify({
          sourceId: `s${idx + 1}`,
          kind: "page_extract",
          url: `https://site${waveNo}-${idx + 1}.example.com/doc`,
          title: `Doc for ${q}`,
          text: `Detailed primary evidence for ${q}. Measured throughput is ${100 * waveNo + idx} tok/s with verified citation.`,
          status: "completed",
        }),
      );
      writeFileSync(artifactPath, `${records.join("\n")}\n`, "utf8");

      onActivity?.({
        done: true,
        searches: params.queries.map((q) => ({ query: q, engine: "4get", state: "done", results: 2 })),
        pages: params.queries.map((_, idx) => ({
          url: `https://site${waveNo}-${idx + 1}.example.com/doc`,
          title: `Doc ${idx + 1}`,
          state: "ok",
        })),
      });

      return {
        id: waveNo,
        ok: true,
        artifactPath,
        sources: params.queries.map((_, idx) => ({
          sourceId: `s${idx + 1}`,
          url: `https://site${waveNo}-${idx + 1}.example.com/doc`,
          discoveries: [{ taskId: `q${idx + 1}`, provider: "4get" }],
        })),
        text: `Wave ${waveNo} packet`,
      };
    },
  };

  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => {
      const content = llmReplies.shift() ?? "{}";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
    }) as typeof fetch;

    // --- RUN 1: New Topic A, depth 3, breadth 2 ---
    llmReplies.push(
      // 1. Seed planner (first topic skips routeTopic LLM call)
      JSON.stringify({
        title: "Strix Halo XDNA2 深度分析",
        queries: [
          { query: "Strix Halo XDNA2 architecture", angle: "hardware", priority: 95 },
          { query: "XDNA2 IRON Peano compiler", angle: "toolchain", priority: 88 },
        ],
      }),
      // 2. Wave 1 (depth 0) reflection -> enqueues 2 depth-1 child queries with distinct priorities
      JSON.stringify({
        wave_findings: [
          { node_id: "n1", summary: "XDNA2 has 32 AIE2P tiles.", key_facts: ["100 tok/s [https://site1-1.example.com/doc]"], entities: ["AIE2P"] },
          { node_id: "n2", summary: "IRON compiles MLIR-AIE.", key_facts: ["101 tok/s [https://site1-2.example.com/doc]"], entities: ["IRON"] },
        ],
        new_queries: [
          { parent_id: "n1", query: "AIE2P BF16 matrix MAC throughput", angle: "compute roofline", priority: 92 },
          { parent_id: "n2", query: "Peano LLVM-AIE VLIW spill issues", angle: "compiler bottlenecks", priority: 84 },
        ],
        reprioritize: [],
        gaps: ["Need concrete BF16 vs INT8 silicon throughput"],
        sufficient: false,
      }),
      // 3. Wave 2 (depth 1) reflection -> enqueues 1 depth-2 child query
      JSON.stringify({
        wave_findings: [
          { node_id: "n3", summary: "BF16 matrix throughput reaches 200.", key_facts: ["200 tok/s [https://site2-1.example.com/doc]"], entities: ["BF16"] },
          { node_id: "n4", summary: "Peano VLIW scheduling limits.", key_facts: ["201 tok/s [https://site2-2.example.com/doc]"], entities: ["VLIW"] },
        ],
        new_queries: [
          { parent_id: "n3", query: "XDNA2 DMA memtile bandwidth limit", angle: "memory wall", priority: 90 },
        ],
        reprioritize: [],
        gaps: ["Verify DMA memtile bottleneck"],
        sufficient: false,
      }),
      // 4. Wave 3 (depth 2) reflection -> final depth reached
      JSON.stringify({
        wave_findings: [
          { node_id: "n5", summary: "MemTile DMA caps at 300.", key_facts: ["300 tok/s [https://site3-1.example.com/doc]"], entities: ["MemTile"] },
        ],
        new_queries: [],
        reprioritize: [],
        gaps: [],
        sufficient: true,
        stop_reason: "depth_complete",
      }),
      // 5. Bottom-up backtrack consolidation
      JSON.stringify({
        backtrack_summary: "- 硬件架構鏈 (n1→n3→n5): AIE2P 32 tiles + BF16 200 + MemTile DMA 300\n- 編譯器鏈 (n2→n4): IRON + Peano VLIW 限制",
        topic_summary: "Covers Strix Halo XDNA2 32-tile AIE2P hardware, BF16/MemTile limits, and IRON/Peano compiler toolchain.",
        retrieval_queries: ["AIE2P BF16 throughput", "MemTile DMA", "Peano VLIW"],
      }),
    );

    const progressMsgs: string[] = [];
    const run1 = await runDeepResearch({
      question: "深度搜尋 Strix Halo XDNA2 架構與編譯器瓶頸",
      maxDepth: 3,
      breadth: 2,
      sessionId: "pi-sess-main",
      sessionDir,
      clock: { iso: "2026-12-30T15:00:00Z", timezone: "Asia/Taipei" },
      worker,
      llm: { endpoint: "http://127.0.0.1:8011/v1/chat/completions", model: "qwen4-35b-a3b", local: true },
      onProgress: (line) => { if (line) progressMsgs.push(line); },
    });

    assert.equal(run1.topicAction, "created");
    assert.equal(run1.wavesCompleted, 3);
    assert.equal(run1.maxDepthReached, 3);
    assert.equal(run1.totalDocs, 5);
    assert.equal(run1.tree.length, 5);
    // Verify bottom-up backtrack rolled up child findings into depth-0 root n1!
    const rootN1 = run1.tree.find((n) => n.id === "n1")!;
    assert.ok(rootN1.rolledUp?.includes("AIE2P BF16 matrix MAC throughput"));
    assert.ok(run1.packet.includes("Bottom-Up Backtrack Synthesis"));
    assert.ok(run1.packet.includes("site3-1.example.com/doc"));
    assert.ok(progressMsgs.some((m) => m.includes("[深度 1/3]")));
    assert.ok(progressMsgs.some((m) => m.includes("[深度 3/3]")));
    assert.ok(existsSync(join(run1.topicDir, "chunks.jsonl")));

    // --- RUN 2: Same topic continuation -> LLM router says "continue", RAG accumulates! ---
    llmReplies.push(
      // 1. Topic router -> continue Topic A
      JSON.stringify({ decision: "continue", topic_id: run1.topicId, title: run1.topicTitle, reason: "same XDNA2 subject, deeper focus on runtime" }),
      // 2. Seed planner -> proposes new follow-up query
      JSON.stringify({
        queries: [{ query: "XRT pyxrt XDNA2 dispatch latency", angle: "runtime overhead", priority: 94 }],
      }),
      // 3. Wave 1 reflection (maxDepth=1)
      JSON.stringify({
        wave_findings: [
          { node_id: "n6", summary: "XRT dispatch overhead is ~80us.", key_facts: ["400 tok/s [https://site4-1.example.com/doc]"], entities: ["XRT"] },
        ],
        new_queries: [],
        reprioritize: [],
        gaps: [],
        sufficient: true,
      }),
      // 4. Backtrack consolidation
      JSON.stringify({
        backtrack_summary: "- 延續主題新增 XRT dispatch overhead 分析並與既有硬體/編譯器證據整合",
        topic_summary: "Covers XDNA2 hardware, IRON/Peano compiler, and XRT dispatch runtime.",
        retrieval_queries: ["XRT dispatch latency", "AIE2P BF16"],
      }),
    );

    const run2 = await runDeepResearch({
      question: "繼續深度搜尋 XDNA2 的 XRT runtime dispatch 延遲",
      maxDepth: 1,
      breadth: 2,
      sessionId: "pi-sess-main",
      sessionDir,
      clock: { iso: "2026-12-30T15:05:00Z", timezone: "Asia/Taipei" },
      worker,
      llm: { endpoint: "http://127.0.0.1:8011/v1/chat/completions", model: "qwen4-35b-a3b", local: true },
    });

    assert.equal(run2.topicAction, "continued");
    assert.equal(run2.topicId, run1.topicId);
    assert.equal(run2.totalDocs, 6, "kept all 5 docs from Run 1 + added 1 new doc");
    assert.ok(run2.packet.includes("site4-1.example.com/doc"));
    assert.ok(run2.packet.includes("site2-1.example.com/doc"), "retrieved cross-turn RAG evidence from Run 1 too");

    // --- RUN 3: Different topic -> LLM router says "new", opens a separate Topic B RAG in same session! ---
    llmReplies.push(
      // 1. Topic router -> new topic
      JSON.stringify({ decision: "new", topic_id: null, title: "北海道冬季旅遊", reason: "completely different travel topic" }),
      // 2. Seed planner
      JSON.stringify({
        title: "北海道冬季旅遊",
        queries: [{ query: "北海道 冬季 札幌 小樽 交通", angle: "transit", priority: 92 }],
      }),
      // 3. Wave 1 reflection
      JSON.stringify({
        wave_findings: [
          { node_id: "n1", summary: "JR Rapid Airport connects CTS to Sapporo.", key_facts: ["500 [https://site5-1.example.com/doc]"], entities: ["JR北海道"] },
        ],
        new_queries: [],
        reprioritize: [],
        gaps: [],
        sufficient: true,
      }),
      // 4. Backtrack
      JSON.stringify({
        backtrack_summary: "- 北海道冬季交通整理",
        topic_summary: "Hokkaido winter travel transit overview.",
        retrieval_queries: ["札幌 小樽 交通"],
      }),
    );

    const run3 = await runDeepResearch({
      question: "深度搜尋北海道冬季自由行交通與景點",
      maxDepth: 1,
      breadth: 2,
      sessionId: "pi-sess-main",
      sessionDir,
      clock: { iso: "2026-12-30T15:10:00Z", timezone: "Asia/Taipei" },
      worker,
      llm: { endpoint: "http://127.0.0.1:8011/v1/chat/completions", model: "qwen4-35b-a3b", local: true },
    });

    assert.equal(run3.topicAction, "created");
    assert.notEqual(run3.topicId, run1.topicId);
    assert.equal(run3.totalDocs, 1, "new topic RAG is cleanly isolated from XDNA2 topic");
    const manifestTopics = new SessionRagStore(sessionDir, "pi-sess-main").listTopics();
    assert.equal(manifestTopics.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("extension registers deep_research beside research, honors guards, and streams PiWeb progress + sites", async () => {
  const sessionDir = makeTempDir("pi-dr-ext-");
  const updates: any[] = [];
  const fakeWorker = {
    async research(params: any, _sid: string, _signal: AbortSignal, _onEv: any, onActivity: any) {
      onActivity?.({
        done: true,
        searches: params.queries.map((q: string) => ({ query: q, engine: "4get", state: "done", results: 1 })),
        pages: [{ url: "https://ext.example.com/guide", title: "Ext Guide", state: "ok" }],
      });
      return {
        id: 1,
        ok: true,
        text: "## [s1] Ext Guide — https://ext.example.com/guide\nVerified guide text about deep research BFS.\n",
      };
    },
  };
  const { tools, fire } = await register({ worker: fakeWorker });
  assert.ok(tools.has("research"));
  assert.ok(tools.has("deep_research"), "deep_research registered right beside research");

  const dr = tools.get("deep_research")!;
  assert.match(dr.description, /深度搜尋/);
  assert.match(dr.description, /deep research/i);
  assert.equal(DEFAULT_MAX_DEPTH, 6);

  // Guard check: unasked deep_research after research is blocked; explicit 深度搜尋 is allowed.
  const ctx = {
    sessionManager: { getSessionId: () => "g1", getSessionDir: () => sessionDir, getBranch: () => [] },
    getContextUsage: () => ({ tokens: 2000, contextWindow: 200000 }),
    model: { provider: "local-qwen4", id: "qwen4-35b-a3b", api: "openai-completions", baseUrl: "http://127.0.0.1:8011/v1" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
  };
  await fire("input", { text: "台北天氣如何" }, ctx);
  await fire("tool_result", { toolName: "research", isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
  const blocked = (await fire("tool_call", { toolName: "deep_research", input: { topic: "台北天氣" } }, ctx)) ?? {};
  assert.equal(blocked.block, true, "unasked deep_research after research is guarded");

  await fire("input", { text: "幫我深度搜尋 Strix Halo NPU 架構，深度 7" }, ctx);
  const allowed = (await fire("tool_call", { toolName: "deep_research", input: { topic: "Strix Halo NPU", max_depth: 7 } }, ctx)) ?? {};
  assert.equal(allowed.block, undefined, "explicit 深度搜尋 is allowed");

  // Execute tool end-to-end through Pi extension wrapper and verify PiWeb progress & renderResult!
  const realFetch = globalThis.fetch;
  const savedJid = process.env.PIWEB_CHANNEL_JID;
  process.env.PIWEB_CHANNEL_JID = "web:life";
  const replies = [
    JSON.stringify({ title: "Ext Deep Research", queries: [{ query: "BFS RAG test", angle: "test", priority: 95 }] }),
    JSON.stringify({
      wave_findings: [{ node_id: "n1", summary: "Found ext guide", key_facts: ["fact [https://ext.example.com/guide]"], entities: [] }],
      new_queries: [],
      reprioritize: [],
      gaps: [],
      sufficient: true,
    }),
    JSON.stringify({
      backtrack_summary: "- Ext guide confirmed",
      topic_summary: "Ext guide summary",
      retrieval_queries: ["BFS RAG test"],
    }),
  ];
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? "{}" } }] }))) as typeof fetch;

    const result = await dr.execute(
      "call-1",
      { topic: "BFS RAG 測試", seed_queries: ["BFS RAG test"], max_depth: 1, breadth: 2 },
      new AbortController().signal,
      (u: any) => updates.push(u),
      ctx,
    );
    assert.ok(result.content[0].text.includes("Ext Guide"));
    assert.ok(result.content[0].text.includes("omit the ```map block completely"), "carries updated PIWEB_MAP_RULE");
    assert.ok(updates.some((u) => typeof u.details?.message === "string" && u.details.message.includes("深度搜尋啟動")));
    assert.ok(updates.some((u) => Array.isArray(u.details?.research?.pages) && u.details.research.pages.length > 0));
    const rendered = dr.renderResult(result, { expanded: false }, { fg: (_c: string, t: string) => t });
    assert.ok(rendered);
  } finally {
    globalThis.fetch = realFetch;
    if (savedJid === undefined) delete process.env.PIWEB_CHANNEL_JID;
    else process.env.PIWEB_CHANNEL_JID = savedJid;
  }

  // Completing deep_research marks turn answered so subsequent unasked google_search stays guarded.
  await fire("input", { text: "幫我研究這個" }, ctx);
  await fire("tool_result", { toolName: "deep_research", isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
  const afterDr = (await fire("tool_call", { toolName: "google_search", input: { searches: [{ direction: "d", query: "q" }] } }, ctx)) ?? {};
  assert.equal(afterDr.block, true);

  // rag_search is registered beside deep_research, NEVER blocked by RESEARCH_DONE_GUARD,
  // and lets the main session list & query the persisted session RAG with zero web crawling!
  assert.ok(tools.has("rag_search"), "rag_search registered for main session RAG retrieval");
  const ragGuard = (await fire("tool_call", { toolName: "rag_search", input: { query: "BFS" } }, ctx)) ?? {};
  assert.equal(ragGuard.block, undefined, "rag_search is local read-only retrieval, never blocked");

  const ragTool = tools.get("rag_search")!;
  const listRes = await ragTool.execute("rag-list", { list_topics: true, include_tree: true }, new AbortController().signal, undefined, ctx);
  assert.match(listRes.content[0].text, /Ext Deep Research/);
  assert.equal(listRes.details.topicCount, 1);

  const queryRes = await ragTool.execute("rag-q", { query: "deep research BFS", top_k: 5 }, new AbortController().signal, undefined, ctx);
  assert.match(queryRes.content[0].text, /https:\/\/ext\.example\.com\/guide/);
  assert.equal(queryRes.details.hitCount, 1);
});

test("non-openai-completions Pi models (Codex, Anthropic, ModelCorp Responses) run natively via ctx.modelRegistry.complete without hardcoded local endpoint", async () => {
  const sessionDir = makeTempDir("pi-dr-native-");
  const fakeWorker = {
    async research() {
      return {
        id: 1,
        ok: true,
        text: "## [s1] Codex Doc — https://codex.example.com/spec\nNative modelRegistry.complete works across all Pi providers.\n",
      };
    },
  };
  const { tools } = await register({ worker: fakeWorker });
  const dr = tools.get("deep_research")!;

  const nativeReplies = [
    JSON.stringify({ title: "Native Model Test", queries: [{ query: "native provider test", angle: "a", priority: 95 }] }),
    JSON.stringify({
      new_queries: [],
      wave_findings: [{ node_id: "n1", summary: "Native worked", key_facts: ["works [https://codex.example.com/spec]"], entities: [] }],
      reprioritize: [],
      gaps: [],
      sufficient: true,
    }),
    JSON.stringify({
      backtrack_summary: "- Verified via native ModelRegistry.complete",
      topic_summary: "Native provider test summary",
      retrieval_queries: ["native provider test"],
    }),
  ];
  let nativeCalls = 0;
  const realFetch = globalThis.fetch;
  try {
    // Make fetch throw to PROVE no hardcoded local HTTP endpoint is called when ctx.modelRegistry.complete succeeds!
    globalThis.fetch = (async () => {
      throw new Error("should not call local HTTP endpoint when native complete succeeds");
    }) as typeof fetch;

    const ctx = {
      sessionManager: { getSessionId: () => "native-1", getSessionDir: () => sessionDir, getBranch: () => [] },
      getContextUsage: () => ({ tokens: 1000, contextWindow: 200000 }),
      model: { provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-codex-responses" },
      modelRegistry: {
        async complete(_model: unknown, _context: unknown, _opts: unknown) {
          nativeCalls++;
          return { content: [{ type: "text", text: nativeReplies.shift() ?? "{}" }] };
        },
      },
    };
    const res = await dr.execute(
      "call-native",
      { topic: "測試切換到 Codex/Claude 模型", max_depth: 1, breadth: 1 },
      new AbortController().signal,
      undefined,
      ctx,
    );
    assert.equal(nativeCalls, 3, "seed planner + wave reflector + backtrack all ran through native ctx.modelRegistry.complete");
    assert.equal(res.details.planner, "openai-codex/gpt-5.6-sol (pi native)");
    assert.match(res.content[0].text, /codex\.example\.com\/spec/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("aborting mid-BFS preserves already-ingested RAG waves and requeues running PQ items", async () => {
  const sessionDir = makeTempDir("pi-dr-abort-");
  const controller = new AbortController();
  let waves = 0;
  const worker: ResearchWorkerLike = {
    async research(params) {
      waves++;
      if (waves === 2) {
        controller.abort();
        throw new Error("aborted");
      }
      return {
        id: waves,
        ok: true,
        text: `## [s1] Wave 1 Doc — https://w1.example.com/a\nPreserved wave 1 knowledge for ${params.queries[0]}.\n`,
      };
    },
  };
  const realFetch = globalThis.fetch;
  const replies = [
    JSON.stringify({ title: "Abort Test", queries: [{ query: "wave1 query", angle: "a", priority: 95 }] }),
    JSON.stringify({
      wave_findings: [{ node_id: "n1", summary: "Wave 1 ok", key_facts: [], entities: [] }],
      new_queries: [{ parent_id: "n1", query: "wave2 deeper query", angle: "b", priority: 90 }],
      reprioritize: [],
      gaps: ["wave2 pending"],
      sufficient: false,
    }),
  ];
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? "{}" } }] }))) as typeof fetch;

    const res = await runDeepResearch({
      question: "Abort safety test",
      maxDepth: 3,
      breadth: 2,
      sessionId: "sess-abort",
      sessionDir,
      clock: { iso: "2026-12-30T15:00:00Z", timezone: "Asia/Taipei" },
      worker,
      llm: { endpoint: "http://127.0.0.1:8011/v1/chat/completions", model: "qwen4-35b-a3b", local: true },
      signal: controller.signal,
    });
    assert.equal(res.stopReason, "aborted");
    assert.equal(res.totalDocs, 1, "wave 1 RAG document survived abort");
    assert.equal(res.remainingQueue.some((q) => q.query === "wave2 deeper query" && q.status === "queued"), true, "interrupted wave 2 query was safely requeued");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("resolveFallbackLlm reads settings.json + models.json without hardcoding a dead port", () => {
  const dir = makeTempDir("pi-agent-cfg-");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "local-qwen4", defaultModel: "qwen4-35b-a3b" }));
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "local-qwen4": {
          baseUrl: "http://127.0.0.1:8011/v1",
          api: "openai-completions",
          models: [{ id: "qwen4-35b-a3b" }],
        },
      },
    }),
  );
  const llm = resolveFallbackLlm(dir);
  assert.equal(llm.endpoint, "http://127.0.0.1:8011/v1/chat/completions");
  assert.equal(llm.model, "qwen4-35b-a3b");
  assert.equal(llm.local, true);
});
