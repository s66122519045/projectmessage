// Web Push notifications to admins' phones/browsers (works for the installed app on iPhone and Android).
import { generateVAPIDKeys, generateRequestDetails } from "web-push";
import { config } from "./config.js";
import * as db from "./db.js";
import { accountNames } from "./auth.js";

// Real browser push services only — the server POSTs to these URLs, so never accept arbitrary hosts.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge (Android), Samsung Internet
  /^(web\.push\.apple\.com|[a-z0-9-]+\.push\.apple\.com)$/, // Safari / iPhone
  /^([a-z0-9-]+\.)?push\.services\.mozilla\.com$/, // Firefox
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge on Windows
];
export function isPushEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (process.env.PUSH_ALLOW_HTTP === "1" && process.env.NODE_ENV !== "production" && u.protocol === "http:" && u.hostname === "127.0.0.1")
      return true; // local tests only
    return u.protocol === "https:" && (u.port === "" || u.port === "443") && !u.username && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

// Only devices of accounts that still exist get notifications.
const activeSubs = () => {
  const names = new Set(accountNames());
  return db.listPushSubscriptions().filter((s) => names.has(s.admin));
};

function vapidKeys() {
  let pub = db.getSetting("vapid_public");
  let priv = db.getSetting("vapid_private");
  if (!pub || !priv) {
    ({ publicKey: pub, privateKey: priv } = generateVAPIDKeys());
    db.setSetting("vapid_public", pub);
    db.setSetting("vapid_private", priv);
  }
  return { publicKey: pub, privateKey: priv };
}

export const publicKey = () => vapidKeys().publicKey;

/** Remember the site's public https origin (seen when an admin subscribes) to identify ourselves to push services. */
export function rememberOrigin(origin) {
  if (/^https:\/\/[^/]+$/.test(origin || "") && !/localhost|127\.0\.0\.1/.test(origin)) db.setSetting("public_origin", origin);
}

function subject() {
  return config.vapidSubject || db.getSetting("public_origin") || "https://www.geesolars.com";
}

/** Send one notification. Returns "ok" | "gone" (subscription expired, deleted) | "error". */
async function sendOne(sub, payload, { urgency = "normal", topic } = {}) {
  const { publicKey, privateKey } = vapidKeys();
  let details;
  try {
    details = generateRequestDetails(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { vapidDetails: { subject: subject(), publicKey, privateKey }, TTL: 6 * 60 * 60, urgency, ...(topic ? { topic } : {}) }
    );
  } catch (e) {
    console.warn(`[push] cannot build request: ${e.message}`);
    return "error";
  }
  try {
    const res = await fetch(details.endpoint, {
      method: details.method,
      headers: Object.fromEntries(Object.entries(details.headers).map(([k, v]) => [k, String(v)])),
      body: details.body,
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 404 || res.status === 410) {
      db.deletePushSubscription(sub.endpoint);
      return "gone";
    }
    if (!res.ok) {
      console.warn(`[push] ${new URL(sub.endpoint).host} → ${res.status} ${await res.text().catch(() => "")}`);
      db.markPushResult(sub.endpoint, false);
      return "error";
    }
    db.markPushResult(sub.endpoint, true);
    return "ok";
  } catch (e) {
    console.warn(`[push] ${new URL(sub.endpoint).host}: ${e.message}`);
    db.markPushResult(sub.endpoint, false);
    return "error";
  }
}

export async function sendToAll(payload, opts) {
  const subs = activeSubs();
  const results = await Promise.all(subs.map((s) => sendOne(s, payload, opts)));
  return { sent: results.filter((r) => r === "ok").length, gone: results.filter((r) => r === "gone").length, total: subs.length };
}

export async function sendToAdmin(admin, payload, opts) {
  const subs = activeSubs().filter((s) => s.admin === admin);
  const results = await Promise.all(subs.map((s) => sendOne(s, payload, opts)));
  return { sent: results.filter((r) => r === "ok").length, total: subs.length };
}

/** Tell every admin a draft is waiting. One notification per chat (tag) so a busy chat does not pile up alerts. */
export function notifyDraft({ conversation, draft, channelLabel, lastCustomerText }) {
  if (!draft.text && !draft.needs_human) return; // bot thinks no reply is needed: no alert
  const name = conversation.name || "ลูกค้า";
  const payload = {
    title: `${draft.needs_human ? "⚠️ ต้องให้คนดู · " : "ร่างรออนุมัติ · "}${channelLabel}`,
    body: `${name}: ${String(lastCustomerText || "ส่งรูป/ไฟล์").slice(0, 120)}`,
    tag: `chat-${conversation.psid}`,
    url: `/admin?c=${encodeURIComponent(conversation.psid)}`,
    badge: db.pendingDraftCount(),
  };
  // "high" asks Apple/Google to deliver right away instead of batching for battery saving.
  return sendToAll(payload, { urgency: "high" }).catch((e) => console.warn("[push]", e.message));
}
