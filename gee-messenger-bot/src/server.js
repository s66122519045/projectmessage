import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { config, checkConfig, enabled, ROOT } from "./config.js";
import * as db from "./db.js";
import { verifySignature, getProfile, parseAttachments } from "./channels/messenger.js";
import { verifyLineSignature, parseLineMessage, fetchContent as fetchLineContent } from "./channels/line.js";
import { channelOf, channels } from "./channels/index.js";
import { costOf } from "./prices.js";
import { generateDraft } from "./drafter.js";
import * as auth from "./auth.js";
import * as push from "./push.js";

const app = express();
app.disable("x-powered-by");
// Cloudflare Tunnel / a reverse proxy on the local network sets X-Forwarded-Proto: https.
// Only that proxy may say what the client address/protocol was (TRUST_PROXY = cloudflared's address).
app.set("trust proxy", config.trustProxy);

// ---------------------------------------------------------------------------
// Draft scheduling: wait for the customer to stop typing, then draft once.
// ---------------------------------------------------------------------------
const timers = new Map(); // psid -> timeout
const running = new Set(); // psids being drafted right now
const inflight = new Map(); // psid -> AbortController of the Claude request being made

/** The draft being written is no longer needed (customer wrote again / an admin answered): stop the request now. */
function cancelDraft(psid, why) {
  const c = inflight.get(psid);
  if (c && !c.signal.aborted) c.abort(why);
}

function scheduleDraft(psid, delay = config.draftDelayMs) {
  clearTimeout(timers.get(psid));
  timers.set(
    psid,
    setTimeout(() => {
      timers.delete(psid);
      if (running.has(psid)) return scheduleDraft(psid, 2000);
      draftFor(psid).catch((e) => console.error(`[draft] ${psid}:`, e));
    }, delay)
  );
}

// A burst that only says thanks / sends a sticker right after our reply needs no answer:
// skip the Claude call (saves money) and leave a "no reply needed" draft the admin can close in one tap.
// The WHOLE message must be a thank-you (plus polite particles / emoji). "โอเค แล้วผ่อนได้ไหมคะ" is a question.
const CLOSING = /^(ขอบคุณ(มาก)?(ๆ|นะ)?|ขอบใจ|thank(s| you)( so much)?|ty)\s*(ค่ะ|คะ|ครับ|นะคะ|นะครับ|จ้า|จ้ะ)?[\s!.~]*[\p{Extended_Pictographic}\s]*$/iu;
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u;
// Our last message asked something ("สะดวกวันเสาร์ไหมคะ") — then even "👍" or a sticker is an answer that needs follow-up.
const ASKED = /\?|ไหม|มั้ย|หรือเปล่า|รึเปล่า|หรือไม่|สะดวก|ยืนยัน|เลือก/;
function closingOnly(history) {
  const lastAdmin = history.map((m) => m.role).lastIndexOf("admin");
  if (lastAdmin < 0 || Date.now() - history[lastAdmin].created_at > 24 * 3600000) return false;
  if (ASKED.test(String(history[lastAdmin].text || "").slice(-300))) return false;
  const after = history.slice(lastAdmin + 1);
  return after.length > 0 && after.every((m) => {
    const t = String(m.text || "").trim();
    const stickerOnly = m.attachments.length > 0 && m.attachments.every((a) => a.sticker) && (!t || t.startsWith("(สติกเกอร์"));
    return stickerOnly || (m.attachments.length === 0 && t.length <= 30 && (CLOSING.test(t) || EMOJI_ONLY.test(t)));
  });
}
export { closingOnly as _closingOnly }; // for tests

