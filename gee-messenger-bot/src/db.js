import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- psid = conversation key: the Messenger PSID, or "line:<userId>" for LINE OA
CREATE TABLE IF NOT EXISTS conversations (
  psid              TEXT PRIMARY KEY,
  name              TEXT,
  profile_pic       TEXT,
  last_customer_at  INTEGER,
  last_message_at   INTEGER,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  psid        TEXT NOT NULL REFERENCES conversations(psid),
  mid         TEXT UNIQUE,
  role        TEXT NOT NULL CHECK (role IN ('customer','admin')),
  source      TEXT,              -- 'messenger' | 'bot_approved' | 'page_inbox' | 'manual'
  text        TEXT,
  attachments TEXT,              -- JSON array of {type,url,sticker}
  sent_by     TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_psid ON messages(psid, id);

CREATE TABLE IF NOT EXISTS drafts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  psid              TEXT NOT NULL REFERENCES conversations(psid),
  based_on_msg_id   INTEGER NOT NULL,   -- latest customer message the draft answers
  status            TEXT NOT NULL,      -- generating | pending | sending | sent | dismissed | superseded | error
  text              TEXT,
  final_text        TEXT,
  stage             TEXT,
  needs_human       INTEGER DEFAULT 0,
  admin_note        TEXT,
  instruction       TEXT,
  error             TEXT,
  model             TEXT,
  usage             TEXT,
  sent_by           TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_status ON drafts(status, psid);
CREATE INDEX IF NOT EXISTS idx_drafts_psid ON drafts(psid, id);
CREATE INDEX IF NOT EXISTS idx_messages_psid_role ON messages(psid, role, id);

-- Admin login sessions (the cookie holds a random token; only its SHA-256 is stored)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  admin       TEXT NOT NULL,
  fp          TEXT,              -- account fingerprint: changes when the password changes
  user_agent  TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Web Push subscriptions of admins' phones / browsers
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT PRIMARY KEY,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  admin       TEXT,
  user_agent  TEXT,
  created_at  INTEGER NOT NULL,
  last_ok_at  INTEGER,
  fail_count  INTEGER NOT NULL DEFAULT 0
);

-- Internal team notes on a chat (never sent to the customer; the AI reads them when drafting)
CREATE TABLE IF NOT EXISTS notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  psid        TEXT NOT NULL,
  admin       TEXT,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_psid ON notes(psid, id);

CREATE TABLE IF NOT EXISTS templates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  sort        INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// Columns added when LINE OA support arrived (older databases get them here).
const convCols = db.prepare(`PRAGMA table_info(conversations)`).all().map((c) => c.name);
for (const [col, def] of [
  ["channel", "TEXT NOT NULL DEFAULT 'messenger'"],
  ["ext_id", "TEXT"], // id on the channel: PSID / LINE userId
  ["reply_token", "TEXT"], // LINE reply token (free to use, valid only briefly)
  ["reply_token_at", "INTEGER"],
]) {
  if (!convCols.includes(col)) db.exec(`ALTER TABLE conversations ADD COLUMN ${col} ${def}`);
}
db.exec(`UPDATE conversations SET ext_id = psid WHERE ext_id IS NULL AND channel = 'messenger'`);
if (!db.prepare(`PRAGMA table_info(sessions)`).all().some((c) => c.name === "fp")) db.exec(`ALTER TABLE sessions ADD COLUMN fp TEXT`);
if (!db.prepare(`PRAGMA table_info(drafts)`).all().some((c) => c.name === "summary")) db.exec(`ALTER TABLE drafts ADD COLUMN summary TEXT`);
if (!db.prepare(`PRAGMA table_info(conversations)`).all().some((c) => c.name === "summary")) db.exec(`ALTER TABLE conversations ADD COLUMN summary TEXT`);
if (!db.prepare(`PRAGMA table_info(conversations)`).all().some((c) => c.name === "phone")) db.exec(`ALTER TABLE conversations ADD COLUMN phone TEXT`);
if (!db.prepare(`PRAGMA table_info(drafts)`).all().some((c) => c.name === "reminded")) {
  db.exec(`ALTER TABLE drafts ADD COLUMN reminded INTEGER NOT NULL DEFAULT 0`);
  db.exec(`UPDATE drafts SET reminded = 99`);
}

