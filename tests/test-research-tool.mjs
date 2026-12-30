import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { message, register } from './fixtures/extension.mjs';

const Y = new Date().getFullYear();
const QUERIES = {q1: 'q1', q2: 'q2', q3: 'q3', q4: 'q4'};

/** Stands in for WorkerClient: research streams `prefixes` as evidence frames, then replies with `packet`. */
function fakeWorker() {
 const worker = {
  calls: [], added: [], cleaned: [], prefixes: [], packet: 'stable prefix\nfooter', fail: false,
  async research(params, sessionId, signal, onEvidence, onActivity) {
   worker.calls.push({params, sessionId, signal});
   await new Promise(setImmediate);  // frames arrive after the request, as on the socket
   // `frames` mixes activity snapshots (objects) and evidence prefixes (strings), in arrival order.
   for (const frame of worker.frames ?? worker.prefixes) typeof frame === 'string' ? onEvidence(frame) : onActivity(frame);
   await worker.hold;
   if (worker.fail) throw new Error('research_failed');
   return {id: 1, ok: true, type: 'result', action: 'research', jobId: params.jobId, status: 'collected',
    fullEvidenceDelivered: true, text: worker.packet};
  },
  async addQuery(sessionId, payload) { worker.added.push(payload); },
  async request() { return {}; },
  async cleanupSession(sessionId) { worker.cleaned.push(sessionId); },
  disconnect() {},
 };
 return worker;
}

async function setup({prefill = false, user = '使用者的問題', config} = {}) {
 process.env.RESEARCH_ACTIVE_PREFILL = prefill ? '1' : '0';
 const worker = fakeWorker();
 const {tools, fire} = await register({config, worker});
 let branch = [];
 const ctx = {getContextUsage: () => ({tokens: 1000, contextWindow: 200000}),
  sessionManager: {getSessionId: () => 'owner', getBranch: () => branch},
  prefill: {begin: () => { throw new Error('research must not drive a disabled prefill'); }}};
 const ask = async (text, previousAnswer = '') => {
  branch = previousAnswer ? [message('user', 'x'), message('assistant', previousAnswer)] : [];
  await fire('input', {text}, ctx);
 };
 const research = (callId, params = QUERIES, onUpdate, context = ctx) => tools.get('research').execute(callId, params, undefined, onUpdate, context);
 // A streamed research tool call: argument deltas, then its end.
 const stream = (delta, {id = 'tc-1', name = 'research', type = 'toolcall_delta'} = {}) =>
  fire('message_update', {assistantMessageEvent: {type, contentIndex: 0, delta, partial: {content: [{type: 'toolCall', id, name}]}}}, ctx);
 const end = (stopReason, ids = []) =>
  fire('message_end', {message: {role: 'assistant', stopReason, content: ids.map((id) => ({type: 'toolCall', id, name: 'research'}))}}, ctx);
 if (user) await ask(user);
 return {worker, tools, fire, ctx, ask, research, stream, end};
}

test('evidence streams as cumulative updates and the result extends the last one', async () => {
 const {worker, research} = await setup();
 worker.prefixes = ['stable', 'stable prefix', 'stable prefix'];
 const updates = [];
 const result = await research('call-1', QUERIES, (update) => updates.push(update));
 assert.deepEqual(updates.map((u) => u.content.map((c) => c.text).join('')), ['', 'stable', 'stable prefix'],
  'status first (no text), then each longer committed prefix once');
 assert.deepEqual(updates.map((u) => u.details.status), ['running', 'evidence', 'evidence']);
 assert.equal(updates[0].details.jobId, worker.calls[0].params.jobId);
 assert.ok(result.content[0].text.startsWith('stable prefix'), 'the result extends the last update');
 assert.equal(result.details.text, undefined, 'the packet is the content, not a detail');
 assert.equal(result.details.status, 'collected');
 assert.equal(result.details.prefill, undefined);
 await research('call-2');  // no onUpdate callback: nothing is sent
});

const page = (host, state) => ({url: `https://www.${host}/a/b?c=1`, title: `title ${host}`, state});
const activity = (pages, {done = false, searches = [['q1', 'done'], ['q2', 'running']]} = {}) => ({
 type: 'progress', phase: 'activity', done, pages,
 searches: searches.map(([query, state]) => ({query, engine: '4get', state, results: state === 'done' ? 5 : 0})),
});