async function draftFor(psid, { instruction = null, previousDraft = null, notify = true, force = false } = {}) {
  const basedOn = db.latestCustomerMessageId(psid);
  if (!basedOn) return null;
  running.add(psid);
  const controller = new AbortController();
  inflight.set(psid, controller);
  db.supersedeOpenDrafts(psid, "มีร่างใหม่แทน");
  const id = db.createDraft(psid, basedOn, instruction);
  try {
    const conversation = db.getConversation(psid);
    const history = db.getHistory(psid, config.historyLimit);
    const notes = db.listNotes(psid);
    const d =
      !force && !instruction && closingOnly(history)
        ? { reply: "", stage: "ไม่ต้องตอบ", needs_human: false, summary: conversation.summary || "", model: null, usage: null,
            admin_note: "ลูกค้าส่งข้อความปิดท้าย (ขอบคุณ/สติกเกอร์) — ไม่ได้เรียก AI เพื่อประหยัดค่าใช้จ่าย ถ้าต้องการตอบ กด “AI ปรับร่าง” → ร่างใหม่" }
        : await generateDraft({ conversation, history, instruction, previousDraft, notes }, { signal: controller.signal });
    // Customer typed more while we were drafting: this draft is already out of date.
    if (db.latestCustomerMessageId(psid) !== basedOn) {
      db.transitionDraft(id, ["generating"], "superseded", {
        error: "ลูกค้าพิมพ์มาเพิ่มระหว่างร่าง",
        model: d.model,
        usage: d.usage ? JSON.stringify(d.usage) : null, // still counted in the cost stats
      });
      return id;
    }
    const ok = db.transitionDraft(id, ["generating"], "pending", {
      text: d.reply,
      stage: d.stage,
      summary: d.summary || null,
      needs_human: d.needs_human ? 1 : 0,
      admin_note: d.admin_note,
      model: d.model,
      usage: d.usage ? JSON.stringify(d.usage) : null,
    });
    if (ok) db.setSummary(psid, d.summary);
    console.log(`[draft] #${id} ${psid} ${d.stage}${d.needs_human ? " (ต้องให้คนดู)" : ""}`, d.usage || "");
    // No alert when an admin already answered while Claude was writing, or when an admin asked for a redraft.
    if (!ok || !notify) return id;
    const lastCustomer = [...history].reverse().find((m) => m.role === "customer");
    push.notifyDraft({
      conversation,
      draft: { text: d.reply, needs_human: d.needs_human },
      channelLabel: channelOf(conversation).label,
      lastCustomerText: lastCustomer?.text,
    });
  } catch (e) {
    if (e.aborted) {
      console.log(`[draft] #${id} ${psid} cancelled: ${controller.signal.reason || ""}`);
      db.transitionDraft(id, ["generating"], "superseded", {
        error: String(controller.signal.reason || "ยกเลิกร่าง"),
        model: e.model || null,
        usage: e.usage ? JSON.stringify(e.usage) : null,
      });
      return id;
    }
    console.error(`[draft] #${id} ${psid} failed:`, e.message);
    db.transitionDraft(id, ["generating"], "error", { error: e.message, model: e.model || null, usage: e.usage ? JSON.stringify(e.usage) : null });
  } finally {
    running.delete(psid);
    if (inflight.get(psid) === controller) inflight.delete(psid);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Messenger webhook (/webhook kept for setups made before LINE was added)
// ---------------------------------------------------------------------------
const rawJson = express.json({ limit: "2mb", verify: (req, _res, buf) => (req.rawBody = buf) });

app.get(["/webhook", "/webhook/messenger"], (req, res) => {
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  if (mode === "subscribe" && token && token === config.verifyToken) return res.status(200).send(challenge);
  res.sendStatus(403);
});

app.post(
  ["/webhook", "/webhook/messenger"],
  rawJson,
  (req, res) => {
    if (!verifySignature(req.rawBody, req.get("x-hub-signature-256"))) {
      console.warn("[webhook] bad signature — ignored");
      return res.sendStatus(401);
    }
    res.sendStatus(200); // acknowledge fast; Meta retries slow webhooks
    if (req.body.object !== "page") return;
    for (const entry of req.body.entry || []) {
      for (const ev of entry.messaging || []) {
        handleEvent(ev).catch((e) => console.error("[webhook] event failed:", e));
      }
    }
  }
);

async function handleEvent(ev) {
  const msg = ev.message;
  if (!msg) return; // delivery/read/postback events are ignored

  if (msg.is_echo) {
    // A message the Page sent. Ours were stored when sent; anything else came from Page Inbox / another tool.
    const psid = ev.recipient.id;
    db.ensureConversation(psid, "messenger", psid, ev.timestamp);
    // The echo can arrive before the Send API call returns; give deliver() a moment to store it first.
    await new Promise((r) => setTimeout(r, 1500));
    if (db.messageExists(msg.mid)) return;
    const fromThisApp = config.appId && String(msg.app_id) === String(config.appId);
    db.insertMessage({
      psid,
      mid: msg.mid,
      role: "admin",
      source: fromThisApp ? "bot_approved" : "page_inbox",
      text: msg.text || "",
      attachments: parseAttachments(msg),
      at: ev.timestamp,
    });
    if (!fromThisApp) {
      db.supersedeOpenDrafts(psid, "แอดมินตอบเองใน Page Inbox แล้ว");
      cancelDraft(psid, "แอดมินตอบเองใน Page Inbox แล้ว");
      clearTimeout(timers.get(psid));
      timers.delete(psid);
    }
    return;
  }

  const psid = ev.sender.id;
  db.ensureConversation(psid, "messenger", psid, ev.timestamp);
  const id = db.insertMessage({
    psid,
    mid: msg.mid,
    role: "customer",
    source: "messenger",
    text: msg.text || msg.quick_reply?.payload || "",
    attachments: parseAttachments(msg),
    at: ev.timestamp,
  });
  if (!id) return; // duplicate delivery

  const conv = db.getConversation(psid);
  if (!conv.name) {
    const p = await getProfile(psid);
    if (p) db.setProfile(psid, p.name, p.pic);
  }
  cancelDraft(psid, "ลูกค้าพิมพ์มาเพิ่มระหว่างร่าง");
  scheduleDraft(psid);
}

// ---------------------------------------------------------------------------
// LINE OA webhook (Messaging API)
// ---------------------------------------------------------------------------
app.post("/webhook/line", rawJson, (req, res) => {
  if (!verifyLineSignature(req.rawBody, req.get("x-line-signature"))) {
    console.warn("[line webhook] bad signature — ignored");
    return res.sendStatus(401);
  }
  res.sendStatus(200); // the "Verify" button in LINE Developers sends an empty events list
  for (const ev of req.body.events || []) {
    handleLineEvent(ev).catch((e) => console.error("[line webhook] event failed:", e));
  }
});

async function handleLineEvent(ev) {
  // 1:1 chats only; group/room messages and follow/unfollow/postback events are ignored.
  if (ev.type !== "message" || ev.source?.type !== "user" || !ev.source.userId) return;
  const userId = ev.source.userId;
  const key = `line:${userId}`;
  db.ensureConversation(key, "line", userId, ev.timestamp);
  const { text, attachments } = parseLineMessage(ev.message);
  const id = db.insertMessage({
    psid: key,
    mid: `line:${ev.message.id}`,
    role: "customer",
    source: "line",
    text,
    attachments,
    at: ev.timestamp,
  });
  if (!id) return; // redelivered event
  if (ev.replyToken) db.setReplyToken(key, ev.replyToken, Date.now());

  const conv = db.getConversation(key);
  if (!conv.name) {
    const p = await channels.line.getProfile(userId);
    if (p) db.setProfile(key, p.name, p.pic);
  }
  cancelDraft(key, "ลูกค้าพิมพ์มาเพิ่มระหว่างร่าง");
  scheduleDraft(key);
}

// ---------------------------------------------------------------------------
// Admin dashboard + API (HTTP Basic auth)
// ---------------------------------------------------------------------------
const sendPublic = (file, headers = {}) => (_req, res) => res.set(headers).sendFile(path.join(ROOT, "public", file));

app.get("/", (_req, res) => res.redirect("/admin"));
app.get("/healthz", (_req, res) => res.json({ ok: true }));

// --- installable app (PWA) files: public, contain no data ---------------------
app.get("/manifest.webmanifest", sendPublic("manifest.webmanifest", { "Content-Type": "application/manifest+json" }));
app.get("/sw.js", sendPublic("sw.js", { "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" }));
app.use("/icons", express.static(path.join(ROOT, "public/icons"), { maxAge: "7d", index: false }));

// --- login --------------------------------------------------------------
app.get("/login", (req, res) => {
  if (auth.identifyPage(req, res)) return res.redirect(302, auth.safeNext(req.query.next));
  res.set("Cache-Control", "no-store").sendFile(path.join(ROOT, "public/login.html"));
});

app.post("/auth/login", express.json({ limit: "10kb" }), (req, res) => {
  // Refuse (without counting a failure) anything that is not our own login form,
  // so another website cannot lock staff out by posting bad logins from their browsers.
  if (!req.is("application/json")) return res.status(415).json({ error: "ต้องส่งเป็น JSON" });
  if (auth.crossSite(req)) return res.status(403).json({ error: "คำขอไม่ถูกต้อง" });
  const user = String(req.body?.name || "").trim();
  if (!user) return res.status(400).json({ error: "กรอกชื่อแอดมิน" });
  if (auth.loginBlocked(req.ip, user)) return res.status(429).json({ error: "ลองผิดหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่" });
  const name = auth.checkPassword(user, String(req.body?.password || ""));
  if (!name) {
    auth.noteLoginFailure(req.ip, user);
    return res.status(401).json({ error: "ชื่อหรือรหัสผ่านไม่ถูกต้อง" });
  }
  auth.clearLoginFailures(req.ip);
  auth.startSession(res, req, name);
  res.json({ ok: true, name, next: auth.safeNext(req.body?.next) });
});

app.post("/auth/logout", (req, res) => {
  if (req.get("x-gee-csrf") !== "1" || auth.crossSite(req)) return res.status(403).json({ error: "คำขอไม่ถูกต้อง" });
  auth.endSession(req, res);
  res.json({ ok: true });
});

app.get("/admin", auth.requirePageAuth, (_req, res) =>
  res.set("Cache-Control", "no-store").sendFile(path.join(ROOT, "public/admin.html"))
);

const api = express.Router();
api.use(auth.requireApiAuth, express.json({ limit: "200kb" }));

api.post("/conversations/:psid/notes", (req, res) => {
  const psid = req.params.psid;
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (!db.getConversation(psid)) return res.sendStatus(404);
  if (!text) return res.status(400).json({ error: "พิมพ์โน้ตก่อน" });
  res.json({ id: db.addNote(psid, req.admin, text) });
});
api.post("/conversations/:psid/notes/:id/delete", (req, res) => res.json({ ok: db.deleteNote(Number(req.params.id), req.params.psid) }));

api.post("/conversations/:psid/viewing", (req, res) => {
  const psid = req.params.psid;
  if (!viewing.has(psid)) viewing.set(psid, new Map());
  viewing.get(psid).set(req.admin, Date.now());
  res.json({ viewers: viewersOf(psid) });
});

// --- ready-made messages --------------------------------------------------
api.get("/templates", (_req, res) => res.json(db.listTemplates()));
api.post("/templates", (req, res) => {
  const title = String(req.body?.title || "").trim().slice(0, 80);
  const text = String(req.body?.text || "").trim().slice(0, 5000);
  if (!title || !text) return res.status(400).json({ error: "ใส่ชื่อและข้อความ" });
  res.json({ id: db.addTemplate(title, text, req.admin) });
});
api.post("/templates/:id/delete", (req, res) => res.json({ ok: db.deleteTemplate(Number(req.params.id)) }));

// --- stats + Claude cost estimate ----------------------------------------------

api.get("/stats", (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 1, 1), 90);
  // "Today" and day boundaries in Thai time
  const tz = 7 * 3600 * 1000;
  const startToday = Math.floor((Date.now() + tz) / 86400000) * 86400000 - tz;
  const from = startToday - (days - 1) * 86400000;
  const to = Date.now() + 1;
  const { drafts, manual, incoming, newChats } = db.statsRows(from, to);
  const per = {};
  const bump = (name, k) => ((per[name || "?"] ||= { approved: 0, edited: 0, dismissed: 0, manual: 0 })[k] += 1);
  let tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 }, cost = 0;
  const unpriced = new Set();
  const waits = [];
  let aiCalls = 0, aiSkipped = 0;
  const count = { drafts: drafts.length, sent: 0, as_is: 0, edited: 0, dismissed: 0, superseded: 0, error: 0, needs_human: 0, pending: 0 };
  for (const d of drafts) {
    if (d.status === "sent") {
      count.sent++;
      const same = (d.final_text || "").trim() === (d.text || "").trim();
      count[same ? "as_is" : "edited"]++;
      bump(d.sent_by, same ? "approved" : "edited");
      if (d.customer_at) waits.push(d.updated_at - d.customer_at);
    } else if (d.status === "dismissed") {
      count.dismissed++;
      bump(d.sent_by, "dismissed");
    } else if (count[d.status] !== undefined) count[d.status]++;
    if (d.needs_human) count.needs_human++;
    const u = d.usage ? JSON.parse(d.usage) : null;
    if (!u && d.stage === "ไม่ต้องตอบ" && !d.model) aiSkipped++;
    if (u) {
      aiCalls++;
      for (const k of Object.keys(tokens)) tokens[k] += u[k] || 0;
      const c = costOf(u, d.model, config.cacheTtl);
      if (c == null) unpriced.add(d.model || "?");
      else cost += c;
    }
  }
  for (const m of manual) (per[m.sent_by || "?"] ||= { approved: 0, edited: 0, dismissed: 0, manual: 0 }).manual += m.n;
  waits.sort((a, b) => a - b);
  res.json({
    days,
    from,
    count,
    newChats,
    incoming,
    perAdmin: per,
    response: waits.length ? { median_min: waits[Math.floor(waits.length / 2)] / 60000, avg_min: waits.reduce((a, b) => a + b, 0) / waits.length / 60000 } : null,
    devices: Object.fromEntries(db.adminDevices().map((r) => [r.admin, r.n])),
    tokens,
    ai: {
      calls: aiCalls, // Claude requests made (incl. cancelled / out-of-date ones)
      skipped: aiSkipped, // thank-you / sticker endings answered without calling Claude
      // share of prompt tokens served from the cache (the knowledge base costs 1/20 when it is a cache hit)
      cache_hit: tokens.cache_read + tokens.cache_write + tokens.input ? tokens.cache_read / (tokens.cache_read + tokens.cache_write + tokens.input) : null,
      usd_per_call: aiCalls ? cost / aiCalls : null,
    },
    cost_usd: Math.round(cost * 100) / 100,
    unpriced_models: [...unpriced], // drafts served by models without a price in the table (not in cost_usd)
    model: config.mockAi ? "mock" : config.model,
  });
});