const now = () => Date.now();

export function ensureConversation(key, channel, extId, at = now()) {
  db.prepare(
    `INSERT INTO conversations (psid, channel, ext_id, created_at, last_message_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(psid) DO NOTHING`
  ).run(key, channel, extId, now(), at);
}

export function setReplyToken(key, token, at) {
  db.prepare(`UPDATE conversations SET reply_token = ?, reply_token_at = ? WHERE psid = ?`).run(token, at, key);
}

/** Returns the stored reply token (if any) and clears it: a token can be used only once. */
export function takeReplyToken(key) {
  const r = db.prepare(`SELECT reply_token, reply_token_at FROM conversations WHERE psid = ?`).get(key);
  db.prepare(`UPDATE conversations SET reply_token = NULL, reply_token_at = NULL WHERE psid = ?`).run(key);
  return r?.reply_token ? { token: r.reply_token, at: r.reply_token_at } : null;
}

export function upsertConversation(psid, at) {
  db.prepare(
    `INSERT INTO conversations (psid, created_at, last_message_at) VALUES (?, ?, ?)
     ON CONFLICT(psid) DO NOTHING`
  ).run(psid, now(), at);
}

export function setProfile(psid, name, pic) {
  db.prepare(`UPDATE conversations SET name = ?, profile_pic = ? WHERE psid = ?`).run(name, pic, psid);
}

export function getConversation(psid) {
  return db.prepare(`SELECT * FROM conversations WHERE psid = ?`).get(psid);
}

