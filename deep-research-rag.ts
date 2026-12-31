/**
 * Session-scoped persistent multi-topic RAG store for `deep_research`.
 *
 * Storage lives inside the Pi agent's own session directory when available:
 *   <sessionDir>/deep-research-rag/<sessionId>/
 *     manifest.json                 — all topics in this Pi session
 *     topics/<topicId>/
 *       state.json                  — BFS tree, priority queue, visited queries, gaps
 *       documents.jsonl             — deduplicated crawled pages & snippets
 *       chunks.jsonl                — verbatim sentence-aligned passages (+ optional dense vectors)
 *
 * Because it lives under the Pi session directory and is keyed by `sessionId`,
 * the RAG automatically persists across turns and RPC restarts within the same
 * Pi session, rotates cleanly on `/pi new`, moves with Life archive promotion,
 * and disappears when a session is permanently purged.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface QueuedQuery {
  id: string;
  query: string;
  angle: string;
  depth: number;
  parentId: string | null;
  priority: number; // 0..100, higher pops first
  status: "queued" | "running" | "done" | "pruned";
  addedAt: number;
  reason?: string;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  depth: number;
  query: string;
  angle: string;
  priority: number;
  pagesCrawled: number;
  pagesSucceeded: number;
  newChunks: number;
  summary: string;
  keyFacts: string[];
  entities: string[];
  rolledUp?: string;
}

export interface TopicSummary {
  id: string;
  title: string;
  summary: string;
  recentQueries: string[];
  docCount: number;
  chunkCount: number;
  maxDepthReached: number;
  runs: number;
  createdAt: string;
  updatedAt: string;
}

export interface RagManifest {
  version: 1;
  sessionId: string;
  activeTopicId: string | null;
  topics: TopicSummary[];
}

export interface TopicState {
  id: string;
  title: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
  runs: number;
  maxDepthReached: number;
  nextNodeSeq: number;
  queue: QueuedQuery[];
  tree: TreeNode[];
  visitedQueries: string[];
  gaps: string[];
}

export interface RagDocument {
  docId: string;
  url: string;
  canonicalUrl: string;
  host: string;
  title: string;
  kind: "page_extract" | "search_snippet";
  contentSha256: string;
  depth: number;
  nodeId: string;
  query: string;
  fetchedAt: string;
  wordCount: number;
}

export interface RagChunk {
  chunkId: string;
  docId: string;
  url: string;
  host: string;
  title: string;
  kind: "page_extract" | "search_snippet";
  depth: number;
  nodeId: string;
  query: string;
  index: number;
  text: string;
  tokens: number;
  embedding?: number[];
}

export interface IngestInput {
  url: string;
  title: string;
  text: string;
  kind: "page_extract" | "search_snippet";
  depth: number;
  nodeId: string;
  query: string;
}

export interface IngestReport {
  docsAdded: number;
  docsUpgraded: number;
  docsSkipped: number;
  chunksAdded: number;
  totalDocs: number;
  totalChunks: number;
  newChunkIds: string[];
}

export interface EmbedConfig {
  endpoint: string; // OpenAI-compatible .../v1/embeddings
  model: string;
  headers?: Record<string, string>;
}

export interface RetrievedChunk {
  chunk: RagChunk;
  score: number;
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_WORD_RE = /[a-z0-9][a-z0-9_.+-]{1,}/g;
const SENTENCE_SPLIT_RE = /\n+|(?<=[。！？!?])|(?<=[.;:])\s+/;
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "what", "why", "how",
  "are", "was", "were", "does", "did", "not", "you", "your", "about", "into",
  "than", "then", "when", "which", "who", "whose", "will", "can", "its", "his",
  "her", "our", "their", "have", "has", "had", "use", "using", "http", "https",
  "www", "com", "org", "net", "html", "htm",
]);
const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "yclid", "mc_cid", "mc_eid", "ref", "si",
]);

function safeId(raw: string): string {
  const cleaned = String(raw || "default").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "default";
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function readJson<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Ignore a trailing partial line from a crashed write.
    }
  }
  return out;
}

function writeJsonl<T>(filePath: string, items: T[]): void {
  const body = items.length ? `${items.map((item) => JSON.stringify(item)).join("\n")}\n` : "";
  writeAtomic(filePath, body);
}

/** Canonical URL for deduplication across BFS waves and turns. */
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    let pathname = u.pathname.replace(/\/+$/, "") || "/";
    if (pathname === "/" && !u.search) return `${u.protocol}//${u.host}`;
    return `${u.protocol}//${u.host}${pathname}${u.search}`;
  } catch {
    return url.trim();
  }
}

