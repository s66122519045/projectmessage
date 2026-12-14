// End-to-end test with a fake Graph API and MOCK_AI (no Facebook or Claude account needed).
// Run: npm run test:e2e
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const ece = createRequire(import.meta.url)("http_ece");

const SECRET = "test-secret";
const GRAPH_PORT = 4890, BOT_PORT = 4891;
const sent = [];
const lineCalls = [];
const pushes = [];
let midSeq = 0;
const LINE_SECRET = "line-secret";

const graph = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const body = raw.toString("utf8"); // decode once: chunks can split Thai characters
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/push/")) {
      pushes.push({ path: url.pathname, headers: req.headers, raw });
      res.statusCode = url.pathname === "/push/gone" ? 410 : 201;
      return res.end();
    }
    if (url.pathname.startsWith("/v2/bot/")) {
      // fake LINE Messaging API
      assert.equal(req.headers.authorization, "Bearer line-token");
      if (req.method === "POST") {
        const b = JSON.parse(body);
        lineCalls.push({ path: url.pathname, body: b });
        if (url.pathname.endsWith("/reply") && b.replyToken === "expired") {
          res.statusCode = 400;
          return res.end(JSON.stringify({ message: "Invalid reply token" }));
        }
        return res.end(JSON.stringify({ sentMessages: b.messages.map((_, i) => ({ id: `L${Date.now()}${i}` })) }));
      }
      if (url.pathname.endsWith("/content")) {
        res.setHeader("content-type", "image/jpeg");
        return res.end(Buffer.from("ffd8ffe000", "hex"));
      }
      return res.end(JSON.stringify({ displayName: "น้องไลน์", pictureUrl: "" }));
    }
    assert.equal(url.searchParams.get("access_token"), "page-token");
    if (req.method === "POST" && url.pathname === "/me/messages") {
      const b = JSON.parse(body);
      sent.push(b);
      res.end(JSON.stringify({ recipient_id: b.recipient.id, message_id: "m_out_" + ++midSeq }));
    } else if (url.pathname.startsWith("/img")) {
      res.setHeader("content-type", "image/png");
      res.end(Buffer.from("89504e470d0a1a0a", "hex"));
    } else {
      res.end(JSON.stringify({ first_name: "สมชาย", last_name: "ใจดี", profile_pic: "" }));
    }
  });
}).listen(GRAPH_PORT);

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "gee-bot-"));
const bot = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.js"], {
  env: {
    ...process.env, PORT: BOT_PORT, DB_PATH: path.join(dbDir, "t.db"), MOCK_AI: "1", DRAFT_DELAY_MS: "500",
    FB_VERIFY_TOKEN: "vt", FB_APP_SECRET: SECRET, FB_APP_ID: "999", FB_PAGE_ACCESS_TOKEN: "page-token",
    GRAPH_API_BASE: `http://127.0.0.1:${GRAPH_PORT}`, ADMIN_PASSWORD: "pw",
    ADMIN_ACCOUNTS: "นพ:pass-nop;อ๋อง:pass-ong;admin:pw", PUSH_ALLOW_HTTP: "1", ALLOW_BASIC_AUTH: "1", NODE_ENV: "test",
    LINE_CHANNEL_SECRET: LINE_SECRET, LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    LINE_API_BASE: `http://127.0.0.1:${GRAPH_PORT}`, LINE_DATA_API_BASE: `http://127.0.0.1:${GRAPH_PORT}`,
  },
  stdio: ["ignore", "inherit", "inherit"],
});

