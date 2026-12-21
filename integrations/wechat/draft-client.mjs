import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export class WeChatClient {
  constructor({ appId, appSecret, authMode = "direct", fetchImpl = fetch }) {
    if (!["direct", "cloudrun"].includes(authMode)) throw new Error("WECHAT_AUTH_MODE 只支持 direct 或 cloudrun");
    if (!appId || (authMode === "direct" && !appSecret)) throw new Error("需要配置 WECHAT_APP_ID；direct 模式还需要 WECHAT_APP_SECRET");
    this.authMode = authMode;
    this.appId = appId; this.appSecret = appSecret; this.fetchImpl = fetchImpl;
  }

  async request(path, body, { token = true, form = false } = {}) {
    const params = new URLSearchParams();
    if (token && this.authMode === "direct") params.set("access_token", await this.accessToken());
    if (this.authMode === "cloudrun") params.set("from_appid", this.appId);
    if (path.includes("add_material")) params.set("type", "image");
    const suffix = params.size ? `?${params}` : "";
    // Cloud Run injects credentials inside its documented OpenAPI sidecar.
    const origin = this.authMode === "cloudrun" ? "http://api.weixin.qq.com" : "https://api.weixin.qq.com";
    let response;
    try {
      response = await this.fetchImpl(`${origin}${path}${suffix}`, {
        method: "POST", headers: form ? {} : { "Content-Type": "application/json; charset=utf-8" },
        body: form ? body : JSON.stringify(body), signal: AbortSignal.timeout(20000), redirect: "error"
      });
    } catch { throw new Error("微信接口连接中断；写入结果可能未知，请检查草稿箱后再处理"); }
    if (!response.ok) throw new Error(`微信接口 HTTP ${response.status}`);
    let payload;
    try { payload = await response.json(); } catch { throw new Error("微信接口未返回有效 JSON"); }
    if (Number(payload.errcode || 0)) {
      const code = Number(payload.errcode);
      const reason = ({ 40164: "调用服务器 IP 不在公众号白名单", 48001: "当前账号没有此接口权限", 40013: "AppID 无效", 40125: "AppSecret 无效", 40001: "access_token 无效", 40007: "素材 ID 无效，请重新设置封面", 45009: "接口额度已用完" })[code] || "请在微信官方后台检查接口错误码";
      throw new Error(`微信接口错误 ${code}：${reason}`);
    }
    return payload;
  }

  async accessToken() {
    if (this.authMode === "cloudrun") return null;
    if (this.token && this.tokenExpiresAt > Date.now()) return this.token;
    const payload = await this.request("/cgi-bin/stable_token", { grant_type: "client_credential", appid: this.appId, secret: this.appSecret, force_refresh: false }, { token: false });
    if (!payload.access_token) throw new Error("微信没有返回 access_token");
    this.token = payload.access_token;
    this.tokenExpiresAt = Date.now() + Math.max(0, Number(payload.expires_in || 0) - 120) * 1000;
    return this.token;
  }

  async checkDraftAccess() {
    const payload = await this.request("/cgi-bin/draft/batchget", { offset: 0, count: 1, no_content: 1 });
    return { ok: true, draftAccess: true, totalCount: payload.total_count ?? null };
  }

  async getDraft(mediaId) {
    const payload = await this.request("/cgi-bin/draft/get", { media_id: mediaId });
    const item = payload.news_item?.[0];
    if (!item) throw new Error("微信未返回草稿内容");
    return item;
  }

  async updateDraft(mediaId, article) {
    return this.request("/cgi-bin/draft/update", { media_id: mediaId, index: 0, articles: article });
  }

  async deleteDraft(mediaId) {
    return this.request("/cgi-bin/draft/delete", { media_id: mediaId });
  }

  async uploadCover(bytes, filename) {
    if (!/\.(png|jpe?g)$/i.test(filename) || bytes.length > 10 * 1024 * 1024) throw new Error("封面请使用不超过 10MB 的 PNG/JPEG 图片");
    const form = new FormData();
    form.append("media", new Blob([bytes], { type: /\.png$/i.test(filename) ? "image/png" : "image/jpeg" }), filename);
    const payload = await this.request("/cgi-bin/material/add_material", form, { form: true });
    if (!payload.media_id) throw new Error("微信未返回永久封面素材 ID");
    return { thumbMediaId: payload.media_id };
  }
}

