// Send a WeChat template message ("雪球组合调仓提醒") to the user only when
// the ETF rotation report shows a new rebalance.
//
// This runs inside.github/workflows/wechat-etf.yml right after the
// "GitHub Pages Report" workflow finishes, so the message goes out as soon
// as the report is generated - no polling. Only the latest rebalance in
// portfolioHistory is considered; when the holding is unchanged nothing is
// sent. A per-account state file records the last notified rebalance date,
// so re-runs (e.g. a second Pages run the same day) never resend.
//
// Message format (confirmed by the user 2026-11-30):
// stockName: "卖十年国债ETF，买沪深300ETF" (comma-separated, each
// stock prefixed with 买/卖)
// rebalanceChange: "6个ETF轮动（调仓）" - 括号按当天操作填：
// 买卖同有是调仓，只买是买入，只卖是空仓
// rebalancePrice: "135.619，4.159" (comma-separated, same
// order as the stocks)
// remark: "2026-11-27 14:50调仓，卖出收益-0.11%，策略净值0.8839"
//
// Usage:
// node integrations/wechat/notify-rebalance.mjs [--dry-run] [--test]
//
// Env:
// WECHAT_APP_ID (default wx5927dfbde7e5f926)
// WECHAT_APP_SECRET (required unless --dry-run; GitHub secret of the same
// name - the test account AppSecret, add it in repo Settings)
// WECHAT_REBALANCE_TEMPLATE_ID (default zkn9zyo1jmgBh0OTtIDdKUjUK2lhQDZmtI5M3NgKCg4)
// WECHAT_REBALANCE_OPENID (default oUX7I256E7bYghAitMM_HwQY6qpo, the user)
// GITHUB_TOKEN (required to record the notification state)
// ROTATION_REPORT_PATH (default outputs/data/reports/etf-rotation-latest.json,
// relative to the repository root)
import { createHash} from "node:crypto";
import { readFile} from "node:fs/promises";
import { dirname, resolve} from "node:path";
import { fileURLToPath, pathToFileURL} from "node:url";

export const DEFAULT_APP_ID = "wx5927dfbde7e5f926";
export const DEFAULT_TEMPLATE_ID =
"zkn9zyo1jmgBh0OTtIDdKUjUK2lhQDZmtI5M3NgKCg4";
export const DEFAULT_OPENID = "oUX7I256E7bYghAitMM_HwQY6qpo";
const REPO = "wdr0214/a-share-hot-stock-report";
const BRANCH = "main";
const DEFAULT_REPORT_PATH = "outputs/data/reports/etf-rotation-latest.json";

export function shanghaiDate() {
return new Intl.DateTimeFormat("en-CA", {
timeZone: "Asia/Shanghai",
year: "numeric",
month: "2-digit",
day: "2-digit",
}).format(new Date());
}

export function accountHash(appId) {
return createHash("sha256").update(appId).digest("hex").slice(0, 16);
}

export function statePath(appId) {
return `data/wechat-rebalance-state/${accountHash(appId)}/last-notified.json`;
}

export function latestRebalance(report) {
const history = report?.portfolioHistory?? [];
const rebalanced = history.filter(
(h) => h?.rebalanced && Array.isArray(h.trades) && h.trades.length > 0,
);
if (rebalanced.length === 0) return null;
rebalanced.sort((a, b) => (a.date < b.date? -1: 1));
const last = rebalanced[rebalanced.length - 1];
return { date: last.date, trades: last.trades, netValue: report.netValue?? null};
}

export function buildMessage({ date, trades, netValue}, test = false) {
const names = trades
.map((t) => `${t.action === "buy"? "买": "卖"}${t.name?? ""}`)
.join("，");
const hasBuy = trades.some((t) => t.action === "buy");
const hasSell = trades.some((t) => t.action === "sell");
const operation = hasBuy && hasSell? "调仓": hasBuy? "买入": "空仓";
const actions = `6个ETF轮动（${operation}）`;
const prices = trades
.map((t) => (t.price == null? "-": Number(t.price).toFixed(3)))
.join("，");
let remark = `${date} 14:50调仓`;
for (const t of trades) {
if (t.action === "sell" && t.returnPct!= null) {
const v = Number(t.returnPct);
remark += `，卖出收益${v < 0? "": "+"}${v.toFixed(2)}%`;
}
}
if (netValue!= null) remark += `，策略净值${Number(netValue).toFixed(4)}`;
if (test) remark = `${remark}`;
return {
stockName: { value: names},
rebalanceChange: { value: actions},
rebalancePrice: { value: prices},
remark: { value: remark},
};
}

async function readStateLocal(appId) {
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
try {
return JSON.parse(await readFile(resolve(root, statePath(appId)), "utf8"));
} catch {
return null;
}
}