const base = `http://127.0.0.1:${BOT_PORT}`;
const AUTH = { Authorization: "Basic " + Buffer.from("admin:pw").toString("base64") };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function webhook(messaging, { sign = true } = {}) {
  const body = JSON.stringify({ object: "page", entry: [{ id: "PAGE", time: Date.now(), messaging }] });
  const sig = "sha256=" + crypto.createHmac("sha256", SECRET).update(body).digest("hex");
  return fetch(base + "/webhook", { method: "POST", headers: { "content-type": "application/json", ...(sign ? { "x-hub-signature-256": sig } : {}) }, body });
}
async function lineHook(events, { sign = true } = {}) {
  const body = JSON.stringify({ destination: "Ubot", events });
  const sig = crypto.createHmac("sha256", LINE_SECRET).update(body).digest("base64");
  return fetch(base + "/webhook/line", { method: "POST", headers: { "content-type": "application/json", ...(sign ? { "x-line-signature": sig } : {}) }, body });
}
const lineMsg = (userId, message, replyToken = "rt-" + crypto.randomUUID()) => ({
  type: "message", mode: "active", timestamp: Date.now(), source: { type: "user", userId }, replyToken,
  webhookEventId: crypto.randomUUID(), message: { id: String(Math.floor(Math.random() * 1e15)), ...message },
});
const customer = (psid, text, extra = {}) => ({ sender: { id: psid }, recipient: { id: "PAGE" }, timestamp: Date.now(), message: { mid: "m_in_" + crypto.randomUUID(), text, ...extra } });
const api = async (p, body) => {
  const r = await fetch(base + "/api" + p, body ? { method: "POST", headers: { ...AUTH, "content-type": "application/json", "x-gee-csrf": "1" }, body: JSON.stringify(body) } : { headers: AUTH });
  return { status: r.status, data: await r.json().catch(() => null) };
};
async function waitDraft(psid, status = "pending") {
  for (let i = 0; i < 40; i++) {
    const { data } = await api("/conversations/" + psid);
    if (data?.draft?.status === status) return data;
    await sleep(150);
  }
  throw new Error(`draft for ${psid} never reached ${status}`);
}

let failed = false;
const test = async (name, fn) => {
  try { await fn(); console.log("  ✓", name); }
  catch (e) { failed = true; console.log("  ✗", name, "\n   ", e.message); }
};

