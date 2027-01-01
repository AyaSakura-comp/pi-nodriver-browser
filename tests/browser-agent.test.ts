import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localFiles, parseAction, parseActions, runBrowserTask, urlsInText } from "../browser-agent.ts";

const PAGE = (body: string) => `URL: https://shop.example/item\nTitle: Item\n---\n${body}`;

function harness(replies: string[], pages: Record<string, string>, initial = PAGE("[e1] link \"home\"")) {
  const sent: string[] = [];
  let current = initial;
  const worker = {
    async request(command: string) {
      command = command.replace(/ --early$/, "");  // a worker that does not know --early ignores it
      sent.push(command);
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: current };
      const next = pages[command];
      if (next === undefined) throw new Error(`unexpected command ${command}`);
      current = next;
      return { url: "https://shop.example/item", title: "Item", snapshot: next };
    },
  };
  const queue = [...replies];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: queue.shift() ?? "{}" } }] }))) as typeof fetch;
  const run = (goal: string, extra: Record<string, unknown> = {}) =>
    runBrowserTask({ goal, session: "t", worker, llm: { endpoint: "http://llm/chat", model: "m", local: true },
      url: "https://shop.example/item", ...extra }).finally(() => { globalThis.fetch = realFetch; });
  return { sent, run };
}

test("parseAction tolerates fences, think blocks and braces inside strings", () => {
  assert.deepEqual(parseAction("<think>x</think>```json\n{\"action\":\"click\",\"ref\":\"e2\"}\n```"), { action: "click", ref: "e2" });
  assert.equal(parseAction("{\"action\":\"done\",\"answer\":\"a {b} c\"} trailing").answer, "a {b} c");
  assert.equal(parseAction("no json here"), undefined);
});

test("an irreversible click is not sent without confirm", async () => {
  const page = PAGE("[e3] button \"立即購買\"\n$1,990");
  const h = harness(['{"action":"click","ref":"e3"}'], { 'open "https://shop.example/item"': page });
  const result = await h.run("查價格");
  assert.equal(result.status, "TASK_NEEDS_CONFIRM");
  assert.ok(!h.sent.includes("click e3"));
});

test("confirm=true lets the irreversible click through", async () => {
  const page = PAGE("[e3] button \"立即購買\"");
  const done = PAGE("訂單已成立");
  const h = harness(['{"action":"click","ref":"e3"}', '{"action":"done","answer":"ok","evidence":["訂單已成立"]}'],
    { 'open "https://shop.example/item"': page, "click e3": done });
  const result = await h.run("幫我下單", { confirm: true });
  assert.ok(h.sent.includes("click e3"));
  assert.equal(result.status, "TASK_DONE");
});

test("a secret is typed only when the goal gives it", async () => {
  const page = PAGE('[e2] textbox "密碼" type=password');
  const h = harness(['{"action":"type","ref":"e2","text":"guess123"}'], { 'open "https://shop.example/item"': page });
  const result = await h.run("登入看訂單");
  assert.equal(result.status, "TASK_NEEDS_INPUT");
  assert.ok(!h.sent.some((c) => c.startsWith("type")));
});

test("done is verified against the page text", async () => {
  const page = PAGE("[e1] link \"商品\"\n售價 $349");
  const ok = harness(['{"action":"done","answer":"$349","evidence":["售價 $349"]}'], { 'open "https://shop.example/item"': page });
  assert.equal((await ok.run("價格")).status, "TASK_DONE");
  const bad = harness(['{"action":"done","answer":"$299","evidence":["售價 $299"]}'], { 'open "https://shop.example/item"': page });
  const result = await bad.run("價格");
  assert.equal(result.status, "TASK_UNVERIFIED");
  assert.deepEqual(result.missing_evidence, ["售價 $299"]);
});

test("an action that did not change the page is not run again, and choosing it a third time stops the task", async () => {
  const page = PAGE("[e1] button \"更多\"");
  const reply = '{"action":"click","ref":"e1"}';
  const h = harness([reply, reply, reply], { 'open "https://shop.example/item"': page, "click e1": page });
  const result = await h.run("找規格");
  assert.equal(result.status, "TASK_STOPPED");
  assert.equal(h.sent.filter((c) => c === "click e1").length, 1, "done once; the second time it is refused, the third ends the task");
  assert.ok(result.steps.some((step) => step.includes("not repeated")), result.steps.join("\n"));
});

test("open refuses a guessed deep link on a site nothing mentions", async () => {
  const page = PAGE("[e1] link \"home\"");
  const h = harness(['{"action":"open","url":"https://guessed.example/deep/link"}', '{"action":"stop","status":"failed","reason":"x"}'],
    { 'open "https://shop.example/item"': page });
  await h.run("看看");
  assert.ok(!h.sent.some((c) => c.includes("guessed.example")));
});

test("select on a link is treated as a click", async () => {
  const page = PAGE('[e4] link "行動電源"\n[e5] select "排序" selected="推薦" options: 推薦 | 價格');
  const next = PAGE("搜尋結果 行動電源 $599");
  const h = harness(['{"action":"select","ref":"e4"}', '{"action":"done","answer":"$599","evidence":["行動電源 $599"]}'],
    { 'open "https://shop.example/item"': page, "click e4": next });
  const result = await h.run("find power banks");
  assert.ok(h.sent.includes("click e4"));
  assert.equal(result.status, "TASK_DONE");
});

test("parseAction repairs raw line breaks inside strings and skips prose objects", () => {
  const raw = '{"action":"done","answer":"1. A $1\n2. B $2","evidence":["A $1"]}';
  assert.equal(parseAction(raw).answer, "1. A $1\n2. B $2");
  assert.equal(parseAction('Note {not json} then {"action":"scroll","direction":"down"}').action, "scroll");
});