/** Insert a message; returns the new row id, or null if the mid was already stored. */
export function insertMessage({ psid, mid = null, role, source, text = "", attachments = [], sentBy = null, at = now() }) {
  upsertConversation(psid, at);
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO messages (psid, mid, role, source, text, attachments, sent_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(psid, mid, role, source, text, JSON.stringify(attachments), sentBy, at);
  if (r.changes === 0) return null;
  if (role === "customer") {
    const phone = findPhone(text);
    if (phone) db.prepare(`UPDATE conversations SET phone = ? WHERE psid = ?`).run(phone, psid);
  }
  const col = role === "customer" ? "last_customer_at = MAX(COALESCE(last_customer_at,0), ?)," : "";
  db.prepare(`UPDATE conversations SET ${col} last_message_at = MAX(COALESCE(last_message_at,0), ?) WHERE psid = ?`).run(
    ...(role === "customer" ? [at, at, psid] : [at, psid])
  );
  return Number(r.lastInsertRowid);
}

/**
 * Thai phone numbers in a customer message: 081-234-5678, 0812345678, 08-1234-5678, +66 81 234 5678, 02-123-4567,
 * Thai digits too. Numbers inside longer digit runs (ID cards) or right after "บัญชี/บัตร" (bank/ID) are ignored.
 */
export function findPhone(text) {
  const t = thaiDigits(text || "");
  for (const m of t.matchAll(/(?<![\d])(?:\+66|0)(?:[\s-]?\d){8,9}(?![\d])/g)) {
    const before = t.slice(Math.max(0, m.index - 16), m.index);
    if (/บัญชี|บช\.?|บัตร|account|acc\.?|เลขที่/i.test(before)) continue;
    const digits = m[0].replace(/\D/g, "").replace(/^66/, "0");
    if (/^02\d{7}$/.test(digits)) return digits.replace(/^(02)(\d{3})(\d{4})$/, "$1-$2-$3");
    if (/^0[689]\d{8}$/.test(digits)) return digits.replace(/^(0\d{2})(\d{3})(\d{4})$/, "$1-$2-$3");
  }
  return null;
}

export function messageExists(mid) {
  return !!db.prepare(`SELECT 1 FROM messages WHERE mid = ?`).get(mid);
}

export function getHistory(psid, limit) {
  const rows = db
    .prepare(`SELECT * FROM messages WHERE psid = ? ORDER BY id DESC LIMIT ?`)
    .all(psid, limit)
    .reverse();
  return rows.map((r) => ({ ...r, attachments: JSON.parse(r.attachments || "[]") }));
}

export function latestCustomerMessageId(psid) {
  const r = db.prepare(`SELECT MAX(id) AS id FROM messages WHERE psid = ? AND role = 'customer'`).get(psid);
  return r?.id ?? null;
}

export function latestMessage(psid) {
  return db.prepare(`SELECT * FROM messages WHERE psid = ? ORDER BY id DESC LIMIT 1`).get(psid);
}

export function createDraft(psid, basedOn, instruction = null) {
  const t = now();
  const r = db
    .prepare(
      `INSERT INTO drafts (psid, based_on_msg_id, status, instruction, created_at, updated_at)
       VALUES (?, ?, 'generating', ?, ?, ?)`
    )
    .run(psid, basedOn, instruction, t, t);
  return Number(r.lastInsertRowid);
}

export function updateDraft(id, fields) {
  const keys = Object.keys(fields);
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  db.prepare(`UPDATE drafts SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
}

/** Atomic status change; returns true only if the draft was in one of `from`. */
export function transitionDraft(id, from, to, extra = {}) {
  const keys = Object.keys(extra);
  const sets = keys.map((k) => `, ${k} = ?`).join("");
  const ph = from.map(() => "?").join(",");
  const r = db
    .prepare(`UPDATE drafts SET status = ?${sets}, updated_at = ? WHERE id = ? AND status IN (${ph})`)
    .run(to, ...keys.map((k) => extra[k]), now(), id, ...from);
  return r.changes === 1;
}

export function supersedeOpenDrafts(psid, reason, exceptId = -1) {
  db.prepare(
    `UPDATE drafts SET status = 'superseded', error = ?, updated_at = ?
     WHERE psid = ? AND status IN ('pending','generating','error') AND id != ?`
  ).run(reason, now(), psid, exceptId);
}

export function getDraft(id) {
  return db.prepare(`SELECT * FROM drafts WHERE id = ?`).get(id);
}

export function latestDraft(psid) {
  return db.prepare(`SELECT * FROM drafts WHERE psid = ? ORDER BY id DESC LIMIT 1`).get(psid);
}

/**
 * One row per conversation with its latest draft, last message and how long the customer has been waiting.
 *   filter: "open"  = needs an answer (draft waiting, being written, failed, or new customer message)
 *           "human" = the bot flagged it for a person
 *           "all"
 *   sort:   "waiting" = longest-waiting first (work queue) · "recent" = newest activity first
 */
// One row per conversation with its latest draft, last message and how long the customer has been waiting.
// The customer is "waiting" since their first message after our last answer — an admin message, or a draft
// that was sent or closed ("ไม่ตอบ"/"ปิดเคส") — so a closed chat does not count its old messages.
const BASE = `
  SELECT c.*,
         d.id AS draft_id, d.status AS draft_status, d.text AS draft_text, d.stage, d.needs_human,
         d.admin_note, d.error AS draft_error, d.created_at AS draft_created_at, d.based_on_msg_id,
         m.text AS last_text, m.role AS last_role, m.attachments AS last_attachments,
         (SELECT MAX(id) FROM messages x WHERE x.psid = c.psid AND x.role = 'customer') AS last_customer_id,
         (SELECT MIN(x.created_at) FROM messages x WHERE x.psid = c.psid AND x.role = 'customer'
            AND x.id > MAX(COALESCE((SELECT MAX(id) FROM messages y WHERE y.psid = c.psid AND y.role = 'admin'), 0),
                           COALESCE((SELECT MAX(based_on_msg_id) FROM drafts h WHERE h.psid = c.psid AND h.status IN ('sent', 'dismissed')), 0))) AS waiting_since,
         (SELECT MAX(created_at) FROM messages y WHERE y.psid = c.psid AND y.role = 'admin') AS last_admin_at,
         (SELECT stage FROM drafts g WHERE g.psid = c.psid AND g.status = 'sent' AND g.stage IS NOT NULL AND g.stage != 'ไม่ต้องตอบ'
            ORDER BY g.id DESC LIMIT 1) AS last_sent_stage
  FROM conversations c
  LEFT JOIN drafts d   ON d.id = (SELECT MAX(id) FROM drafts WHERE psid = c.psid)
  LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE psid = c.psid)`;
const OPEN = `(draft_status IN ('pending', 'generating', 'error')
               OR (last_role = 'customer' AND (draft_id IS NULL OR based_on_msg_id < last_customer_id)))`;
const HUMAN = `(draft_status IN ('pending', 'error') AND needs_human = 1)`;
// Quiet after our quote / photo request / survey offer: nothing new from the customer, or only a "thanks" we closed.
const FOLLOW = `(NOT ${OPEN} AND last_admin_at < :followBefore AND last_admin_at > :followAfter
                 AND (last_role = 'admin' OR draft_status = 'dismissed' OR stage = 'ไม่ต้องตอบ')
                 AND last_sent_stage IN ('แชทใหม่-ส่งราคา', 'ขอรูป 3 รูป', 'นัดสำรวจ', 'ต่อยอดระบบเดิม', 'ติดตามลูกค้า', 'ลูกค้ายื่นกู้'))`;
const FOLLOW_AFTER = 24 * 3600000; // quiet for a day after our last message

const thaiDigits = (t) => String(t).replace(/[๐-๙]/g, (d) => String("๐๑๒๓๔๕๖๗๘๙".indexOf(d)));

/**
 *   filter: "open"  = needs an answer · "human" = flagged for a person · "follow" = went quiet after our offer · "all"
 *   sort:   "waiting" (only for open/human) = longest-waiting first · otherwise newest activity first
 */
export function listConversations({ filter = "all", channel = null, q = null, sort = "recent", limit = 200, psid = null } = {}) {
  const query = q ? thaiDigits(q).trim() : null;
  const like = query ? `%${query.replace(/[\\%_]/g, (c) => "\\" + c)}%` : null;
  const digits = query && query.replace(/\D/g, "").length >= 6 ? `%${query.replace(/\D/g, "")}%` : null;
  const where = { open: OPEN, human: HUMAN, follow: FOLLOW }[filter] || "1";
  const byWait = sort === "waiting" && (filter === "open" || filter === "human");
  return db
    .prepare(
      `WITH base AS (${BASE}
         WHERE (:psid IS NULL OR c.psid = :psid)
           AND (:channel IS NULL OR c.channel = :channel)
           AND (:like IS NULL OR c.name LIKE :like ESCAPE '\\' OR c.summary LIKE :like ESCAPE '\\'
                OR (:digits IS NOT NULL AND REPLACE(COALESCE(c.phone, ''), '-', '') LIKE :digits)
                OR EXISTS (SELECT 1 FROM messages z WHERE z.psid = c.psid AND z.text LIKE :like ESCAPE '\\'))
       )
       SELECT * FROM base WHERE ${where}
       ORDER BY ${byWait ? "COALESCE(waiting_since, last_message_at) ASC," : ""} last_message_at DESC
       LIMIT :limit`
    )
    .all({ psid, channel, like, digits, limit, ...(filter === "follow" ? { followBefore: now() - FOLLOW_AFTER, followAfter: now() - 30 * 86400000 } : {}) });
}

/** Queue sizes for the tabs, in one pass. */
export function queueCounts() {
  return db
    .prepare(
      `WITH base AS (${BASE})
       SELECT SUM(CASE WHEN ${OPEN} THEN 1 ELSE 0 END) AS open,
              SUM(CASE WHEN ${HUMAN} THEN 1 ELSE 0 END) AS human,
              SUM(CASE WHEN ${FOLLOW} THEN 1 ELSE 0 END) AS follow
       FROM base`
    )
    .get({ followBefore: now() - FOLLOW_AFTER, followAfter: now() - 30 * 86400000 });
}

export function setSummary(psid, summary) {
  if (summary) db.prepare(`UPDATE conversations SET summary = ? WHERE psid = ?`).run(summary, psid);
}

// --- ready-made messages (templates) ---------------------------------------
export function listTemplates() {
  return db.prepare(`SELECT id, title, text, created_by FROM templates ORDER BY sort, id`).all();
}
export function addTemplate(title, text, by) {
  const r = db.prepare(`INSERT INTO templates (title, text, created_by, created_at, sort) VALUES (?, ?, ?, ?, 100)`).run(title, text, by, now());
  return Number(r.lastInsertRowid);
}
export function deleteTemplate(id) {
  return db.prepare(`DELETE FROM templates WHERE id = ?`).run(id).changes === 1;
}
export function seedTemplates(list) {
  if (getSetting("templates_seeded") || db.prepare(`SELECT COUNT(*) AS n FROM templates`).get().n) {
    setSetting("templates_seeded", "1");
    return 0;
  }
  setSetting("templates_seeded", "1");
  const ins = db.prepare(`INSERT INTO templates (title, text, created_by, created_at, sort) VALUES (?, ?, 'คลังความรู้', ?, ?)`);
  list.forEach((t, i) => ins.run(t.title, t.text, now(), i));
  return list.length;
}

// --- numbers for the stats page -------------------------------------------
export function statsRows(from, to) {
  return {
    drafts: db
      .prepare(
        `SELECT d.id, d.psid, d.status, d.text, d.final_text, d.sent_by, d.needs_human, d.stage, d.model, d.usage, d.created_at, d.updated_at,
                c.channel,
                (SELECT MIN(x.created_at) FROM messages x WHERE x.psid = d.psid AND x.role = 'customer' AND x.id <= d.based_on_msg_id
                   AND x.id > COALESCE((SELECT MAX(id) FROM messages y WHERE y.psid = d.psid AND y.role = 'admin' AND y.id < d.based_on_msg_id), 0)) AS customer_at
         FROM drafts d JOIN conversations c ON c.psid = d.psid
         LEFT JOIN messages m ON m.id = d.based_on_msg_id
         WHERE d.created_at >= ? AND d.created_at < ?`
      )
      .all(from, to),
    manual: db
      .prepare(`SELECT sent_by, COUNT(*) AS n FROM messages WHERE source = 'manual' AND created_at >= ? AND created_at < ? GROUP BY sent_by`)
      .all(from, to),
    incoming: db
      .prepare(
        `SELECT c.channel, COUNT(*) AS messages, COUNT(DISTINCT m.psid) AS chats
         FROM messages m JOIN conversations c ON c.psid = m.psid
         WHERE m.role = 'customer' AND m.created_at >= ? AND m.created_at < ? GROUP BY c.channel`
      )
      .all(from, to),
    newChats: db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ? AND created_at < ?`).get(from, to).n,
  };
}

