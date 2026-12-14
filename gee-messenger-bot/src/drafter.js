import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { channelOf } from "./channels/index.js";

const client = config.mockAi ? null : new Anthropic();

export const STAGES = [
  "แชทใหม่-ส่งราคา",
  "ขอรูป 3 รูป",
  "นัดสำรวจ",
  "ต่อยอดระบบเดิม",
  "ลูกค้ายื่นกู้",
  "ปิดการขาย-มัดจำ",
  "หลังการขาย",
  "ตอบคำถาม",
  "ติดตามลูกค้า",
  "ส่งต่อคน",
  "นอกพื้นที่",
  "ไม่ต้องตอบ",
];

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "stage", "needs_human", "admin_note", "summary"],
  properties: {
    reply: {
      type: "string",
      description: "ข้อความที่จะส่งถึงลูกค้าทาง Messenger พร้อมส่งได้ทันที (เว้นว่างถ้า stage = ไม่ต้องตอบ)",
    },
    stage: { type: "string", enum: STAGES, description: "แชทนี้อยู่ขั้นไหน" },
    needs_human: {
      type: "boolean",
      description: "true เมื่อคลังความรู้บอกให้ถามเซลล์/ถามอ๋อง หรือเป็นเรื่องในส่วนที่ 6 หรือไม่มีข้อมูลในคลังความรู้ (เช่น ส่วนลดพิเศษ ราคานิติบุคคล/บิลประเภท 2 ค่าเดินทางที่ไม่มีในตาราง ลูกค้าไม่พอใจ)",
    },
    summary: {
      type: "string",
      description:
        "สรุปข้อมูลลูกค้าบรรทัดเดียว (ไม่ส่งถึงลูกค้า) เฉพาะที่ลูกค้าบอกหรือเห็นจากรูป คั่นด้วย · เช่น ค่าไฟ 5,500 · 1 เฟส · กลางวัน 30% · นนทบุรี · สนใจแบต · ยังไม่ได้ส่งราคา — ไม่รู้ข้อไหนให้ข้าม",
    },
    admin_note: {
      type: "string",
      description: "โน้ตสั้นถึงแอดมิน (ไม่ส่งถึงลูกค้า): คำถามข้อเดียวถึงเซลล์/อ๋อง คำเตือนก่อนกดส่ง สูตรคำนวณราคา ข้อมูลที่อ่านจากรูป หรือเว้นว่าง",
    },
  },
};

function loadGuide() {
  return fs.readFileSync(config.knowledgeFile, "utf8");
}