try {
  for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await sleep(100); } }
  console.log("\nE2E");

  await test("webhook verification handshake", async () => {
    assert.equal(await (await fetch(base + "/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=abc")).text(), "abc");
    assert.equal((await fetch(base + "/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc")).status, 403);
  });

  await test("unsigned webhook is rejected", async () => {
    assert.equal((await webhook([customer("U0", "hi")], { sign: false })).status, 401);
  });

  await test("admin API needs password", async () => {
    assert.equal((await fetch(base + "/api/conversations")).status, 401);
  });

  await test("burst of messages → one draft, after the customer stops typing", async () => {
    await webhook([customer("U1", "สนใจติดโซลาร์ค่ะ")]);
    await sleep(200);
    await webhook([customer("U1", "ราคาเท่าไหร่คะ")]);
    const c = await waitDraft("U1");
    assert.equal(c.name, "สมชาย ใจดี");
    assert.match(c.draft.text, /ราคาเท่าไหร่คะ/);
    assert.equal(c.messages.length, 2);
  });

  await test("approve sends via Send API with RESPONSE type", async () => {
    const c = await waitDraft("U1");
    const r = await api(`/drafts/${c.draft.id}/approve`, { text: c.draft.text + " (แก้แล้ว)", admin: "นพ" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const last = sent.at(-1);
    assert.equal(last.recipient.id, "U1");
    assert.equal(last.messaging_type, "RESPONSE");
    assert.match(last.message.text, /\(แก้แล้ว\)$/);
    const after = await api("/conversations/U1");
    assert.equal(after.data.draft.status, "sent");
    assert.equal(after.data.messages.at(-1).sent_by, "admin"); // recorded from the logged-in account, not from the request body
  });

  await test("double approve is refused", async () => {
    const c = await api("/conversations/U1");
    const r = await api(`/drafts/${c.data.draft.id}/approve`, {});
    assert.equal(r.status, 409);
  });

  await test("echo of our own message is not duplicated", async () => {
    const before = (await api("/conversations/U1")).data.messages.length;
    await webhook([{ sender: { id: "PAGE" }, recipient: { id: "U1" }, timestamp: Date.now(), message: { mid: "m_out_" + midSeq, is_echo: true, app_id: 999, text: "x" } }]);
    await sleep(1800);
    assert.equal((await api("/conversations/U1")).data.messages.length, before);
  });

  await test("reply typed in Page Inbox supersedes the pending draft", async () => {
    await webhook([customer("U2", "ติดตั้งกี่วันคะ")]);
    await waitDraft("U2");
    await webhook([{ sender: { id: "PAGE" }, recipient: { id: "U2" }, timestamp: Date.now(), message: { mid: "m_inbox_1", is_echo: true, text: "1-2 วันค่ะ" } }]);
    const c = await waitDraft("U2", "superseded");
    assert.equal(c.messages.at(-1).source, "page_inbox");
  });

  await test("customer writing again makes the old draft stale and a new one is drafted", async () => {
    await webhook([customer("U3", "ค่าไฟ 5000")]);
    const first = (await waitDraft("U3")).draft.id;
    await webhook([customer("U3", "กลางวันใช้ 30%")]);
    await sleep(100);
    const stale = await api(`/drafts/${first}/approve`, {});
    assert.equal(stale.status, 409);
    const c = await waitDraft("U3");
    assert.notEqual(c.draft.id, first);
    assert.match(c.draft.text, /30%/);
  });

  await test("regenerate with an instruction", async () => {
    const r = await api("/conversations/U3/regenerate", { instruction: "สั้นลง" });
    assert.equal(r.status, 202); // answers at once; the new draft follows
    const c = await waitDraft("U3");
    assert.match(c.draft.text, /สั้นลง/);
  });

  await test("long reply is split into ≤2000-char messages", async () => {
    const c = await waitDraft("U3");
    const long = Array.from({ length: 60 }, (_, i) => `🟢 บรรทัดที่ ${i + 1} ` + "ก".repeat(40)).join("\n");
    const n = sent.length;
    const r = await api(`/drafts/${c.draft.id}/approve`, { text: long });
    assert.equal(r.status, 200);
    const parts = sent.slice(n);
    assert.ok(parts.length >= 2, "expected several parts");
    assert.ok(parts.every((p) => p.message.text.length <= 2000));
    assert.equal(parts.map((p) => p.message.text).join("\n"), long);
  });

  await test("photo from customer is stored; sticker is recognised", async () => {
    await webhook([customer("U4", "", { attachments: [{ type: "image", payload: { url: `http://127.0.0.1:${GRAPH_PORT}/img/bill.png` } }] })]);
    await webhook([customer("U4", "", { sticker_id: 369239263222822, attachments: [{ type: "image", payload: { url: `http://127.0.0.1:${GRAPH_PORT}/img/s.png`, sticker_id: 369239263222822 } }] })]);
    const c = await waitDraft("U4");
    assert.equal(c.messages[0].attachments[0].type, "image");
    assert.equal(c.messages[1].attachments[0].sticker, true);
  });

  await test("chat older than 24h cannot be answered without HUMAN_AGENT", async () => {
    await webhook([{ ...customer("U5", "สวัสดี"), timestamp: Date.now() - 30 * 3600 * 1000 }]);
    const c = await waitDraft("U5");
    assert.equal(c.window.ok, false);
    const r = await api(`/drafts/${c.draft.id}/approve`, {});
    assert.equal(r.status, 409);
    assert.equal((await api("/conversations/U5")).data.draft.status, "pending");
  });

  await test("dismiss and open-filter", async () => {
    const c = await waitDraft("U5");
    assert.equal((await api(`/drafts/${c.draft.id}/dismiss`, { admin: "อ๋อง" })).status, 200);
    const open = (await api("/conversations?filter=open")).data.map((x) => x.psid);
    assert.ok(!open.includes("U5"));
    assert.ok(open.includes("U4"));
  });

  await test("LINE: verify request and bad signature", async () => {
    assert.equal((await lineHook([])).status, 200);
    assert.equal((await lineHook([lineMsg("Lx", { type: "text", text: "hi" })], { sign: false })).status, 401);
  });

  await test("LINE: text → draft in the same queue, profile name, channel=line", async () => {
    await lineHook([lineMsg("Uaaa", { type: "text", text: "สนใจโซลาร์ค่ะ" })]);
    const c = await waitDraft(encodeURIComponent("line:Uaaa"));
    assert.equal(c.channel, "line");
    assert.equal(c.name, "น้องไลน์");
    assert.equal(c.window.ok, true);
    const all = (await api("/conversations?filter=open")).data;
    assert.ok(all.some((x) => x.psid === "line:Uaaa") && all.some((x) => x.channel === "messenger"));
    const onlyLine = (await api("/conversations?channel=line")).data;
    assert.ok(onlyLine.length && onlyLine.every((x) => x.channel === "line"));
  });

  await test("LINE: approve within reply window uses the free reply API", async () => {
    const c = await waitDraft(encodeURIComponent("line:Uaaa"));
    const n = lineCalls.length;
    const r = await api(`/drafts/${c.draft.id}/approve`, { admin: "นพ" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const calls = lineCalls.slice(n);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/v2/bot/message/reply");
    assert.equal(calls[0].body.messages[0].text, c.draft.text);
  });

  await test("LINE: expired reply token falls back to push", async () => {
    await lineHook([lineMsg("Ubbb", { type: "text", text: "ราคาเท่าไหร่" }, "expired")]);
    const c = await waitDraft(encodeURIComponent("line:Ubbb"));
    const n = lineCalls.length;
    assert.equal((await api(`/drafts/${c.draft.id}/approve`, {})).status, 200);
    const calls = lineCalls.slice(n).map((x) => x.path);
    assert.deepEqual(calls, ["/v2/bot/message/reply", "/v2/bot/message/push"]);
    assert.equal(lineCalls.at(-1).body.to, "Ubbb");
  });

  await test("LINE: second send in the same chat uses push (token is single-use)", async () => {
    const n = lineCalls.length;
    assert.equal((await api(`/conversations/${encodeURIComponent("line:Uaaa")}/send`, { text: "ติดตามนะคะ" })).status, 200);
    assert.deepEqual(lineCalls.slice(n).map((x) => x.path), ["/v2/bot/message/push"]);
  });

  await test("LINE: photo is proxied for the dashboard, sticker gets a public image", async () => {
    await lineHook([lineMsg("Uccc", { type: "image", contentProvider: { type: "line" } })]);
    await lineHook([lineMsg("Uccc", { type: "sticker", packageId: "446", stickerId: "1988", keywords: ["ok"] })]);
    const c = await waitDraft(encodeURIComponent("line:Uccc"));
    const img = c.messages[0].attachments[0];
    assert.match(img.url, /^\/api\/media\/line\//);
    const r = await fetch(base + img.url, { headers: AUTH });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    assert.equal((await fetch(base + img.url)).status, 401);
    assert.equal(c.messages[1].attachments[0].sticker, true);
    assert.match(c.messages[1].attachments[0].url, /stickershop/);
  });

  await test("LINE: redelivered event is not stored twice; group messages ignored", async () => {
    const ev = lineMsg("Uddd", { type: "text", text: "ซ้ำ" });
    await lineHook([ev]);
    await lineHook([ev]);
    await lineHook([{ ...lineMsg("Ueee", { type: "text", text: "กลุ่ม" }), source: { type: "group", groupId: "G1", userId: "Ueee" } }]);
    const c = await waitDraft(encodeURIComponent("line:Uddd"));
    assert.equal(c.messages.length, 1);
    assert.equal((await api("/conversations/" + encodeURIComponent("line:Ueee"))).status, 404);
  });

  await test("LINE: long reply is split into ≤5000-char messages, max 5 per call", async () => {
    const long = Array.from({ length: 400 }, (_, i) => `บรรทัด ${i} ` + "ข".repeat(60)).join("\n");
    const n = lineCalls.length;
    assert.equal((await api(`/conversations/${encodeURIComponent("line:Uddd")}/send`, { text: long })).status, 200);
    const calls = lineCalls.slice(n);
    const msgs = calls.flatMap((x) => x.body.messages);
    assert.ok(calls.every((x) => x.body.messages.length <= 5));
    assert.ok(msgs.every((m) => m.text.length <= 5000));
    assert.equal(msgs.map((m) => m.text).join("\n"), long);
  });

  // ------------------------------------------------------------------ app / login
  const login = async (name, password) => {
    const r = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password }) });
    return { status: r.status, cookie: (r.headers.get("set-cookie") || "").split(";")[0], data: await r.json() };
  };
  const as = (cookie, csrf = true) => async (p, body) => {
    const r = await fetch(base + "/api" + p, body
      ? { method: "POST", headers: { cookie, "content-type": "application/json", ...(csrf ? { "x-gee-csrf": "1" } : {}) }, body: JSON.stringify(body) }
      : { headers: { cookie } });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  let nop;

  await test("app: /admin sends logged-out users to the login page; app files are public", async () => {
    const r = await fetch(base + "/admin?c=x", { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/login?next=%2Fadmin%3Fc%3Dx");
    assert.equal((await fetch(base + "/login")).status, 200);
    const m = await fetch(base + "/manifest.webmanifest");
    assert.match(m.headers.get("content-type"), /manifest\+json/);
    const man = await m.json();
    assert.equal(man.display, "standalone");
    for (const ic of man.icons) assert.equal((await fetch(base + ic.src)).status, 200, ic.src);
    assert.equal((await fetch(base + "/icons/apple-touch-icon.png")).status, 200);
    const sw = await fetch(base + "/sw.js");
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get("cache-control"), "no-cache");
  });

  await test("login: wrong password refused, right one sets an HttpOnly cookie; /admin opens", async () => {
    assert.equal((await login("นพ", "nope")).status, 401);
    const ok = await login("นพ", "pass-nop");
    assert.equal(ok.status, 200);
    assert.equal(ok.data.name, "นพ");
    nop = ok.cookie;
    assert.match(nop, /^gee_session=/);
    const r = await fetch(base + "/admin", { headers: { cookie: nop } });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /manifest\.webmanifest/);
    assert.equal((await as(nop)("/me")).data.name, "นพ");
  });

  await test("login: data-changing calls need the X-GEE-CSRF header", async () => {
    await webhook([customer("U9", "สนใจค่ะ")]);
    const c = await waitDraft("U9");
    assert.equal((await as(nop, false)(`/drafts/${c.draft.id}/dismiss`, {})).status, 403);
    const r = await as(nop)(`/drafts/${c.draft.id}/approve`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await api("/conversations/U9")).data.messages.at(-1).sent_by, "นพ");
  });

  await test("push: subscribe, notification on new draft is encrypted and decryptable, 410 removes", async () => {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const authSecret = crypto.randomBytes(16);
    const sub = (path) => ({ endpoint: `http://127.0.0.1:${GRAPH_PORT}${path}`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: authSecret.toString("base64url") } });
    assert.equal((await as(nop)("/push/subscribe", { subscription: sub("/push/ok") })).status, 200);
    assert.equal((await as(nop)("/push/subscribe", { subscription: sub("/push/gone") })).status, 200);
    assert.equal((await as(nop)("/push/subscribe", { subscription: { endpoint: "http://evil.example/x", keys: { p256dh: "a", auth: "b" } } })).status, 400);
    const key = (await as(nop)("/push/key")).data.publicKey;
    assert.ok(key.length > 60);

    const n = pushes.length;
    await webhook([customer("U10", "ติดตั้งกี่วันคะ")]);
    await waitDraft("U10");
    for (let i = 0; i < 30 && pushes.length - n < 2; i++) await sleep(100);
    const got = pushes.slice(n);
    const ok = got.find((p) => p.path === "/push/ok");
    assert.ok(ok, "push sent to subscribed device");
    assert.match(ok.headers.authorization, /^vapid t=.+, k=/);
    assert.equal(ok.headers["content-encoding"], "aes128gcm");
    const payload = JSON.parse(ece.decrypt(ok.raw, { version: "aes128gcm", privateKey: ecdh, authSecret: authSecret.toString("base64url") }).toString());
    assert.match(payload.title, /ร่างรออนุมัติ · Messenger/);
    assert.match(payload.body, /ติดตั้งกี่วันคะ/);
    assert.equal(payload.url, "/admin?c=U10");
    assert.ok(payload.badge >= 1);
    // the 410 endpoint was dropped: only one device left
    const t = await as(nop)("/push/test", {});
    assert.deepEqual(t.data, { sent: 1, total: 1 });
  });

  await test("push: other admins' devices are not used for /push/test; unsubscribe works", async () => {
    const ong = (await login("อ๋อง", "pass-ong")).cookie;
    assert.deepEqual((await as(ong)("/push/test", {})).data, { sent: 0, total: 0 });
    assert.equal((await as(nop)("/push/unsubscribe", { endpoint: `http://127.0.0.1:${GRAPH_PORT}/push/ok` })).status, 200);
    assert.deepEqual((await as(nop)("/push/test", {})).data, { sent: 0, total: 0 });
  });

  await test("push: regenerate by an admin does not alert every phone", async () => {
    const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
    const sub = { endpoint: `http://127.0.0.1:${GRAPH_PORT}/push/regen`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } };
    assert.equal((await as(nop)("/push/subscribe", { subscription: sub })).status, 200);
    const n = pushes.length;
    assert.equal((await as(nop)("/conversations/U10/regenerate", { instruction: "สั้นลง" })).status, 202);
    await sleep(500);
    assert.equal(pushes.slice(n).length, 0);
    await as(nop)("/push/unsubscribe", { endpoint: sub.endpoint });
  });

  await test("push: only real push services are accepted as endpoints", async () => {
    const keys = { p256dh: "BAAA", auth: "AAAA" };
    for (const endpoint of ["https://192.168.1.1:8443/x", "https://evil.example/push", "https://fcm.googleapis.com:8443/x", "http://fcm.googleapis.com/x"])
      assert.equal((await as(nop)("/push/subscribe", { subscription: { endpoint, keys } })).status, 400, endpoint);
    for (const endpoint of ["https://fcm.googleapis.com/fcm/send/abc", "https://web.push.apple.com/QAbc"]) {
      assert.equal((await as(nop)("/push/subscribe", { subscription: { endpoint, keys } })).status, 200, endpoint);
      await as(nop)("/push/unsubscribe", { endpoint });
    }
  });

  await test("login: ?next= cannot send people to another site", async () => {
    for (const next of ["/\\evil.example/x", "/%09/evil.example", "//evil.example", "https://evil.example", "/admin/../login"]) {
      const r = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "นพ", password: "pass-nop", next }) });
      const d = await r.json();
      assert.ok(d.next === "/admin" || /^\/admin(\?|$)/.test(d.next), `${next} -> ${d.next}`);
    }
    const ok = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "นพ", password: "pass-nop", next: "/admin?c=U10" }) });
    assert.equal((await ok.json()).next, "/admin?c=U10");
  });

  await test("login: cross-site or non-JSON posts are refused without counting as failures", async () => {
    const r1 = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
    assert.equal(r1.status, 415);
    const r2 = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: JSON.stringify({ name: "นพ", password: "x" }) });
    assert.equal(r2.status, 403);
    const r3 = await fetch(base + "/auth/logout", { method: "POST", headers: { cookie: nop } });
    assert.equal(r3.status, 403);
    assert.equal((await as(nop)("/me")).status, 200);
  });

  await test("pages ignore HTTP Basic (only the login cookie opens /admin)", async () => {
    const r = await fetch(base + "/admin", { headers: AUTH, redirect: "manual" });
    assert.equal(r.status, 302);
  });

  await test("search finds chats by name, message text and phone; filters by flag", async () => {
    await webhook([customer("U20", "ขอราคาแพ็กเกจ 10 kW ค่ะ โทร 089-111-2222")]);
    await waitDraft("U20");
    const byText = (await as(nop)("/conversations?q=" + encodeURIComponent("10 kW"))).data.map((c) => c.psid);
    assert.ok(byText.includes("U20"));
    const byName = (await as(nop)("/conversations?q=" + encodeURIComponent("สมชาย"))).data;
    assert.ok(byName.length >= 1);
    const c = (await as(nop)("/conversations/U20")).data;
    assert.equal(c.phone, "089-111-2222");
    assert.ok(c.waiting_since > 0);
    assert.equal(c.summary, "ทดสอบ · ยังไม่ทราบค่าไฟ");
    assert.equal((await as(nop)("/conversations?q=" + encodeURIComponent("ไม่มีคำนี้แน่ๆ"))).data.length, 0);
    const human = (await as(nop)("/conversations?filter=human")).data;
    assert.ok(human.every((x) => x.draft?.needs_human));
    const me = (await as(nop)("/me")).data;
    assert.ok(me.counts.open >= 1 && "follow" in me.counts);
  });

  await test("team notes: add, shown in the chat, delete", async () => {
    const add = await as(nop)("/conversations/U20/notes", { text: "อ๋องอนุมัติส่วนลด 10,000" });
    assert.equal(add.status, 200);
    let c = (await as(nop)("/conversations/U20")).data;
    assert.equal(c.notes.length, 1);
    assert.equal(c.notes[0].admin, "นพ");
    assert.equal((await as(nop)(`/conversations/U20/notes/${add.data.id}/delete`, {})).data.ok, true);
    c = (await as(nop)("/conversations/U20")).data;
    assert.equal(c.notes.length, 0);
  });

  await test("ready-made messages: seeded from the knowledge base, add and delete", async () => {
    const list = (await as(nop)("/templates")).data;
    assert.ok(list.some((t) => t.title === "ขอโอนมัดจำ" && t.text.includes("428-168431-2")));
    const add = await as(nop)("/templates", { title: "ทดสอบ", text: "ข้อความทดสอบ" });
    assert.equal(add.status, 200);
    assert.ok((await as(nop)("/templates")).data.some((t) => t.id === add.data.id && t.created_by === "นพ"));
    await as(nop)(`/templates/${add.data.id}/delete`, {});
    assert.ok(!(await as(nop)("/templates")).data.some((t) => t.id === add.data.id));
  });

  await test("a sticker / thank-you after our reply gets a 'no reply needed' draft without calling the AI", async () => {
    const c0 = await waitDraft("U20");
    assert.equal((await as(nop)(`/drafts/${c0.draft.id}/approve`, {})).status, 200);
    await webhook([customer("U20", "ขอบคุณค่ะ")]);
    const c = await waitDraft("U20");
    assert.equal(c.draft.stage, "ไม่ต้องตอบ");
    assert.equal(c.draft.text, "");
    assert.match(c.draft.admin_note, /ไม่ได้เรียก AI/);
    const me = (await as(nop)("/me")).data;
    assert.ok(!me.pendingChats.includes("U20"), "not counted in the badge");
    await webhook([customer("U20", "แล้วผ่อนได้ไหมคะ?")]);
    await sleep(300);
    const c2 = await waitDraft("U20");
    assert.notEqual(c2.draft.stage, "ไม่ต้องตอบ");
  });

  await test("closing rule: a thank-you WITH a question still goes to the AI; admin redraft always calls the AI", async () => {
    const c0 = await waitDraft("U20");
    await as(nop)(`/drafts/${c0.draft.id}/approve`, {});
    await webhook([customer("U20", "ขอบคุณค่ะ มีแบตไหมคะ")]);
    let c = await waitDraft("U20");
    assert.notEqual(c.draft.stage, "ไม่ต้องตอบ");
    // (the mock draft quotes the customer's question, so send a plain answer)
    await as(nop)(`/drafts/${c.draft.id}/approve`, { text: "มีค่ะ แอดมินส่งรายละเอียดแบตให้แล้วนะคะ" });
    await webhook([customer("U20", "ขอบคุณมากค่ะ 🙏")]);
    c = await waitDraft("U20");
    assert.equal(c.draft.stage, "ไม่ต้องตอบ");
    const r = await as(nop)("/conversations/U20/regenerate", {});
    assert.equal(r.status, 202);
    assert.equal(r.data.after, c.draft.id);
    for (let i = 0; i < 40; i++) { c = (await as(nop)("/conversations/U20")).data; if (c.draft.id > r.data.after && c.draft.status === "pending") break; await sleep(150); }
    assert.notEqual(c.draft.stage, "ไม่ต้องตอบ", "admin-requested redraft calls the AI");
  });

  await test("waiting time restarts after a chat was closed; phone search ignores dashes", async () => {
    const c = await waitDraft("U20");
    await as(nop)(`/drafts/${c.draft.id}/dismiss`, {});
    const before = Date.now();
    await webhook([customer("U20", "สอบถามเพิ่มค่ะ ผ่อนได้กี่เดือน")]);
    const c2 = await waitDraft("U20");
    assert.ok(c2.waiting_since >= before - 1000, "waiting counted from the new question, not older closed messages");
    const hits = (await as(nop)("/conversations?filter=open&q=" + encodeURIComponent("089-111-2222"))).data.map((x) => x.psid);
    assert.ok(hits.includes("U20"));
    const hits2 = (await as(nop)("/conversations?q=0891112222")).data.map((x) => x.psid);
    assert.ok(hits2.includes("U20"));
  });

  await test("redraft is refused when the customer never wrote", async () => {
    await webhook([{ sender: { id: "PAGE" }, recipient: { id: "U30" }, timestamp: Date.now(), message: { mid: "m_inbox_30", is_echo: true, text: "สวัสดีค่ะ" } }]);
    await sleep(1800);
    assert.equal((await as(nop)("/conversations/U30/regenerate", {})).status, 409);
  });

  await test("stats count every manual message", async () => {
    const before = (await as(nop)("/stats?days=1")).data.perAdmin["นพ"]?.manual || 0;
    for (const t of ["a", "b", "c"]) await as(nop)("/conversations/U20/send", { text: "ทดสอบ " + t });
    const after = (await as(nop)("/stats?days=1")).data.perAdmin["นพ"].manual;
    assert.equal(after - before, 3);
  });

  await test("a new customer message cancels the draft being written; the new draft is not held up", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const tdb = new DatabaseSync(path.join(dbDir, "t.db"), { readOnly: true });
    await webhook([customer("U40", "สนใจติดโซลาร์ค่ะ #slow")]);
    // wait until the AI request has really started (the API says "generating" during the short wait too)
    for (let i = 0; i < 40 && !tdb.prepare("SELECT 1 FROM drafts WHERE psid = 'U40' AND status = 'generating'").get(); i++) await sleep(100);
    await sleep(300);
    const t0 = Date.now();
    await webhook([customer("U40", "บ้านอยู่นนทบุรีค่ะ")]);
    const c = await waitDraft("U40");
    assert.ok(Date.now() - t0 < 2500, `new draft took ${Date.now() - t0} ms (the cancelled one would have run 4 s)`);
    assert.match(c.draft.text, /นนทบุรี/);
    const rows = tdb.prepare("SELECT status, error FROM drafts WHERE psid = 'U40' ORDER BY id").all();
    tdb.close();
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.equal(rows[0].status, "superseded");
    assert.equal(rows[0].error, "ลูกค้าพิมพ์มาเพิ่มระหว่างร่าง");
    const st = (await as(nop)("/stats?days=1")).data;
    assert.ok(st.ai.skipped >= 1, "thank-you endings counted as skipped");
    assert.ok("cache_hit" in st.ai && "usd_per_call" in st.ai);
  });

  await test("presence: who is viewing a chat", async () => {
    await as(nop)("/conversations/U20/viewing", {});
    const ong = (await login("อ๋อง", "pass-ong")).cookie;
    const c = (await as(ong)("/conversations/U20")).data;
    assert.deepEqual(c.viewers, ["นพ"]);
  });

  await test("stats: counts, per-admin, devices, cost", async () => {
    const st = (await as(nop)("/stats?days=7")).data;
    assert.ok(st.count.drafts > 0 && st.count.sent > 0);
    assert.ok(st.perAdmin["นพ"].approved >= 1);
    assert.equal(typeof st.cost_usd, "number");
    assert.ok(st.incoming.length >= 1);
    assert.ok("devices" in st);
  });

  await test("logout ends the session", async () => {
    const r = await fetch(base + "/auth/logout", { method: "POST", headers: { cookie: nop, "x-gee-csrf": "1" } });
    assert.equal(r.status, 200);
    assert.equal((await as(nop)("/me")).status, 401);
  });

  await test("login: 10 failures from one address are blocked for a while — Basic auth too", async () => {
    for (let i = 0; i < 10; i++) await login("นพ", "wrong" + i);
    assert.equal((await login("นพ", "pass-nop")).status, 429);
    assert.equal((await fetch(base + "/api/me", { headers: AUTH })).status, 429);
  });
} finally {
  bot.kill();
  graph.close();
  fs.rmSync(dbDir, { recursive: true, force: true });
  console.log(failed ? "\nFAILED" : "\nall passed");
  process.exitCode = failed ? 1 : 0;
}