api.get("/me", (req, res) =>
  res.json({
    name: req.admin,
    pending: db.pendingDraftCount(),
    pendingChats: db.pendingDraftChats(),
    counts: db.queueCounts(),
  })
);

// --- phone notifications (Web Push) ------------------------------------------
api.get("/push/key", (_req, res) => res.json({ publicKey: push.publicKey() }));

api.post("/push/subscribe", (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !push.isPushEndpoint(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth)
    return res.status(400).json({ error: "subscription ไม่ถูกต้อง" });
  db.savePushSubscription({
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    admin: req.admin,
    userAgent: String(req.get("user-agent") || "").slice(0, 200),
  });
  push.rememberOrigin(`${req.protocol}://${req.get("host")}`);
  res.json({ ok: true });
});

api.post("/push/unsubscribe", (req, res) => {
  if (req.body?.endpoint) db.deletePushSubscription(String(req.body.endpoint));
  res.json({ ok: true });
});

api.post("/push/test", async (req, res) => {
  const r = await push.sendToAdmin(req.admin, {
    title: "ทดสอบแจ้งเตือน GEE แชท",
    body: `สวัสดีคุณ${req.admin} การแจ้งเตือนใช้งานได้แล้ว`,
    tag: "test",
    url: "/admin",
    badge: db.pendingDraftCount(),
  });
  res.json(r);
});