test("a planner that cannot produce actions hands the task to the fallback planner", async () => {
  const page = PAGE('[e1] link "行動電源"\n$599');
  const sent: string[] = [];
  const worker = {
    async request(command: string) {
      command = command.replace(/ --early$/, "");  // a worker that does not know --early ignores it
      sent.push(command);
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: page };
      return { url: "https://shop.example/item", title: "Item", snapshot: page };
    },
  };
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    if (String(_url).endsWith("/hold")) return new Response("{}");
    const model = JSON.parse(init.body).model;
    asked.push(model);
    const content = model === "tiny" ? "<tool_call> <function=click> </tool_call>" : '{"action":"done","answer":"$599","evidence":["$599"]}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  }) as typeof fetch;
  try {
    const result = await runBrowserTask({ goal: "價格", url: "https://shop.example/item", session: "t", worker,
      llm: { endpoint: "http://llm/chat", model: "tiny", local: true },
      fallbackLlm: { endpoint: "http://llm/chat", model: "good", local: true } });
    assert.equal(result.status, "TASK_DONE");
    assert.equal(result.planner_switched, "tiny → good");
    assert.deepEqual(asked, ["tiny", "tiny", "good"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("open takes pages on a site the current page shows and any site's home page", async () => {
  const results = PAGE('[e1] link "行動電源 - PChome 24h購物 https://24h.pchome.com.tw › 通訊"');
  const h = harness([
    '{"action":"open","url":"https://24h.pchome.com.tw/search/?q=%E8%A1%8C%E5%8B%95%E9%9B%BB%E6%BA%90"}',
    '{"action":"open","url":"https://www.thsrc.com.tw/"}',
    '{"action":"open","url":"https://made-up.example/deep/page"}',
    '{"action":"stop","status":"failed","reason":"x"}',
  ], {
    'open "https://shop.example/item"': results,
    'open "https://24h.pchome.com.tw/search/?q=%E8%A1%8C%E5%8B%95%E9%9B%BB%E6%BA%90"': PAGE("搜尋結果"),
    'open "https://www.thsrc.com.tw/"': PAGE("台灣高鐵"),
  });
  const result = await h.run("查行動電源和高鐵");
  assert.ok(h.sent.includes('open "https://24h.pchome.com.tw/search/?q=%E8%A1%8C%E5%8B%95%E9%9B%BB%E6%BA%90"'));
  assert.ok(h.sent.includes('open "https://www.thsrc.com.tw/"'));
  assert.ok(!h.sent.some((c) => c.includes("made-up.example")));
  assert.ok(result.steps.some((step) => step.includes("made-up.example") && step.includes("refused")));
});

test("scrolling that loads more items shows only the new lines; at the end of the list it is not repeated", async () => {
  const items = (n: number) => Array.from({ length: n }, (_v, i) => `[e${i + 1}] link "item ${i + 1}"`).join("\n");
  const loads = [items(4), items(6), items(6), items(6)];
  const sent: string[] = [];
  let current = items(2);
  const worker = {
    async request(command: string) {
      command = command.replace(/ --early$/, "");  // a worker that does not know --early ignores it
      sent.push(command);
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: current };
      if (command === "scroll down") current = loads.shift() ?? current;
      return { url: "https://shop.example/list", title: "List", doc: "d1", body: current };
    },
  };
  const realFetch = globalThis.fetch;
  const prompts: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    if (String(url).endsWith("/hold")) return new Response("{}");
    prompts.push(JSON.parse(init.body).messages.at(-1).content);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"scroll","direction":"down"}' } }] }));
  }) as typeof fetch;
  try {
    const result = await runBrowserTask({ goal: "read the whole list", url: "https://shop.example/list", session: "t", worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true } });
    assert.equal(result.status, "TASK_STOPPED");
    assert.equal(sent.filter((c) => c === "scroll down").length, 3, "two that load items, one that loads nothing; then refused, then stopped");
    assert.match(prompts[1], /Same page, 2 new or changed lines/);
    assert.ok(prompts[1].includes('[e3] link "item 3"') && !prompts[1].includes('[e1] link "item 1"'), prompts[1]);
    assert.match(prompts[3], /nothing new appeared/);
    assert.match(prompts[4], /Not done again/);
    assert.ok(result.steps.includes("scroll down → nothing new loaded"), result.steps.join("\n"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the tool's hard time limit ends the task with its steps; a cancel still throws", async () => {
  const page = PAGE('[e1] link "職缺"');
  const worker = {
    async request(command: string) {
      if (command === "screenshot") return { path: "/tmp/shot.jpg" };
      return { url: "https://shop.example/item", title: "Item", snapshot: page };
    },
  };
  const realFetch = globalThis.fetch;
  // A planner that never answers: the call ends only when its signal aborts.
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  })) as typeof fetch;
  // AbortSignal.timeout does not keep Node's event loop alive (pi's own handles do).
  const keepAlive = setTimeout(() => undefined, 10_000);
  try {
    const result = await runBrowserTask({ goal: "找職缺", url: "https://shop.example/item", session: "t", worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true }, signal: AbortSignal.timeout(150) });
    assert.equal(result.status, "TASK_STOPPED");
    assert.match(result.reason ?? "", /time limit/);
    assert.ok(result.steps[0].startsWith("open https://shop.example/item"));
    assert.equal(result.screenshot, "/tmp/shot.jpg");
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 50);
    await assert.rejects(runBrowserTask({ goal: "找職缺", url: "https://shop.example/item", session: "t", worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true }, signal: cancel.signal }));
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = realFetch;
  }
});

test("a link in the answer must be one the page links to", async () => {
  const page = PAGE('[e5] link "Python 工程師"\n百商數位');
  const run = async (answer: string) => {
    const worker = {
      async request(command: string) {
        if (command === "screenshot") return { path: "/tmp/none.jpg" };
        if (command === "get text") return { text: page };
        if (command === "get links") return { text: "https://www.104.com.tw/job/89657754?jobsource=jolist_b\nhttps://www.104.com.tw/" };
        return { url: "https://www.104.com.tw/jobs/search/?keyword=Python", title: "Jobs", snapshot: page };
      },
    };
    const realFetch = globalThis.fetch;
    const reply = JSON.stringify({ action: "done", answer, evidence: ["百商數位"] });
    globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }))) as typeof fetch;
    try {
      return await runBrowserTask({ goal: "Python 職缺", url: "https://www.104.com.tw/jobs/search/?keyword=Python", session: "t", worker,
        llm: { endpoint: "http://llm/chat", model: "m", local: true } });
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assert.equal((await run("Python 工程師｜百商數位｜https://www.104.com.tw/job/89657754")).status, "TASK_DONE");
  const made = await run("Python 工程師｜百商數位｜https://www.104.com.tw/job/69x4g");
  assert.equal(made.status, "TASK_UNVERIFIED");
  assert.deepEqual(made.missing_evidence, ["link not on the page: https://www.104.com.tw/job/69x4g"]);
  assert.equal(made.reason, "the answer has links that are not on the page");
});

/** A fake worker whose pages have the parts the real one returns (doc, body, links), and a planner
 * whose every request is kept. */
function session(replies: string[], pages: Record<string, { doc: string; body: string; url?: string; title?: string; links?: Record<string, string> }>) {
  const sent: string[] = [];
  const raw: string[] = [];        // the commands as the agent wrote them
  const requests: any[] = [];
  let current = "";
  const worker = {
    async request(command: string) {
      raw.push(command);
      command = command.replace(/ --early$/, "");  // a worker that does not know --early ignores it
      sent.push(command);
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: current };
      if (command === "get links") return { text: "" };
      const page = pages[command];
      if (page === undefined) throw new Error(`unexpected command ${command}`);
      current = page.body;
      return { url: page.url ?? "https://shop.example/list", title: page.title ?? "Shop", ...page };
    },
  };
  const queue = [...replies];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), ...body });
    if (String(url).endsWith("/hold")) return new Response('{"released":true}');
    return new Response(JSON.stringify({ choices: [{ message: { content: queue.shift() ?? '{"action":"stop","status":"failed","reason":"out of replies"}' } }],
      timings: { prompt_n: 10, cache_n: 0, prompt_ms: 1, predicted_n: 5, predicted_ms: 1 } }));
  }) as typeof fetch;
  const run = (goal: string, extra: Record<string, unknown> = {}) =>
    runBrowserTask({ goal, session: "t", worker, llm: { endpoint: "http://llm/v1/chat/completions", model: "m", local: true },
      url: "https://shop.example/list", lookAgainMs: 0, ...extra }).finally(() => { globalThis.fetch = realFetch; });
  const chats = () => requests.filter((r) => !r.url.endsWith("/hold"));
  return { sent, raw, requests, chats, run };
}

test("parseActions takes one action, an array of actions, or prose around them", () => {
  assert.deepEqual(parseActions('[{"action":"select","ref":"e2","option":"台北"},{"action":"click","ref":"e9"}]').map((a) => a.action), ["select", "click"]);
  assert.deepEqual(parseActions('I will fill the form.\n{"actions":[{"action":"type","ref":"e1","text":"a"},{"action":"click","ref":"e2"}]}').length, 2);
  assert.deepEqual(parseActions('[{"reason":"no action here","ref":"e60"}]'), []);
  assert.equal(parseActions('note [1] then {"action":"more"}')[0].action, "more");
});

test("the task is one growing conversation: every request repeats the one before it and adds to it", async () => {
  const h = session(['{"action":"click","ref":"e2"}', 'Now I answer.\n{"action":"done","answer":"$599","evidence":["$599"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: '[e1] link "home"\n[e2] link "行動電源"' },
    "click e2": { doc: "d2", body: "行動電源\n$599", url: "https://shop.example/item" },
  });
  const result = await h.run("價格");
  assert.equal(result.status, "TASK_DONE");
  const [first, second] = h.chats();
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages, "an engine that cannot cut its state back reads only what is added");
  assert.equal(second.messages[2].role, "assistant");
  assert.equal(second.messages[2].content, '{"action":"click","ref":"e2"}', "the reply is kept as its bare action");
  assert.match(second.messages[3].content, /Page: Shop\nURL: https:\/\/shop\.example\/item/);
  assert.equal(result.model_calls, 2);
  assert.equal(result.trace.filter((span) => span.kind === "model").length, 2);
});

