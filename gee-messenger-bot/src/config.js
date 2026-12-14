import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Load .env from the project root if present (Node 22 built-in, no dotenv needed).
const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const bool = (v, d = false) => (v == null || v === "" ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase()));
const int = (v, d) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

// "mailto: <a@b.com>" → "mailto:a@b.com" (Apple's push service rejects spaces/brackets in the VAPID subject).
function normalizeSubject(v) {
  const s = String(v).trim();
  const m = s.match(/^mailto:\s*<?\s*([^\s<>]+@[^\s<>]+?)\s*>?$/i);
  if (m) return "mailto:" + m[1];
  if (/^https:\/\/[^\s/]+/i.test(s) && !/^https:\/\/(localhost|127\.)/i.test(s)) return s;
  if (s) console.warn(`[config] VAPID_SUBJECT "${s}" ใช้ไม่ได้ (ต้องเป็น mailto:อีเมล หรือ https://โดเมน) — ข้ามค่านี้`);
  return "";
}

export const config = {
  port: int(env.PORT, 3000),
  dbPath: path.resolve(ROOT, env.DB_PATH || "data/bot.db"),

  // Facebook / Messenger
  verifyToken: env.FB_VERIFY_TOKEN || "",
  appSecret: env.FB_APP_SECRET || "",
  appId: env.FB_APP_ID || "",
  pageToken: env.FB_PAGE_ACCESS_TOKEN || "",
  graphBase: (env.GRAPH_API_BASE || "https://graph.facebook.com/v21.0").replace(/\/$/, ""),
  // Allow replies 24h-7d after the customer's last message using the HUMAN_AGENT tag.
  // Your app needs the "Human Agent" permission approved by Meta for this to work.
  humanAgentTag: bool(env.ENABLE_HUMAN_AGENT_TAG, false),

  // LINE OA (Messaging API) — leave empty to run Messenger only
  lineSecret: env.LINE_CHANNEL_SECRET || "",
  lineToken: env.LINE_CHANNEL_ACCESS_TOKEN || "",
  lineApiBase: (env.LINE_API_BASE || "https://api.line.me").replace(/\/$/, ""),
  lineDataApiBase: (env.LINE_DATA_API_BASE || "https://api-data.line.me").replace(/\/$/, ""),

  // Claude
  model: env.AI_MODEL || "claude-opus-5-5",
  effort: env.AI_EFFORT || "medium",
  useFallbacks: bool(env.AI_FALLBACKS, true),
  // How long the knowledge base stays in Claude's prompt cache. Chats here usually arrive 5-60 minutes apart,
  // where the 1-hour cache is cheaper overall (write costs 2x once, every read in the hour costs 0.05x). "5m" or "1h".
  cacheTtl: env.AI_CACHE_TTL === "5m" ? "5m" : "1h",
  mockAi: bool(env.MOCK_AI, false),
  knowledgeFile: path.resolve(ROOT, env.KNOWLEDGE_FILE || "knowledge/gee-knowledge.md"),
  historyLimit: int(env.HISTORY_LIMIT, 40),
  maxImages: int(env.MAX_IMAGES, 3),

  // Wait this long after the customer's last message before drafting,
  // so a burst of messages gets one draft instead of many.
  draftDelayMs: int(env.DRAFT_DELAY_MS, 15000),
  // Remind all admins when a draft has waited this many minutes without an answer ("" = off).
  remindMinutes: String(env.REMIND_MINUTES ?? "30,120").split(",").map(Number).filter((n) => n > 0),

  // Admin accounts: ADMIN_ACCOUNTS="นพ:รหัส1;อ๋อง:รหัส2" (ADMIN_USER/ADMIN_PASSWORD still work for one account)
  adminAccounts: env.ADMIN_ACCOUNTS || "",
  adminUser: env.ADMIN_USER || "admin",
  adminPassword: env.ADMIN_PASSWORD || "",
  // Accept HTTP Basic auth on /api for scripts (off by default; the dashboard uses the login page).
  allowBasicAuth: bool(env.ALLOW_BASIC_AUTH, false),
  // Which proxy may set X-Forwarded-For/Proto: the cloudflared container's address (see docker-compose.yml).
  trustProxy: env.TRUST_PROXY || "loopback",

  // Web Push (phone notifications). Keys are generated automatically on first start.
  // VAPID_SUBJECT: https:// URL or mailto: address identifying the sender to push services (optional).
  vapidSubject: normalizeSubject(env.VAPID_SUBJECT || ""),
};

export const enabled = {
  messenger: () => !!(config.verifyToken && config.appSecret && config.pageToken),
  line: () => !!(config.lineSecret && config.lineToken),
};

export function checkConfig() {
  const problems = [];
  if (!enabled.messenger() && !enabled.line())
    problems.push("ช่องทางแชท (FB_VERIFY_TOKEN + FB_APP_SECRET + FB_PAGE_ACCESS_TOKEN และ/หรือ LINE_CHANNEL_SECRET + LINE_CHANNEL_ACCESS_TOKEN)");
  if (!config.adminPassword && !/[^:;\s]+:[^;\s]+/.test(config.adminAccounts)) problems.push("ADMIN_ACCOUNTS (หรือ ADMIN_PASSWORD)");
  if (!config.mockAi && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) problems.push("ANTHROPIC_API_KEY");
  return problems;
}
