import { test} from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile} from "node:fs/promises";
import { tmpdir} from "node:os";
import { join} from "node:path";
import {
buildMessage,
latestRebalance,
run,
sendTemplate,
statePath,
} from "./notify-rebalance.mjs";

const trades1127 = [
{
action: "sell",
symbol: "SH511260",
name: "十年国债ETF",
price: 135.619,
returnPct: -0.11195321534052693,
},
{ action: "buy", symbol: "SH510300", name: "沪深300ETF", price: 4.159},
];

test("latestRebalance picks the newest entry with trades", () => {
const report = {
netValue: 0.8839,
portfolioHistory: [
{ date: "2026-08-25", rebalanced: true}, // no trades: skipped
{ date: "2026-11-26", rebalanced: false, trades: trades1127},
{ date: "2026-11-27", rebalanced: true, trades: trades1127},
],
};
assert.deepEqual(latestRebalance(report), {
date: "2026-11-27",
trades: trades1127,
netValue: 0.8839,
});
assert.equal(latestRebalance({ portfolioHistory: []}), null);
assert.equal(latestRebalance({}), null);
});

test("buildMessage uses the confirmed format", () => {
assert.deepEqual(
buildMessage({
date: "2026-11-27",
trades: trades1127,
netValue: 0.8839104376345681,
}),
{
stockName: { value: "卖十年国债ETF，买沪深300ETF"},
rebalanceChange: { value: "6个ETF轮动（调仓）"},
rebalancePrice: { value: "135.619，4.159"},
remark: { value: "2026-11-27 14:50调仓，卖出收益-0.11%，策略净值0.8839"},
},
);
});

test("buildMessage marks positive sell returns with + and test runs with ", () => {
const message = buildMessage(
{
date: "2026-09-18",
trades: [
{
action: "sell",
symbol: "SH511260",
name: "十年国债ETF",
price: 134.733,
returnPct: 0.08661417322835638,
},
{ action: "buy", symbol: "SZ159941", name: "纳指ETF", price: 1.677},
],
netValue: 0.9322,
},
true,
);
assert.equal(
message.remark.value,
"2026-09-18 14:50调仓，卖出收益+0.09%，策略净值0.9322",
);
});

test("statePath is keyed by the test account AppID hash", () => {
assert.equal(
statePath("wx5927dfbde7e5f926"),
"data/wechat-rebalance-state/dd27f1a1dfb247f9/last-notified.json",
);
});

test("run --dry-run skips an already notified rebalance", async () => {
const dir = await mkdtemp(join(tmpdir(), "notify-rebalance-"));
try {
const path = join(dir, "report.json");
await writeFile(
path,
JSON.stringify({
netValue: 0.8839,
portfolioHistory: [
{ date: "2026-11-27", rebalanced: true, trades: trades1127},
],
}),
);
const result = await run(["--dry-run"], { ROTATION_REPORT_PATH: path});
assert.equal(result.skipped, true);
assert.equal(result.reason, "already_notified");
} finally {
await rm(dir, { recursive: true, force: true});
}
});

test("run --dry-run builds the payload for a new rebalance", async () => {
const dir = await mkdtemp(join(tmpdir(), "notify-rebalance-"));
try {
const path = join(dir, "report.json");
await writeFile(
path,
JSON.stringify({
netValue: 0.9,
portfolioHistory: [
{ date: "2099-01-01", rebalanced: true, trades: trades1127},
],
}),
);
const result = await run(["--dry-run"], { ROTATION_REPORT_PATH: path});
assert.equal(result.dryRun, true);
assert.equal(result.payload.stockName.value, "卖十年国债ETF，买沪深300ETF");
} finally {
await rm(dir, { recursive: true, force: true});
}
});

test("sendTemplate puts the access_token in the request URL", async () => {
let seenUrl = "";
const fetchImpl = async (url) => {
seenUrl = String(url);
return { ok: true, json: async () => ({ errcode: 0, msgid: "123" }) };
};
const result = await sendTemplate(
{ token: "TOKEN123", templateId: "T", openid: "O", data: {} },
fetchImpl,
);
assert.equal(result.msgid, "123");
assert.ok(seenUrl.includes("access_token=TOKEN123"));
assert.ok(seenUrl.startsWith("https://api.weixin.qq.com/cgi-bin/message/template/send?"));
});

test("buildMessage labels buy-only as 买入 and sell-only as 空仓", () => {
const buyOnly = buildMessage({
date: "2026-09-03",
trades: [{ action: "buy", symbol: "SH518880", name: "黄金ETF", price: 9.104}],
netValue: 0.9,
});
assert.equal(buyOnly.rebalanceChange.value, "6个ETF轮动（买入）");
assert.equal(buyOnly.stockName.value, "买黄金ETF");
assert.equal(buyOnly.rebalancePrice.value, "9.104");
const sellOnly = buildMessage({
date: "2026-09-02",
trades: [
{ action: "sell", symbol: "SH518880", name: "黄金ETF", price: 8.902, returnPct: 0.05},
],
netValue: 0.9,
});
assert.equal(sellOnly.rebalanceChange.value, "6个ETF轮动（空仓）");
assert.equal(sellOnly.stockName.value, "卖黄金ETF");
assert.equal(sellOnly.rebalancePrice.value, "8.902");
});