test("an answer may use a page seen earlier in the task", async () => {
  const h = session(['{"action":"click","ref":"e9"}', '{"action":"done","answer":"第1頁 A $100；第2頁 B $200","evidence":["A $100","B $200"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: 'A $100\n[e9] link "下一頁"' },
    "click e9": { doc: "d2", body: "B $200", url: "https://shop.example/list?page=2" },
  });
  const result = await h.run("列出第 1 頁和第 2 頁的商品");
  assert.equal(result.status, "TASK_DONE", JSON.stringify(result.missing_evidence));
  const missing = session(['{"action":"click","ref":"e9"}', '{"action":"done","answer":"C $300","evidence":["C $300"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: 'A $100\n[e9] link "下一頁"' },
    "click e9": { doc: "d2", body: "B $200" },
  });
  assert.equal((await missing.run("列出商品")).status, "TASK_UNVERIFIED");
});

test("a long page is read in parts with more, without scrolling", async () => {
  // 220 rows are about 15,000 characters: a first part of 6,000 and one more of up to 10,000.
  const lines = Array.from({ length: 220 }, (_v, i) => `row ${i} ${"x".repeat(60)}`);
  const h = session(['{"action":"more"}', '{"action":"more"}', '{"action":"done","answer":"row 219","evidence":["row 219"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: lines.join("\n") },
  });
  const result = await h.run("最後一列");
  assert.equal(result.status, "TASK_DONE");
  assert.ok(!h.sent.some((c) => c.startsWith("scroll")));
  const chats = h.chats();
  assert.match(chats[0].messages[1].content, /first part \(\d+ more lines: \{"action":"more"\}/);
  assert.ok(chats[0].messages[1].content.includes("row 0 ") && !chats[0].messages[1].content.includes("row 100 "));
  assert.ok(chats[0].messages[1].content.length < 7500);
  assert.match(chats[1].messages.at(-1).content, /^Next part of the page \(this is its end\)/);
  assert.ok(chats[1].messages.at(-1).content.includes("row 219 "));
  assert.match(chats[2].messages.at(-1).content, /^There is no more text on this page\./);
});

test("an update of the same page lists only what is new, and says where", async () => {
  const before = '[e1] select "出發站" selected="南港"\n[e2] textbox "時間" value="11:00"\n[e3] button "查詢"';
  const after = '[e1] select "出發站" selected="台北"\n[e2] textbox "時間" value="11:00"\n[e3] button "查詢"';
  const h = session(['{"action":"select","ref":"e1","option":"台北"}', '{"action":"stop","status":"failed","reason":"x"}'], {
    'open "https://shop.example/list"': { doc: "d1", body: before },
    'select e1 "台北"': { doc: "d1", body: after },
  });
  await h.run("查時刻");
  const update = h.chats()[1].messages.at(-1).content;
  assert.match(update, /Same page, 1 new or changed lines, 1 earlier lines are gone:/);
  assert.ok(update.includes('[e1] select "出發站" selected="台北"'));
  assert.ok(!update.includes("查詢"), update);
});

test("several actions in one reply fill a form; they stop when the page changes", async () => {
  const form = '[e1] select "出發站" selected="南港"\n[e2] textbox "時間"\n[e3] button "查詢"';
  const h = session([
    '[{"action":"select","ref":"e1","option":"台北"},{"action":"type","ref":"e2","text":"15:00"},{"action":"click","ref":"e3"},{"action":"click","ref":"e2"}]',
    '{"action":"done","answer":"15:11","evidence":["15:11"]}',
  ], {
    'open "https://shop.example/list"': { doc: "d1", body: form },
    'select e1 "台北"': { doc: "d1", body: form.replace("南港", "台北") },
    'type e2 "15:00"': { doc: "d1", body: form.replace("南港", "台北").replace('"時間"', '"時間" value="15:00"') },
    "click e3": { doc: "d2", body: "車次 0837 15:11", url: "https://shop.example/result" },
  });
  const result = await h.run("查 15:00 後的車");
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(h.sent.slice(0, 4), ['open "https://shop.example/list"', 'select e1 "台北"', 'type e2 "15:00"', "click e3"]);
  assert.equal(h.chats().length, 2, "one reply for the form, one for the answer");
  assert.match(h.chats()[1].messages.at(-1).content, /The other 1 action was not run: the page changed\./);
});

test("a ref in the answer becomes the link's address", async () => {
  const h = session(['{"action":"done","answer":"Python 工程師 [e5]","evidence":["百商數位"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: '[e5] link "Python 工程師"\n百商數位', links: { e5: "https://www.104.com.tw/job/89657754?jobsource=x" } },
  });
  const result = await h.run("Python 職缺和連結");
  assert.equal(result.status, "TASK_DONE", JSON.stringify(result.missing_evidence));
  assert.equal(result.answer, "Python 工程師 https://www.104.com.tw/job/89657754?jobsource=x");
  // Text right after a ref is not part of its address (seen: "…spell/3；有聲書版" failed the link check).
  const two = session(['{"action":"done","answer":"中文書 [e5]；有聲書版 [e6]。","evidence":["百商數位"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: '[e5] link "A"\n[e6] link "B"\n百商數位',
      links: { e5: "https://search.books.com.tw/redirect/move/item/1", e6: "https://search.books.com.tw/redirect/move/item/2" } },
  });
  const both = await two.run("兩個版本的連結");
  assert.equal(both.status, "TASK_DONE", JSON.stringify(both.missing_evidence));
  assert.equal(both.answer, "中文書 https://search.books.com.tw/redirect/move/item/1 ；有聲書版 https://search.books.com.tw/redirect/move/item/2 。");
});

test("a login wall that is back after another way in ends the task without another model call", async () => {
  // A login wall that prints the time and a request id is the same wall each time.
  const wall = (n: number) => `請登入\n看起來您尚未登入。請登入以繼續，或返回首頁。\n日期時間: 2026-11-11T02:49:0${n}Z\nID: 66340f1caf${n}-6a61-479f-881b-c8860f7016a2\n[e5] button "返回首頁"`;
  const home = '[e14] searchbox "搜尋"';
  const h = session(['{"action":"click","ref":"e5"}', '{"action":"type","ref":"e14","text":"手機散熱器","submit":true}',
    '{"action":"click","ref":"e5"}'], {
    'open "https://shop.example/list"': { doc: "w", body: wall(1), url: "https://shop.example/verify/error" },
    "click e5": { doc: "h", body: home, url: "https://shop.example/" },
    'type e14 "手機散熱器" --submit': { doc: "w2", body: wall(2), url: "https://shop.example/verify/error" },
  });
  const result = await h.run("列出手機散熱器");
  assert.equal(result.status, "TASK_NEEDS_INPUT");
  assert.match(result.reason ?? "", /login wall again/);
  assert.match(result.reason ?? "", /看起來您尚未登入/);
  assert.equal(result.model_calls, 2);
  const chats = h.chats();
  assert.match(chats[0].messages[1].content, /This is a login or verification wall \(the site sent shop\.example\/list here\)/);
});

test("opening the walled address again also ends the task; a CAPTCHA wall is 'blocked'", async () => {
  const wall = "Please verify you are human\n[e1] checkbox \"I am not a robot\" unchecked";
  let n = 0;
  const h = session(['{"action":"open","url":"https://shop.example/list"}', '{"action":"done","answer":"x","evidence":["x"]}'], {
    'open "https://shop.example/list"': { get doc() { return `w${++n}`; }, body: wall } as any,
  });
  const result = await h.run("列出手機散熱器");
  assert.equal(result.status, "TASK_BLOCKED");
  assert.equal(result.model_calls, 1);
});

test("typing what the goal gives into a login page is not 'the wall is back'", async () => {
  const step1 = '請登入\n[e1] textbox "帳號"\n[e2] button "下一步"';
  const step2 = '請登入\n輸入密碼\n[e3] textbox "密碼" type=password\n[e4] button "登入"';
  const h = session(['[{"action":"type","ref":"e1","text":"amy"},{"action":"click","ref":"e2"}]',
    '{"action":"stop","status":"needs_input","reason":"需要密碼"}'], {
    'open "https://shop.example/list"': { doc: "l1", body: step1 },
    'type e1 "amy"': { doc: "l1", body: step1.replace('"帳號"', '"帳號" value="amy"') },
    "click e2": { doc: "l2", body: step2 },
  });
  const result = await h.run("用帳號 amy 登入");
  assert.equal(result.model_calls, 2);
  assert.match(result.reason ?? "", /需要密碼/);
});

