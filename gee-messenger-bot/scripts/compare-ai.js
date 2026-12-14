// Side-by-side test of Claude models / effort levels on your own past chats.
//
// It replays recent chats from data/bot.db that an admin already answered, asks each model/effort for a draft,
// and writes an HTML report: each draft next to what the team actually sent, with tokens, cost and seconds.
// Nothing is sent to customers and the bot's database is opened read-only.
//
// THIS CALLS THE CLAUDE API AND COSTS MONEY. Without --yes it only prints the estimated cost.
//
//   docker compose exec bot node scripts/compare-ai.js                 # estimate only
//   docker compose exec bot node scripts/compare-ai.js --yes           # run it
//   options: --chats 8   --configs claude-opus-5-5:medium,claude-sonnet-5-5:low   --per-day 60
//
// The report (data/compare-*.html) contains customer chats: keep it private.
process.env.AI_CACHE_TTL = "5m"; // a short test: the 5-minute cache write is cheaper than the bot's 1-hour one

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Anthropic from "@anthropic-ai/sdk";

const { config } = await import("../src/config.js");
const { generateDraft, _buildContent, _SYSTEM_PROMPT } = await import("../src/drafter.js");
const { costOf, priceOf } = await import("../src/prices.js");

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};
const CHATS = Math.max(1, Number(opt("chats", 8)) || 8);
const PER_DAY = Math.max(1, Number(opt("per-day", 60)) || 60);
const CONFIGS = opt("configs", "claude-opus-5-5:medium,claude-opus-5-5:low,claude-sonnet-5-5:low,claude-haiku-5-5:medium")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [model, effort = "medium"] = s.split(":");
    return { model, effort, label: `${model.replace(/^claude-/, "")} · ${effort}` };
  });
const YES = argv.includes("--yes");
const THB = 35;
const OUT_LOW = 500, OUT_HIGH = 3000; // assumed output tokens per draft for the estimate (thinking + JSON answer)

for (const c of CONFIGS) {
  if (!priceOf(c.model)) { console.error(`ไม่รู้จักราคา ${c.model} — แก้ src/prices.js หรือเลือกรุ่นอื่น`); process.exit(1); }
  if (!["low", "medium", "high", "xhigh", "max"].includes(c.effort)) { console.error(`effort ไม่ถูกต้อง: ${c.effort}`); process.exit(1); }
}

// ---------------------------------------------------------------- pick chats (read-only)
if (!fs.existsSync(config.dbPath)) { console.error(`ไม่พบฐานข้อมูล ${config.dbPath}`); process.exit(1); }
const db = new DatabaseSync(config.dbPath, { readOnly: true });
const sent = db
  .prepare(`SELECT id, psid, based_on_msg_id, final_text, created_at FROM drafts
            WHERE status = 'sent' AND instruction IS NULL AND final_text IS NOT NULL ORDER BY id DESC LIMIT 500`)
  .all();
const seen = new Set();
const picked = [];
for (const d of sent) {
  if (seen.has(d.psid)) continue; // one draft per customer, the most recent
  seen.add(d.psid);
  picked.push(d);
  if (picked.length >= CHATS) break;
}
if (!picked.length) { console.error("ยังไม่มีแชทที่แอดมินส่งจากร่าง AI — ใช้งานจริงสักพักก่อนแล้วค่อยรัน"); process.exit(1); }