test('the sites being read ride on every update, with a step line when new ones open', async () => {
 const {worker, research} = await setup();
 worker.frames = [
  activity([]),
  activity([page('a.example', 'loading'), page('b.example', 'loading')]),
  'Today: 2026-01-01',
  activity([page('a.example', 'ok'), page('b.example', 'loading')]),
  activity([page('a.example', 'ok'), page('b.example', 'failed'), page('c.example', 'loading')]),
  'Today: 2026-01-01\n[s1] evidence',
  activity([page('a.example', 'ok'), page('b.example', 'failed'), page('c.example', 'dropped')],
   {done: true, searches: [['q1', 'done'], ['q2', 'done']]}),
 ];
 worker.packet = 'Today: 2026-01-01\n[s1] evidence\nfooter';
 const updates = [];
 const result = await research('call-1', QUERIES, (update) => updates.push(update));
 assert.deepEqual(updates.map((u) => u.details.status),
  ['running', 'crawling', 'crawling', 'evidence', 'crawling', 'crawling', 'evidence', 'crawled']);
 const texts = updates.map((u) => u.content.map((c) => c.text).join(''));
 assert.deepEqual(texts, ['', '', '', 'Today: 2026-01-01', 'Today: 2026-01-01', 'Today: 2026-01-01',
  'Today: 2026-01-01\n[s1] evidence', 'Today: 2026-01-01\n[s1] evidence'], 'a sites update keeps the evidence text shown so far');
 assert.ok(texts.every((text) => result.content[0].text.startsWith(text)), 'every update stays a prefix of the result');
 assert.equal(updates[0].details.research, undefined);
 assert.deepEqual(updates[2].details.research, {done: false, searches: {done: 1, total: 2},
  pages: [{host: 'a.example', state: 'loading'}, {host: 'b.example', state: 'loading'}]}, 'hosts only: no path, no www.');
 assert.deepEqual(updates[3].details.research, updates[2].details.research, 'an evidence update carries the sites too');
 const messages = updates.map((u) => u.details.message?.replace(/^\d+\.\ds /, ''));
 assert.deepEqual(messages, [undefined, undefined, '🌐 讀 a.example、b.example', undefined, undefined, '🌐 讀 c.example',
  undefined, '✅ 讀完 1/3 個網站（2 個搜尋）'], 'one line per batch of new sites and one at the end');
 assert.match(updates[2].details.message, /^\d+\.\ds 🌐/, 'a step line starts with the seconds since the job began');
 assert.deepEqual(result.details.research, updates.at(-1).details.research, 'the result keeps the last snapshot');
 assert.equal(result.details.message, undefined);
});

test('sites found while the call was still being written are shown as soon as it runs', async () => {
 const {worker, research, stream, tools} = await setup();
 let release;
 worker.hold = new Promise((resolve) => { release = resolve; });
 worker.frames = [activity([page('early.example', 'loading')])];
 await stream('{"q1": "first query", "q2');
 await new Promise((resolve) => setTimeout(resolve, 5));   // the job runs and reports before execute()
 const updates = [];
 const running = tools.get('research').execute('tc-1', QUERIES, undefined, (update) => updates.push(update),
  {getContextUsage: () => ({tokens: 1000, contextWindow: 200000}), sessionManager: {getSessionId: () => 'owner', getBranch: () => []}});
 await new Promise((resolve) => setTimeout(resolve, 5));
 assert.deepEqual(updates.map((u) => u.details.status), ['running', 'crawling']);
 assert.deepEqual(updates[1].details.research.pages, [{host: 'early.example', state: 'loading'}]);
 release();
 await running;
});

test('frames that are not an activity snapshot are ignored', async () => {
 const {worker, research} = await setup();
 worker.frames = [{type: 'progress', phase: 'activity'}, {phase: 'activity', searches: [], pages: 'x'}, 'stable'];
 const updates = [];
 await research('call-1', QUERIES, (update) => updates.push(update));
 assert.deepEqual(updates.map((u) => u.details.status), ['running', 'evidence']);
 assert.equal(updates[1].details.research, undefined);
});