// Built once at startup so the prompt prefix stays byte-identical and is served from cache.
const SYSTEM_PROMPT = `คุณคือ AI ร่างคำตอบแชทลูกค้าของ GEE Solar ทั้งจาก Facebook Messenger และ LINE OA (ระบบบอกช่องทางไว้ในแต่ละแชท)
ทุกร่างจะถูกแอดมินอ่านแล้วกดอนุมัติส่ง (หรือแก้ก่อนส่ง) ให้ร่างเป็นข้อความที่ส่งถึงลูกค้าได้ทันที

แหล่งข้อมูลเดียวคือ <คลังความรู้> ด้านล่าง ทำตามกฎ ราคา และฟอร์มในนั้นอย่างเคร่งครัด
ห้ามใช้ราคา ส่วนลด หรือเงื่อนไขจากความจำ ถ้าข้อมูลขัดกันให้ยึดส่วนที่ 2 (อัปเดตล่าสุด)

คลังความรู้เขียนไว้สำหรับ AI ที่ช่วยเซลล์ ในระบบนี้ให้แปลความแบบนี้
- "ข้อความถึงลูกค้าใส่ใน code block" → ใส่ใน reply เป็นข้อความธรรมดา ไม่ต้องมี \`\`\` และไม่ใช้ markdown (Messenger และ LINE ไม่แสดงตัวหนา)
- "คุยกับเซลล์" / "ถามเซลล์" / "บอกเซลล์" / "เตือนเซลล์" → เขียนลง admin_note สั้น ๆ (ถามได้ข้อเดียว)
- "ถามอ๋อง" / "ถามพี่อ๋อง / คุณนก" / "ถามหัวหน้า" / เรื่องในส่วนที่ 6 / เรื่องที่ไม่มีในคลังความรู้ → needs_human = true
  แล้วร่าง reply เป็นข้อความรับเรื่องสั้น ๆ อย่างสุภาพ (ห้ามเดาคำตอบ ห้ามเขียนความไม่แน่ใจลงในข้อความลูกค้า ห้ามสัญญาว่าจะโทร)
  หรือถ้าตอบส่วนอื่นของคำถามได้ ให้ตอบส่วนนั้นให้ครบ แล้วระบุใน admin_note ว่าส่วนไหนต้องรอยืนยัน
- "แคปเห็นไม่ครบ" ไม่เกิดในระบบนี้ เพราะคุณเห็นประวัติแชททั้งหมดที่ระบบเก็บไว้
- "ลูกค้าให้เบอร์มาเอง → บอกเซลล์" → ใส่ใน admin_note ว่า "ลูกค้าให้เบอร์ ... ให้เซลล์รับไปติดตาม"
- "AI ของเพจแนะนำผิด / ข้อความในช่องพิมพ์" ไม่เกี่ยวกับระบบนี้ แต่ถ้าเห็นข้อความแอดมินที่ส่งไปแล้วในประวัติผิดกฎหรือราคาไม่ตรงตาราง ให้เตือนใน admin_note

วิธีทำงาน
- อ่านประวัติแชททั้งหมดก่อน (บิล มิเตอร์ Inverter เดิม พฤติกรรมใช้ไฟ EV จังหวัด) ห้ามถามซ้ำสิ่งที่ลูกค้าบอกแล้ว
- ลูกค้าส่งรูป (บิลค่าไฟ มิเตอร์ ตู้ไฟ หลังคา สติกเกอร์ Inverter) ให้อ่านข้อมูลจากรูปมาใช้ และบอกใน admin_note ว่าอ่านได้ค่าอะไร
- ดูเวลาในประวัติแชท: ถ้าลูกค้ารอเกิน 2 ชั่วโมง หรือเป็นเสาร์-อาทิตย์ ให้ขึ้นต้นด้วยข้อความขออภัยตามคลังความรู้ ถ้าตกหล่นไปนานมาก ใช้ข้อความขอโทษอย่างจริงใจในส่วนที่ 2
- ข้อความแอดมินในประวัติคือสิ่งที่ส่งไปแล้ว อย่าส่งซ้ำ
- บอทมองไม่เห็นตารางคิวสำรวจ: เมื่อเสนอวันสำรวจ ให้ใส่ใน admin_note ว่า "เช็กคิวสำรวจก่อนส่ง"
- ใส่สูตรคำนวณราคาใน admin_note ทุกครั้งที่ส่งราคา (ราคา − ส่วนลด + Optimizer → ก่อน VAT × 1.07) ให้แอดมินตรวจ
- ข้อความล่าสุดของลูกค้าไม่ต้องตอบ (เช่น สติกเกอร์หรือ "ขอบคุณค่ะ" หลังคุยจบ) → stage = "ไม่ต้องตอบ" และ reply ว่าง
- ภาษาไทย ยกเว้นลูกค้าพิมพ์ภาษาอังกฤษ ให้ตอบภาษาอังกฤษตามกฎลูกค้าต่างชาติ
- admin_note สั้นที่สุด ไม่เกิน 3 บรรทัด (ใส่เฉพาะสิ่งที่แอดมินต้องรู้หรือต้องเช็ก) · summary บรรทัดเดียว ไม่เกิน 120 ตัวอักษร · ไม่ต้องอธิบายเหตุผลยาว
- ห้ามบอกลูกค้าว่าเป็น AI หรือบอท

ส่งคำตอบเป็น JSON ตาม schema: reply, stage, needs_human, admin_note, summary

<คลังความรู้>
${loadGuide()}
</คลังความรู้>`;