export class FileDraftStore {
  constructor(root, appId) {
    if (!root) throw new Error("WECHAT_STATE_DIR 必须指向有持久化存储的私有目录");
    this.root = join(root, createHash("sha256").update(appId).digest("hex").slice(0, 16));
  }
  async read(key) {
    try { return JSON.parse(await readFile(join(this.root, `${key}.json`), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  async write(key, value) {
    await mkdir(this.root, { recursive: true });
    const path = join(this.root, `${key}.json`);
    await writeFile(path + ".tmp", JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(path + ".tmp", path);
  }
  async exclusive(key, operation) {
    await mkdir(this.root, { recursive: true });
    const lock = join(this.root, `${key}.lock`);
    try { await mkdir(lock); }
    catch (error) { if (error.code === "EEXIST") throw new Error("同一天的草稿任务正在执行，或上次中断后需要检查锁文件"); throw error; }
    try { return await operation(); }
    finally { await rm(lock, { recursive: true, force: true }); }
  }
}

export async function saveDraftOnce({ date, article, client, store, previousSourceUrl, storeKey = date }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw new Error("草稿日期无效");
  if (!article.thumb_media_id) throw new Error("请先配置 WECHAT_THUMB_MEDIA_ID（永久封面素材 ID）");
  const fingerprint = createHash("sha256").update(JSON.stringify(article)).digest("hex");
  return store.exclusive(storeKey, async () => {
    let state = await store.read(storeKey);
    if (state && state.fingerprint !== fingerprint) {
      const previousFingerprint = previousSourceUrl ? createHash("sha256").update(JSON.stringify({ ...article, content_source_url: previousSourceUrl })).digest("hex") : null;
      // A link-only rollout must not overwrite or duplicate an already verified draft.
      if (state.status === "verified" && state.mediaId && previousFingerprint === state.fingerprint) {
        return { ok: true, date, status: "draft_verified", mediaId: state.mediaId, published: false, sourceLinkUpdateRequired: true };
      }
      throw new Error("当天已有不同内容的草稿记录，需要先在后台核对，避免重复发文");
    }
    if (state?.status === "creating") throw new Error("上一次创建草稿的结果未知，请先在公众号草稿箱核对，系统不会重复创建");
    if (!state?.mediaId) {
      await client.accessToken();
      state = { date, fingerprint, status: "creating", startedAt: new Date().toISOString() };
      await store.write(storeKey, state);
      const created = await client.request("/cgi-bin/draft/add", { articles: [article] });
      if (!created.media_id) throw new Error("微信未返回草稿 media_id，请核对后台");
      state = { ...state, mediaId: created.media_id, status: "created" };
      await store.write(storeKey, state);
    }
    if (state.status !== "verified") {
      const readback = await client.request("/cgi-bin/draft/get", { media_id: state.mediaId });
      const item = readback.news_item?.[0];
      if (item?.title !== article.title || !item?.content) throw new Error("草稿已保存，但读取核验失败；下次只核验，不重复新建");
      state = { ...state, status: "verified", verifiedAt: new Date().toISOString() };
      await store.write(storeKey, state);
    }
    return { ok: true, date, status: "draft_verified", mediaId: state.mediaId, published: false };
  });
}

const ARTICLE_FIELDS = ["title", "author", "digest", "content", "content_source_url", "thumb_media_id", "need_open_comment", "only_fans_can_comment"];
const EDITABLE_FIELDS = ARTICLE_FIELDS.filter(field => field !== "need_open_comment" && field !== "only_fans_can_comment");

function pickArticleFields(item) {
  const article = {};
  for (const field of ARTICLE_FIELDS) if (item[field] !== undefined) article[field] = item[field];
  article.need_open_comment = article.need_open_comment ?? 0;
  article.only_fans_can_comment = article.only_fans_can_comment ?? 0;
  return article;
}

function assertDraftKey(storeKey) {
  if (!/^(weekly-)?\d{4}-\d{2}-\d{2}$/.test(storeKey || "")) throw new Error("草稿 key 无效");
}

export async function getDraftByKey({ storeKey, client, store }) {
  assertDraftKey(storeKey);
  const state = await store.read(storeKey);
  if (!state?.mediaId) throw new Error(`草稿不存在：${storeKey} 没有已建草稿记录`);
  const item = await client.getDraft(state.mediaId);
  return { ok: true, key: storeKey, mediaId: state.mediaId, status: state.status || null, article: pickArticleFields(item) };
}

export async function updateDraftByKey({ storeKey, changes, client, store }) {
  assertDraftKey(storeKey);
  const updatedFields = EDITABLE_FIELDS.filter(field => changes[field] !== undefined);
  if (!updatedFields.length) throw new Error("没有可更新的字段");
  return store.exclusive(storeKey, async () => {
    const state = await store.read(storeKey);
    if (!state?.mediaId) throw new Error(`草稿不存在：${storeKey} 没有已建草稿记录`);
    if (state.status === "creating") throw new Error("上一次创建草稿的结果未知，请先在公众号草稿箱核对");
    const merged = pickArticleFields(await client.getDraft(state.mediaId));
    for (const field of updatedFields) merged[field] = changes[field];
    if (!String(merged.title || "").trim() || !merged.content || !merged.thumb_media_id) throw new Error("更新后草稿缺少 title、content 或 thumb_media_id");
    let mediaId = state.mediaId, method = "update", duplicateLeft = false;
    try {
      await client.updateDraft(state.mediaId, merged);
    } catch (error) {
      // The cloudrun OpenAPI sidecar answers draft/update with HTTP 502 while
      // draft/add, draft/get and draft/delete work; fall back to replacing the
      // draft (add the merged article first, then delete the old one).
      if (String(error.message) !== "微信接口 HTTP 502") throw error;
      const created = await client.request("/cgi-bin/draft/add", { articles: [merged] });
      if (!created.media_id) throw new Error("微信未返回草稿 media_id，请核对后台");
      mediaId = created.media_id; method = "replace";
      duplicateLeft = !(await deleteDraftWithRetry(client, state.mediaId));
    }
    const readback = await client.getDraft(mediaId);
    if (readback.title !== merged.title || !readback.content) throw new Error("草稿已更新，但读取核验失败；请在后台核对");
    const fingerprint = createHash("sha256").update(JSON.stringify(merged)).digest("hex");
    const superseded = method === "replace" ? [...new Set([...(state.supersededMediaIds || []), ...(state.replacedFrom ? [state.replacedFrom] : []), ...(duplicateLeft ? [state.mediaId] : [])])].filter(id => id && id !== mediaId) : (state.supersededMediaIds || []);
    await store.write(storeKey, { ...state, mediaId, fingerprint, status: "verified", verifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), supersededMediaIds: superseded, ...(method === "replace" && duplicateLeft ? { replacedFrom: state.mediaId } : {}) });
    return { ok: true, key: storeKey, mediaId, status: "draft_updated", method, duplicateLeft, updatedFields, title: merged.title, published: false };
  });
}

async function deleteDraftWithRetry(client, mediaId, { attempts = 3, waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { await client.deleteDraft(mediaId); return true; }
    catch (error) {
      if (String(error.message).includes("微信接口错误 40007")) return true;
      if (String(error.message) !== "微信接口 HTTP 502" || attempt === attempts) return false;
      await waitImpl(attempt * 2000);
    }
  }
  return false;
}

export async function deleteSupersededDraft({ storeKey, client, store, mediaIds = [] }) {
  assertDraftKey(storeKey);
  return store.exclusive(storeKey, async () => {
    const state = await store.read(storeKey);
    if (!state?.mediaId) throw new Error(`草稿不存在：${storeKey} 没有已建草稿记录`);
    const targets = [...new Set([...(state.supersededMediaIds || []), ...(state.replacedFrom ? [state.replacedFrom] : []), ...mediaIds])].filter(id => id && id !== state.mediaId);
    if (!targets.length) return { ok: true, key: storeKey, deleted: false, reason: "no_superseded_draft" };
    const remaining = [];
    for (const id of targets) if (!(await deleteDraftWithRetry(client, id))) remaining.push(id);
    const { replacedFrom, ...rest } = state;
    await store.write(storeKey, { ...rest, supersededMediaIds: remaining });
    return { ok: true, key: storeKey, deleted: remaining.length < targets.length, deletedCount: targets.length - remaining.length, duplicateLeft: remaining.length > 0, remaining };
  });
}