const cases = [];
for (const d of picked) {
  const conv = db.prepare(`SELECT * FROM conversations WHERE psid = ?`).get(d.psid);
  const history = db
    .prepare(`SELECT * FROM messages WHERE psid = ? AND id <= ? ORDER BY id DESC LIMIT ?`)
    .all(d.psid, d.based_on_msg_id, config.historyLimit)
    .reverse()
    .map((r) => ({ ...r, attachments: JSON.parse(r.attachments || "[]") }));
  // what the bot knew at that moment: the summary of the previous draft and the notes written before it
  const prev = db.prepare(`SELECT summary FROM drafts WHERE psid = ? AND id < ? AND summary IS NOT NULL ORDER BY id DESC LIMIT 1`).get(d.psid, d.id);
  const notes = db.prepare(`SELECT id, admin, text, created_at FROM notes WHERE psid = ? AND created_at <= ? ORDER BY id`).all(d.psid, d.created_at);
  const conversation = { ...conv, summary: prev?.summary || null };
  const content = await _buildContent({ conversation, history, notes, now: d.created_at });
  cases.push({ id: d.id, conversation, history, notes, content, sentText: d.final_text, at: d.created_at });
}
db.close();
console.log(`แชทที่ใช้ทดสอบ: ${cases.length} · รุ่นที่เทียบ: ${CONFIGS.map((c) => c.label).join(" | ")}`);

// ---------------------------------------------------------------- estimate
const client = config.mockAi ? null : new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY || undefined });
const tokenCount = new Map(); // model -> { system, cases[] }
let estLow = 0, estHigh = 0;
for (const c of CONFIGS) {
  if (!tokenCount.has(c.model)) {
    if (config.mockAi) tokenCount.set(c.model, { system: 0, cases: cases.map(() => 0) });
    else {
      const count = async (messages, system) => (await client.messages.countTokens({ model: c.model, system, messages })).input_tokens;
      const system = (await count([{ role: "user", content: "." }], _SYSTEM_PROMPT)) - (await count([{ role: "user", content: "." }]));
      const per = [];
      for (const k of cases) per.push(await count([{ role: "user", content: k.content }]));
      tokenCount.set(c.model, { system, cases: per });
    }
  }
  const { system, cases: per } = tokenCount.get(c.model);
  const [pi, po, pr, w5] = priceOf(c.model);
  const input = per.reduce((a, b) => a + b, 0) * pi + system * w5 + system * (cases.length - 1) * pr;
  estLow += (input + cases.length * OUT_LOW * po) / 1e6;
  estHigh += (input + cases.length * OUT_HIGH * po) / 1e6;
}
const sys0 = tokenCount.values().next().value.system;
console.log(`คลังความรู้ + คำสั่งระบบ ≈ ${sys0.toLocaleString()} token · แชทละ ≈ ${Math.round(tokenCount.values().next().value.cases.reduce((a, b) => a + b, 0) / cases.length).toLocaleString()} token`);
console.log(
  `ค่าใช้จ่ายโดยประมาณของการทดสอบนี้: $${estLow.toFixed(2)}–$${estHigh.toFixed(2)} (≈ ฿${Math.round(estLow * THB)}–${Math.round(estHigh * THB)}) ` +
    `— สมมติ Claude เขียน ${OUT_LOW.toLocaleString()}–${OUT_HIGH.toLocaleString()} token ต่อร่าง`
);
if (!YES) {
  console.log("ยังไม่ได้เรียก Claude — ถ้าตกลงค่าใช้จ่ายนี้ รันใหม่พร้อม --yes");
  process.exit(0);
}

// ---------------------------------------------------------------- run
const results = CONFIGS.map(() => []);
async function runOne(ci, k) {
  const c = CONFIGS[ci], t0 = Date.now();
  try {
    const d = await generateDraft({ ...cases[k], instruction: null, previousDraft: null }, { model: c.model, effort: c.effort });
    results[ci][k] = { ...d, sec: (Date.now() - t0) / 1000, cost: costOf(d.usage, d.model, config.cacheTtl) };
  } catch (e) {
    results[ci][k] = { error: e.message, sec: (Date.now() - t0) / 1000, usage: e.usage, model: e.model, cost: costOf(e.usage, e.model || c.model, config.cacheTtl) };
  }
  const r = results[ci][k];
  console.log(`  ${c.label} · แชท ${k + 1}/${cases.length}: ${r.error ? "ผิดพลาด " + r.error : r.stage} · ${r.sec.toFixed(1)} วิ · $${(r.cost || 0).toFixed(4)}`);
}
for (let ci = 0; ci < CONFIGS.length; ci++) {
  console.log(`▶ ${CONFIGS[ci].label}`);
  await runOne(ci, 0); // the first request writes the knowledge base into the cache; the rest read it
  const queue = cases.map((_, k) => k).slice(1);
  await Promise.all(Array.from({ length: 3 }, async () => { while (queue.length) await runOne(ci, queue.shift()); }));
}