export function urlHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase() || url;
  } catch {
    return url;
  }
}

/** Model-like rough token estimate (matching research/passages.py model_tokens). */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = trimmed.replace(CJK_RE, " ");
  const words = nonCjk.match(/[A-Za-z0-9_]+/g) ?? [];
  let wordUnits = 0;
  for (const w of words) wordUnits += Math.max(1, Math.ceil(w.length / 8));
  return Math.max(Math.ceil(0.92 * cjkCount + 1.7 * wordUnits), Math.ceil(trimmed.length / 6));
}

export function roughWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(CJK_RE) ?? []).length;
  const latin = (trimmed.replace(CJK_RE, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(cjk + latin, Math.ceil(trimmed.length / 8));
}

/** Multilingual tokenizer for BM25: Latin/alphanumeric words + CJK bigrams (and single-char fallback). */
export function tokenize(text: string): string[] {
  const low = text.toLowerCase();
  const out: string[] = [];
  for (const w of low.match(LATIN_WORD_RE) ?? []) {
    if (!STOP_WORDS.has(w)) out.push(w);
  }
  for (const run of low.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.push(run.slice(i, i + 2));
      }
    }
  }
  return out;
}

/** Sentence-aligned overlapping chunker that keeps passages verbatim. */
export function chunkText(text: string, targetChars = 850, overlapChars = 120): string[] {
  const sentences = text
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sentences.length) return [];

  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;

  const pushCurrent = () => {
    if (!current.length) return;
    chunks.push(current.join("\n"));
    // Keep trailing sentences up to overlapChars for context continuity across boundaries.
    const carry: string[] = [];
    let carryLen = 0;
    for (let i = current.length - 1; i >= 0; i--) {
      const s = current[i];
      if (carryLen + s.length > overlapChars && carry.length > 0) break;
      carry.unshift(s);
      carryLen += s.length + 1;
    }
    current = carry;
    currentLen = carryLen;
  };

  for (const rawSentence of sentences) {
    // Hard-split extraordinarily long unbroken lines (e.g. minified tables/logs).
    const parts: string[] = [];
    if (rawSentence.length > targetChars * 1.4) {
      for (let i = 0; i < rawSentence.length; i += targetChars) {
        parts.push(rawSentence.slice(i, i + targetChars));
      }
    } else {
      parts.push(rawSentence);
    }
    for (const s of parts) {
      if (current.length > 0 && currentLen + s.length + 1 > targetChars) {
        pushCurrent();
      }
      current.push(s);
      currentLen += s.length + 1;
    }
  }
  if (current.length) {
    const joined = current.join("\n");
    if (!chunks.length || chunks[chunks.length - 1] !== joined) {
      chunks.push(joined);
    }
  }
  return chunks;
}

function l2Normalize(vec: number[]): number[] {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum);
  return norm > 0 ? vec.map((v) => v / norm) : vec;
}

