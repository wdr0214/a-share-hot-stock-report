import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArticle, loadReport, shanghaiDate, validateReport, REPORT_URL, LEGACY_REPORT_URL } from "./etf-article.mjs";
import { FileDraftStore, WeChatClient, saveDraftOnce } from "./draft-client.mjs";
import { createDraftServer } from "./server.mjs";
import { GitHubDraftStore } from "./github-store.mjs";
import { selectThumbMediaId } from "./cover-selector.mjs";
import "./cover-selector.test.mjs";
import "./net-value-page.test.mjs";
import "./benchmark-model.test.mjs";

// These fixtures exercise formatting and API failures; they are never published.
function fixture() {
  return {
    type: "etf-rotation", date: "2026-10-28", status: "ok", netValue: 1.1,
    generatedAt: "2026-10-28T06:53:00Z", executionTime: "14:53", executionPriceBasis: "intraday_quote",
    parameters: { momentumDays: 20, maDays: 28 }, holding: null, rebalance: [],
    portfolioHistory: [{ date: "2026-10-27", netValue: 1 }, { date: "2026-10-28", netValue: 1.1 }, { date: "2026-10-29", netValue: 1.5 }],
    etfs: ["159915", "510300", "518880", "159941", "513050", "511260"].map((code, i) => ({ symbol: (code.startsWith("1") ? "SZ" : "SH") + code, name: `测试 ETF ${i}`, price: 2, momentum20Pct: 3, ma28: 1.9, quoteSource: "test fixture" }))
  };
}

test("article retains six prices and metrics, uses only prior net value, escapes source text", () => {
  const report = fixture(); report.etfs[0].name = '<script>alert("x")</script>';
  const article = createArticle(report);
  assert.match(article.content, /1\.1000/);
  assert.match(article.content, /\+10\.00%/);
  assert.match(article.content, /20日涨幅/);
  assert.match(article.content, /28日均线/);
  assert.match(article.content, /今日未调仓/);
  assert.match(article.content, /现金，无 ETF 持仓/);
  assert.match(article.content, /&lt;script&gt;/);
  assert.doesNotMatch(article.content, /<script>/);
  assert.equal((article.content.match(/<tr>/g) || []).length, 7);
  assert.equal(article.content_source_url, `${REPORT_URL}?date=2026-10-28`);
});

test("missing, partial, duplicate or wrong-date reports fail closed", () => {
  for (const mutate of [r => r.date = "2026-10-27", r => r.status = "partial", r => r.etfs.pop(), r => r.netValue = null, r => r.etfs[0].price = null, r => r.etfs[0].momentum20Pct = null, r => r.etfs[0].symbol = r.etfs[1].symbol]) {
    const report = fixture(); mutate(report);
    assert.throws(() => validateReport(report, "2026-10-28"));
  }
});

test("null, omitted and empty rebalances render unchanged holding or cash days", async () => {
  const covers = { WECHAT_THUMB_MEDIA_ID_HOLD: "hold-test", WECHAT_THUMB_MEDIA_ID_CASH: "cash-test" };
  for (const holding of [null, { symbol: "SH511260", name: "测试债券" }]) {
    const baseline = fixture(); baseline.holding = holding;
    const expected = createArticle(baseline);
    for (const rebalance of [null, undefined, []]) {
      const report = { ...baseline, rebalance };
      assert.equal(validateReport(report, report.date), report);
      assert.deepEqual(createArticle(report), expected);
      assert.equal(selectThumbMediaId(report, covers), holding ? "hold-test" : "cash-test");
      assert.equal(await loadReport(report.date, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => report }) }), report);
    }
  }
});

test("malformed non-null rebalances remain rejected instead of being treated as no trades", () => {
  for (const rebalance of [{}, false, 0, "", "[]", [{ action: "buy", symbol: "SH511260", price: null }]]) {
    const report = { ...fixture(), rebalance };
    assert.throws(() => createArticle(report), /调仓记录/);
  }
});