/** Conversations whose newest message is from the customer and has no draft yet (e.g. after a restart). */
export function conversationsNeedingDraft() {
  return db
    .prepare(
      `SELECT c.psid FROM conversations c
       JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE psid = c.psid)
       WHERE m.role = 'customer'
         AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.psid = c.psid AND d.based_on_msg_id >= m.id
                         AND d.status IN ('pending','sending','sent','dismissed','generating'))`
    )
    .all()
    .map((r) => r.psid);
}

export function resetStuckDrafts() {
  db.prepare(`UPDATE drafts SET status = 'error', error = 'เซิร์ฟเวอร์รีสตาร์ตระหว่างร่าง' WHERE status = 'generating'`).run();
  db.prepare(`UPDATE drafts SET status = 'pending', error = 'เซิร์ฟเวอร์รีสตาร์ตระหว่างส่ง ตรวจในแชทก่อนกดส่งซ้ำ' WHERE status = 'sending'`).run();
}

// --- settings -------------------------------------------------------------
export function getSetting(key) {
  return db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)?.value ?? null;
}
export function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

// --- sessions -------------------------------------------------------------
export function createSession(tokenHash, admin, fp, userAgent, ttlMs) {
  const t = now();
  db.prepare(`INSERT INTO sessions (token_hash, admin, fp, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    tokenHash, admin, fp, userAgent, t, t + ttlMs
  );
}
export function getSession(tokenHash) {
  return db.prepare(`SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?`).get(tokenHash, now()) || null;
}
export function extendSession(tokenHash, expiresAt) {
  db.prepare(`UPDATE sessions SET expires_at = ? WHERE token_hash = ?`).run(expiresAt, tokenHash);
}
export function deleteSession(tokenHash) {
  db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
}
/**
 * Drop expired sessions, sessions whose account was removed or whose password changed (fingerprint),
 * and the phones (push subscriptions) of removed accounts.
 */
export function pruneAccounts(validAdmins, validFingerprints) {
  db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(now());
  const ph = (a) => a.map(() => "?").join(",");
  if (!validAdmins.length) {
    db.exec(`DELETE FROM sessions; DELETE FROM push_subscriptions;`);
    return;
  }
  db.prepare(`DELETE FROM sessions WHERE admin NOT IN (${ph(validAdmins)}) OR fp IS NULL OR fp NOT IN (${ph(validFingerprints)})`).run(
    ...validAdmins,
    ...validFingerprints
  );
  db.prepare(`DELETE FROM push_subscriptions WHERE admin IS NULL OR admin NOT IN (${ph(validAdmins)})`).run(...validAdmins);
}

// --- push subscriptions ---------------------------------------------------
export function savePushSubscription({ endpoint, p256dh, auth, admin, userAgent }) {
  db.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, admin, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, admin = excluded.admin,
       user_agent = excluded.user_agent, fail_count = 0`
  ).run(endpoint, p256dh, auth, admin, userAgent, now());
}
export function deletePushSubscription(endpoint) {
  db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).run(endpoint);
}
export function listPushSubscriptions() {
  return db.prepare(`SELECT * FROM push_subscriptions`).all();
}
export function markPushResult(endpoint, ok) {
  if (ok) db.prepare(`UPDATE push_subscriptions SET last_ok_at = ?, fail_count = 0 WHERE endpoint = ?`).run(now(), endpoint);
  else db.prepare(`UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE endpoint = ?`).run(endpoint);
}
export function pendingDraftChats() {
  return db
    .prepare(
      `SELECT d.psid FROM drafts d WHERE d.status = 'pending' AND (COALESCE(d.text, '') != '' OR d.needs_human = 1)
         AND d.id = (SELECT MAX(id) FROM drafts WHERE psid = d.psid)`
    )
    .all()
    .map((r) => r.psid);
}
export function pendingDraftCount() {
  return db.prepare(
    `SELECT COUNT(*) AS n FROM drafts d WHERE d.status = 'pending' AND (COALESCE(d.text, '') != '' OR d.needs_human = 1)
       AND d.id = (SELECT MAX(id) FROM drafts WHERE psid = d.psid)`
  ).get().n;
}