test("Pi's terminal shows the sites above the evidence preview", async () => {
 const {tools} = await setup();
 const theme = {fg: (color, text) => `<${color}>${text}</>`};
 const render = (result, expanded = false) => tools.get('research').renderResult(result, {expanded, isPartial: true}, theme, {}).render(200).map((l) => l.trimEnd());
 const research = {done: false, searches: {done: 1, total: 4},
  pages: [{host: 'a.example', state: 'ok'}, {host: 'b.example', state: 'loading'}, {host: 'c.example', state: 'failed'}]};
 assert.deepEqual(render({content: [], details: {research}}), [
  '<toolTitle>🌐 讀網站 2/3 · 搜尋 1/4</>',
  '<success>✓ a.example</>  <accent>… b.example</>  <error>✗ c.example</>',
 ]);
 const text = Array.from({length: 12}, (_, i) => `line ${i + 1}`).join('\n');
 const done = {...research, done: true, pages: research.pages.map((p) => ({...p, state: p.state === 'loading' ? 'ok' : p.state}))};
 const folded = render({content: [{type: 'text', text}], details: {research: done}});
 assert.equal(folded[0], '<toolTitle>🌐 讀了 2/3 個網站 · 4 個搜尋</>');
 assert.equal(folded.length, 2 + 10 + 1, 'ten lines of evidence, then how many more');
 assert.match(folded.at(-1), /2 more lines/);
 assert.equal(render({content: [{type: 'text', text}], details: {research: done}}, true).length, 2 + 12);
 assert.deepEqual(render({content: [{type: 'text', text: 'only text'}], details: {}}), ['<toolOutput>only text</>'],
  'a result without sites (an older worker) is the plain preview');
});

test('the research request carries exactly the declared fields', async () => {
 const {worker, research} = await setup();
 await research('call-1', {q1: 'q1', q2: ' ', q3: 'q3', q4: 'q4'});
 const {params} = worker.calls[0];
 assert.deepEqual(Object.keys(params).sort(), ['answer', 'clock', 'crawlConcurrency', 'crawlWordBudget', 'jobId', 'queries', 'question']);
 assert.deepEqual(params.queries, ['q1', 'q3', 'q4']);
 assert.equal(params.question, '使用者的問題');
 assert.equal(params.answer, 'breadth');
 assert.equal(params.crawlConcurrency, 32);
 assert.equal(params.crawlWordBudget, 20000);
 assert.deepEqual(Object.keys(params.clock).sort(), ['iso', 'timezone']);
 assert.ok(Number.isFinite(Date.parse(params.clock.iso)));
 const bare = await setup({user: ''});
 await bare.research('call-2');
 assert.equal(bare.worker.calls[0].params.question, 'q1 ; q2 ; q3 ; q4', 'without a user message the queries are the question');
});

test('research starts while q1 is written; q2-q4 join it and execute adopts it', async () => {
 const {worker, research, stream, end} = await setup({user: '台積電收盤價'});
 worker.prefixes = ['stable', 'stable prefix'];
 await stream('{');
 await stream('"q1": "台積電 收盤價');
 assert.equal(worker.calls.length, 0, 'an unfinished value starts nothing');
 await stream(` ${Y}-09-30", `);
 assert.equal(worker.calls.length, 1, 'the job starts as soon as q1 is complete');
 assert.deepEqual(worker.calls[0].params.queries, [`台積電 收盤價 ${Y}-09-30`]);
 assert.equal(worker.calls[0].params.streaming, true);
 assert.equal(worker.calls[0].params.question, '台積電收盤價');
 await stream(`"q2": "TSMC close ${Y - 1}", `);
 await stream(`"q2": "TSMC close ${Y - 1}", `);
 assert.deepEqual(worker.added, [{jobId: worker.calls[0].params.jobId, query: `TSMC close ${Y}`, index: 1}], 'q2 joins the running job once');
 await stream('', {type: 'toolcall_end'});
 assert.deepEqual(worker.added.at(-1), {jobId: worker.calls[0].params.jobId, done: true}, 'the end of the call closes the query stream');
 await stream('{"q1": "other"}', {id: 'tc-x', name: 'browser_intent'});
 assert.equal(worker.calls.length, 1, 'other tools are ignored');
 await new Promise(setImmediate);
 await end('toolUse', ['tc-1']);
 const log = [];
 const adopted = await research('tc-1', {...QUERIES, q1: `台積電 收盤價 ${Y}-09-30`}, (u) => log.push(u.content.map((c) => c.text).join('')));
 assert.equal(worker.calls.length, 1, 'execute adopts the running job instead of starting another');
 assert.deepEqual(log, ['', 'stable prefix'], 'evidence committed before adoption is replayed as one update');
 assert.ok(adopted.content[0].text.startsWith('stable prefix'));
});

