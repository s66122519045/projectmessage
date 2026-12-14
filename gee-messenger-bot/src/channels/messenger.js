import crypto from "node:crypto";
import { config } from "../config.js";
import { readImage } from "./media.js";

const MAX_TEXT = 2000; // Messenger Send API limit per text message
const DAY = 24 * 60 * 60 * 1000;

/** Verify the X-Hub-Signature-256 header Meta sends with every webhook POST. */
export function verifySignature(rawBody, header) {
  if (!config.appSecret || !header || !rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", config.appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function graph(path, { method = "GET", body, query = {} } = {}) {
  const url = new URL(config.graphBase + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", config.pageToken);
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const err = new Error(`Graph API ${res.status}: ${e.message || res.statusText}`);
    err.code = e.code;
    err.subcode = e.error_subcode;
    throw err;
  }
  return data;
}

/** Customer's name and picture. Needs the page to have the right access; failure is harmless. */
export async function getProfile(psid) {
  try {
    const p = await graph(`/${encodeURIComponent(psid)}`, { query: { fields: "first_name,last_name,name,profile_pic" } });
    return { name: p.name || [p.first_name, p.last_name].filter(Boolean).join(" ") || null, pic: p.profile_pic || null };
  } catch (e) {
    console.warn(`[profile] ${psid}: ${e.message}`);
    return null;
  }
}

/** Split long replies (e.g. the full price form) into Messenger-sized pieces on line breaks. */
export function splitMessage(text, max = MAX_TEXT) {
  const out = [];
  let buf = "";
  const push = () => {
    if (buf.trim()) out.push(buf.replace(/\n+$/, ""));
    buf = "";
  };
  for (const para of text.split(/\n{2,}/)) {
    const piece = (buf ? "\n\n" : "") + para;
    if ((buf + piece).length <= max) {
      buf += piece;
      continue;
    }
    push();
    if (para.length <= max) {
      buf = para;
      continue;
    }
    for (const line of para.split("\n")) {
      const lp = (buf ? "\n" : "") + line;
      if ((buf + lp).length <= max) buf += lp;
      else {
        push();
        let rest = line;
        while (rest.length > max) {
          out.push(rest.slice(0, max));
          rest = rest.slice(max);
        }
        buf = rest;
      }
    }
  }
  push();
  return out;
}

/**
 * How we are allowed to message this customer right now.
 * Standard window: 24h after their last message. HUMAN_AGENT tag: up to 7 days (needs Meta approval).
 */
export function messagingWindow(lastCustomerAt, at = Date.now()) {
  if (!lastCustomerAt) return { ok: false, reason: "ลูกค้ายังไม่เคยทักมา ส่งข้อความหาไม่ได้" };
  const age = at - lastCustomerAt;
  if (age <= DAY) return { ok: true, messaging_type: "RESPONSE" };
  if (age <= 7 * DAY && config.humanAgentTag) return { ok: true, messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" };
  if (age <= 7 * DAY)
    return { ok: false, reason: "เกิน 24 ชม. หลังข้อความล่าสุดของลูกค้า ต้องเปิด ENABLE_HUMAN_AGENT_TAG (ได้รับอนุมัติ Human Agent จาก Meta) หรือตอบใน Page Inbox" };
  return { ok: false, reason: "เกิน 7 วันหลังข้อความล่าสุดของลูกค้า Messenger ไม่อนุญาตให้ส่ง" };
}

/** Send a text reply (split if needed). Returns [{mid, text}] for each part sent. */
export async function sendText(psid, text, window, onPart = () => {}) {
  const sent = [];
  const parts = splitMessage(text);
  for (const part of parts) {
    const body = {
      recipient: { id: psid },
      messaging_type: window.messaging_type,
      message: { text: part },
    };
    if (window.tag) body.tag = window.tag;
    let r;
    try {
      r = await graph(`/me/messages`, { method: "POST", body });
    } catch (e) {
      if (sent.length) e.message += ` (ส่งไปแล้ว ${sent.length}/${parts.length} ส่วน — ส่วนที่เหลือยังไม่ถึงลูกค้า)`;
      throw e;
    }
    sent.push({ mid: r.message_id, text: part });
    onPart(sent.at(-1));
  }
  return sent;
}

/** Download a Messenger attachment so Claude can read it (e.g. a photo of the electricity bill). */
export async function fetchImage(url) {
  return readImage(await fetch(url));
}

/** Normalise a webhook `messaging` event's attachments into {type,url,sticker}. */
export function parseAttachments(message) {
  return (message.attachments || []).map((a) => ({
    type: a.type,
    url: a.payload?.url || null,
    sticker: !!(message.sticker_id || a.payload?.sticker_id),
    title: a.title || a.payload?.title || null,
  }));
}

/** Uniform channel interface used by the server and the drafter. */
export const messenger = {
  name: "messenger",
  label: "Messenger",
  window: (conv) => messagingWindow(conv.last_customer_at),
  send: (conv, text, onPart) => sendText(conv.ext_id || conv.psid, text, messagingWindow(conv.last_customer_at), onPart),
  getProfile,
  fetchAttachment: (a) => fetchImage(a.url),
};