// --- who is looking at which chat right now (so two admins don't answer the same customer) -----------
const viewing = new Map(); // psid -> Map(admin -> lastSeen)
const VIEW_TTL = 25000;
function viewersOf(psid) {
  const m = viewing.get(psid);
  if (!m) return [];
  const now = Date.now();
  for (const [a, t] of m) if (now - t > VIEW_TTL) m.delete(a);
  if (!m.size) viewing.delete(psid);
  return [...m.keys()];
}

const shapeConv = (r) => ({
  psid: r.psid,
  channel: r.channel || "messenger",
  name: r.name,
  profile_pic: r.profile_pic,
  last_customer_at: r.last_customer_at,
  last_message_at: r.last_message_at,
  last_text: r.last_text,
  last_role: r.last_role,
  last_attachments: JSON.parse(r.last_attachments || "[]"),
  window: channelOf(r).window(r),
  summary: r.summary || null,
  phone: r.phone || null,
  waiting_since: r.waiting_since || null,
  viewers: viewersOf(r.psid),
  draft: r.draft_id
    ? {
        id: r.draft_id,
        status: running.has(r.psid) || timers.has(r.psid) ? "generating" : r.draft_status,
        text: r.draft_text,
        stage: r.stage,
        needs_human: !!r.needs_human,
        admin_note: r.admin_note,
        error: r.draft_error,
        created_at: r.draft_created_at,
      }
    : timers.has(r.psid) || running.has(r.psid)
      ? { status: "generating" }
      : null,
});