test('a job whose call is not executed is cancelled and frees the session', async () => {
 const {worker, stream, end, research} = await setup();
 await stream('{"q1": "orphan query", ', {id: 'tc-3'});
 await stream('{"q1": "second call", ', {id: 'tc-4'});
 assert.equal(worker.calls.length, 1, 'one research job per session');
 await assert.rejects(research('tc-4'), /research_session_busy/);
 await end('stop');
 assert.equal(worker.calls[0].signal.aborted, true, 'no tool use: the job is cancelled');
 await stream('{"q1": "orphan query", ', {id: 'tc-5'});
 assert.equal(worker.calls.length, 2, 'the session is free again');
 await end('toolUse', ['tc-6']);
 assert.equal(worker.calls[1].signal.aborted, true, 'another call was executed: the job is cancelled');
});

test('a started job whose call never executes is dropped after a minute', async (t) => {
 const {worker, stream, research} = await setup();
 t.mock.timers.enable({apis: ['setTimeout']});
 await stream('{"q1": "rejected by validation later", ', {id: 'tc-7'});
 t.mock.timers.tick(60_000);
 t.mock.timers.reset();
 assert.equal(worker.calls[0].signal.aborted, true);
 await research('tc-8');
 assert.equal(worker.calls.length, 2);
});

test('a call RESEARCH_DONE_GUARD will block starts no job; asking for more or disabling researchRepeatGuard does', async () => {
 const {worker, fire, ctx, ask, stream, end} = await setup({user: '台積電收盤價'});
 await fire('tool_result', {toolName: 'research', isError: false, content: [{type: 'text', text: 'evidence'}]}, ctx);
 await stream('{"q1": "blocked follow-up query", ', {id: 'tc-9'});
 assert.equal(worker.calls.length, 0, 'a call the guard will block starts no speculative job');
 await ask('幫我再查更多');
 await stream('{"q1": "requested follow-up query", ', {id: 'tc-10'});
 assert.equal(worker.calls.length, 1, 'an explicit request for more still starts one');
 await end('stop');

 const unguarded = await setup({user: '台積電收盤價', config: {researchRepeatGuard: false}});
 await unguarded.fire('tool_result', {toolName: 'research', isError: false, content: [{type: 'text', text: 'evidence'}]}, unguarded.ctx);
 await unguarded.stream('{"q1": "second round query", ', {id: 'tc-11'});
 assert.equal(unguarded.worker.calls.length, 1, 'disabling researchRepeatGuard allows speculative second research');
 await unguarded.end('stop');
});

test('prefill: begin at the start, append each committed piece, end with the reply, cancel when not delivered', async () => {
 const {worker, research, ctx} = await setup({prefill: true});
 const log = [];
 const handle = {append: (text) => { log.push(['append', text]); return true; }, end: () => log.push(['end']),
  cancel: (reason) => log.push(['cancel', reason]), stats: () => ({state: 'ended', warmedChars: 13})};
 const context = {...ctx, prefill: {begin: (id) => { log.push(['begin', id]); return handle; }}};
 worker.prefixes = ['stable', 'stable prefix'];
 const result = await research('call-1', QUERIES, undefined, context);
 assert.deepEqual(log, [['begin', 'call-1'], ['append', 'stable'], ['append', ' prefix'], ['end']]);
 assert.deepEqual(result.details.prefill, {state: 'ended', warmedChars: 13});
 log.length = 0;
 worker.prefixes = ['stable', 'rewritten'];
 await research('call-2', QUERIES, undefined, context);
 assert.deepEqual(log, [['begin', 'call-2'], ['append', 'stable'], ['cancel', 'prefix_rewritten'], ['end']]);
 log.length = 0;
 worker.prefixes = ['stable'];
 worker.fail = true;
 await assert.rejects(research('call-3', QUERIES, undefined, context), /research_failed/);
 assert.deepEqual(log, [['begin', 'call-3'], ['append', 'stable'], ['cancel', 'research_failed']]);
});