test("rebalance prices and dividend return basis are preserved", () => {
  const report = fixture();
  report.holding = { symbol: "SZ159941", name: "测试纳指" };
  report.rebalance = [{ action: "sell", symbol: "SH511260", name: "测试债券", price: 135.558, returnPct: 0.098209, returnBasis: "price_plus_cash_dividend" }, { action: "buy", symbol: "SZ159941", name: "测试纳指", price: 1.703 }];
  const article = createArticle(report);
  for (const value of ["买入", "卖出", "135.558", "1.703", "含现金分红"]) assert.ok(article.content.includes(value));
});

test("weekends and absent daily reports skip, source failures are not treated as no report", async () => {
  assert.equal(shanghaiDate(new Date("2026-10-27T17:00:00Z")), "2026-10-28");
  assert.equal(await loadReport("2026-10-31", { fetchImpl: () => assert.fail("weekend fetch") }), null);
  assert.equal(await loadReport("2026-10-28", { fetchImpl: async () => ({ status: 404 }) }), null);
  await assert.rejects(loadReport("2026-10-28", { fetchImpl: async () => ({ status: 502, ok: false }), waitImpl: async () => {} }), /502/);
});

test("report GET retries use the same-date Pages fallback without accepting invalid reports", async () => {
  const urls = [], waits = [];
  let calls = 0;
  const report = fixture(); report.rebalance = null;
  const result = await loadReport(report.date, { waitImpl: async ms => waits.push(ms), fetchImpl: async url => {
    urls.push(url);
    if (++calls < 4) throw new Error("test-only network outage");
    return { ok: true, status: 200, json: async () => report };
  } });
  assert.equal(result, report); assert.deepEqual(waits, [10000]);
  assert.match(urls.at(-1), /^https:\/\/wdr0214.github.io\/a-share-hot-stock-report\/data\/reports\/etf-rotation\/2026-10-28.json$/);
  let invalidCalls = 0;
  await assert.rejects(loadReport(report.date, { fetchImpl: async () => {
    invalidCalls++; return { ok: true, status: 200, json: async () => ({ ...report, date: "2026-10-27" }) };
  }, waitImpl: async () => assert.fail("invalid reports must not retry") }), /报告类型/);
  assert.equal(invalidCalls, 1);
});

