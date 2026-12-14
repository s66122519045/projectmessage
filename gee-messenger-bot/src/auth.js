// Admin accounts, login sessions (cookie) and request authentication.
import crypto from "node:crypto";
import { config } from "./config.js";
import * as db from "./db.js";

export const COOKIE = "gee_session";
const SESSION_TTL = 90 * 24 * 60 * 60 * 1000; // stay logged in on phones for 90 days
const RENEW_BELOW = 30 * 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
// Compare via fixed-length digests so timing does not leak length or content.
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));

/**
 * Accounts come from .env:
 *   ADMIN_ACCOUNTS=นพ:รหัส1;อ๋อง:รหัส2      (one "name:password" per entry, separated by ; or new lines)
 *   ADMIN_USER / ADMIN_PASSWORD              (older single account; ignored once ADMIN_ACCOUNTS is set)
 */
export function loadAccounts() {
  const list = [];
  for (const entry of (config.adminAccounts || "").split(/[;\n]/)) {
    const i = entry.indexOf(":");
    if (i <= 0) continue;
    const name = entry.slice(0, i).trim();
    const password = entry.slice(i + 1).trim();
    if (name && password && !list.some((a) => a.name === name)) list.push({ name, password });
  }
  if (list.length) {
    if (config.adminPassword)
      console.warn("[auth] ADMIN_PASSWORD ถูกละไว้เพราะตั้ง ADMIN_ACCOUNTS แล้ว — ลบ ADMIN_USER/ADMIN_PASSWORD ออกจาก .env ได้เลย");
  } else if (config.adminPassword) {
    list.push({ name: config.adminUser, password: config.adminPassword });
  }
  return list;
}
const accounts = loadAccounts();
export const accountNames = () => accounts.map((a) => a.name);

// A per-account fingerprint stored with each session: changing the password (or removing the
// account) invalidates every existing session of that account.
function serverSecret() {
  let s = db.getSetting("session_secret");
  if (!s) db.setSetting("session_secret", (s = crypto.randomBytes(32).toString("hex")));
  return s;
}
const fingerprint = (name) => {
  const a = accounts.find((x) => x.name === name);
  return a ? crypto.createHmac("sha256", serverSecret()).update(`${a.name}\n${a.password}`).digest("hex").slice(0, 32) : null;
};
export const currentFingerprints = () => accounts.map((a) => fingerprint(a.name));

export function checkPassword(name, password) {
  let match = null;
  // Check every account so the response time does not reveal which names exist.
  for (const a of accounts) if (safeEqual(a.name, name) & safeEqual(a.password, password)) match = a.name;
  return match;
}

// --- brute-force protection ------------------------------------------------
// 10 failures per client address, or 30 per account name (guessing from many addresses), per 15 minutes.
const failures = new Map(); // key -> {count, until}
const WINDOW = 15 * 60 * 1000;
const LIMITS = { ip: 10, name: 30 };
const ipKey = (ip) => {
  const v = String(ip || "").replace(/^::ffff:/, "");
  return v.includes(":") ? "ip:" + v.split(":").slice(0, 4).join(":") : "ip:" + v; // IPv6: group by /64
};
function blockedKey(key, limit) {
  const f = failures.get(key);
  return !!(f && f.count >= limit && f.until > Date.now());
}
function bump(key) {
  const f = failures.get(key);
  if (!f || f.until <= Date.now()) failures.set(key, { count: 1, until: Date.now() + WINDOW });
  else f.count += 1;
}
setInterval(() => {
  for (const [k, f] of failures) if (f.until <= Date.now()) failures.delete(k);
}, WINDOW).unref();

export function loginBlocked(ip, name) {
  return blockedKey(ipKey(ip), LIMITS.ip) || (!!name && blockedKey("name:" + name, LIMITS.name));
}
export function noteLoginFailure(ip, name) {
  bump(ipKey(ip));
  if (name) bump("name:" + name);
}
export function clearLoginFailures(ip) {
  failures.delete(ipKey(ip));
}

