import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createArticle, loadReport, shanghaiDate, LEGACY_REPORT_URL, REPORT_URL, REPORT_SCHEMA_VERSION } from "./etf-article.mjs";
import { FileDraftStore, WeChatClient, saveDraftOnce, getDraftByKey, updateDraftByKey, deleteSupersededDraft } from "./draft-client.mjs";
import { GitHubDraftStore } from "./github-store.mjs";
import { selectThumbMediaId, coverConfiguration } from "./cover-selector.mjs";

export function createDraftServer(env = process.env, { loadReportImpl = loadReport } = {}) {
  const authMode = env.WECHAT_AUTH_MODE || "direct";
  const stateBackend = env.WECHAT_STATE_BACKEND || (authMode === "cloudrun" ? "github" : "file");
  for (const key of ["WECHAT_APP_ID", "WECHAT_DRAFT_BRIDGE_SECRET", ...(authMode === "direct" ? ["WECHAT_APP_SECRET"] : []), ...(stateBackend === "file" ? ["WECHAT_STATE_DIR"] : [])]) {
    if (!env[key]) throw new Error(`请配置 ${key}`);
  }
  const expected = Buffer.from(`Bearer ${env.WECHAT_DRAFT_BRIDGE_SECRET}`);
  if (!["file", "github"].includes(stateBackend) || (authMode === "cloudrun" && stateBackend !== "github")) throw new Error("云托管使用 github 持久化去重存储；普通模式支持 file 或 github");
  const client = new WeChatClient({ appId: env.WECHAT_APP_ID, appSecret: env.WECHAT_APP_SECRET, authMode });
  const store = stateBackend === "github" ? new GitHubDraftStore({ token: env.GITHUB_REPORT_TOKEN, appId: env.WECHAT_APP_ID, repo: env.WECHAT_STATE_REPO || undefined, branch: env.WECHAT_STATE_BRANCH || undefined }) : new FileDraftStore(env.WECHAT_STATE_DIR, env.WECHAT_APP_ID);
  return createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const reply = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
    if (req.method === "GET" && req.url === "/health") return reply(200, { ok: true, service: "etf-wechat-draft", mode: "draft_only", authMode, stateBackend, ...coverConfiguration(env), readMorePage: REPORT_URL, reportSchemaVersion: REPORT_SCHEMA_VERSION, reportFetchVersion: "dual-source-retry-v1" });
    const provided = Buffer.from(String(req.headers.authorization || ""));
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return reply(401, { ok: false, error: "Unauthorized" });
    if (req.method !== "POST" || !["/draft", "/check", "/cover", "/draft-article", "/draft-get", "/draft-update", "/draft-delete"].includes(req.url)) return reply(404, { ok: false });
    let stage = "request";
    try {
      if (req.url === "/check") return reply(200, await client.checkDraftAccess());
      if (req.url === "/cover") {
        const type = String(req.headers["content-type"] || "").split(";")[0];
        if (!["image/png", "image/jpeg"].includes(type)) return reply(400, { ok: false, error: "Only PNG/JPEG covers are supported" });
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 2 * 1024 * 1024) return reply(413, { ok: false, error: "Cover must be at most 2MB" }); chunks.push(chunk); }
        return reply(200, { ok: true, ...await client.uploadCover(Buffer.concat(chunks), type === "image/png" ? "cover.png" : "cover.jpg") });
      }
      let body = "";
      const limit = ["/draft-article", "/draft-update"].includes(req.url) ? 128 * 1024 : 2048;
      for await (const chunk of req) {
        body += chunk;
        if (body.length > limit) return reply(413, { ok: false, error: "Request too large" });
      }
      let input;
      try { input = JSON.parse(body); } catch { return reply(400, { ok: false, error: "Invalid JSON" }); }
      if (req.url === "/draft-get") {
        stage = "get_draft";
        return reply(200, await getDraftByKey({ storeKey: String(input.key || ""), client, store }));
      }
      if (req.url === "/draft-delete") {
        stage = "delete_draft";
        const mediaIds = Array.isArray(input.media_ids) ? input.media_ids.map(String).filter(Boolean).slice(0, 20) : [];
        return reply(200, await deleteSupersededDraft({ storeKey: String(input.key || ""), client, store, mediaIds }));
      }
      if (req.url === "/draft-update") {
        stage = "validate_update";
        const changes = {};
        if (input.title !== undefined) changes.title = String(input.title).trim();
        if (input.author !== undefined) changes.author = String(input.author).slice(0, 8);
        if (input.digest !== undefined) changes.digest = String(input.digest).slice(0, 120);
        if (input.content !== undefined) changes.content = String(input.content);
        if (input.content_source_url !== undefined) changes.content_source_url = String(input.content_source_url);
        if (input.thumb_media_id !== undefined) changes.thumb_media_id = String(input.thumb_media_id);
        if (!Object.keys(changes).length) return reply(400, { ok: false, error: "至少提供一个要更新的字段（title/author/digest/content/content_source_url/thumb_media_id）" });
        if (changes.title !== undefined && !changes.title) return reply(400, { ok: false, error: "title 不能为空" });
        if (changes.content !== undefined && !changes.content) return reply(400, { ok: false, error: "content 不能为空" });
        if (changes.thumb_media_id !== undefined && !changes.thumb_media_id) return reply(400, { ok: false, error: "thumb_media_id 不能为空" });
        stage = "update_draft";
        return reply(200, await updateDraftByKey({ storeKey: String(input.key || ""), changes, client, store }));
      }
      if (req.url === "/draft-article") {
        stage = "validate_article";
        const key = String(input.key || "");
        if (!/^weekly-\d{4}-\d{2}-\d{2}$/.test(key)) return reply(400, { ok: false, error: "key 必须是 weekly-YYYY-MM-DD" });
        const title = String(input.title || "").trim();
        const content = String(input.content || "");
        const thumb = String(input.thumb_media_id || "");
        if (!title || !content || !thumb) return reply(400, { ok: false, error: "需要 title、content 和 thumb_media_id" });
        const article = { title, author: String(input.author || env.WECHAT_AUTHOR || "").slice(0, 8), digest: String(input.digest || "").slice(0, 120), content, thumb_media_id: thumb, need_open_comment: 0, only_fans_can_comment: 0 };
        stage = "save_draft";
        return reply(200, await saveDraftOnce({ date: key.slice(7), article, client, store, storeKey: key }));
      }
      const date = shanghaiDate();
      if (input.date !== date) return reply(400, { ok: false, error: "Only today's report can be submitted automatically" });
      stage = "load_report";
      const report = await loadReportImpl(date);
      if (!report) return reply(200, { ok: true, skipped: true, date, reason: "no_report_for_date" });
      stage = "build_article";
      const article = createArticle(report, { author: env.WECHAT_AUTHOR, thumbMediaId: selectThumbMediaId(report, env) });
      stage = "save_draft";
      reply(200, await saveDraftOnce({ date, article, client, store, previousSourceUrl: LEGACY_REPORT_URL }));
    } catch (error) {
      const message = String(error.message);
      if (message.startsWith("草稿不存在")) return reply(404, { ok: false, error: message });
      if (message === "草稿 key 无效") return reply(400, { ok: false, error: message });
      const stateHttp = message.match(/草稿去重存储 HTTP (\d{3})/);
      const wechatCode = message.match(/微信接口错误 (\d+)/);
      const reportHttp = message.match(/ETF 报告读取失败 HTTP (\d{3})/);
      const wechatHttp = message.match(/微信接口 HTTP (\d{3})/);
      const errorCode = stateHttp ? `state_http_${stateHttp[1]}` : wechatCode ? `wechat_${wechatCode[1]}` : wechatHttp ? `wechat_http_${wechatHttp[1]}` : reportHttp ? `report_http_${reportHttp[1]}` : message.includes("ETF 报告读取连接中断") ? "report_connection_error" : message.includes("草稿去重状态请求中断") ? "state_connection_error" : message.includes("微信接口连接中断") ? "wechat_connection_error" : message.includes("微信未返回草稿内容") ? "wechat_empty_draft" : message.includes("读取核验失败") ? "update_readback_failed" : message.includes("更新后草稿缺少") ? "update_missing_fields" : message.includes("未返回 SHA") ? "state_no_sha" : message.includes("已被其他任务更新") ? "state_conflict" : message.includes("草稿任务正在执行") ? "state_busy" : message.includes("结果未知") ? "draft_result_unknown" : "operation_failed";
      console.error(`WeChat draft failed: ${stage} ${errorCode}`);
      reply(502, { ok: false, error: "草稿处理失败，请检查服务端日志和公众号草稿箱", stage, errorCode });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = createDraftServer();
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.listen(Number(process.env.PORT || process.env.WECHAT_PORT || 8789), process.env.WECHAT_BIND || "127.0.0.1", () => console.log("WeChat draft service started"));
}
