// Tier 0: Pre-AI cache — regex/keyword short-circuit before any LLM call.
// Returns a pre-canned answer or null (meaning: proceed to router).

import { remainingHolidaysBlock } from "../kb/holidays.js";

interface PrecacheHit {
  answer: string;
  category: "HR" | "GENERAL";
}

// Deterministic answer for "วันหยุดเหลือกี่วัน" — the #1 suggested question from the
// welcome card (~27% of traffic) whose answer is already precomputed in kb/holidays.ts,
// so an LLM call (10-20s, HR bundle context) buys nothing. Guards are strict:
// must be a short question about REMAINING company holidays; anything scoped to a
// month/festival or about personal leave quota (วันลา → HumanSoft) goes to the LLM.
function checkHolidayPrecache(message: string): PrecacheHit | null {
  const m = message.trim();
  if (m.length > 60) return null;
  if (!/วันหยุด/.test(m)) return null;
  if (!/เหลือ|ยังไม่ถึง/.test(m)) return null;
  if (!/กี่วัน|วันไหน|อะไรบ้าง|เท่าไหร่|เท่าไร/.test(m)) return null;
  // Needs KB/LLM nuance: month/festival scoping, leave quota, other years.
  if (/เดือน|สัปดาห์|อาทิตย์|วันลา|ลาพักร้อน|ลาป่วย|ลากิจ|สงกรานต์|ปีหน้า|ปีที่แล้ว|\b25[67]\d\b/.test(m)) return null;

  const block = remainingHolidaysBlock();
  if (!block) return null; // no dataset for this year → let the LLM handle it
  return {
    category: "HR",
    answer: `${block}\n\nมีอะไรให้ช่วยเพิ่มไหมครับ? 😊`,
  };
}

// "รีเซ็ตข้อมูลหน่อย" is NOT a reset command (see isClearCommand in channels/teams.ts),
// yet the GENERAL model used to claim it had reset the conversation. Help text only —
// nothing is cleared here. Anchored to the whole message: naming any other target
// (password, device, system) or adding a further request falls through to the router.
const RESET_HELP_PATTERN =
  /^(?:(?:bob|บ๊อบ|บอบ)\s*)?(?:(?:รบกวน|กรุณา|ช่วย|ขอ)\s*)*(?:รี\s?เ(?:ซ|ช)็?(?:ต|ท)|reset)\s*ข้?อม(?:ู|ุ)ล\s*(?:(?:ให้|หน่อย|ที|ด้วย|ได้ไหม|ได้มั้ย|ได้มั๊ย|นะ|ครับ|คับ|ค่ะ|คะ|ค่า|จ้า)\s*)*[!?.ๆ\s]*$/i;

const RESET_HELP_ANSWER =
  "ตอนนี้ยังไม่ได้รีเซ็ตหรือลบอะไรนะครับ\n" +
  "ถ้าต้องการล้างความจำบทสนทนาของ BOB ในแชต Teams นี้ ให้พิมพ์ /reset ส่งมาได้เลยครับ คำสั่งนี้ล้างเฉพาะความจำที่ BOB ใช้คุยต่อเนื่อง ไม่ได้ลบข้อความในแชต\n" +
  "ถ้าหมายถึงรหัสผ่าน อุปกรณ์ หรือข้อมูลในระบบอื่น บอกชื่อระบบและสิ่งที่ต้องการรีเซ็ตเพิ่มได้ครับ";

function checkResetHelp(message: string): PrecacheHit | null {
  if (message.length > 60 || !RESET_HELP_PATTERN.test(message)) return null;
  return { category: "GENERAL", answer: RESET_HELP_ANSWER };
}

// Simple keyword → instant response map (seed from common questions)
const FAQ: Array<{ pattern: RegExp; answer: string; category: "HR" | "GENERAL" }> = [
  {
    pattern: /^(?:bob|บ๊อบ|บอบ)\s*(?:มีอะไรใหม่บ้าง|ทำอะไรได้บ้าง|ช่วยอะไรได้บ้าง)(?:ครับ|ค่ะ|คะ|\s|\?)*$/i,
    category: 'GENERAL',
    answer: 'ตอนนี้ BOB ช่วยร่างข้อความ จัดลำดับงาน และเตรียม agenda ได้ครับ เช่น “ช่วยร่าง agenda ส่งต่องาน 30 นาที”\nตอบข้อมูล HR/Product จากคู่มือ และคู่มือ IT เช่น VPN, Google 2SV หรือ Outline MCP ได้ด้วย\nเรื่องวันลา ผมอธิบายสิทธิตามนโยบายได้ แต่ดูยอดคงเหลือสดให้ไม่ได้ ต้องตรวจใน HumanSoft ด้วยตัวคุณเองครับ',
  },
  {
    pattern: /^(สวัสดี|หวัดดี|hello|hi|ดี|เฮ้|เฮย)[ๆ\s!]*(ครับ|คับ|ค่ะ|คะ|จ้า|ฮะ)?[ๆ\s!]*$/i,
    category: "GENERAL",
    answer:
      "สวัสดีครับ! ผม BOB ผู้ช่วยของ Builk One ครับ\n" +
      "ถามเรื่องไหนได้เลยครับ:\n" +
      "• HR — สวัสดิการ ลา OT เบิกเงิน\n" +
      "• Product — Insite, Pojjaman, Builk360, JUBILI\n• IT — VPN, เครื่องมือ AI, คู่มือใช้งานระบบ",
  },
  {
    pattern: /^(ขอบคุณ|thanks|thank you|ขอบใจ)[ๆ\s!]*(มาก|ครับ|คับ|ค่ะ|คะ|จ้า|ฮะ)*[ๆ\s!]*$/i,
    category: "GENERAL",
    answer: "ยินดีครับ! มีอะไรให้ช่วยอีกไหมครับ?",
  },
];

export function checkPrecache(message: string): PrecacheHit | null {
  const trimmed = message.trim();
  for (const item of FAQ) {
    if (item.pattern.test(trimmed)) {
      return { answer: item.answer, category: item.category };
    }
  }
  return checkResetHelp(trimmed) ?? checkHolidayPrecache(trimmed);
}