test("the same action on the same page state is not done twice", async () => {
  const a = '[e1] link "下一頁"\n第一頁';
  const b = '[e2] link "上一頁"\n第二頁';
  const h = session(['{"action":"click","ref":"e1"}', '{"action":"click","ref":"e2"}', '{"action":"click","ref":"e1"}',
    '{"action":"stop","status":"failed","reason":"x"}'], {
    'open "https://shop.example/list"': { doc: "a", body: a },
    "click e1": { doc: "b", body: b },
    "click e2": { doc: "a", body: a },
  });
  await h.run("看第二頁");
  assert.equal(h.sent.filter((c) => c === "click e1").length, 1);
  assert.match(h.chats()[3].messages.at(-1).content, /Not done again: "click link "下一頁"" was already done on this same page/);
});

test("each action of a reply shows what it changed, not only the last one", async () => {
  const list = '[e1] link "麵屋武藏"\n[e2] link "屯京拉麵"';
  const h = session(['[{"action":"click","ref":"e1"},{"action":"back"},{"action":"click","ref":"e2"}]',
    '{"action":"done","answer":"36號B1 / 38號B1","evidence":["地址: 忠孝西路一段36號B1","地址: 忠孝西路一段38號B1"]}'], {
    'open "https://shop.example/list"': { doc: "m", body: list },
    "click e1": { doc: "m", body: `${list}\n地址: 忠孝西路一段36號B1`, url: "https://shop.example/place/1" },
    back: { doc: "m", body: list },
    "click e2": { doc: "m", body: `${list}\n地址: 忠孝西路一段38號B1`, url: "https://shop.example/place/2" },
  });
  const result = await h.run("兩家店的地址");
  assert.equal(result.status, "TASK_DONE");
  const shown = h.chats()[1].messages.at(-1).content;
  assert.ok(shown.includes("地址: 忠孝西路一段36號B1") && shown.includes("地址: 忠孝西路一段38號B1"), shown);
});

test("a guessed address beside a real link to the same page opens the real link", async () => {
  const h = session(['{"action":"open","url":"https://rate.bot.com.tw/xrt?Lang=zh_TW"}', '{"action":"done","answer":"33.155","evidence":["33.155"]}'], {
    'open "https://shop.example/list"': { doc: "g", body: '[e3] link "臺灣銀行牌告匯率 rate.bot.com.tw › xrt"', links: { e3: "https://rate.bot.com.tw/xrt?Lang=zh-TW" } },
    'open "https://rate.bot.com.tw/xrt?Lang=zh-TW"': { doc: "r", body: "美金 (USD) 32.485 33.155", url: "https://rate.bot.com.tw/xrt?Lang=zh-TW" },
  });
  const result = await h.run("台銀美金現金賣出匯率");
  assert.equal(result.status, "TASK_DONE");
  assert.ok(!h.sent.some((c) => c.includes("zh_TW")));
  assert.match(h.chats()[1].messages.at(-1).content, /Opened the page's own link https:\/\/rate\.bot\.com\.tw\/xrt\?Lang=zh-TW/);
});

test("after one guessed address on a site was wrong, the next guess there is refused", async () => {
  const h = session(['{"action":"open","url":"https://shop.example/foreign-exchange"}', '{"action":"open","url":"https://shop.example/rates/usd"}',
    '{"action":"stop","status":"failed","reason":"x"}'], {
    'open "https://shop.example/list"': { doc: "a", body: "首頁 shop.example" },
    'open "https://shop.example/foreign-exchange"': { doc: "b", body: "找不到網頁", url: "https://shop.example/foreign-exchange", httpStatus: 404 } as any,
  });
  await h.run("查匯率");
  const chats = h.chats();
  assert.match(chats[1].messages.at(-1).content, /That address was a guess and the site does not have it \(HTTP 404\)/);
  assert.ok(!h.sent.some((c) => c.includes("rates/usd")));
  assert.match(chats[2].messages.at(-1).content, /an address you guessed on shop\.example was wrong before/);
});

test("evidence may join an element's name with the lines after it; a quote that is nowhere still fails", async () => {
  const body = '[e18] link "IPPUDO RAMEN EXPRESS"\n4.2 顆星 2,287 則評論\nラーメン屋 · [img 無障礙入口] · Beiping W Rd, 3號2樓\n[e20] link "屯京拉麵"\n4.1 顆星';
  const good = session(['{"action":"done","answer":"IPPUDO 4.2","evidence":["IPPUDO RAMEN EXPRESS 4.2 顆星 2,287 則評論 ラーメン屋 ·  · Beiping W Rd, 3號2樓"]}'], {
    'open "https://shop.example/list"': { doc: "m", body },
  });
  assert.equal((await good.run("拉麵店評分")).status, "TASK_DONE");
  const bad = session(['{"action":"done","answer":"IPPUDO 4.9","evidence":["IPPUDO RAMEN EXPRESS 4.9 顆星"]}'], {
    'open "https://shop.example/list"': { doc: "m", body },
  });
  assert.equal((await bad.run("拉麵店評分")).status, "TASK_UNVERIFIED");
  // The next shop's rating is not this shop's.
  const mixed = session(['{"action":"done","answer":"IPPUDO 4.1","evidence":["IPPUDO RAMEN EXPRESS · 4.1 顆星"]}'], {
    'open "https://shop.example/list"': { doc: "m", body },
  });
  assert.equal((await mixed.run("拉麵店評分")).status, "TASK_UNVERIFIED");
});

test("the task's first page may be any address; later a guessed deep link is refused", async () => {
  const h = session(['{"action":"open","url":"https://rate.bot.com.tw/xrt?Lang=zh-TW"}', '{"action":"open","url":"https://guessed.example/a/b"}',
    '{"action":"done","answer":"33.155","evidence":["33.155"]}'], {
    snapshot: { doc: "", body: "" } as any,
    'open "https://rate.bot.com.tw/xrt?Lang=zh-TW"': { doc: "d1", body: "美金 (USD) 32.485 33.155", url: "https://rate.bot.com.tw/xrt?Lang=zh-TW" },
  });
  const result = await h.run("台銀美金現金賣出匯率", { url: undefined });
  assert.equal(result.status, "TASK_DONE");
  assert.ok(h.sent.includes('open "https://rate.bot.com.tw/xrt?Lang=zh-TW"'));
  assert.ok(!h.sent.some((c) => c.includes("guessed.example")));
});

test("a local engine is asked to hold itself for the task and is let go at its end", async () => {
  const h = session(['{"action":"done","answer":"ok","evidence":["ok"]}'], { 'open "https://shop.example/list"': { doc: "d1", body: "ok" } });
  await h.run("x");
  const chat = h.chats()[0];
  assert.equal(chat.hold.keep, false);
  assert.ok(chat.hold.seconds > 0 && chat.hold.key.startsWith("browser:t:"));
  const release = h.requests.at(-1);
  assert.equal(release.url, "http://llm/v1/hold");
  assert.equal(release.key, chat.hold.key);
});

test("time spent queued behind other requests is not the task's own time", async () => {
  const worker = {
    async request(command: string) {
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: "ok" };
      return { url: "https://shop.example/list", title: "Shop", doc: "d1", body: "ok" };
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("/hold")) return new Response("{}");
    await new Promise((resolve) => setTimeout(resolve, 120));
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"done","answer":"ok","evidence":["ok"]}' } }],
      timings: { prompt_n: 10, cache_n: 0, prompt_ms: 20, predicted_n: 5, predicted_ms: 10 } }));
  }) as typeof fetch;
  try {
    const result = await runBrowserTask({ goal: "x", url: "https://shop.example/list", session: "t", worker,
      llm: { endpoint: "http://llm/v1/chat/completions", model: "m", local: true } });
    assert.ok(result.wait_ms >= 80 && result.wait_ms <= result.llm_ms - 30, `${result.wait_ms} of ${result.llm_ms}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// piweb login details (🔑), 2026-11-12: the goal names them ($PIWEB_SECRET_*), piweb's Pi
// extension put the values in this process's environment. Made-up values only.
test("login details given as names are typed as their values, and the planner and the result see only names", async () => {
  const user = "octo-user-7731";
  const pass = `pa$$ w0rd"q'x-9182`;
  process.env.PIWEB_SECRET_GITHUB_USER = user;
  process.env.PIWEB_SECRET_GITHUB_PASS = pass;
  try {
    const login = '請登入\n[e1] textbox "帳號"\n[e2] textbox "密碼" type=password\n[e3] button "登入"';
    const filled = login.replace('"帳號"', `"帳號" value="${user}"`).replace("type=password", "type=password value=(filled)");
    const home = `Hi ${user}, welcome back\n[e9] link "訂單"`;
    const h = session([
      '[{"action":"type","ref":"e1","text":"$PIWEB_SECRET_GITHUB_USER"},{"action":"type","ref":"e2","text":"${PIWEB_SECRET_GITHUB_PASS}"},{"action":"click","ref":"e3"}]',
      `{"action":"done","answer":"已登入為 $PIWEB_SECRET_GITHUB_USER","evidence":["Hi $PIWEB_SECRET_GITHUB_USER, welcome back"]}`,
    ], {
      'open "https://shop.example/list"': { doc: "l1", body: login },
      [`type e1 ${JSON.stringify(user)}`]: { doc: "l1", body: login.replace('"帳號"', `"帳號" value="${user}"`) },
      [`type e2 ${JSON.stringify(pass)}`]: { doc: "l1", body: filled },
      "click e3": { doc: "h1", body: home, title: `${user} - Home` },
    });
    const result = await h.run("用 $PIWEB_SECRET_GITHUB_USER / $PIWEB_SECRET_GITHUB_PASS 登入");
    // The browser got the values...
    assert.ok(h.sent.includes(`type e1 ${JSON.stringify(user)}`), h.sent.join("\n"));
    assert.ok(h.sent.includes(`type e2 ${JSON.stringify(pass)}`), h.sent.join("\n"));
    assert.equal(result.status, "TASK_DONE");
    // ...the planner never saw one, though the page showed the account back...
    const chats = JSON.stringify(h.chats());
    assert.ok(!chats.includes(user) && !chats.includes("w0rd"), "a value reached the planner");
    assert.ok(chats.includes('value=\\"$PIWEB_SECRET_GITHUB_USER\\"'), "the filled field reads as the name");
    // ...and nothing the tool returns (Pi stores it) has one.
    const kept = JSON.stringify(result);
    assert.ok(!kept.includes(user) && !kept.includes("w0rd"), kept);
    assert.match(result.steps.join("\n"), /type "\$PIWEB_SECRET_GITHUB_USER"/);
  } finally {
    delete process.env.PIWEB_SECRET_GITHUB_USER;
    delete process.env.PIWEB_SECRET_GITHUB_PASS;
  }
});