test("authenticated draft errors identify the stage without returning upstream secrets", async () => {
  const server = createDraftServer({ WECHAT_APP_ID: "test-app", WECHAT_AUTH_MODE: "cloudrun", WECHAT_DRAFT_BRIDGE_SECRET: "test-auth", GITHUB_REPORT_TOKEN: "test-token" }, { loadReportImpl: async () => { throw new Error("private-upstream-token"); } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/draft`, { method: "POST", headers: { Authorization: "Bearer test-auth" }, body: JSON.stringify({ date: shanghaiDate() }) });
    const body = await response.json();
    assert.equal(response.status, 502); assert.equal(body.stage, "load_report");
    assert.equal(body.errorCode, "operation_failed"); assert.ok(!JSON.stringify(body).includes("private-upstream-token"));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test("token stays in server requests; business failures have safe actionable messages", async () => {
  const requests = [];
  const client = new WeChatClient({ appId: "test-app", appSecret: "never-print-this", fetchImpl: async (url, opts) => {
    requests.push({ url, opts });
    if (url.endsWith("stable_token")) return { ok: true, json: async () => ({ access_token: "test-token", expires_in: 7200 }) };
    return { ok: true, json: async () => ({ errcode: 48001, errmsg: "provider message never-print-this" }) };
  } });
  await assert.rejects(client.checkDraftAccess(), error => error.message.includes("48001") && !error.message.includes("never-print-this"));
  assert.equal(requests.length, 2);
  assert.ok(!requests[0].url.includes("never-print-this"));
  assert.equal(JSON.parse(requests[0].opts.body).force_refresh, false);
  assert.throws(() => new WeChatClient({}), /WECHAT_APP_ID/);
});

async function temporaryStore(operation) {
  const dir = await mkdtemp(join(tmpdir(), "etf-wechat-test-"));
  try { await operation(new FileDraftStore(dir, "test-app")); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test("same-day retries do not create duplicate drafts; changed reports need review", () => temporaryStore(async store => {
  let created = 0;
  const article = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const client = { accessToken: async () => "token", request: async (path) => {
    if (path.endsWith("/add")) { created++; return { media_id: "draft-1" }; }
    return { news_item: [{ title: article.title, content: article.content }] };
  } };
  const input = { date: "2026-10-28", article, client, store };
  assert.equal((await saveDraftOnce(input)).published, false);
  assert.equal((await saveDraftOnce(input)).status, "draft_verified");
  assert.equal(created, 1);
  await assert.rejects(saveDraftOnce({ ...input, article: { ...article, content: "changed" } }), /不同内容/);
}));

test("a link-only rollout preserves an already verified draft without duplicating or claiming it was edited", () => temporaryStore(async store => {
  const article = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const legacy = { ...article, content_source_url: LEGACY_REPORT_URL };
  let created = 0;
  const client = { accessToken: async () => "test", request: async path => {
    if (path.endsWith("/add")) { created++; return { media_id: "existing-test-draft" }; }
    return { news_item: [{ title: legacy.title, content: legacy.content }] };
  } };
  await saveDraftOnce({ date: "2026-10-28", article: legacy, client, store });
  const result = await saveDraftOnce({ date: "2026-10-28", article, client: { request: () => assert.fail("must not edit or duplicate") }, store, previousSourceUrl: LEGACY_REPORT_URL });
  assert.equal(created, 1); assert.equal(result.sourceLinkUpdateRequired, true);
  assert.equal(result.mediaId, "existing-test-draft");
  await assert.rejects(saveDraftOnce({ date: "2026-10-28", article: { ...article, content: "changed content" }, client, store, previousSourceUrl: LEGACY_REPORT_URL }), /不同内容/);
}));

test("timeout after submission never retries draft creation automatically", () => temporaryStore(async store => {
  let calls = 0;
  const article = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const client = { accessToken: async () => "token", request: async () => { calls++; throw new Error("network timeout"); } };
  const input = { date: "2026-10-28", article, client, store };
  await assert.rejects(saveDraftOnce(input), /timeout/);
  await assert.rejects(saveDraftOnce(input), /结果未知/);
  assert.equal(calls, 1);
}));

test("readback failure resumes verification without creating a second draft", () => temporaryStore(async store => {
  let adds = 0, reads = 0;
  const article = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const client = { accessToken: async () => "token", request: async (path) => {
    if (path.endsWith("/add")) { adds++; return { media_id: "draft-2" }; }
    if (++reads === 1) throw new Error("readback timeout");
    return { news_item: [{ title: article.title, content: article.content }] };
  } };
  const input = { date: "2026-10-28", article, client, store };
  await assert.rejects(saveDraftOnce(input), /timeout/);
  assert.equal((await saveDraftOnce(input)).status, "draft_verified");
  assert.equal(adds, 1);
}));

test("persistent lock rejects overlapping writers", () => temporaryStore(async store => {
  await store.exclusive("2026-10-28", async () => {
    await assert.rejects(store.exclusive("2026-10-28", async () => {}), /正在执行/);
  });
}));

test("bridge requires authentication and rejects historical auto-submission", async () => {
  const server = createDraftServer({ WECHAT_APP_ID: "test-app", WECHAT_APP_SECRET: "test-secret", WECHAT_THUMB_MEDIA_ID: "test-cover", WECHAT_STATE_DIR: tmpdir(), WECHAT_DRAFT_BRIDGE_SECRET: "test-auth" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(url + "/draft", { method: "POST" })).status, 401);
    assert.equal((await fetch(url + "/draft", { method: "POST", headers: { Authorization: "Bearer test-auth" }, body: JSON.stringify({ date: "2025-01-01" }) })).status, 400);
    const health = await (await fetch(url + "/health")).json();
    assert.equal(health.service, "etf-wechat-draft");
    assert.equal(health.mode, "draft_only");
    assert.equal(health.reportSchemaVersion, "nullable-rebalance-v1");
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("Cloud Run uses the documented sidecar without AppSecret or stable_token", async () => {
  const urls = [];
  const client = new WeChatClient({ appId: "test-cloud-app", authMode: "cloudrun", fetchImpl: async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "error");
    return { ok: true, json: async () => ({ total_count: 0 }) };
  } });
  assert.equal((await client.checkDraftAccess()).draftAccess, true);
  assert.deepEqual(urls, ["http://api.weixin.qq.com/cgi-bin/draft/batchget?from_appid=test-cloud-app"]);
  assert.throws(() => new WeChatClient({ appId: "test", authMode: "other" }), /WECHAT_AUTH_MODE/);
});

test("Cloud Run boot does not require a cover or AppSecret; private endpoints stay protected", async () => {
  const server = createDraftServer({ WECHAT_APP_ID: "test-cloud-app", WECHAT_AUTH_MODE: "cloudrun", WECHAT_DRAFT_BRIDGE_SECRET: "test-auth", GITHUB_REPORT_TOKEN: "test-github-token" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(url + "/health")).json();
    assert.equal(health.authMode, "cloudrun"); assert.equal(health.stateBackend, "github"); assert.equal(health.coverConfigured, false);
    for (const endpoint of ["/check", "/cover", "/draft"]) assert.equal((await fetch(url + endpoint, { method: "POST" })).status, 401);
  } finally { await new Promise(resolve => server.close(resolve)); }
  assert.throws(() => createDraftServer({ WECHAT_APP_ID: "test-cloud-app", WECHAT_AUTH_MODE: "cloudrun", WECHAT_STATE_BACKEND: "file", WECHAT_STATE_DIR: tmpdir(), WECHAT_DRAFT_BRIDGE_SECRET: "test-auth" }), /github/);
});

function githubMemory() {
  let state = null, version = 0;
  return async (_url, options) => {
    if (options.method === "GET") return state ? { ok: true, status: 200, json: async () => ({ ...state }) } : { ok: false, status: 404 };
    const body = JSON.parse(options.body);
    if ((!state && body.sha) || (state && body.sha !== state.sha)) return { ok: false, status: 409 };
    if (!state && version > 0) return { ok: false, status: 422 };
    state = { sha: `sha-${++version}`, content: body.content, encoding: "base64" };
    const sha = state.sha;
    return { ok: true, status: 200, json: async () => ({ content: { sha } }) };
  };
}

test("GitHub state survives new container instances and prevents double creation", async () => {
  const fetchImpl = githubMemory();
  const store = () => new GitHubDraftStore({ token: "test-token", appId: "test-cloud-app", fetchImpl });
  let added = 0;
  const article = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const client = { accessToken: async () => null, request: async path => {
    if (path.endsWith("/add")) { added++; return { media_id: "cloud-draft-1" }; }
    return { news_item: [{ title: article.title, content: article.content }] };
  } };
  const input = { date: "2026-10-28", article, client };
  const concurrent = await Promise.allSettled([saveDraftOnce({ ...input, store: store() }), saveDraftOnce({ ...input, store: store() })]);
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(added, 1);
  assert.equal((await saveDraftOnce({ ...input, store: store() })).status, "draft_verified");
  assert.equal(added, 1);
});

test("GitHub state outage stops the draft before WeChat submission", async () => {
  const store = new GitHubDraftStore({ token: "test-token", appId: "test-app", fetchImpl: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(saveDraftOnce({ date: "2026-10-28", article: createArticle(fixture(), { thumbMediaId: "test-cover" }), store, client: { accessToken: async () => assert.fail("must not call WeChat") } }), /503/);
});

test("GitHub state accepts weekly keys and keeps them apart from rotation keys", async () => {
  const files = new Map(); let version = 0;
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method === "GET") return files.has(path) ? { ok: true, status: 200, json: async () => ({ ...files.get(path) }) } : { ok: false, status: 404 };
    const body = JSON.parse(options.body);
    const current = files.get(path);
    if ((current && body.sha !== current.sha) || (!current && body.sha)) return { ok: false, status: 409 };
    const sha = `sha-${++version}`;
    files.set(path, { sha, content: body.content, encoding: "base64" });
    return { ok: true, status: 200, json: async () => ({ content: { sha } }) };
  };
  const store = () => new GitHubDraftStore({ token: "test-token", appId: "test-cloud-app", fetchImpl });
  const rotation = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const weekly = { title: "本周回顾｜2026-10-28", author: "", digest: "test", content: "<p>周报正文</p>", thumb_media_id: "test-cover", need_open_comment: 0, only_fans_can_comment: 0 };
  let added = 0, lastTitle = "";
  const client = { accessToken: async () => "token", request: async (path, body) => {
    if (path.endsWith("/add")) { added++; lastTitle = body.articles[0].title; return { media_id: `gh-draft-${added}` }; }
    return { news_item: [{ title: lastTitle, content: "<p>ok</p>" }] };
  } };
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: rotation, client, store: store() })).mediaId, "gh-draft-1");
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: weekly, client, store: store(), storeKey: "weekly-2026-10-28" })).mediaId, "gh-draft-2");
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: weekly, client, store: store(), storeKey: "weekly-2026-10-28" })).status, "draft_verified");
  assert.equal(added, 2);
  await assert.rejects(store().read("weekly-2026-10-2x"), /草稿存储日期无效/);
});

test("weekly storeKey never collides with the same-date rotation draft", () => temporaryStore(async store => {
  let created = [];
  const rotation = createArticle(fixture(), { thumbMediaId: "test-cover" });
  const weekly = { title: "本周回顾｜2026-10-28", author: "", digest: "test", content: "<p>周报正文</p>", thumb_media_id: "test-cover", need_open_comment: 0, only_fans_can_comment: 0 };
  const client = { accessToken: async () => "token", request: async (path, body) => {
    if (path.endsWith("/add")) { created.push(body.articles[0].title); return { media_id: `draft-${created.length}` }; }
    const title = created.at(-1) === weekly.title ? weekly.title : rotation.title;
    return { news_item: [{ title, content: "<p>ok</p>" }] };
  } };
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: rotation, client, store })).mediaId, "draft-1");
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: weekly, client, store, storeKey: "weekly-2026-10-28" })).mediaId, "draft-2");
  assert.equal((await saveDraftOnce({ date: "2026-10-28", article: weekly, client, store, storeKey: "weekly-2026-10-28" })).status, "draft_verified");
  assert.deepEqual(created, [rotation.title, weekly.title]);
}));

test("POST /draft-article creates and verifies a weekly draft; validation fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "etf-wechat-article-test-"));
  const realFetch = globalThis.fetch;
  let adds = 0, lastTitle = "";
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, opts);
    if (String(url).includes("stable_token")) return { ok: true, json: async () => ({ access_token: "tok", expires_in: 7200 }) };
    if (String(url).includes("/draft/add")) { adds++; lastTitle = JSON.parse(opts.body).articles[0].title; return { ok: true, json: async () => ({ errcode: 0, media_id: "weekly-media-1" }) }; }
    if (String(url).includes("/draft/get")) return { ok: true, json: async () => ({ news_item: [{ title: lastTitle, content: "<p>ok</p>" }] }) };
    throw new Error(`unexpected upstream call ${url}`);
  };
  const server = createDraftServer({ WECHAT_APP_ID: "test-app", WECHAT_APP_SECRET: "test-secret", WECHAT_DRAFT_BRIDGE_SECRET: "test-auth", WECHAT_STATE_DIR: dir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (body, auth = true) => fetch(url + "/draft-article", { method: "POST", headers: { ...(auth ? { Authorization: "Bearer test-auth" } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({}, false)).status, 401);
    const good = { key: "weekly-2026-12-13", title: "本周回顾｜2026-12-13", digest: "test", content: "<p>周报正文</p>", thumb_media_id: "thumb-1" };
    assert.equal((await post({ ...good, key: "2026-12-13" })).status, 400);
    assert.equal((await post({ ...good, title: "" })).status, 400);
    assert.equal((await post({ ...good, thumb_media_id: "" })).status, 400);
    const first = await (await post(good)).json();
    assert.equal(first.status, "draft_verified"); assert.equal(first.mediaId, "weekly-media-1"); assert.equal(first.published, false);
    const second = await (await post(good)).json();
    assert.equal(second.status, "draft_verified"); assert.equal(adds, 1);
    assert.equal((await post({ ...good, content: "<p>改过</p>" })).status, 502);
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /draft-update edits an existing draft in place and keeps dedup state consistent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "etf-wechat-update-test-"));
  const realFetch = globalThis.fetch;
  const drafts = new Map(); let adds = 0, updates = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, opts);
    if (String(url).includes("stable_token")) return { ok: true, json: async () => ({ access_token: "tok", expires_in: 7200 }) };
    if (String(url).includes("/draft/add")) { adds++; const article = JSON.parse(opts.body).articles[0]; const id = `media-${adds}`; drafts.set(id, { ...article }); return { ok: true, json: async () => ({ errcode: 0, media_id: id }) }; }
    if (String(url).includes("/draft/get")) { const item = drafts.get(JSON.parse(opts.body).media_id); return { ok: true, json: async () => ({ news_item: item ? [{ ...item }] : [] }) }; }
    if (String(url).includes("/draft/update")) { updates++; const body = JSON.parse(opts.body); assert.equal(body.index, 0); drafts.set(body.media_id, { ...body.articles }); return { ok: true, json: async () => ({ errcode: 0 }) }; }
    throw new Error(`unexpected upstream call ${url}`);
  };
  const server = createDraftServer({ WECHAT_APP_ID: "test-app", WECHAT_APP_SECRET: "test-secret", WECHAT_DRAFT_BRIDGE_SECRET: "test-auth", WECHAT_STATE_DIR: dir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(url + path, { method: "POST", headers: { Authorization: "Bearer test-auth", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const good = { key: "weekly-2026-12-13", title: "原标题", author: "ETF大轮动", digest: "原摘要", content: "<p>原正文</p>", thumb_media_id: "thumb-1" };
    assert.equal((await (await post("/draft-article", good)).json()).status, "draft_verified");
    const got = await (await post("/draft-get", { key: good.key })).json();
    assert.equal(got.article.title, "原标题"); assert.equal(got.article.digest, "原摘要"); assert.equal(got.article.thumb_media_id, "thumb-1");
    assert.equal((await post("/draft-get", { key: "weekly-2026-12-14" })).status, 404);
    assert.equal((await post("/draft-update", { key: good.key })).status, 400);
    assert.equal((await post("/draft-update", { key: "bad-key", title: "x" })).status, 400);
    assert.equal((await post("/draft-update", { key: "weekly-2026-12-14", title: "x" })).status, 404);
    const updated = await (await post("/draft-update", { key: good.key, title: "新标题" })).json();
    assert.equal(updated.status, "draft_updated"); assert.deepEqual(updated.updatedFields, ["title"]); assert.equal(updated.published, false); assert.equal(updates, 1);
    const after = await (await post("/draft-get", { key: good.key })).json();
    assert.equal(after.article.title, "新标题");
    assert.equal(after.article.content, "<p>原正文</p>");
    assert.equal(after.article.digest, "原摘要");
    assert.equal(after.article.thumb_media_id, "thumb-1");
    const contentOnly = await (await post("/draft-update", { key: good.key, content: "<p>新正文</p>", thumb_media_id: "thumb-2" })).json();
    assert.equal(contentOnly.status, "draft_updated"); assert.deepEqual(contentOnly.updatedFields, ["content", "thumb_media_id"]);
    const after2 = await (await post("/draft-get", { key: good.key })).json();
    assert.equal(after2.article.title, "新标题"); assert.equal(after2.article.content, "<p>新正文</p>"); assert.equal(after2.article.thumb_media_id, "thumb-2");
    // Re-running creation with the original article must not duplicate or overwrite the edited draft.
    assert.equal((await post("/draft-article", good)).status, 502);
    assert.equal(adds, 1);
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /draft-update falls back to add-then-delete replace when the sidecar 502s draft/update", async () => {
  const dir = await mkdtemp(join(tmpdir(), "etf-wechat-replace-test-"));
  const realFetch = globalThis.fetch;
  const drafts = new Map(); let adds = 0, deletes = 0, deleteFails = false;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, opts);
    if (String(url).includes("stable_token")) return { ok: true, json: async () => ({ access_token: "tok", expires_in: 7200 }) };
    if (String(url).includes("/draft/add")) { adds++; const article = JSON.parse(opts.body).articles[0]; const id = `media-${adds}`; drafts.set(id, { ...article }); return { ok: true, json: async () => ({ errcode: 0, media_id: id }) }; }
    if (String(url).includes("/draft/get")) { const item = drafts.get(JSON.parse(opts.body).media_id); return { ok: true, json: async () => ({ news_item: item ? [{ ...item }] : [] }) }; }
    if (String(url).includes("/draft/update")) return { ok: false, status: 502 };
    if (String(url).includes("/draft/delete")) { if (deleteFails) return { ok: false, status: 502 }; deletes++; drafts.delete(JSON.parse(opts.body).media_id); return { ok: true, json: async () => ({ errcode: 0 }) }; }
    throw new Error(`unexpected upstream call ${url}`);
  };
  const server = createDraftServer({ WECHAT_APP_ID: "test-app", WECHAT_APP_SECRET: "test-secret", WECHAT_DRAFT_BRIDGE_SECRET: "test-auth", WECHAT_STATE_DIR: dir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(url + path, { method: "POST", headers: { Authorization: "Bearer test-auth", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const good = { key: "2026-12-21", title: "轮动标题", author: "ETF大轮动", digest: "摘要", content: "<p>正文</p>", thumb_media_id: "thumb-1" };
    assert.equal((await (await post("/draft-article", { ...good, key: "weekly-2026-12-21" })).json()).status, "draft_verified");
    const replaced = await (await post("/draft-update", { key: "weekly-2026-12-21", title: "改后标题" })).json();
    assert.equal(replaced.status, "draft_updated"); assert.equal(replaced.method, "replace"); assert.equal(replaced.duplicateLeft, false);
    assert.equal(replaced.mediaId, "media-2"); assert.equal(deletes, 1); assert.equal(drafts.has("media-1"), false);
    const after = await (await post("/draft-get", { key: "weekly-2026-12-21" })).json();
    assert.equal(after.mediaId, "media-2"); assert.equal(after.article.title, "改后标题"); assert.equal(after.article.content, "<p>正文</p>");
    deleteFails = true;
    const again = await (await post("/draft-update", { key: "weekly-2026-12-21", digest: "新摘要" })).json();
    assert.equal(again.status, "draft_updated"); assert.equal(again.method, "replace"); assert.equal(again.duplicateLeft, true); assert.equal(again.mediaId, "media-3");
    assert.equal(drafts.has("media-2"), true);
    deleteFails = false;
    const cleaned = await (await post("/draft-delete", { key: "weekly-2026-12-21" })).json();
    assert.equal(cleaned.deleted, true); assert.equal(cleaned.deletedCount, 1); assert.deepEqual(cleaned.remaining, []); assert.equal(drafts.has("media-2"), false); assert.equal(drafts.has("media-1"), false);
    const cleanedAgain = await (await post("/draft-delete", { key: "weekly-2026-12-21" })).json();
    assert.equal(cleanedAgain.deleted, false); assert.equal(cleanedAgain.reason, "no_superseded_draft");
    drafts.set("orphan-1", { title: "孤儿草稿" });
    const orphanCleaned = await (await post("/draft-delete", { key: "weekly-2026-12-21", media_ids: ["orphan-1", "media-3"] })).json();
    assert.equal(orphanCleaned.deletedCount, 1); assert.equal(drafts.has("orphan-1"), false); assert.equal(drafts.has("media-3"), true);
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