test('the packet is delivered whole unless it is too large for the tool or the context', async () => {
 const {worker, research, ctx} = await setup({user: '聯亞科技有上市嗎'});
 worker.packet = 'X'.repeat(60000);
 const medium = await research('c1');
 assert.equal(medium.details.fullEvidenceDelivered, true, 'no 50 KiB cap on the research handoff');
 assert.ok(medium.content[0].text.startsWith(worker.packet));
 assert.equal(medium.details.estimatedInputTokens, 30000);
 const crowded = await research('c2', QUERIES, undefined, {...ctx, getContextUsage: () => ({tokens: 190000, contextWindow: 200000})});
 assert.equal(crowded.details.reason, 'packet_too_large', 'beyond half the context left after a 16k reserve');
 worker.packet = 'X'.repeat(2 * 1024 * 1024 + 1);
 const large = await research('c3');
 assert.equal(large.details.status, 'incomplete');
 assert.equal(large.details.fullEvidenceDelivered, false);
 assert.equal(large.details.reason, 'packet_too_large');
 assert.ok(large.content[0].text.length < 1000);
 assert.ok(!large.content[0].text.includes('«'), 'an undelivered packet must not ask for an answer');
});

test('the user question closes the packet; a picked item or a request for detail switches to depth', async () => {
 const {worker, research, ask} = await setup({user: ''});
 worker.packet = 'Full evidence';
 const answer = () => worker.calls.at(-1).params.answer;
 await ask('[Web user: web]\n聯亞科技有上市嗎');
 const asked = await research('c1');
 assert.match(asked.content[0].text, /^Full evidence\nThe user's question: «聯亞科技有上市嗎»\nAnswer it now, breadth first: direct answer in the first sentence;[^\n]*\n$/,
  'the question and a compact checklist close the packet');
 assert.equal(answer(), 'breadth', 'a new question gets the breadth-first overview');
 await ask('[Web user: web]\n<quoted_selection> 大新營萬聖市集 </quoted_selection>\n\n這什麼？', '1. 大新營萬聖市集 10/31-11/1');
 const picked = await research('c2');
 assert.equal(answer(), 'depth', 'picking an item from the previous answer switches to depth');
 assert.match(picked.content[0].text, /\nAnswer it now, in depth: /);
 await ask('[Web user: web]\n台北週末有什麼展覽', '1. 大新營萬聖市集 10/31-11/1');
 await research('c3');
 assert.equal(answer(), 'breadth', 'a new topic after an answer is breadth first again');
 await ask('[Web user: web]\n詳細介紹台積電 2 奈米製程');
 await research('c4');
 assert.equal(answer(), 'depth', 'asking for detail in so many words is depth on any turn');
 await ask('[Web user: web]\n這個是什麼');
 await research('c5');
 assert.equal(answer(), 'breadth', 'a pointer word with no earlier answer is not a pick');
 await ask('好', '需要我再搜尋更多資料嗎？');
 await research('c6');
 assert.equal(answer(), 'depth', 'a yes to the offer to search more goes deeper');
});