// --- sessions ------------------------------------------------------------
const cookieOpts = (req) => ({
  httpOnly: true,
  sameSite: "lax",
  secure: req.secure, // true behind Cloudflare (https); false on plain LAN http://<NAS-IP>:3000
  maxAge: SESSION_TTL,
  path: "/",
});

export function startSession(res, req, admin) {
  const token = crypto.randomBytes(32).toString("base64url");
  db.createSession(sha256hex(token), admin, fingerprint(admin), String(req.get("user-agent") || "").slice(0, 200), SESSION_TTL);
  res.cookie(COOKIE, token, cookieOpts(req));
}

export function endSession(req, res) {
  const token = readCookie(req, COOKIE);
  if (token) db.deleteSession(sha256hex(token));
  res.clearCookie(COOKIE, { path: "/" });
}

function readCookie(req, name) {
  for (const part of String(req.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sessionAdmin(req, res) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const hash = sha256hex(token);
  const s = db.getSession(hash);
  if (!s || !accounts.some((a) => a.name === s.admin) || s.fp !== fingerprint(s.admin)) return null;
  if (s.expires_at - Date.now() < RENEW_BELOW && res) {
    db.extendSession(hash, Date.now() + SESSION_TTL);
    res.cookie(COOKIE, token, cookieOpts(req));
  }
  return s.admin;
}

/**
 * HTTP Basic is only for scripts and only when ALLOW_BASIC_AUTH=1. It goes through the same
 * brute-force limiter as the login form.
 */
function basicAdmin(req) {
  if (!config.allowBasicAuth) return null;
  const [type, b64] = String(req.get("authorization") || "").split(" ");
  if (type !== "Basic" || !b64) return null;
  const raw = Buffer.from(b64, "base64").toString();
  const i = raw.indexOf(":");
  const user = i > 0 ? raw.slice(0, i) : "";
  if (loginBlocked(req.ip, user)) return { blocked: true };
  const name = i > 0 ? checkPassword(user, raw.slice(i + 1)) : null;
  if (!name) noteLoginFailure(req.ip, user);
  return name ? { admin: name } : null;
}

/** Who is making a page request (cookie only — browsers cache Basic credentials, which would defeat logout). */
export function identifyPage(req, res) {
  return sessionAdmin(req, res);
}

/** For the API: 401 JSON when not logged in; any request that changes data must carry X-GEE-CSRF: 1. */
export function requireApiAuth(req, res, next) {
  let admin = sessionAdmin(req, res);
  if (!admin) {
    const b = basicAdmin(req);
    if (b?.blocked) return res.status(429).json({ error: "ลองผิดหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่" });
    admin = b?.admin;
  }
  if (!admin) return res.status(401).json({ error: "กรุณาเข้าสู่ระบบ" });
  if (!["GET", "HEAD"].includes(req.method) && req.get("x-gee-csrf") !== "1")
    return res.status(403).json({ error: "คำขอไม่ถูกต้อง (CSRF)" });
  req.admin = admin;
  next();
}

/** For pages: send people who are not logged in to the login page. */
export function requirePageAuth(req, res, next) {
  const admin = identifyPage(req, res);
  if (!admin) return res.redirect(302, "/login?next=" + encodeURIComponent(req.originalUrl));
  req.admin = admin;
  next();
}

/** True when a browser says the request comes from another site (used to refuse cross-site form posts). */
export function crossSite(req) {
  const sfs = req.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") return true;
  const origin = req.get("origin");
  if (origin && origin !== "null") {
    try {
      return new URL(origin).host !== req.get("host");
    } catch {
      return true;
    }
  }
  return origin === "null";
}

/** Only allow redirects to pages of this app after login (no other sites, no "\\" or control-char tricks). */
export function safeNext(n) {
  if (typeof n !== "string" || !n.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(n)) return "/admin";
  try {
    const u = new URL(n, "http://gee.local");
    if (u.origin !== "http://gee.local" || !/^\/admin\/?$/.test(u.pathname)) return "/admin";
    return u.pathname + u.search;
  } catch {
    return "/admin";
  }
}