api.get("/conversations", (req, res) => {
  const channel = channels[req.query.channel] ? req.query.channel : null;
  const filter = ["open", "human", "follow"].includes(req.query.filter) ? req.query.filter : "all";
  const sort = req.query.sort === "waiting" ? "waiting" : "recent";
  const q = String(req.query.q || "").trim().slice(0, 100) || null;
  const rows = db.listConversations({ filter, channel, q, sort, limit: q ? 100 : 200 });
  res.json(rows.map(shapeConv));
});

// LINE images need the channel token, so the dashboard loads them through this proxy.
const withMediaUrls = (messages) =>
  messages.map((m) => ({
    ...m,
    attachments: m.attachments.map((a) => (a.lineMessageId && !a.url ? { ...a, url: `/api/media/line/${encodeURIComponent(a.lineMessageId)}` } : a)),
  }));

api.get("/conversations/:psid", (req, res) => {
  const conv = db.getConversation(req.params.psid);
  if (!conv) return res.sendStatus(404);
  const [row] = db.listConversations({ psid: conv.psid, limit: 1 });
  res.json({ ...shapeConv(row), messages: withMediaUrls(db.getHistory(conv.psid, 200)), notes: db.listNotes(conv.psid) });
});

api.get("/media/line/:id", async (req, res) => {
  try {
    const r = await fetchLineContent(req.params.id);
    res.set("Content-Type", r.headers.get("content-type") || "application/octet-stream");
    res.set("Cache-Control", "private, max-age=86400");
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(e.status === 404 ? 404 : 502).send(e.message);
  }
});

