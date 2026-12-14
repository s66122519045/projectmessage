// Service worker for the GEE chat admin app: phone notifications + a friendly offline page.
const OFFLINE_HTML = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ออฟไลน์</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f4f5f7;color:#1d2129;text-align:center}
@media(prefers-color-scheme:dark){body{background:#121417;color:#e7e9ec}}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#0a7c55;color:#fff}</style>
<div><p>ยังเชื่อมต่อเซิร์ฟเวอร์ไม่ได้<br>ตรวจอินเทอร์เน็ต หรือดูว่าเครื่อง NAS เปิดอยู่</p><button onclick="location.reload()">ลองใหม่</button></div></html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// Pages always come from the network (the data must be fresh); show a message when offline.
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(
    fetch(e.request).catch(() => new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
  );
});

self.addEventListener("push", (e) => {
  let p = {};
  try {
    p = e.data ? e.data.json() : {};
  } catch {
    p = { title: "GEE แชท", body: e.data?.text() || "" };
  }
  const work = [
    self.registration.showNotification(p.title || "GEE แชท", {
      body: p.body || "",
      tag: p.tag || "gee",
      renotify: true,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      lang: "th",
      data: { url: p.url || "/admin" },
    }),
  ];
  if (typeof p.badge === "number" && self.navigator.setAppBadge)
    work.push((p.badge > 0 ? self.navigator.setAppBadge(p.badge) : self.navigator.clearAppBadge()).catch(() => {}));
  e.waitUntil(Promise.all(work));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/admin", self.location.origin).href;
  e.waitUntil(
    (async () => {
      // Some iPhone versions open the app's start page instead of `url` when the app was closed,
      // so also leave the target where the page can pick it up when it starts.
      try {
        await (await caches.open("gee-nav")).put("/__open", new Response(url));
      } catch {}
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).pathname.startsWith("/admin")) {
          await w.focus().catch(() => {});
          w.postMessage({ type: "open", url });
          return;
        }
      }
      await self.clients.openWindow(url).catch(() => self.clients.openWindow("/admin"));
    })()
  );
});

// The browser rotated the subscription: subscribe again and tell the server.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil(
    (async () => {
      const { publicKey } = await (await fetch("/api/push/key")).json();
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-GEE-CSRF": "1" },
        body: JSON.stringify({ subscription: sub.toJSON() }),
      });
    })().catch(() => {})
  );
});