// --- team notes ---------------------------------------------------------------
export function addNote(psid, admin, text) {
  return Number(db.prepare(`INSERT INTO notes (psid, admin, text, created_at) VALUES (?, ?, ?, ?)`).run(psid, admin, text, now()).lastInsertRowid);
}
export function listNotes(psid) {
  return db.prepare(`SELECT id, admin, text, created_at FROM notes WHERE psid = ? ORDER BY id`).all(psid);
}
export function deleteNote(id, psid) {
  return db.prepare(`DELETE FROM notes WHERE id = ? AND psid = ?`).run(id, psid).changes === 1;
}

// --- reminders for drafts nobody has answered --------------------------------
export function overdueDrafts(minutes, level) {
  return db
    .prepare(
      `SELECT d.id, d.psid, d.needs_human, d.created_at, c.name, c.channel FROM drafts d JOIN conversations c ON c.psid = d.psid
       WHERE d.status IN ('pending', 'error') AND d.reminded < ? AND d.created_at < ? AND d.created_at > ?
         AND (COALESCE(d.text, '') != '' OR d.needs_human = 1 OR d.status = 'error')
         AND d.id = (SELECT MAX(id) FROM drafts WHERE psid = d.psid)`
    )
    .all(level, now() - minutes * 60000, now() - 24 * 3600000);
}
export function markReminded(id, level) {
  db.prepare(`UPDATE drafts SET reminded = ? WHERE id = ? AND reminded < ?`).run(level, id, level);
}
export function adminDevices() {
  return db.prepare(`SELECT admin, COUNT(*) AS n FROM push_subscriptions GROUP BY admin`).all();
}