async function readStateRemote(appId, fetchImpl = fetch) {
const url = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${statePath(appId)}`;
const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000)});
if (res.status === 404) return null;
if (!res.ok) throw new Error(`读取提醒状态失败 HTTP ${res.status}`);
return res.json();
}

export async function readState(appId, fetchImpl = fetch) {
return (await readStateLocal(appId))?? (await readStateRemote(appId, fetchImpl));
}

async function writeState(appId, value, token, fetchImpl = fetch) {
if (!token) throw new Error("缺少 GITHUB_TOKEN，无法记录提醒状态");
const path = statePath(appId);
const url = `https://api.github.com/repos/${REPO}/contents/${path}`;
const headers = {
Authorization: `Bearer ${token}`,
Accept: "application/vnd.github+json",
"Content-Type": "application/json",
"User-Agent": "etf-wechat-rebalance-notify",
"X-GitHub-Api-Version": "2022-11-28",
};
let sha = null;
const existing = await fetchImpl(`${url}?ref=${encodeURIComponent(BRANCH)}`, {
headers,
signal: AbortSignal.timeout(15000),
});
if (existing.ok) {
sha = (await existing.json()).sha?? null;
} else if (existing.status!== 404) {
throw new Error(`读取提醒状态文件失败 HTTP ${existing.status}`);
}
const body = {
branch: BRANCH,
message: `Record ETF rebalance notification ${value.lastNotifiedDate}`,
content: Buffer.from(`${JSON.stringify(value, null, 2)}\n`).toString("base64"),
};
if (sha) body.sha = sha;
const res = await fetchImpl(url, {
method: "PUT",
headers,
body: JSON.stringify(body),
signal: AbortSignal.timeout(15000),
});
if (!res.ok) throw new Error(`写入提醒状态失败 HTTP ${res.status}`);
return res.json();
}

async function getAccessToken(appId, appSecret, fetchImpl = fetch) {
const url =
`https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential` +
`&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000)});
const body = await res.json().catch(() => ({}));
if (!res.ok ||!body.access_token) {
throw new Error(`获取微信 access_token 失败：${body.errmsg?? `HTTP ${res.status}`}`);
}
return body.access_token;
}

export async function sendTemplate({ token, templateId, openid, data}, fetchImpl = fetch) {
const res = await fetchImpl(
`https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${encodeURIComponent(token)}`,
{
method: "POST",
headers: { "Content-Type": "application/json"},
body: JSON.stringify({ touser: openid, template_id: templateId, data}),
signal: AbortSignal.timeout(15000),
},
);
const body = await res.json().catch(() => ({}));
if (!res.ok || body.errcode!== 0) {
throw new Error(
`发送模板消息失败：${body.errmsg?? `HTTP ${res.status}`}（errcode ${body.errcode?? "?"}）`,
);
}
return body;
}

export async function run(args = process.argv.slice(2), env = process.env) {
const dryRun = args.includes("--dry-run");
const test = args.includes("--test");
const appId = env.WECHAT_APP_ID || DEFAULT_APP_ID;
const templateId = env.WECHAT_REBALANCE_TEMPLATE_ID || DEFAULT_TEMPLATE_ID;
const openid = env.WECHAT_REBALANCE_OPENID || DEFAULT_OPENID;
const reportPath = resolve(
env.ROTATION_REPORT_PATH || DEFAULT_REPORT_PATH,
);
let report;
try {
report = JSON.parse(await readFile(reportPath, "utf8"));
} catch {
return { ok: true, skipped: true, reason: "no_report", date: shanghaiDate()};
}
const rebalance = latestRebalance(report);
if (!rebalance) {
return { ok: true, skipped: true, reason: "no_rebalance", date: shanghaiDate()};
}
const state = await readState(appId);
const lastNotified = state?.lastNotifiedDate?? "";
if (!test && rebalance.date <= lastNotified) {
return {
ok: true,
skipped: true,
reason: "already_notified",
date: rebalance.date,
lastNotifiedDate: lastNotified,
};
}
const data = buildMessage(rebalance, test);
if (dryRun) {
return { ok: true, dryRun: true, date: rebalance.date, payload: data};
}
const appSecret = env.WECHAT_APP_SECRET;
if (!appSecret) {
throw new Error(
"缺少 WECHAT_APP_SECRET：请在仓库 Settings → Secrets and variables → Actions 里添加同名 Secret 后再跑",
);
}
const token = await getAccessToken(appId, appSecret);
const result = await sendTemplate({ token, templateId, openid, data});
if (!test) {
await writeState(
appId,
{ lastNotifiedDate: rebalance.date, notifiedAt: new Date().toISOString()},
env.GITHUB_TOKEN,
);
}
return { ok: true, notified: true, date: rebalance.date, test, msgid: result.msgid?? null};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
run()
.then((result) => console.log(JSON.stringify(result)))
.catch((error) => {
console.error(error.message);
process.exitCode = 1;
});
}