function dot(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

/** Optional OpenAI-compatible embeddings client. Returns undefined on any failure so retrieval stays available. */
export async function fetchEmbeddings(
  texts: string[],
  embedConfig?: EmbedConfig,
  signal?: AbortSignal,
): Promise<number[][] | undefined> {
  if (!embedConfig || !texts.length) return undefined;
  try {
    const timeout = AbortSignal.timeout(15_000);
    const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(embedConfig.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(embedConfig.headers ?? {}) },
      body: JSON.stringify({ model: embedConfig.model, input: texts }),
      signal: mergedSignal,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
    if (!Array.isArray(data.data) || data.data.length !== texts.length) return undefined;
    const ordered = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (ordered.some((item) => !Array.isArray(item.embedding) || !item.embedding.length)) return undefined;
    return ordered.map((item) => l2Normalize(item.embedding!));
  } catch {
    return undefined;
  }
}

/** Resolve the session's RAG root directory. */
export function resolveRagRoot(sessionDir: string | undefined, sessionId: string): string {
  const sid = safeId(sessionId);
  if (sessionDir && sessionDir.trim()) {
    return join(sessionDir, "deep-research-rag", sid);
  }
  return join(tmpdir(), "pi-deep-research-rag", sid);
}

/** Session-scoped multi-topic RAG manager. */
export class SessionRagStore {
  readonly rootDir: string;
  readonly sessionId: string;
  readonly manifestPath: string;
  readonly embedConfig?: EmbedConfig;

  constructor(sessionDir: string | undefined, sessionId: string, embedConfig?: EmbedConfig) {
    this.sessionId = sessionId;
    this.rootDir = resolveRagRoot(sessionDir, sessionId);
    this.manifestPath = join(this.rootDir, "manifest.json");
    this.embedConfig = embedConfig;
  }

  loadManifest(): RagManifest {
    const existing = readJson<RagManifest>(this.manifestPath);
    if (existing && existing.version === 1 && Array.isArray(existing.topics)) {
      return existing;
    }
    return { version: 1, sessionId: this.sessionId, activeTopicId: null, topics: [] };
  }

  saveManifest(manifest: RagManifest): void {
    writeAtomic(this.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  listTopics(): TopicSummary[] {
    return this.loadManifest().topics;
  }

  topicDir(topicId: string): string {
    return join(this.rootDir, "topics", safeId(topicId));
  }

  createTopic(title: string, summary = ""): TopicRag {
    const manifest = this.loadManifest();
    const id = `t${manifest.topics.length + 1}-${randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const state: TopicState = {
      id,
      title: title.trim() || "Untitled Topic",
      summary: summary.trim(),
      createdAt: now,
      updatedAt: now,
      runs: 0,
      maxDepthReached: 0,
      nextNodeSeq: 1,
      queue: [],
      tree: [],
      visitedQueries: [],
      gaps: [],
    };
    const topic = new TopicRag(this, state, [], []);
    topic.saveAll();
    manifest.activeTopicId = id;
    manifest.topics.push(topic.toSummary());
    this.saveManifest(manifest);
    return topic;
  }

  openTopic(topicId: string): TopicRag | undefined {
    const dir = this.topicDir(topicId);
    const state = readJson<TopicState>(join(dir, "state.json"));
    if (!state) return undefined;
    const docs = readJsonl<RagDocument>(join(dir, "documents.jsonl"));
    const chunks = readJsonl<RagChunk>(join(dir, "chunks.jsonl"));
    return new TopicRag(this, state, docs, chunks);
  }

  syncTopicSummary(topic: TopicRag): void {
    const manifest = this.loadManifest();
    const summary = topic.toSummary();
    const idx = manifest.topics.findIndex((t) => t.id === topic.state.id);
    if (idx >= 0) manifest.topics[idx] = summary;
    else manifest.topics.push(summary);
    manifest.activeTopicId = topic.state.id;
    this.saveManifest(manifest);
  }

  /**
   * Read-only retrieval across one or all topics in this Pi session's RAG.
   * Used by the `rag_search` tool so the main session can query accumulated deep-research
   * knowledge directly through the extension without re-crawling the web.
   */
  async searchSession(
    query: string,
    opts: {
      topicId?: string;
      topK?: number;
      tokenBudget?: number;
      maxPerUrl?: number;
      maxPerHost?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    manifest: RagManifest;
    searchedTopics: TopicRag[];
    hits: Array<{ topicId: string; topicTitle: string; chunk: RagChunk; score: number }>;
  }> {
    const manifest = this.loadManifest();
    const cleanQuery = query.trim();
    const topK = Math.max(1, Math.min(20, Math.round(opts.topK ?? 8)));
    const tokenBudget = opts.tokenBudget ?? 6000;

    let targetSummaries = manifest.topics;
    const filter = opts.topicId?.trim();
    if (filter) {
      const low = filter.toLowerCase();
      const exact = manifest.topics.filter((t) => t.id.toLowerCase() === low || t.title.toLowerCase() === low);
      targetSummaries = exact.length
        ? exact
        : manifest.topics.filter((t) => t.id.toLowerCase().includes(low) || t.title.toLowerCase().includes(low));
    }

    const searchedTopics = targetSummaries
      .map((s) => this.openTopic(s.id))
      .filter((t): t is TopicRag => Boolean(t));

    if (!cleanQuery || !searchedTopics.length) {
      return { manifest, searchedTopics, hits: [] };
    }

    const perTopicHits = await Promise.all(
      searchedTopics.map(async (topic) => {
        const res = await topic.retrieve([cleanQuery], {
          topK,
          tokenBudget,
          maxPerUrl: opts.maxPerUrl ?? 2,
          maxPerHost: opts.maxPerHost ?? 4,
          signal: opts.signal,
        });
        return res.map((h) => ({
          topicId: topic.state.id,
          topicTitle: topic.state.title,
          chunk: h.chunk,
          // Slight tie-breaker preference for the session's active topic when scores match.
          score: h.score * (topic.state.id === manifest.activeTopicId ? 1.05 : 1.0),
        }));
      }),
    );

    const merged = perTopicHits.flat().sort((a, b) => b.score - a.score);
    const selected: Array<{ topicId: string; topicTitle: string; chunk: RagChunk; score: number }> = [];
    let usedTokens = 0;
    for (const hit of merged) {
      if (selected.length >= topK) break;
      if (usedTokens + hit.chunk.tokens > tokenBudget && selected.length > 0) continue;
      selected.push(hit);
      usedTokens += hit.chunk.tokens;
    }

    return { manifest, searchedTopics, hits: selected };
  }
}

/** One topic's persistent RAG (documents, chunks, BFS tree, and priority queue). */
export class TopicRag {
  readonly store: SessionRagStore;
  readonly dir: string;
  readonly state: TopicState;
  readonly documents: RagDocument[];
  readonly chunks: RagChunk[];
  private readonly docByCanonical: Map<string, RagDocument>;

  constructor(store: SessionRagStore, state: TopicState, documents: RagDocument[], chunks: RagChunk[]) {
    this.store = store;
    this.dir = store.topicDir(state.id);
    this.state = state;
    this.documents = documents;
    this.chunks = chunks;
    this.docByCanonical = new Map(documents.map((d) => [d.canonicalUrl, d]));
  }

  get statePath(): string {
    return join(this.dir, "state.json");
  }

  get documentsPath(): string {
    return join(this.dir, "documents.jsonl");
  }

  get chunksPath(): string {
    return join(this.dir, "chunks.jsonl");
  }

  toSummary(): TopicSummary {
    const recentQueries = this.state.tree
      .slice(-8)
      .map((n) => n.query)
      .filter(Boolean);
    return {
      id: this.state.id,
      title: this.state.title,
      summary: this.state.summary,
      recentQueries,
      docCount: this.documents.length,
      chunkCount: this.chunks.length,
      maxDepthReached: this.state.maxDepthReached,
      runs: this.state.runs,
      createdAt: this.state.createdAt,
      updatedAt: this.state.updatedAt,
    };
  }

  saveState(): void {
    this.state.updatedAt = new Date().toISOString();
    writeAtomic(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
    this.store.syncTopicSummary(this);
  }

  saveAll(): void {
    mkdirSync(this.dir, { recursive: true });
    this.state.updatedAt = new Date().toISOString();
    writeAtomic(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
    writeJsonl(this.documentsPath, this.documents);
    writeJsonl(this.chunksPath, this.chunks);
    this.store.syncTopicSummary(this);
  }

  /** Ingest crawled pages/snippets into this topic's RAG with URL+hash dedup and snippet→page upgrade. */
  async ingest(inputs: IngestInput[], signal?: AbortSignal): Promise<IngestReport> {
    let docsAdded = 0;
    let docsUpgraded = 0;
    let docsSkipped = 0;
    const newlyCreatedChunks: RagChunk[] = [];
    const now = new Date().toISOString();

    for (const input of inputs) {
      const cleanText = String(input.text ?? "").trim();
      const url = String(input.url ?? "").trim();
      if (!url || !cleanText) {
        docsSkipped++;
        continue;
      }
      const canon = canonicalUrl(url);
      const sha = createHash("sha256").update(cleanText).digest("hex");
      const existing = this.docByCanonical.get(canon);

      if (existing) {
        // Never downgrade a full page extract to a snippet, and skip identical content.
        if (existing.kind === "page_extract" && input.kind === "search_snippet") {
          docsSkipped++;
          continue;
        }
        if (existing.contentSha256 === sha && existing.kind === input.kind) {
          docsSkipped++;
          continue;
        }
        // Upgrade snippet→page or refreshed page content: replace previous chunks for this docId.
        for (let i = this.chunks.length - 1; i >= 0; i--) {
          if (this.chunks[i].docId === existing.docId) this.chunks.splice(i, 1);
        }
        existing.title = input.title.trim() || existing.title;
        existing.kind = input.kind;
        existing.contentSha256 = sha;
        existing.depth = Math.min(existing.depth, input.depth);
        existing.fetchedAt = now;
        existing.wordCount = roughWords(cleanText);
        const parts = chunkText(cleanText);
        for (let idx = 0; idx < parts.length; idx++) {
          const text = parts[idx];
          const chunk: RagChunk = {
            chunkId: `${existing.docId}-c${idx + 1}`,
            docId: existing.docId,
            url: existing.url,
            host: existing.host,
            title: existing.title,
            kind: existing.kind,
            depth: input.depth,
            nodeId: input.nodeId,
            query: input.query,
            index: idx,
            text,
            tokens: estimateTokens(text),
          };
          this.chunks.push(chunk);
          newlyCreatedChunks.push(chunk);
        }
        docsUpgraded++;
        continue;
      }

      const docId = `d${this.documents.length + 1}`;
      const doc: RagDocument = {
        docId,
        url,
        canonicalUrl: canon,
        host: urlHost(url),
        title: input.title.trim() || urlHost(url),
        kind: input.kind,
        contentSha256: sha,
        depth: input.depth,
        nodeId: input.nodeId,
        query: input.query,
        fetchedAt: now,
        wordCount: roughWords(cleanText),
      };
      this.documents.push(doc);
      this.docByCanonical.set(canon, doc);

      const parts = chunkText(cleanText);
      for (let idx = 0; idx < parts.length; idx++) {
        const text = parts[idx];
        const chunk: RagChunk = {
          chunkId: `${docId}-c${idx + 1}`,
          docId,
          url: doc.url,
          host: doc.host,
          title: doc.title,
          kind: doc.kind,
          depth: input.depth,
          nodeId: input.nodeId,
          query: input.query,
          index: idx,
          text,
          tokens: estimateTokens(text),
        };
        this.chunks.push(chunk);
        newlyCreatedChunks.push(chunk);
      }
      docsAdded++;
    }

    // Optional dense embeddings for newly created chunks when an embedding endpoint is configured.
    if (this.store.embedConfig && newlyCreatedChunks.length > 0) {
      const BATCH = 32;
      for (let i = 0; i < newlyCreatedChunks.length; i += BATCH) {
        const slice = newlyCreatedChunks.slice(i, i + BATCH);
        const vectors = await fetchEmbeddings(
          slice.map((c) => `${c.title}\n${c.text}`),
          this.store.embedConfig,
          signal,
        );
        if (!vectors) break;
        for (let j = 0; j < slice.length; j++) slice[j].embedding = vectors[j];
      }
    }

    if (docsAdded > 0 || docsUpgraded > 0) {
      this.saveAll();
    }

    return {
      docsAdded,
      docsUpgraded,
      docsSkipped,
      chunksAdded: newlyCreatedChunks.length,
      totalDocs: this.documents.length,
      totalChunks: this.chunks.length,
      newChunkIds: newlyCreatedChunks.map((c) => c.chunkId),
    };
  }

  /**
   * Hybrid multi-query retrieval over this topic's RAG using BM25 (+ optional dense cosine)
   * fused via Reciprocal Rank Fusion (RRF), with per-URL and per-host diversity caps.
   */
  async retrieve(
    queries: string[],
    opts: {
      topK?: number;
      tokenBudget?: number;
      maxPerUrl?: number;
      maxPerHost?: number;
      onlyChunkIds?: Set<string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<RetrievedChunk[]> {
    const cleanQueries = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
    if (!cleanQueries.length || !this.chunks.length) return [];

    const pool = opts.onlyChunkIds
      ? this.chunks.filter((c) => opts.onlyChunkIds!.has(c.chunkId))
      : this.chunks;
    if (!pool.length) return [];

    const topK = opts.topK ?? 24;
    const tokenBudget = opts.tokenBudget ?? 9000;
    const maxPerUrl = opts.maxPerUrl ?? 2;
    const maxPerHost = opts.maxPerHost ?? 4;

    // Precompute corpus statistics for Okapi BM25 over the active chunk pool.
    const N = pool.length;
    const docTokens: string[][] = [];
    const titleTokens: Set<string>[] = [];
    const df = new Map<string, number>();
    let totalLen = 0;

    for (const chunk of pool) {
      const toks = tokenize(chunk.text);
      const tToks = new Set(tokenize(chunk.title));
      docTokens.push(toks);
      titleTokens.push(tToks);
      totalLen += Math.max(1, toks.length);
      const seen = new Set<string>([...toks, ...tToks]);
      for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
    }
    const avgLen = Math.max(1, totalLen / N);
    const k1 = 1.5;
    const b = 0.75;

    // Optional query embeddings when chunks have stored embeddings.
    const hasVectors = pool.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
    const queryVectors = hasVectors && this.store.embedConfig
      ? await fetchEmbeddings(cleanQueries, this.store.embedConfig, opts.signal)
      : undefined;

    const rrfScores = new Map<number, number>();
    const RRF_K = 60;

    for (let qi = 0; qi < cleanQueries.length; qi++) {
      const qToks = [...new Set(tokenize(cleanQueries[qi]))];
      const weight = qi === 0 ? 1.5 : 1.0; // primary question gets extra weight

      // 1. BM25 lexical ranking
      if (qToks.length) {
        const bm25Ranked: Array<{ idx: number; score: number }> = [];
        for (let i = 0; i < N; i++) {
          const toks = docTokens[i];
          const tSet = titleTokens[i];
          const tf = new Map<string, number>();
          for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
          let s = 0;
          const dl = Math.max(1, toks.length);
          for (const qt of qToks) {
            const freq = (tf.get(qt) ?? 0) + (tSet.has(qt) ? 2 : 0);
            if (!freq) continue;
            const docFreq = df.get(qt) ?? 0;
            const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
            s += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / avgLen))));
          }
          if (s > 0) {
            // Prefer full page extracts over short search snippets.
            if (pool[i].kind === "page_extract") s *= 1.25;
            bm25Ranked.push({ idx: i, score: s });
          }
        }
        bm25Ranked.sort((a, b) => b.score - a.score);
        for (let rank = 0; rank < bm25Ranked.length; rank++) {
          const idx = bm25Ranked[rank].idx;
          rrfScores.set(idx, (rrfScores.get(idx) ?? 0) + weight / (RRF_K + rank + 1));
        }
      }

      // 2. Dense vector cosine ranking (when embeddings exist)
      const qVec = queryVectors?.[qi];
      if (qVec) {
        const vecRanked: Array<{ idx: number; score: number }> = [];
        for (let i = 0; i < N; i++) {
          const cVec = pool[i].embedding;
          if (!cVec) continue;
          const sim = dot(qVec, cVec);
          if (sim > 0) vecRanked.push({ idx: i, score: sim });
        }
        vecRanked.sort((a, b) => b.score - a.score);
        for (let rank = 0; rank < vecRanked.length; rank++) {
          const idx = vecRanked[rank].idx;
          rrfScores.set(idx, (rrfScores.get(idx) ?? 0) + weight / (RRF_K + rank + 1));
        }
      }
    }

    // Fallback: if lexical terms were sparse (e.g. cross-lingual query without embeddings),
    // include the earliest page_extract chunks so the reflector always sees fresh crawled text.
    if (rrfScores.size === 0) {
      for (let i = 0; i < Math.min(pool.length, topK); i++) {
        rrfScores.set(i, (pool[i].kind === "page_extract" ? 0.01 : 0.005) / (i + 1));
      }
    }

    const sorted = [...rrfScores.entries()].sort((a, b) => b[1] - a[1]);
    const selected: RetrievedChunk[] = [];
    const perUrl = new Map<string, number>();
    const perHost = new Map<string, number>();
    let usedTokens = 0;

    for (const [idx, score] of sorted) {
      if (selected.length >= topK) break;
      const chunk = pool[idx];
      const uKey = canonicalUrl(chunk.url);
      if ((perUrl.get(uKey) ?? 0) >= maxPerUrl) continue;
      if ((perHost.get(chunk.host) ?? 0) >= maxPerHost) continue;
      if (usedTokens + chunk.tokens > tokenBudget && selected.length > 0) continue;

      selected.push({ chunk, score });
      perUrl.set(uKey, (perUrl.get(uKey) ?? 0) + 1);
      perHost.set(chunk.host, (perHost.get(chunk.host) ?? 0) + 1);
      usedTokens += chunk.tokens;
    }

    return selected;
  }
}