// ---------------------------------------------------------------- report
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
const sum = (a) => a.reduce((x, y) => x + (y || 0), 0);
const rows = CONFIGS.map((c, ci) => {
  const rs = results[ci];
  const ok = rs.filter((r) => !r.error);
  // steady state: in daily use the knowledge base is a cache read; it is written about once a day (1-hour cache)
  const [pi, po, pr, , w1] = priceOf(c.model);
  const warm = ok.map(({ usage }) => { const u = usage || {}; return ((u.input || 0) * pi + (u.output || 0) * po + ((u.cache_read || 0) + (u.cache_write || 0)) * pr) / 1e6; });
  const perDraft = warm.length ? sum(warm) / warm.length : null;
  const monthly = perDraft == null ? null : (perDraft * PER_DAY + (tokenCount.get(c.model).system * w1) / 1e6) * 30;
  return {
    c,
    ok: ok.length,
    errors: rs.length - ok.length,
    sec: ok.length ? sum(ok.map((r) => r.sec)) / ok.length : null,
    out: ok.length ? sum(ok.map((r) => r.usage?.output)) / ok.length : null,
    human: ok.filter((r) => r.needs_human).length,
    spent: sum(rs.map((r) => r.cost)),
    perDraft,
    monthly,
  };
});
const totalSpent = sum(rows.map((r) => r.spent));
const money = (usd) => (usd == null ? "–" : `฿${(usd * THB).toFixed(usd * THB < 10 ? 2 : 0)} <small>($${usd.toFixed(usd < 1 ? 4 : 2)})</small>`);
const fmtTime = (ms) => new Date(ms).toLocaleString("th-TH", { timeZone: "Asia/Bangkok", dateStyle: "medium", timeStyle: "short" });