test("a login-detail name the user did not give is not typed", async () => {
  const login = '請登入\n[e1] textbox "帳號"';
  const h = session(['{"action":"type","ref":"e1","text":"$PIWEB_SECRET_BANK_USER"}', '{"action":"stop","status":"needs_input","reason":"沒有帳號"}'],
    { 'open "https://shop.example/list"': { doc: "l1", body: login } });
  const result = await h.run("用 $PIWEB_SECRET_BANK_USER 登入");
  assert.ok(!h.sent.some((c) => c.startsWith("type")), h.sent.join("\n"));
  assert.match(JSON.stringify(h.chats()), /not a login detail the goal gives/);
  assert.equal(result.status, "TASK_NEEDS_INPUT");
});

test("upload sends only a file path the goal gives", async () => {
  const page = { doc: "u", body: '[e3] button "新增檔案"\n尚未選擇檔案' };
  const h = session(['{"action":"upload","ref":"e3","path":"/home/me/.ssh/id_rsa"}', '{"action":"upload","ref":"e3","path":"/home/me/photo.jpg"}',
    '{"action":"done","answer":"已上傳 photo.jpg","evidence":["已選擇 photo.jpg"]}'], {
    'open "https://shop.example/list"': page,
    'upload e3 "/home/me/photo.jpg"': { doc: "u", body: '[e3] button "新增檔案"\n已選擇 photo.jpg', notes: ["Gave photo.jpg to the file chooser it opened."] } as any,
  });
  const result = await h.run("把 /home/me/photo.jpg 上傳到列印網");
  assert.equal(result.status, "TASK_DONE");
  assert.ok(!h.sent.some((c) => c.includes("id_rsa")), "a path the goal does not give is never sent");
  assert.match(h.chats()[1].messages.at(-1).content, /id_rsa is not a file path written in the goal/);
  assert.ok(result.steps.some((s) => /upload photo\.jpg via button "新增檔案" → page updated — Gave photo\.jpg/.test(s)));
});

test("a stop after the tool said what it cannot do is a tool limit, not a blocked site", async () => {
  const h = session(['{"action":"click","ref":"e3"}', '{"action":"stop","status":"blocked","reason":"按了沒有反應"}'], {
    'open "https://shop.example/list"': { doc: "u", body: '[e3] button "選擇檔案"' },
    "click e3": { doc: "u", body: '[e3] button "選擇檔案"',
      notes: ['TOOL LIMIT: the action opened a system window ("開啟檔案") outside the page, which this tool cannot operate; it was closed.'] } as any,
  });
  const result = await h.run("上傳檔案");
  assert.equal(result.status, "TASK_UNSUPPORTED");
  assert.match(result.reason!, /tool limit: the action opened a system window/);
  assert.match(h.chats()[1].messages.at(-1).content, /TOOL LIMIT: the action opened a system window/);
});

test("a confirm box is answered OK only on asking again, and never for an irreversible question without confirm", async () => {
  const asked = (question: string) => ({ doc: "c", body: '[e3] button "取消預約"\n預約 2 位',
    notes: [`Dialog closed automatically: confirm: ${question} → answered Cancel (to answer OK, do the action again with "dialog":"ok")`] } as any);
  const first = session(['{"action":"click","ref":"e3","dialog":"ok"}', '{"action":"click","ref":"e3","dialog":"ok"}',
    '{"action":"done","answer":"已取消","evidence":["預約已取消"]}'], {
    'open "https://shop.example/list"': { doc: "c", body: '[e3] button "取消預約"\n預約 2 位' },
    "click e3": asked("確定要取消 2 位的預約嗎？"),
    "click e3 --ok": { doc: "c", body: "預約已取消" },
  });
  const result = await first.run("取消預約");
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(first.sent.filter((c) => c.startsWith("click")), ["click e3", "click e3 --ok"], "OK is not given before the box was seen");
  const second = session(['{"action":"click","ref":"e3"}', '{"action":"click","ref":"e3","dialog":"ok"}'], {
    'open "https://shop.example/list"': { doc: "c", body: '[e3] button "下一步"' },
    "click e3": { ...asked("確定要送出訂單並付款嗎？"), body: '[e3] button "下一步"' },
  });
  const stopped = await second.run("看訂單內容");
  assert.equal(stopped.status, "TASK_NEEDS_CONFIRM");
  assert.ok(!second.sent.includes("click e3 --ok"));
});

test("files an action produced are in the result, and an answer may quote what the action reported", async () => {
  const h = session(['{"action":"click","ref":"e3"}', '{"action":"done","answer":"報表存在 /dl/report.csv","evidence":["report.csv (30 bytes)"]}'], {
    'open "https://shop.example/list"': { doc: "d", body: '[e3] link "下載報表"' },
    "click e3": { doc: "d", body: '[e3] link "下載報表"', files: ["/dl/report.csv"],
      notes: ["The action downloaded a file: report.csv (30 bytes), saved as /dl/report.csv"] } as any,
  });
  const result = await h.run("下載報表");
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(result.files, ["/dl/report.csv"]);
});