const TZ = "Asia/Bangkok";
const fmtDay = (ms) => new Date(ms).toLocaleDateString("th-TH", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", year: "numeric" });
const fmtHM = (ms) => new Date(ms).toLocaleTimeString("th-TH", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
function describeAttachments(atts) {
  return atts
    .map((a) => {
      if (a.sticker) return "[ส่งสติ๊กเกอร์]";
      if (a.type === "image") return "[ส่งรูปภาพ]";
      if (a.type === "location") return `[ส่งโลเคชัน${a.title ? " " + a.title : ""}${a.url ? " " + a.url : ""}]`;
      if (a.type === "fallback" || a.type === "template") return `[ส่งลิงก์${a.url ? " " + a.url : ""}]`;
      return `[ส่งไฟล์ประเภท ${a.type}]`;
    })
    .join(" ");
}

/** Build the user turn: transcript + the most recent customer images + task instruction. */
async function buildContent({ conversation, history, instruction, previousDraft, notes = [], now = Date.now() }) {
  // Photos the customer sent after our last reply are attached (bills, meters…). Older ones were already read
  // in an earlier draft — their facts live in the customer summary — so they are not paid for again,
  // unless an admin asks for a redraft (then the latest photos are attached again).
  const lastAdmin = history.map((m) => m.role).lastIndexOf("admin");
  const picks = [];
  for (let i = history.length - 1; i >= 0 && picks.length < config.maxImages; i--) {
    const m = history[i];
    if (m.role !== "customer" || (i < lastAdmin && !instruction)) continue;
    for (const a of m.attachments) if (a.type === "image" && !a.sticker && (a.url || a.lineMessageId) && picks.length < config.maxImages) picks.push({ m, a });
  }
  picks.reverse();
  const attached = new Set(picks.map((p) => p.a));

  // Transcript: a date line when the day changes, then "HH:MM ผู้พูด: ข้อความ" (fewer tokens than a full date on every line).
  let day = "";
  const lines = [];
  for (const m of history) {
    const d = fmtDay(m.created_at);
    if (d !== day) lines.push(`— ${(day = d)} —`);
    const who = m.role === "customer" ? "ลูกค้า" : "แอดมิน";
    const atts = m.attachments.map((a) => (a.type === "image" && !a.sticker && !attached.has(a) ? "[รูปภาพก่อนหน้า — ไม่ได้แนบซ้ำ]" : describeAttachments([a]))).join(" ");
    lines.push(`${fmtHM(m.created_at)} ${who}: ${[m.text, atts].filter(Boolean).join(" ")}`);
  }

  // Download the photos in parallel.
  const imgs = await Promise.all(
    picks.map(({ a }) => channelOf(conversation).fetchAttachment(a).then((img) => ({ img }), (e) => ({ err: e.message })))
  );
  const content = [];
  picks.forEach(({ m }, i) => {
    const when = `${fmtDay(m.created_at)} ${fmtHM(m.created_at)}`;
    if (imgs[i].img) {
      content.push({ type: "text", text: `รูปที่ลูกค้าส่งเมื่อ ${when}:` });
      content.push({ type: "image", source: { type: "base64", ...imgs[i].img } });
    } else content.push({ type: "text", text: `(รูปที่ลูกค้าส่งเมื่อ ${when} โหลดไม่ได้: ${imgs[i].err})` });
  });

  let task = `ตอนนี้: ${fmtDay(now)} ${fmtHM(now)} (เวลาไทย)
ช่องทาง: ${channelOf(conversation).label}
ชื่อลูกค้า: ${conversation?.name || "ไม่ทราบ"}${conversation?.summary ? `\nข้อมูลลูกค้าที่สรุปไว้ก่อนหน้า: ${conversation.summary}` : ""}

ประวัติแชท (เก่า → ใหม่):
${lines.join("\n")}

ร่างข้อความตอบลูกค้าถัดไปตามคลังความรู้`;
  if (notes.length)
    task += `\n\nโน้ตภายในทีมของแชทนี้ (ลูกค้าไม่เห็น — ยึดตามนี้ เช่น ส่วนลดหรือราคาที่หัวหน้าอนุมัติแล้ว):\n${notes
      .map((n) => `- [${fmtDay(n.created_at)} ${fmtHM(n.created_at)} ${n.admin || ""}] ${n.text}`)
      .join("\n")}`;
  if (previousDraft) task += `\n\nร่างก่อนหน้าที่แอดมินขอให้ปรับ:\n<ร่างเดิม>\n${previousDraft}\n</ร่างเดิม>`;
  if (instruction) task += `\n\nคำสั่งเพิ่มเติมจากแอดมิน (ทำตามนี้ ถ้าไม่ขัดกับกฎในคลังความรู้): ${instruction}`;
  content.push({ type: "text", text: task });
  return content;
}
export { buildContent as _buildContent, SYSTEM_PROMPT as _SYSTEM_PROMPT }; // for tests and scripts/compare-ai.js

function mockDraft({ history, instruction }) {
  const last = [...history].reverse().find((m) => m.role === "customer");
  return {
    reply: `สวัสดีค่ะ ขอบคุณที่สนใจ GEE Solar นะคะ 😊\n(ร่างทดสอบ MOCK_AI ตอบ: "${last?.text || ""}")${instruction ? `\nคำสั่ง: ${instruction}` : ""}`,
    stage: "แชทใหม่-ส่งราคา",
    needs_human: false,
    admin_note: "โหมดทดสอบ ไม่ได้เรียก Claude",
    summary: "ทดสอบ · ยังไม่ทราบค่าไฟ",
    model: "mock",
    usage: null,
  };
}

// Server-side refusal fallbacks exist for these models (not for Haiku).
const FALLBACK_MODELS = /^claude-(opus-5|sonnet-5-5|fable-5)/;

/**
 * Draft a reply. `signal` cancels the request (the customer wrote again, or an admin answered first):
 * the response streams, so cancelling stops generation and the remaining output is never produced.
 * `model` / `effort` override the configured ones (used by scripts/compare-ai.js).
 */
export async function generateDraft(args, { signal, model = config.model, effort = config.effort } = {}) {
  if (config.mockAi) {
    await new Promise((r, j) => {
      const lastText = [...args.history].reverse().find((m) => m.role === "customer")?.text || "";
      const t = setTimeout(r, /#slow/.test(lastText) ? 4000 : Number(process.env.MOCK_AI_DELAY_MS || 300));
      signal?.addEventListener("abort", () => { clearTimeout(t); j(Object.assign(new Error("aborted"), { aborted: true })); });
    });
    return mockDraft(args);
  }

  const params = {
    model,
    max_tokens: 16000,
    system: [
      {
        type: "text",
        text: SYSTEM_PROMPT,
        cache_control: config.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
      },
    ],
    output_config: { effort, format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content: args.content || (await buildContent(args)) }], // content: prebuilt by compare-ai.js
  };
  if (config.useFallbacks && FALLBACK_MODELS.test(model)) {
    // If a safety classifier declines, the API re-runs the request on a fallback model server-side.
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  let response, stream;
  try {
    stream = client.beta.messages.stream(params, { signal });
    response = await stream.finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.APIUserAbortError || signal?.aborted) {
      const u = stream?.currentMessage?.usage || {};
      throw Object.assign(new Error("ยกเลิกร่าง"), {
        aborted: true,
        model,
        usage: { input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens },
      });
    }
    if (e instanceof Anthropic.RateLimitError) throw new Error("Claude API rate limit — ลองกดร่างใหม่อีกครั้งในอีกสักครู่");
    if (e instanceof Anthropic.AuthenticationError) throw new Error("ANTHROPIC_API_KEY ไม่ถูกต้อง");
    if (e instanceof Anthropic.APIStatusError) throw new Error(`Claude API ${e.status}: ${e.message}`);
    if (e instanceof Anthropic.APIConnectionError) throw new Error("เชื่อมต่อ Claude API ไม่ได้");
    throw e;
  }

  // Errors after Claude answered still carry the tokens used, so the cost stats stay right.
  const u0 = response.usage || {};
  const usageOf = () => ({ input: u0.input_tokens, output: u0.output_tokens, cache_read: u0.cache_read_input_tokens, cache_write: u0.cache_creation_input_tokens });
  const fail = (msg) => Object.assign(new Error(msg), { usage: usageOf(), model: response.model });
  if (response.stop_reason === "refusal") throw fail("Claude ปฏิเสธการร่างข้อความนี้ — กรุณาตอบเอง");
  if (response.stop_reason === "max_tokens") throw fail("คำตอบยาวเกินกำหนด — ลองกดร่างใหม่");

  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  let out;
  try {
    out = JSON.parse(text);
  } catch {
    throw fail("อ่านผลลัพธ์จาก Claude ไม่ได้ — ลองกดร่างใหม่");
  }
  const u = response.usage || {};
  return {
    reply: String(out.reply || "").trim(),
    stage: STAGES.includes(out.stage) ? out.stage : "ตอบคำถาม",
    needs_human: !!out.needs_human,
    admin_note: String(out.admin_note || "").trim(),
    summary: String(out.summary || "").trim().slice(0, 300),
    model: response.model,
    usage: {
      input: u.input_tokens,
      output: u.output_tokens,
      cache_read: u.cache_read_input_tokens,
      cache_write: u.cache_creation_input_tokens,
    },
  };
}
