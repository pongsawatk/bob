import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPrecache } from "../src/pipeline/precache.ts";

const TRANSCRIPT_MESSAGE = "รีเซ็ตข้อมูลหน่อย";

test("ambiguous reset request says nothing was reset and explains /reset", () => {
  const hit = checkPrecache(TRANSCRIPT_MESSAGE);
  assert.ok(hit);
  assert.equal(hit.category, "GENERAL");
  assert.match(hit.answer, /ยังไม่ได้รีเซ็ต/);
  assert.match(hit.answer, /พิมพ์ \/reset/);
  assert.match(hit.answer, /เฉพาะความจำ/);
  assert.match(hit.answer, /ไม่ได้ลบข้อความในแชต/);
  // Must never claim completion, as the model did in the production transcript.
  assert.doesNotMatch(hit.answer, /เรียบร้อย|รีเซ็ตแล้ว|รีเซ็ตให้แล้ว|ล้างแล้ว/);
});

test("spelling and polite variants get the same help", () => {
  const expected = checkPrecache(TRANSCRIPT_MESSAGE);
  assert.ok(expected);
  for (const message of [
    "รีเซ็ตข้อมูล",
    "รีเซตข้อมูลหน่อย",
    "รีเซ็ทข้อมูลหน่อยครับ",
    "รีเซทข้อมูลให้หน่อยค่ะ",
    "รีเช็ตข้อมูลหน่อย",
    "รีเซ็ตข้อมุลหน่อย",
    "ช่วยรีเซ็ตข้อมูลให้หน่อยนะครับ",
    "รบกวนช่วยรีเซ็ตข้อมูลด้วยค่ะ",
    "ขอรีเซ็ตข้อมูลหน่อยได้ไหมคะ?",
    "BOB รีเซ็ตข้อมูลที",
    "Reset ข้อมูลหน่อย",
    "  รีเซ็ต ข้อมูล หน่อย ครับ  ",
  ]) {
    assert.deepEqual(checkPrecache(message), expected, message);
  }
});

test("actual clear commands are not answered by the help text", () => {
  for (const message of [
    "/reset",
    "/clear",
    "/RESET",
    "/reset ข้อมูลหน่อย",
    "เริ่มใหม่",
    "ล้างความจำ",
    "ล้างประวัติ",
    "เคลียร์",
    "ลืมไปได้เลย",
  ]) {
    assert.equal(checkPrecache(message), null, message);
  }
});

test("IT resets and unrelated requests still reach the router", () => {
  for (const message of [
    "รีเซ็ตรหัสผ่านหน่อย",
    "ช่วยรีเซ็ต password ให้หน่อยครับ",
    "reset password",
    "รีเซ็ต Google 2SV หน่อย",
    "รีเซ็ตเครื่องให้หน่อย",
    "รีเซ็ตโน้ตบุ๊กหน่อยครับ",
    "รีเซ็ตข้อมูลในเครื่องหน่อย",
    "รีเซ็ตข้อมูล VPN หน่อย",
    "รีเซ็ตข้อมูลทีมหน่อย",
    "รีเซ็ตข้อมูลใน Insite ยังไง",
    "รีเซ็ตข้อมูลหน่อย แล้วช่วยร่างอีเมลให้ด้วย",
    "ไม่ต้องรีเซ็ตข้อมูลนะ",
    "รีเช็คข้อมูลหน่อย",
    "ขอข้อมูลหน่อย",
    "อัปเดตข้อมูลหน่อย",
    // Bare verb may be a follow-up to an IT question; precache has no history.
    "รีเซ็ตให้หน่อย",
  ]) {
    assert.equal(checkPrecache(message), null, message);
  }
});

test("existing precache answers are unchanged", () => {
  assert.match(checkPrecache("สวัสดีครับ")?.answer ?? "", /ผม BOB ผู้ช่วยของ Builk One/);
  assert.match(checkPrecache("ขอบคุณครับ")?.answer ?? "", /ยินดีครับ/);
});