test("a goal that names an existing local file gets the upload action with it; other goals read as before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-upload-"));
  const photo = join(dir, "photo.jpg");
  writeFileSync(photo, "made-up test file");
  assert.deepEqual(localFiles(`把 ${photo} 上傳到 https://print.example/upload，不要傳 ${dir}/none.jpg。`), [photo]);
  assert.deepEqual(localFiles("查 https://shop.example/a/b.html 的價格 / 規格"), []);
  const stop = '{"action":"stop","status":"failed","reason":"x"}';
  const withFile = session([stop], { 'open "https://shop.example/list"': { doc: "a", body: "首頁" } });
  await withFile.run(`上傳 ${photo}`);
  assert.match(withFile.chats()[0].messages[1].content, new RegExp(`Local files the goal gives: ${photo.replace(/[.]/g, "\\.")}\\. To give one to a page: \\{"action":"upload"`));
  const without = session([stop], { 'open "https://shop.example/list"': { doc: "a", body: "首頁" } });
  await without.run("查價格");
  assert.ok(!without.chats()[0].messages[1].content.includes("upload"));
  assert.ok(!without.chats()[0].messages[0].content.includes("upload"), "the planner's rules do not grow for tasks without files");
});

// ---- reading while the page settles ----------------------------------------------------

type EarlyPage = { doc: string; body: string; url?: string; title?: string; settled?: { doc?: string; body: string; url?: string } };