api.post("/conversations/:psid/regenerate", async (req, res) => {
  const psid = req.params.psid;
  if (!db.getConversation(psid)) return res.sendStatus(404);
  if (running.has(psid)) return res.status(409).json({ error: "กำลังร่างอยู่" });
  clearTimeout(timers.get(psid));
  timers.delete(psid);
  if (!db.latestCustomerMessageId(psid)) return res.status(409).json({ error: "ยังไม่มีข้อความจากลูกค้าให้ร่างคำตอบ" });
  const prev = db.latestDraft(psid);
  const instruction = String(req.body.instruction || "").trim().slice(0, 500) || null;
  // Rewrite what the admin is looking at (their edits), not only the original AI draft.
  const base = String(req.body.base ?? "").trim().slice(0, 6000) || prev?.text || null;
  // Answer right away; the dashboard shows "AI กำลังร่าง" until a draft newer than `after` arrives.
  draftFor(psid, { instruction, previousDraft: instruction ? base : null, notify: false, force: true }).catch((e) => console.error("[regenerate]", e));
  res.status(202).json({ ok: true, after: prev?.id || 0 });
});

async function deliver(psid, text, sentBy, source) {
  const conv = db.getConversation(psid);
  if (!conv) throw Object.assign(new Error("ไม่พบแชทนี้"), { status: 404 });
  const channel = channelOf(conv);
  const window = channel.window(conv);
  if (!window.ok) throw Object.assign(new Error(window.reason), { status: 409 });
  // Store each part with its mid as soon as it is sent, so the Messenger echo webhook recognises it as ours.
  return channel.send(conv, text, (p) => db.insertMessage({ psid, mid: p.mid, role: "admin", source, text: p.text, sentBy }));
}