test('in piweb and Discord the closing line also asks for a ```map block, as it asks for [[image: …]] markers', async () => {
 // Life, 2026-11-28: 「民雄附近哪裡有觀光工廠」 came back with street addresses and no map; the
 // ask sat only in Pi's system prompt, and the closing rules read after it won.
 const {worker, research, ask} = await setup({user: ''});
 worker.packet = 'Full evidence';
 const saved = process.env.PIWEB_CHANNEL_JID;
 const savedGuidance = process.env.PIWEB_REPLY_GUIDANCE;
 delete process.env.PIWEB_REPLY_GUIDANCE;
 try {
  process.env.PIWEB_CHANNEL_JID = 'web:life';
  await ask('[Web user: web]\n民雄附近哪裡有觀光工廠');
  const inPiweb = (await research('c1')).content[0].text;
  assert.match(inPiweb, /\nAnswer it now, breadth first: [^\n]* Only if THIS answer names concrete physical places someone can visit, put a ```map block right before your closing line listing them, one per line as `name \| address`[^\n]*omit the ```map block completely[^\n]*\n$/,
   'the last line of the packet asks for the map block only when places exist and forbids placeholders');
  await ask('[Web user: web]\n詳細介紹民雄金桔觀光工廠');
  assert.match((await research('c2')).content[0].text, /\nAnswer it now, in depth: [^\n]*```map block[^\n]*\n$/, 'in depth too');
  delete process.env.PIWEB_CHANNEL_JID;
  await ask('[Web user: web]\n民雄附近哪裡有觀光工廠');
  assert.doesNotMatch((await research('c3')).content[0].text, /```map/, 'the CLI cannot draw it: no ask');
  // piscord (Discord) has no channel jid of piweb's, but asks for the block in
  // PIWEB_REPLY_GUIDANCE and posts it as a map picture (2026-11-28).
  process.env.PIWEB_REPLY_GUIDANCE = 'Places on a map: … a fenced code block whose language is `map` …';
  await ask('民雄附近哪裡有觀光工廠');
  assert.match((await research('c4')).content[0].text, /```map block[^\n]*\n$/, 'Discord draws it: the ask is there');
  process.env.PIWEB_REPLY_GUIDANCE = 'Answer in Traditional Chinese.';
  await ask('民雄附近哪裡有觀光工廠');
  assert.doesNotMatch((await research('c5')).content[0].text, /```map/, 'guidance without the map block: no ask');
 } finally {
  if (saved === undefined) delete process.env.PIWEB_CHANNEL_JID;
  else process.env.PIWEB_CHANNEL_JID = saved;
  if (savedGuidance === undefined) delete process.env.PIWEB_REPLY_GUIDANCE;
  else process.env.PIWEB_REPLY_GUIDANCE = savedGuidance;
 }
});

test('stale query years move to the current year unless the user asked for that year or the past', async () => {
 const {worker, research, ask} = await setup({user: ''});
 const sent = async (user, q1) => {
  await ask(user);
  await research('c', {...QUERIES, q1});
  return worker.calls.at(-1).params.queries[0];
 };
 assert.equal(await sent('明天台南還有什麼特別的活動', `台南活動 ${Y - 1}年10月4日`), `台南活動 ${Y}年10月4日`);
 assert.equal(await sent('明天台南有什麼活動', `Tainan events October 4 ${Y - 1}`), `Tainan events October 4 ${Y}`);
 assert.equal(await sent(`${Y - 1}年台南煙火有幾場`, `台南 ${Y - 1} 煙火`), `台南 ${Y - 1} 煙火`, 'the user named the year');
 assert.equal(await sent('去年台南煙火有幾場', `台南 ${Y - 1} 煙火`), `台南 ${Y - 1} 煙火`, 'the user asked about the past');
 assert.equal(await sent('颱風統計', `颱風 ${Y - 11} 統計`), `颱風 ${Y - 11} 統計`, 'older than five years is left alone');
 assert.equal(await sent('明天台南', `台南 ${Y} 10月`), `台南 ${Y} 10月`);
 assert.equal(await sent('查訂單', `訂單 1${Y - 1}1004`), `訂單 1${Y - 1}1004`, 'digits inside a longer number are not a year');
});

test('session shutdown closes this session\'s research tabs but keeps the browser_intent window', async () => {
 const {worker, fire, ctx} = await setup();
 let disconnected = false;
 worker.disconnect = () => { disconnected = true; };
 await fire('session_shutdown', {type: 'session_shutdown', reason: 'quit'}, ctx);
 assert.deepEqual(worker.cleaned, ['owner'], 'not intent-owner: the next turn of the conversation needs its page');
 assert.ok(disconnected);
});