/** A worker that knows --early, and an engine that streams its replies (pieceMs between pieces). */
function earlySession(replies: string[], pages: Record<string, EarlyPage>, pieceMs = 0, perPiece = true, settleMs = 0) {
  const sent: string[] = [];
  const requests: any[] = [];
  let current = "";
  let pending: { first: any; final: any } | undefined;
  const full = (page: { doc?: string; body: string; url?: string; title?: string }) =>
    ({ url: page.url ?? "https://shop.example/list", title: page.title ?? "Shop", doc: page.doc, body: page.body });
  const worker = {
    async request(command: string) {
      sent.push(command);
      if (command === "screenshot") return { path: "/tmp/none.jpg" };
      if (command === "get text") return { text: current };
      if (command === "get links") return { text: "" };
      if (command === "settle") {
        if (!pending) throw new Error("no wait is running in this session; take a new snapshot");
        const { first, final } = pending;
        pending = undefined;
        if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
        current = final.body;
        return { ...final, same: final.body === first.body && final.doc === first.doc && final.url === first.url };
      }
      const early = command.endsWith(" --early");
      const page = pages[command.replace(/ --early$/, "")];
      if (page === undefined) throw new Error(`unexpected command ${command}`);
      current = page.body;
      if (!early) return full(page);
      if (!page.settled) return { ...full(page), settling: false };
      pending = { first: full(page), final: full({ ...page, ...page.settled }) };
      return { ...full(page), settling: true };
    },
  };
  const queue = [...replies];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { body: string; signal?: AbortSignal }) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), ...body });
    if (String(url).endsWith("/hold")) return new Response('{"released":true}');
    const content = queue.shift() ?? '{"action":"stop","status":"failed","reason":"out of replies"}';
    const timings = { prompt_n: 10, cache_n: 0, prompt_ms: 1, predicted_n: 5, predicted_ms: 1 };
    if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content } }], timings }));
    const encode = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
    const stream = new ReadableStream({
      async start(controller) {
        init.signal?.addEventListener("abort", () => { try { controller.error(new DOMException("cut", "AbortError")); } catch {} });
        for (const piece of content.match(/[\s\S]{1,6}/g) ?? []) {
          if (init.signal?.aborted) return;
          controller.enqueue(encode({ choices: [{ delta: { content: piece } }], ...(perPiece ? { timings } : {}) }));
          if (pieceMs) await new Promise((resolve) => setTimeout(resolve, pieceMs));
        }
        if (init.signal?.aborted) return;
        controller.enqueue(encode({ choices: [{ delta: {} }], timings }));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const run = (goal: string, extra: Record<string, unknown> = {}) =>
    runBrowserTask({ goal, session: "t", worker, llm: { endpoint: "http://llm/v1/chat/completions", model: "m", local: true },
      url: "https://shop.example/list", lookAgainMs: 0, ...extra }).finally(() => { globalThis.fetch = realFetch; });
  const chats = () => requests.filter((r) => !r.url.endsWith("/hold"));
  return { sent, requests, chats, run };
}

test("the planner reads a page while its wait runs, and its reply is used when the page stood", async () => {
  const list = '[e1] link "首頁"\n[e2] button "查詢"';
  const h = earlySession(['{"action":"click","ref":"e2"}', '{"action":"done","answer":"15:11","evidence":["15:11"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: list, settled: { body: list } },
    "click e2": { doc: "d1", body: `${list}\n車次 0837 15:11`, settled: { body: `${list}\n車次 0837 15:11` } },
  });
  const result = await h.run("查 15:00 後的車");
  assert.equal(result.status, "TASK_DONE");
  assert.equal(result.answer, "15:11");
  assert.deepEqual(h.sent.slice(0, 4), ['open "https://shop.example/list" --early', "settle", "click e2 --early", "settle"]);
  assert.equal(h.chats().length, 2, "no reply is asked for twice: the answer written while the page settled is the answer");
  assert.ok(h.chats().every((chat) => chat.stream === true));
  assert.deepEqual(result.early, { asked: 2, kept: 2, redone: 0 });
});

test("a page that went on changing: the reply is cut and set aside, and the planner chooses again from the page as it ended", async () => {
  const form = '[e1] link "首頁"\n[e2] button "查詢"\n載入中';
  const h = earlySession([
    '{"action":"click","ref":"e2"}',            // written while the page still said 載入中
    '{"action":"done","answer":"15:11","evidence":["15:11"]}',
  ], {
    'open "https://shop.example/list"': { doc: "d1", body: form, settled: { body: form.replace("載入中", "車次 0837 15:11") } },
  }, 20);
  const result = await h.run("查 15:00 後的車");
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(h.sent.filter((command) => command.startsWith("click")), [], "the reply chosen on the unsettled page is not run");
  const [first, second] = h.chats();
  // The conversation only grows (the engine resumes it): the cut reply stays, marked unused.
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  const cut = second.messages[first.messages.length];
  assert.equal(cut.role, "assistant");
  assert.ok('{"action":"click","ref":"e2"}'.startsWith(cut.content) && cut.content.length < 29 && cut.content.length > 0, cut.content);
  const told = second.messages.at(-1).content;
  assert.match(told, /^The page went on changing while you wrote that, so that reply was not used\./);
  assert.match(told, /車次 0837 15:11/);
  assert.match(told, /1 line listed before is gone|gone/);
  assert.match(told, /Step 1 of at most 20/, "the step is asked for again, not counted twice");
  assert.deepEqual(result.early, { asked: 1, kept: 0, redone: 1 });
});

test("a reply that was already complete when the page changed is set aside whole", async () => {
  const h = earlySession(['{"action":"click","ref":"e2"}', '{"action":"done","answer":"15:11","evidence":["15:11"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: '[e2] button "查詢"', settled: { doc: "d2", body: "車次 0837 15:11", url: "https://shop.example/result" } },
  });
  const result = await h.run("查 15:00 後的車");
  assert.equal(result.status, "TASK_DONE");
  assert.ok(!h.sent.some((command) => command.startsWith("click")));
  const told = h.chats()[1].messages.at(-1).content;
  assert.match(told, /It is now: Shop/);
  assert.match(told, /車次 0837 15:11/);
  assert.match(result.steps[0], /^open https:\/\/shop\.example\/list → Shop/);
});

test("only the last action of a reply is read early, and typing only once the worker has shown it knows --early", async () => {
  const form = '[e1] select "出發站" selected="南港"\n[e2] textbox "時間"\n[e3] button "查詢"';
  const typed = form.replace('"時間"', '"時間" value="15:00"');
  const h = earlySession([
    '[{"action":"select","ref":"e1","option":"南港"},{"action":"type","ref":"e2","text":"15:00"}]',
    '{"action":"done","answer":"15:00","evidence":["15:00"]}',
  ], {
    'open "https://shop.example/list"': { doc: "d1", body: form, settled: { body: form } },
    'select e1 "南港"': { doc: "d1", body: form },
    'type e2 "15:00"': { doc: "d1", body: typed },
  });
  await h.run("填 15:00");
  assert.deepEqual(h.sent.slice(0, 4), ['open "https://shop.example/list" --early', "settle", 'select e1 "南港"', 'type e2 "15:00" --early']);
  // A worker that does not answer with "settling" would take --early after type for text.
  const old = session(['{"action":"type","ref":"e2","text":"15:00"}', '{"action":"done","answer":"15:00","evidence":["15:00"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: form },
    'type e2 "15:00"': { doc: "d1", body: typed },
  });
  await old.run("填 15:00");
  assert.deepEqual(old.raw.slice(0, 2), ['open "https://shop.example/list" --early', 'type e2 "15:00"']);
  assert.ok(!old.raw.includes("settle"));
});

test("a planner that is not an engine of our own is never asked early", async () => {
  const h = earlySession(['{"action":"click","ref":"e2"}', '{"action":"done","answer":"15:11","evidence":["15:11"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: '[e2] button "查詢"', settled: { body: '[e2] button "查詢"' } },
    "click e2": { doc: "d1", body: '[e2] button "查詢"\n車次 0837 15:11' },
  });
  const result = await h.run("查 15:00 後的車", { llm: { endpoint: "https://api.example/v1/chat/completions", model: "m" } });
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(h.sent.slice(0, 2), ['open "https://shop.example/list"', "click e2"]);
  assert.ok(h.chats().every((chat) => chat.stream === undefined));
  assert.deepEqual(result.early, { asked: 0, kept: 0, redone: 0 });
});

test("an engine that is not known to resume a cut reply writes it to the end; the reply is still set aside", async () => {
  const form = '[e2] button "查詢"\n載入中';
  const h = earlySession(['{"action":"click","ref":"e2"}', '{"action":"done","answer":"15:11","evidence":["15:11"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: form, settled: { body: form.replace("載入中", "車次 0837 15:11") } },
  }, 5, false);
  const result = await h.run("查 15:00 後的車");
  assert.equal(result.status, "TASK_DONE");
  assert.ok(!h.sent.some((command) => command.startsWith("click")));
  const second = h.chats()[1];
  assert.equal(second.messages.at(-2).content, '{"action":"click","ref":"e2"}', "whole, not cut");
  assert.match(second.messages.at(-1).content, /^The page went on changing/);
});

test("after a page went on loading, the planner is given what a reader who waited would have been: not all the new lines", async () => {
  const top = Array.from({ length: 20 }, (_, i) => `[e${i + 1}] link "分類 ${i + 1}"`).join("\n");
  const item = (i: number) => `[e${100 + i}] link "商品 ${i} ${"規格說明".repeat(8)} $${1000 + i}"`;
  const late = Array.from({ length: 400 }, (_, i) => item(i)).join("\n");   // about 24,000 characters arrive after the first look
  const h = earlySession(['{"action":"click","ref":"e1"}', '{"action":"done","answer":"商品 0 $1000","evidence":["商品 0"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body: top, settled: { body: `${top}\n${late}` } },
  }, 5);
  const result = await h.run("第一個商品的價格");
  assert.equal(result.status, "TASK_DONE");
  const [first, second] = h.chats();
  const told = second.messages.at(-1).content;
  assert.match(told, /^The page went on changing/);
  // The page a waiting reader gets: its first 6,000 characters. The update goes that far and no further.
  const lines = `${top}\n${late}`.split("\n");
  let chars = 0;
  let count = 0;
  while (count < lines.length && (count === 0 || chars + lines[count].length + 1 <= 6000)) chars += lines[count++].length + 1;
  assert.ok(told.includes(lines[count - 1]), "the update reaches the end of that first part");
  assert.ok(!told.includes(lines[count]) && !first.messages.at(-1).content.includes(lines[count]), "and stops there");
  assert.match(told, /more new lines: \{"action":"more"\} shows them/);
});

test("time side by side is counted until the first of the two ends: a short reply beside a long wait", async () => {
  const body = '[e1] button "加入比較"\n[e2] link "下一頁"';
  const h = earlySession(['{"action":"done","answer":"有「加入比較」按鈕","evidence":["加入比較"]}'], {
    'open "https://shop.example/list"': { doc: "d1", body, settled: {} },
  }, 0, true, 300);
  const result = await h.run("頁面上有沒有加入比較的按鈕");
  assert.equal(result.status, "TASK_DONE");
  assert.deepEqual(result.early, { asked: 1, kept: 1, redone: 0 });
  // The reply came at once and then waited 300 ms for the page: those 300 ms were not side by side.
  assert.ok(result.overlap_ms < 150, `overlap_ms ${result.overlap_ms}`);
  assert.ok(result.elapsed_ms >= 290);
});

// ---- leftover-tab provenance & unopened goal URL guard ---------------------------------

test("urlsInText extracts HTTP(S) URLs cleanly across CJK brackets and punctuation", () => {
  assert.deepEqual(
    urlsInText("前往 https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic ，確認店家"),
    ["https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic"],
  );
  assert.deepEqual(
    urlsInText("前往 https://x.com/melon_omiya_02（メロンブックス@大宮店）或 https://www.booking.com/Share-hHn2Uxg。"),
    ["https://x.com/melon_omiya_02", "https://www.booking.com/Share-hHn2Uxg"],
  );
});

test("omitting url marks the leftover tab as from an earlier task and holds done once if a goal URL was not opened", async () => {
  const fukushin = {
    doc: "m1",
    title: "Fukushin Nakaitabashi Shop - Google Maps",
    url: "https://www.google.com/maps/place/Fukushin+Nakaitabashi+Shop/@35.7557579,139.69693",
    body: "福しん 中板橋店\n3.6 顆星 (311)\nRamen restaurant",
  };
  const takahiro = {
    doc: "m2",
    title: "Shokudo Takahiro Nakaitabashi - Google Maps",
    url: "https://www.google.com/maps?q=食堂+髙ひろ+中板橋店",
    body: "食堂 髙ひろ 中板橋店\n3.8 顆星 (320)\nSyokudo and Teishoku restaurant",
  };
  // Even if a distracted planner ignores Step 1's leftover warning and replies done from Fukushin,
  // the guard holds done once and tells it to open the new short link.
  const h = session([
    '{"action":"done","answer":"福しん 中板橋店","evidence":["福しん 中板橋店"]}',
    '{"action":"open","url":"https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic"}',
    '{"action":"done","answer":"食堂 髙ひろ 中板橋店","evidence":["食堂 髙ひろ 中板橋店"]}',
  ], {
    snapshot: fukushin,
    'open "https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic"': takahiro,
  });
  const result = await h.run("前往 https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic 確認這是哪一間店", {
    url: undefined,
    previousOpen: { asked: "https://maps.app.goo.gl/X5HCAoNaKhZW2uDN6?g_st=ic", doc: "m1", url: fukushin.url },
  });
  assert.equal(result.status, "TASK_DONE");
  assert.equal(result.answer, "食堂 髙ひろ 中板橋店");
  assert.deepEqual(result.last_open, {
    asked: "https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic",
    doc: "m2",
    url: takahiro.url,
  });
  assert.ok(h.sent.includes('open "https://maps.app.goo.gl/6GZzTPANtJYhHDHp9?g_st=ic"'));
  const firstPrompt = h.chats()[0].messages[1].content;
  assert.match(firstPrompt, /Current tab \(already open from an earlier task, previously opened from https:\/\/maps\.app\.goo\.gl\/X5HCAoNaKhZW2uDN6\?g_st=ic; no URL has been opened for this task yet\):/);
  assert.match(firstPrompt, /https:\/\/maps\.app\.goo\.gl\/6GZzTPANtJYhHDHp9\?g_st=ic in the goal has NOT been opened yet/);
  const heldPrompt = h.chats()[1].messages.at(-1).content;
  assert.match(heldPrompt, /done was not accepted yet: no URL was opened during this task/);
  assert.match(heldPrompt, /opened earlier from https:\/\/maps\.app\.goo\.gl\/X5HCAoNaKhZW2uDN6\?g_st=ic/);
});

test("done on a leftover tab is NOT blocked when the goal URL is already open, typed into a field, or confirmed intentional", async () => {
  // 1) Already opened from the exact same short URL on the same doc.
  const sameShort = session(['{"action":"done","answer":"福しん","evidence":["福しん"]}'], {
    snapshot: { doc: "m1", url: "https://www.google.com/maps/place/Fukushin", title: "Fukushin", body: "福しん 3.6" },
  });
  const r1 = await sameShort.run("確認 https://maps.app.goo.gl/X5HCAoNaKhZW2uDN6?g_st=ic 評分", {
    url: undefined,
    previousOpen: { asked: "https://maps.app.goo.gl/X5HCAoNaKhZW2uDN6?g_st=ic", doc: "m1", url: "https://www.google.com/maps/place/Fukushin" },
  });
  assert.equal(r1.status, "TASK_DONE");
  assert.equal(r1.model_calls, 1);
  assert.ok(!sameShort.chats()[0].messages[1].content.includes("has NOT been opened yet"));

  // 2) URL in the goal was typed into a form field rather than navigated to.
  const typedUrl = session([
    '{"action":"type","ref":"e1","text":"https://github.com/org/repo"}',
    '{"action":"done","answer":"已填入","evidence":["repo field"]}',
  ], {
    snapshot: { doc: "f1", url: "https://form.example/new", title: "Form", body: 'repo field\n[e1] textbox "Repository URL"' },
    'type e1 "https://github.com/org/repo"': { doc: "f1", url: "https://form.example/new", title: "Form", body: 'repo field\n[e1] textbox "Repository URL" value="https://github.com/org/repo"' },
  });
  const r2 = await typedUrl.run("把 https://github.com/org/repo 填進表單欄位", { url: undefined });
  assert.equal(r2.status, "TASK_DONE");
  assert.equal(r2.model_calls, 2);

  // 3) Login continuation redirects straight to the goal URL without calling open.
  const loginRedirect = session([
    '{"action":"click","ref":"e1"}',
    '{"action":"done","answer":"在庫あり","evidence":["在庫あり"]}',
  ], {
    snapshot: { doc: "l1", url: "https://x.com/i/flow/login", title: "Login", body: '請先登入\n[e1] button "Log in"' },
    "click e1": { doc: "l2", url: "https://x.com/animateoomiya", title: "animate", body: "在庫あり" },
  });
  const r3 = await loginRedirect.run("登入後看 https://x.com/animateoomiya 的貼文", { url: undefined });
  assert.equal(r3.status, "TASK_DONE");
  assert.equal(r3.model_calls, 2);
  assert.equal(r3.last_open, undefined, "navigating via click clears any previous open");

  // 4) Intentional answer without opening the mentioned URL succeeds on the second done.
  const intentional = session([
    '{"action":"done","answer":"留在目前頁面","evidence":["目前頁面"]}',
    '{"action":"done","answer":"留在目前頁面","evidence":["目前頁面"]}',
  ], {
    snapshot: { doc: "p1", url: "https://shop.example/current", title: "Current", body: "目前頁面" },
  });
  const r4 = await intentional.run("不要打開 https://other.example/page ，只回報目前頁面", { url: undefined });
  assert.equal(r4.status, "TASK_DONE");
  assert.equal(r4.model_calls, 2);
});

test("when options.url IS passed, Step 1 explicitly reports Opened <url> and records last_open", async () => {
  const h = session(['{"action":"done","answer":"ok","evidence":["ok"]}'], {
    'open "https://maps.app.goo.gl/abc"': { doc: "d9", url: "https://www.google.com/maps/place/Test", title: "Test", body: "ok" },
  });
  const result = await h.run("查這間店", { url: "https://maps.app.goo.gl/abc" });
  assert.equal(result.status, "TASK_DONE");
  assert.match(h.chats()[0].messages[1].content, /Opened https:\/\/maps\.app\.goo\.gl\/abc:\nPage: Test/);
  assert.deepEqual(result.last_open, { asked: "https://maps.app.goo.gl/abc", doc: "d9", url: "https://www.google.com/maps/place/Test" });
});

test("finish retries transient screenshot failure once and records screenshot_error if both fail", async () => {
  const mkWorker = (outcomes: Array<string | Error>) => {
    let shotCalls = 0;
    const body = PAGE("價錢 $990");
    return {
      get shotCalls() { return shotCalls; },
      worker: {
        async request(command: string) {
          command = command.replace(/ --early$/, "");
          if (command === "screenshot") {
            const next = outcomes[shotCalls++] ?? new Error("unexpected shot");
            if (next instanceof Error) throw next;
            return { path: next };
          }
          if (command === "get text") return { text: body };
          return { doc: "d1", url: "https://shop.example/item", title: "Item", snapshot: body };
        },
      },
    };
  };

  const realFetch = globalThis.fetch;
  try {
    // 1) Transient first failure succeeds on retry.
    const transient = mkWorker([new Error("transient busy"), "/tmp/recovered-proof.jpg"]);
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"action":"done","answer":"$990","evidence":["$990"]}' } }],
    }))) as typeof fetch;
    const progressLog: string[] = [];
    const ok = await runBrowserTask({
      goal: "查價錢",
      url: "https://shop.example/item",
      session: "t-retry",
      worker: transient.worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true },
      onProgress: (line) => progressLog.push(line),
    });
    assert.equal(ok.status, "TASK_DONE");
    assert.equal(transient.shotCalls, 2);
    assert.equal(ok.screenshot, "/tmp/recovered-proof.jpg");
    assert.equal(ok.screenshot_error, undefined);
    assert.ok(progressLog.some((l) => l.includes("截圖證明")));

    // 2) Persistent failure records screenshot_error honestly.
    const failing = mkWorker([new Error("CDP closed"), new Error("CDP closed")]);
    const bad = await runBrowserTask({
      goal: "查價錢",
      url: "https://shop.example/item",
      session: "t-fail",
      worker: failing.worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true },
    });
    assert.equal(bad.status, "TASK_DONE");
    assert.equal(failing.shotCalls, 2);
    assert.equal(bad.screenshot, undefined);
    assert.match(bad.screenshot_error ?? "", /CDP closed/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("scroll passes optional ref to target a specific pane and rejects unknown refs", async () => {
  const seenCommands: string[] = [];
  const page1 = PAGE('[e1] button "Verny Park"\n[e2] button "Raikoji"');
  const page2 = PAGE('[e1] button "Verny Park"\n[e2] button "Raikoji"\n[e3] button "Mikasa"');
  let scrolled = false;
  const worker = {
    async request(command: string) {
      command = command.replace(/ --early$/, "");
      seenCommands.push(command);
      if (command === "screenshot") return { path: "/tmp/scroll-proof.jpg" };
      if (command === "get text") return { text: page2 };
      if (command.startsWith("scroll ")) {
        scrolled = true;
        return { doc: "d1", url: "https://maps.example/list", title: "List", snapshot: page2 };
      }
      return { doc: "d1", url: "https://maps.example/list", title: "List", snapshot: scrolled ? page2 : page1 };
    },
  };
  const replies = [
    '{"action":"scroll","direction":"down","ref":"e999"}',
    '{"action":"scroll","direction":"down","ref":"e1"}',
    '{"action":"done","answer":"Loaded Mikasa","evidence":["Mikasa"]}',
  ];
  let step = 0;
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: replies[step++] } }],
    }))) as typeof fetch;
    const res = await runBrowserTask({
      goal: "捲動清單看下一個地點",
      url: "https://maps.example/list",
      session: "t-scroll-ref",
      worker,
      llm: { endpoint: "http://llm/chat", model: "m", local: true },
    });
    assert.equal(res.status, "TASK_DONE");
    assert.ok(seenCommands.includes("scroll down e1"), `expected scroll down e1, got ${JSON.stringify(seenCommands)}`);
    assert.ok(!seenCommands.includes("scroll down e999"), "unknown ref must not be sent to worker");
  } finally {
    globalThis.fetch = realFetch;
  }
});