api.post("/drafts/:id/approve", async (req, res) => {
  const id = Number(req.params.id);
  const draft = db.getDraft(id);
  if (!draft) return res.sendStatus(404);
  const text = String(req.body.text ?? draft.text ?? "").trim();
  const sentBy = req.admin;
  if (!text) return res.status(400).json({ error: "ข้อความว่าง" });
  if (db.latestCustomerMessageId(draft.psid) !== draft.based_on_msg_id)
    return res.status(409).json({ error: "ลูกค้าพิมพ์มาเพิ่มหลังร่างนี้ — รอร่างใหม่" });
  if (!db.transitionDraft(id, ["pending", "error"], "sending", { final_text: text, sent_by: sentBy }))
    return res.status(409).json({ error: `ร่างนี้อยู่ในสถานะ ${db.getDraft(id).status} แล้ว` });
  try {
    await deliver(draft.psid, text, sentBy, "bot_approved");
    db.transitionDraft(id, ["sending"], "sent");
    res.json({ ok: true });
  } catch (e) {
    db.transitionDraft(id, ["sending"], "pending", { error: `ส่งไม่สำเร็จ: ${e.message}` });
    res.status(e.status || 502).json({ error: e.message });
  }
});

api.post("/drafts/:id/dismiss", (req, res) => {
  const id = Number(req.params.id);
  if (!db.transitionDraft(id, ["pending", "error"], "dismissed", { sent_by: req.admin }))
    return res.status(409).json({ error: "เปลี่ยนสถานะไม่ได้" });
  res.json({ ok: true });
});

api.post("/conversations/:psid/send", async (req, res) => {
  const psid = req.params.psid;
  const text = String(req.body.text || "").trim();
  if (!text) return res.status(400).json({ error: "ข้อความว่าง" });
  try {
    await deliver(psid, text, req.admin, "manual");
    db.supersedeOpenDrafts(psid, "แอดมินพิมพ์ตอบเอง");
    cancelDraft(psid, "แอดมินพิมพ์ตอบเอง");
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

app.use("/api", api);

// ---------------------------------------------------------------------------
const missing = checkConfig();
if (missing.length) console.warn(`[config] ยังไม่ได้ตั้งค่า: ${missing.join(", ")} (ดู .env.example)`);

// Remind everyone when a chat has waited too long (default after 30 and 120 minutes).
setInterval(() => {
  // Longest wait first, so a chat that is already 2 hours late gets one reminder, not two at once.
  [...config.remindMinutes.entries()].reverse().forEach(([i, min]) => {
    for (const d of db.overdueDrafts(min, i + 1)) {
      db.markReminded(d.id, i + 1);
      push.sendToAll(
        {
          title: `⏰ ยังไม่มีคนตอบ ${min >= 60 ? min / 60 + " ชม." : min + " นาที"} · ${channels[d.channel]?.label || ""}`,
          body: `${d.name || "ลูกค้า"} รอคำตอบอยู่${d.needs_human ? " (ต้องให้คนดู)" : ""}`,
          tag: `chat-${d.psid}`,
          url: `/admin?c=${encodeURIComponent(d.psid)}`,
          badge: db.pendingDraftCount(),
        },
        { urgency: "high" }
      ).catch(() => {});
    }
  });
}, 60000).unref();

db.resetStuckDrafts();
try {
  const n = db.seedTemplates(JSON.parse(fs.readFileSync(path.join(ROOT, "knowledge/templates.json"), "utf8")));
  if (n) console.log(`[templates] เพิ่มข้อความสำเร็จรูป ${n} รายการจากคลังความรู้`);
} catch (e) {
  console.warn("[templates]", e.message);
}
db.pruneAccounts(auth.accountNames(), auth.currentFingerprints());
for (const psid of db.conversationsNeedingDraft()) scheduleDraft(psid, 1000);

app.listen(config.port, () => {
  const on = [enabled.messenger() && "Messenger (/webhook/messenger)", enabled.line() && "LINE OA (/webhook/line)"].filter(Boolean);
  console.log(`GEE chat bot on :${config.port}  model=${config.mockAi ? "MOCK" : config.model}  channels=${on.join(", ") || "none"}  admin=/admin`);
});