test('browser_intent: piweb progress rows, one task at a time per conversation, a Next line after a block', async () => {
 const {worker, tools, ctx} = await setup();
 let active = 0;
 let most = 0;
 worker.request = async (command) => {
  if (command === 'screenshot') return {path: '/nonexistent/shot.jpg'};
  most = Math.max(most, ++active);
  await new Promise(setImmediate);
  active--;
  return {url: 'https://www.dcard.tw/popular', title: 'Just a moment...', snapshot: 'URL: https://www.dcard.tw/popular\nTitle: Just a moment...\n---\n請稍候'};
 };
 const realFetch = globalThis.fetch;
 globalThis.fetch = async () => new Response(JSON.stringify({choices: [{message: {content: '{"action":"stop","status":"blocked","reason":"Cloudflare 驗證頁"}'}}]}));
 try {
  const rows = [];
  const run = () => tools.get('browser_intent').execute('c1', {url: 'https://www.dcard.tw/popular', goal: '熱門文章'}, undefined,
   (update) => rows.push(update.details.message), {...ctx, model: undefined});
  const [first] = await Promise.all([run(), run()]);
  assert.equal(first.details.status, 'TASK_BLOCKED');
  assert.match(first.content[0].text, /Next: tell the user this site blocks automated browsing\. Do not ask to click its verification/);
  assert.equal(first.details.planner, 'qwen3.8-flash (local default)');
  assert.equal(most, 1, 'parallel calls of one conversation drive its window one after the other');
  assert.ok(rows.includes('🎯 瀏覽任務：熱門文章') && rows.some((row) => /^\d+\.\ds 🛑 TASK_BLOCKED: Cloudflare 驗證頁$/.test(row)), rows.join('\n'));
 } finally {
  globalThis.fetch = realFetch;
 }
});

test('browser_intent: remembers last opened URL across consecutive calls in the same session', async () => {
 const {worker, tools, ctx} = await setup();
 const fukushin = {doc: 'm1', url: 'https://www.google.com/maps/place/Fukushin', title: 'Fukushin', body: '福しん 3.6'};
 const takahiro = {doc: 'm2', url: 'https://www.google.com/maps/place/Takahiro', title: 'Takahiro', body: '食堂 髙ひろ 3.8'};
 let current = fukushin;
 worker.request = async (command) => {
  command = command.replace(/ --early$/, '');
  if (command === 'screenshot') return {path: '/nonexistent/shot.jpg'};
  if (command === 'get text') return {text: current.body};
  if (command === 'get links') return {text: ''};
  if (command === 'snapshot') return current;
  if (command === 'open "https://maps.app.goo.gl/OLD"') { current = fukushin; return current; }
  if (command === 'open "https://maps.app.goo.gl/NEW"') { current = takahiro; return current; }
  throw new Error(`unexpected ${command}`);
 };
 const prompts = [];
 const replies = [
  '{"action":"done","answer":"福しん","evidence":["福しん 3.6"]}',
  '{"action":"open","url":"https://maps.app.goo.gl/NEW"}',
  '{"action":"done","answer":"食堂 髙ひろ","evidence":["食堂 髙ひろ 3.8"]}',
 ];
 const realFetch = globalThis.fetch;
 globalThis.fetch = async (_url, init) => {
  if (String(_url).endsWith('/hold')) return new Response('{}');
  prompts.push(JSON.parse(init.body).messages[1].content);
  return new Response(JSON.stringify({choices: [{message: {content: replies.shift()}}]}));
 };
 try {
  const tool = tools.get('browser_intent');
  const first = await tool.execute('c1', {url: 'https://maps.app.goo.gl/OLD', goal: '這間是哪間'}, undefined, undefined, {...ctx, model: undefined});
  assert.equal(first.details.status, 'TASK_DONE');
  const second = await tool.execute('c2', {goal: '前往 https://maps.app.goo.gl/NEW 確認是哪間'}, undefined, undefined, {...ctx, model: undefined});
  assert.equal(second.details.status, 'TASK_DONE');
  assert.match(second.content[0].text, /食堂 髙ひろ/);
  // Call 2's Step 1 prompt carries the exact previous short URL from Call 1.
  assert.match(prompts[1], /previously opened from https:\/\/maps\.app\.goo\.gl\/OLD/);
  assert.match(prompts[1], /https:\/\/maps\.app\.goo\.gl\/NEW in the goal has NOT been opened yet/);
 } finally {
  globalThis.fetch = realFetch;
 }
});

