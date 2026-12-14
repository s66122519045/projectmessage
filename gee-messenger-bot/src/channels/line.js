// LINE Official Account via the LINE Messaging API.
import crypto from "node:crypto";
import { config } from "../config.js";
import { readImage } from "./media.js";
import { takeReplyToken } from "../db.js";

const MAX_TEXT = 5000; // LINE text message limit
const MAX_PER_REQUEST = 5; // message objects per reply/push call
const REPLY_TOKEN_TTL = 50 * 1000; // reply tokens expire quickly; use only while fresh

/** Verify the x-line-signature header (base64 HMAC-SHA256 of the raw body with the channel secret). */
export function verifyLineSignature(rawBody, header) {
  if (!config.lineSecret || !header || !rawBody) return false;
  const expected = crypto.createHmac("sha256", config.lineSecret).update(rawBody).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function api(base, path, { method = "GET", body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${config.lineToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(`LINE API ${res.status}: ${data.message || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

export async function getProfile(userId) {
  try {
    const p = await (await api(config.lineApiBase, `/v2/bot/profile/${encodeURIComponent(userId)}`)).json();
    return { name: p.displayName || null, pic: p.pictureUrl || null };
  } catch (e) {
    console.warn(`[line profile] ${userId}: ${e.message}`);
    return null;
  }
}

/** LINE message object → stored text + attachments (same shape as Messenger: {type,url,sticker,title,lineMessageId}). */
export function parseLineMessage(m) {
  const external = m.contentProvider?.type === "external" ? m.contentProvider.originalContentUrl : null;
  switch (m.type) {
    case "text":
      return { text: m.text || "", attachments: [] };
    case "image":
    case "video":
    case "audio":
      return { text: "", attachments: [{ type: m.type, url: external, lineMessageId: external ? null : m.id }] };
    case "file":
      return { text: "", attachments: [{ type: "file", title: m.fileName || null, url: null, lineMessageId: m.id }] };
    case "sticker":
      return {
        text: m.keywords?.length ? `(สติกเกอร์: ${m.keywords.slice(0, 3).join(", ")})` : "",
        attachments: [
          {
            type: "image",
            sticker: true,
            url: `https://stickershop.line-scdn.net/stickershop/v1/sticker/${encodeURIComponent(m.stickerId)}/android/sticker.png`,
          },
        ],
      };
    case "location":
      return {
        text: "",
        attachments: [
          {
            type: "location",
            title: [m.title, m.address].filter(Boolean).join(" "),
            url: `https://maps.google.com/?q=${m.latitude},${m.longitude}`,
          },
        ],
      };
    default:
      return { text: "", attachments: [{ type: m.type }] };
  }
}

/** Raw content of an image/file the customer sent (needs the channel token, so the dashboard goes through a proxy). */
export function fetchContent(messageId) {
  return api(config.lineDataApiBase, `/v2/bot/message/${encodeURIComponent(messageId)}/content`);
}

function split(text) {
  const out = [];
  for (let rest = text; rest.length; ) {
    if (rest.length <= MAX_TEXT) {
      out.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", MAX_TEXT);
    if (cut < MAX_TEXT / 2) cut = MAX_TEXT;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  return out;
}

/**
 * Send a reply. Uses the free reply token if the customer wrote within the last ~50 seconds,
 * otherwise a push message (push messages count against the LINE OA plan's monthly quota).
 */
export async function sendText(conv, text, onPart = () => {}) {
  const userId = conv.ext_id;
  const parts = split(text);
  const sent = [];
  let token = takeReplyToken(conv.psid);
  for (let i = 0; i < parts.length; i += MAX_PER_REQUEST) {
    const chunk = parts.slice(i, i + MAX_PER_REQUEST);
    const messages = chunk.map((t) => ({ type: "text", text: t }));
    let res = null;
    if (token && Date.now() - token.at < REPLY_TOKEN_TTL) {
      try {
        res = await api(config.lineApiBase, "/v2/bot/message/reply", { method: "POST", body: { replyToken: token.token, messages } });
      } catch (e) {
        console.warn(`[line] reply token not usable (${e.message}) — using push`);
      }
    }
    token = null;
    try {
      res ||= await api(config.lineApiBase, "/v2/bot/message/push", { method: "POST", body: { to: userId, messages } });
    } catch (e) {
      if (sent.length) e.message += ` (ส่งไปแล้ว ${sent.length}/${parts.length} ส่วน)`;
      if (e.status === 429) e.message += " — โควตาข้อความ LINE OA ของเดือนนี้อาจหมด";
      throw e;
    }
    const ids = ((await res.json().catch(() => ({}))).sentMessages || []).map((m) => m.id);
    chunk.forEach((t, j) => {
      const p = { mid: `line:out:${ids[j] || crypto.randomUUID()}`, text: t };
      sent.push(p);
      onPart(p);
    });
  }
  return sent;
}

export const line = {
  name: "line",
  label: "LINE OA",
  // LINE has no 24-hour rule; push messages can be sent any time (quota permitting).
  window: () => ({ ok: true, messaging_type: "PUSH" }),
  send: sendText,
  getProfile,
  async fetchAttachment(a) {
    return readImage(a.url ? await fetch(a.url) : await fetchContent(a.lineMessageId));
  },
};