const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>เทียบรุ่น AI</title>
<style>
:root{--bg:#f5f6f8;--card:#fff;--text:#1f2328;--muted:#6b7280;--line:#e5e7eb;--green:#06c755;--amber:#b45309}
@media (prefers-color-scheme:dark){:root{--bg:#111315;--card:#1b1e21;--text:#e8eaed;--muted:#9aa0a6;--line:#2c3036;--green:#2fd677;--amber:#f2b35b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,"Noto Sans Thai",sans-serif;padding:16px}
main{max-width:1400px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}.muted{color:var(--muted)}small{color:var(--muted)}
table{border-collapse:collapse;width:100%;background:var(--card);border-radius:12px;overflow:hidden}th,td{padding:10px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{font-size:13px;color:var(--muted);font-weight:600}.wrap{overflow-x:auto}
.case{background:var(--card);border:1px solid var(--line);border-radius:12px;margin:20px 0;padding:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-top:10px}
.box{border:1px solid var(--line);border-radius:10px;padding:10px;min-width:0}.box h3{margin:0 0 6px;font-size:14px}
.box.sent{border-color:var(--green)}.reply{white-space:pre-wrap;overflow-wrap:anywhere}.note{white-space:pre-wrap;font-size:13px;color:var(--muted);margin-top:8px;border-top:1px dashed var(--line);padding-top:6px}
.tag{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;border:1px solid var(--line);margin-right:4px}.warn{color:var(--amber);border-color:var(--amber)}
details{margin-top:6px}pre{white-space:pre-wrap;font:13px/1.5 ui-monospace,monospace;background:var(--bg);padding:10px;border-radius:8px;max-height:320px;overflow:auto}
</style></head><body><main>
<h1>เทียบรุ่น AI กับแชทจริง</h1>
<p class="muted">${esc(fmtTime(Date.now()))} · ${cases.length} แชท · ใช้ไปจริง ${money(totalSpent)} · ราคาคิด ${THB} บาท/ดอลลาร์ · ค่าต่อเดือนคิดที่ ${PER_DAY} ร่าง/วัน (ใช้แคช 1 ชม. แบบที่บอทใช้จริง)</p>
<div class="wrap"><table><thead><tr><th>รุ่น · effort</th><th>เฉลี่ยต่อร่าง</th><th>ประมาณต่อเดือน</th><th>เวลาเฉลี่ย</th><th>token ที่เขียนเฉลี่ย</th><th>ส่งให้คนดู</th><th>ผิดพลาด</th></tr></thead><tbody>
${rows.map((r) => `<tr><td><b>${esc(r.c.label)}</b></td><td>${money(r.perDraft)}</td><td>${money(r.monthly)}</td><td>${r.sec == null ? "–" : r.sec.toFixed(1) + " วิ"}</td><td>${r.out == null ? "–" : Math.round(r.out).toLocaleString()}</td><td>${r.human}/${r.ok}</td><td>${r.errors || ""}</td></tr>`).join("")}
</tbody></table></div>
<p class="muted">อ่านเทียบทีละแชทด้านล่าง: กรอบสีเขียวคือข้อความที่ทีมส่งจริง ดูว่ารุ่นไหนให้ราคา/ข้อมูลถูกต้อง น้ำเสียงใช่ และแอดมินต้องแก้น้อยที่สุด</p>
${cases
  .map((k, i) => {
    const tail = k.history.slice(-6).map((m) => `${m.role === "customer" ? "ลูกค้า" : "แอดมิน"}: ${m.text || "(ไฟล์แนบ)"}`).join("\n");
    return `<section class="case"><b>แชท ${i + 1}</b> <span class="muted">· ${esc(k.conversation?.channel === "line" ? "LINE" : "Messenger")} · ${esc(fmtTime(k.at))}</span>
<details><summary>ข้อความล่าสุดในแชท</summary><pre>${esc(tail)}</pre></details>
<div class="grid"><div class="box sent"><h3>ทีมส่งจริง</h3><div class="reply">${esc(k.sentText)}</div></div>
${CONFIGS.map((c, ci) => {
  const r = results[ci][i];
  if (r.error) return `<div class="box"><h3>${esc(c.label)}</h3><span class="tag warn">ผิดพลาด</span> ${esc(r.error)}</div>`;
  return `<div class="box"><h3>${esc(c.label)}</h3><span class="tag">${esc(r.stage)}</span>${r.needs_human ? '<span class="tag warn">ให้คนดู</span>' : ""}<small>${r.sec.toFixed(1)} วิ · ${money(r.cost)} · เขียน ${(r.usage?.output || 0).toLocaleString()} token</small>
<div class="reply">${esc(r.reply) || '<span class="muted">(ไม่ต้องตอบ)</span>'}</div>${r.admin_note ? `<div class="note">${esc(r.admin_note)}</div>` : ""}</div>`;
}).join("")}</div></section>`;
  })
  .join("")}
</main></body></html>`;

const stamp = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16).replace(/[-:T]/g, "");
const out = opt("out", path.join(path.dirname(config.dbPath), `compare-${stamp}.html`));
fs.writeFileSync(out, html);
fs.writeFileSync(out.replace(/\.html$/, ".json"), JSON.stringify({ configs: CONFIGS, rows, results, cases: cases.map((k) => ({ id: k.id, sent: k.sentText })) }, null, 1));
console.log(`\nใช้ไปจริง $${totalSpent.toFixed(2)} · รายงาน: ${out}`);
for (const r of rows) console.log(`  ${r.c.label.padEnd(24)} ต่อร่าง ${r.perDraft == null ? "–" : "$" + r.perDraft.toFixed(4)} · ต่อเดือน ${r.monthly == null ? "–" : "฿" + Math.round(r.monthly * THB).toLocaleString()} · ${r.sec == null ? "–" : r.sec.toFixed(1) + " วิ"}`);