test('research tool guidance requires keywords for all four queries and restricts verbatim q1 to specific names', async () => {
 const {tools} = await setup();
 const tool = tools.get('research');
 const q1Desc = tool.parameters.properties.q1.description;
 const q4Desc = tool.parameters.properties.q4.description;
 assert.doesNotMatch(tool.description, /一字不差|copied character for character|no added words/);
 assert.doesNotMatch(q1Desc, /一字不差|no added words/);
 assert.match(q1Desc, /no sentences/i);
 assert.match(tool.description, /q1-q3 run on 4get, q4 runs on Google/);
 assert.match(tool.description, /local language/);
 assert.match(q4Desc, /Google/);
});

test('browser_intent: always attaches proof screenshot image and instructs agent to include proof even on TASK_DONE', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'browser-intent-proof-'));
 const shotPath = join(dir, 'proof.jpg');
 const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
 writeFileSync(shotPath, fakeJpeg);

 const {worker, tools, ctx} = await setup();
 const tool = tools.get('browser_intent');
 assert.match(tool.description, /always captures a proof screenshot/i);
 assert.match(tool.description, /ALWAYS include that exact \[\[image: <path>\]\] marker/i);

 const page = {doc: 'p1', url: 'https://museum.example/hours', title: 'Museum', body: 'Open 09:30-17:00'};
 worker.request = async (command) => {
  command = command.replace(/ --early$/, '');
  if (command === 'screenshot') return {path: shotPath};
  if (command === 'get text') return {text: page.body};
  if (command === 'get links') return {text: ''};
  return page;
 };
 const realFetch = globalThis.fetch;
 globalThis.fetch = async (url) => {
  if (String(url).endsWith('/hold')) return new Response('{}');
  return new Response(JSON.stringify({choices: [{message: {content: '{"action":"done","answer":"09:30-17:00","evidence":["Open 09:30-17:00"]}'}}]}));
 };
 try {
  const rows = [];
  const res = await tool.execute('c-proof', {url: 'https://museum.example/hours', goal: '查開放時間'}, undefined,
   (u) => rows.push(u.details.message), {...ctx, model: undefined});
  assert.equal(res.details.status, 'TASK_DONE');
  assert.equal(res.details.screenshot, shotPath);
  assert.equal(res.content.length, 2, 'TASK_DONE must attach the proof screenshot image');
  assert.match(res.content[0].text, new RegExp(`截圖證明：\\[\\[image: ${shotPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\]`));
  assert.match(res.content[0].text, /回覆要求：.*務必在回覆中附上這張截圖證明/);
  assert.deepEqual(res.content[1], {type: 'image', data: fakeJpeg.toString('base64'), mimeType: 'image/jpeg'});
  assert.ok(rows.some((r) => r.includes('📸 截圖證明')));
 } finally {
  globalThis.fetch = realFetch;
  rmSync(dir, {recursive: true, force: true});
 }
});

test('browser_intent: reports screenshot failure honestly when proof capture fails', async () => {
 const {worker, tools, ctx} = await setup();
 const tool = tools.get('browser_intent');
 const page = {doc: 'p2', url: 'https://museum.example/hours', title: 'Museum', body: 'Open 09:30-17:00'};
 worker.request = async (command) => {
  command = command.replace(/ --early$/, '');
  if (command === 'screenshot') throw new Error('CDP closed');
  if (command === 'get text') return {text: page.body};
  if (command === 'get links') return {text: ''};
  return page;
 };
 const realFetch = globalThis.fetch;
 globalThis.fetch = async (url) => {
  if (String(url).endsWith('/hold')) return new Response('{}');
  return new Response(JSON.stringify({choices: [{message: {content: '{"action":"done","answer":"09:30-17:00","evidence":["Open 09:30-17:00"]}'}}]}));
 };
 try {
  const res = await tool.execute('c-fail', {url: 'https://museum.example/hours', goal: '查開放時間'}, undefined, undefined, {...ctx, model: undefined});
  assert.equal(res.details.status, 'TASK_DONE');
  assert.equal(res.details.screenshot, undefined);
  assert.match(res.details.screenshot_error ?? '', /CDP closed/);
  assert.equal(res.content.length, 1);
  assert.match(res.content[0].text, /截圖證明：未能取得（CDP closed）/);
  assert.ok(!res.content[0].text.includes('[[image:'));
 } finally {
  globalThis.fetch = realFetch;
 }
});
