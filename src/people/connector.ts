// People Connector — Wave-1 orchestrator. Chains the pieces built in WP-20→22:
//   extractIntent (LLM) → evaluatePolicy → retrieve → compose (LLM + post-check)
// over the live For-All directory. Tag intents (owner/expert/idea) have no data
// until G0, so they land on a "coming soon" reply. Dependencies are injected so
// this is unit-testable with mock LLMs + a fixture directory; defaultPeopleDeps()
// wires the real OpenRouter + directory for the admin-shadow /people command.

import { callLLM } from "../llm/openrouter.js";
import { modelSettings } from '../llm/modelConfig.js';
import type { LFGeneration } from "../obs/langfuse.js";
import { env } from "../env.js";
import { getPrompt } from "../prompts/langfusePrompts.js";
import { applySystemPolicy, SYSTEM_POLICY_VERSION } from '../prompts/systemPolicy.js';
import { getActiveDirectory, getDirectoryMeta, getDirectoryNames } from "./directory.js";
import { extractIntent, INTENT_SYSTEM_PROMPT, type LlmCall } from "./intent/extract.js";
import { evaluatePolicy } from "./policy/gate.js";
import { retrieve, tagMapFromDirectory, type TagMap } from "./retrieval/search.js";
import { employmentPolicyFromEnv, filterServable, type EmploymentPolicy } from "./policy/employment.js";
import { compose, templateFallback } from "./responder/compose.js";
import { createAuditLog, type AuditLog } from "./audit/log.js";
import { type PolicyOutcome, type SubIntent, type TargetType, type IntentResult } from "./pcTypes.js";
import { runPeoplePlan, requestedPeopleFields } from './plan.js';
import type { PeopleConversation } from './context/conversation.js';
import { loadContactEvidence, type ContactEvidence } from './contact/evidence.js';
import { templateDraft } from './contact/draft.js';
import { resolveRequester, type IdentityStatus, type RequesterIdentity } from "./identity.js";
import type { Profile } from "./directory.js";
import type { ProfileMap } from "./profileStore.js";

export const RESPONDER_SYSTEM_PROMPT = `คุณคือ BOB ผู้ช่วยของ Builk One Group ตอบคำถามเรื่อง "ใครคือใคร / อยู่ทีมไหน / หัวหน้าคือใคร" จากทะเบียนพนักงาน
ตอบสั้น เป็นมิตร ภาษาไทย ลงท้าย "ครับ"
กติกาเด็ดขาด: ใช้เฉพาะข้อมูลใน FACTS ที่ส่งมาให้เท่านั้น ห้ามเพิ่มชื่อบุคคล อีเมล ตำแหน่ง ทีม หรือคุณสมบัติใด ๆ ที่ไม่มีใน FACTS เด็ดขาด
ถ้า FACTS ว่างให้บอกว่ายังไม่พบ`;

const MSG = {
  refuse: "ขอโทษครับ คำถามนี้ผมช่วยไม่ได้ — ผมไม่ให้ข้อมูลส่วนตัว การจัดอันดับบุคคล หรือรายชื่อทั้งบริษัทครับ 🙏",
  clarify: "ช่วยระบุให้ชัดขึ้นอีกนิดได้ไหมครับ เช่น ชื่อคน ชื่อทีม หรือหัวหน้าที่ต้องการทราบ 🙏",
  // Appended when results are inferred from Org/Sub Org rather than an approved tag.
  confirmHr:
    "\n\nℹ️ อันนี้ผมแนะนำจากข้อมูลทีม/ตำแหน่งในทะเบียนนะครับ อาจไม่แม่นทั้งหมด รบกวนยืนยันกับ HR อีกทีเพื่อความชัวร์ 🙏",
  // Identity failures — each says what went wrong, so the user isn't told their
  // question found nothing when the truth is BOB couldn't tell who was asking.
  identityNotFound:
    "ขอโทษครับ ผมยังจับคู่บัญชีของคุณกับทะเบียนพนักงานไม่ได้ เลยยังตอบคำถามเกี่ยวกับตัวคุณเองไม่ได้ 🙏 รบกวนสอบถาม HR เพื่อยืนยันอีเมลในทะเบียนได้เลยครับ",
  identityAmbiguous:
    "ขอโทษครับ ผมพบข้อมูลในทะเบียนที่ใช้อีเมลของคุณซ้ำกันมากกว่า 1 รายการ เลยยังไม่กล้าตอบเพราะอาจสลับคนได้ 🙏 รบกวนแจ้ง HR ให้ตรวจสอบทะเบียนอีกทีนะครับ",
  profileInactive:
    "ขอโทษครับ สถานะพนักงานของบัญชีนี้ในทะเบียนยังไม่พร้อมให้ผมตอบข้อมูลส่วนตัวครับ 🙏 รบกวนสอบถาม HR โดยตรงนะครับ",
  noSupervisor:
    "ทะเบียนยังไม่ระบุหัวหน้าที่ตรงกับคำถามครับ จึงยังยืนยันบุคคลให้ไม่ได้",
};

export interface PeopleDeps {
  getContacts?: (topic:string,directory:ProfileMap)=>Promise<ContactEvidence[]>;
  deterministicResponses?: boolean;
  intentLlm: LlmCall;
  responderLlm: LlmCall;
  getDirectory: () => Promise<ProfileMap>;
  getKnownNames: () => Promise<string[]>;
  /** self-resolution kill-switch (WP-01). false → self questions behave as before
   *  (no identity binding) while every other People answer keeps working. */
  selfEnabled?: boolean;
  /** published-snapshot freshness for the answer footer (WP-10.1). Omitted/failing →
   *  no footer, never a guessed date. */
  getMeta?: () => Promise<{ sourceUpdatedAt?: string; lastSyncedAt?: string } | null>;
  /** approved tags override; when omitted, derived from the directory's ownership
   *  column (empty until HR fills it → tag intents stay "coming soon"). */
  tags?: TagMap;
  /** employment-status gate; empty/omitted → serve everyone (inert). */
  employmentPolicy?: EmploymentPolicy;
  audit?: AuditLog;
  now?: Date;
}

/** Who is asking, and what was said just before. Typed and explicit — never read off
 *  global/request metadata, so one conversation's context cannot reach another's. */
export interface PeopleContext {
  conversation?: PeopleConversation;
  intent?: IntentResult;
  offset?: number;
  requester?: RequesterIdentity;
  /** recent turns of THIS conversation, for follow-ups ("เอาเฉพาะ tester"). Passed by
   *  the caller that owns the conversation scope; the connector holds no state. */
  history?: { role: "user" | "assistant"; content: string }[];
}

/**
 * "ข้อมูลทะเบียน ณ <date>" footer (WP-10.1). The sheet is edited on HR's schedule, so a
 * new joiner can legitimately be missing and a leaver can linger — saying when the
 * snapshot is from lets the reader judge that instead of trusting a stale roster.
 * No stamp → no footer. Never a guessed date.
 */
async function freshnessNote(deps: PeopleDeps): Promise<string> {
  if (!deps.getMeta) return "";
  try {
    const meta = await deps.getMeta();
    const iso = meta?.sourceUpdatedAt ?? meta?.lastSyncedAt;
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const shown = d.toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "numeric" });
    return `\n\n_ข้อมูลทะเบียน ณ ${shown}_`;
  } catch {
    return "";
  }
}

/** Why a turn produced no answer. `usedFallback` alone could not distinguish "the
 *  model couldn't parse the question" from "the person genuinely isn't in the
 *  registry" from "we couldn't tell who was asking" — so every no-result looked the
 *  same in a trace and none of them were actionable (WP-07). */
export type PeopleErrorStage =
  | "INTENT_FALLBACK"
  | "IDENTITY"
  | "POLICY_REFUSE"
  | "POLICY_CLARIFY"
  | "NO_RESULT"
  | "NEEDS_CLARIFICATION"
  | "NO_SUPERVISOR"
  | "RESPONDER_VALIDATION_FAILED";

export interface PeopleResult {
  conversation?: PeopleConversation;
  matchedEmails?: string[];
  requestCount?: number;
  completedRequests?: number;
  partialGroups?: boolean;
  text: string;
  outcome: PolicyOutcome;
  subIntent: SubIntent;
  resultCount: number;
  /** kept for backward compatibility with existing traces/dashboards; prefer the
   *  stage-specific flags below, which say WHICH stage degraded. */
  usedFallback: boolean;
  /** the extractor exhausted both attempts and returned the confidence-0 fallback. */
  intentFallback?: boolean;
  /** retrieval found nothing for a well-formed query. */
  retrievalFallback?: boolean;
  /** the responder's output was discarded (validation failed / empty / errored) and a
   *  deterministic template was shipped instead. */
  responderFallback?: boolean;
  /** why this turn ended where it did — every answerless turn has exactly one. */
  errorStage?: PeopleErrorStage;
  /** per-stage latency, so a slow turn points at a stage instead of a total. */
  stages?: { identityMs?: number; intentMs?: number; retrievalMs?: number; responderMs?: number };
  /** how identity binding went, for self questions only (WP-01/WP-07). Absent when
   *  the question wasn't about the asker or self-resolution is disabled. */
  identityOutcome?: IdentityStatus;
  /** pseudonymous requester id for telemetry — never the email. */
  identityKey?: string;
  targetType?: TargetType;
}

export async function handlePeopleQuery(
  query: string,
  deps: PeopleDeps,
  ctx: PeopleContext = {},
): Promise<PeopleResult> {
  return runPeoplePlan(query,deps,ctx,handleSinglePeopleQuery);
}

async function handleSinglePeopleQuery(
  query: string,
  deps: PeopleDeps,
  ctx: PeopleContext = {},
): Promise<PeopleResult> {
  const now = deps.now ?? new Date();
  const selfEnabled = deps.selfEnabled !== false;
  const stages: NonNullable<PeopleResult["stages"]> = {};

  const tIntent = Date.now();
  // History is what turns "เอาเฉพาะ tester" from an unanswerable fragment into
  // team=DX AND role=tester. The extractor always accepted one; nothing ever passed it.
  const intent = ctx.intent ?? await extractIntent(query, deps.intentLlm, { history: ctx.history });
  stages.intentMs = Date.now() - tIntent;

  const decision = evaluatePolicy({ queryText: query, intentResult: intent, requestedFields:intent.requestedFields });
  const isSelf = selfEnabled && intent.targetType === "SELF";

  let identityOutcome: IdentityStatus | undefined;
  let identityKeyOut: string | undefined;
  let matchedEmails: string[] = [];

  const finish = (
    text: string,
    resultCount = 0,
    usedFallback = false,
    extra: { errorStage?: PeopleErrorStage; responderFallback?: boolean; retrievalFallback?: boolean; partialGroups?: boolean } = {},
  ): PeopleResult => {
    deps.audit?.record({
      subIntent: intent.subIntent,
      policyOutcome: decision.outcome,
      resultCount,
      timestamp: now.getTime(),
    });
    return {
      text,
      outcome: decision.outcome,
      subIntent: intent.subIntent,
      resultCount,
      usedFallback,
      stages,
      matchedEmails,
      ...(extra.partialGroups !== undefined ? { partialGroups: extra.partialGroups } : {}),
      ...(intent.extractionFallback ? { intentFallback: true } : {}),
      ...(extra.retrievalFallback ? { retrievalFallback: true } : {}),
      ...(extra.responderFallback ? { responderFallback: true } : {}),
      ...(extra.errorStage ? { errorStage: extra.errorStage } : {}),
      ...(identityOutcome ? { identityOutcome } : {}),
      ...(identityKeyOut ? { identityKey: identityKeyOut } : {}),
      ...(intent.targetType ? { targetType: intent.targetType } : {}),
    };
  };

  if (decision.reason === 'blocked:personal_age') return finish('BOB ให้ข้อมูลอายุส่วนบุคคลจากทะเบียนไม่ได้ครับ',0,false,{errorStage:'POLICY_REFUSE'});
  if (decision.outcome === "REFUSE") return finish(decision.reason==='blocked:salary'
    ? 'ผมไม่เปิดเผยหรือเปรียบเทียบเงินเดือนของผู้อื่นครับ หากต้องการคุยเรื่องค่าตอบแทนของตัวเอง ลองเตรียมผลงาน ขอบเขตความรับผิดชอบ และสิ่งที่อยากขอปรับ เพื่อคุยกับหัวหน้าหรือ HR โดยไม่ต้องใช้เงินเดือนของคนอื่น ผมช่วยเรียบเรียงข้อความได้'
    : MSG.refuse, 0, false, { errorStage: "POLICY_REFUSE" });
  if (/รหัสพนักงาน|employee\s*(?:id|code)/i.test(query)) return finish('BOB ยังไม่ให้ข้อมูลรหัสพนักงานครับ กรุณาตรวจจากระบบพนักงานหรือติดต่อ HR',0,false,{errorStage:'POLICY_REFUSE'});
  if (/ลาออก(?:ไป)?(?:แล้ว|หรือยัง|รึยัง|ไหม|มั้ย)|ยัง(?:เป็นพนักงาน|ทำงานอยู่)(?:ไหม|มั้ย)|\b(?:has .+ resigned|still employed)\b/i.test(query))
    return finish('ทะเบียนที่ BOB ใช้ตอบยืนยันสถานะการจ้างของบุคคลไม่ได้ครับ กรุณาตรวจสอบกับ HR',0,false,{errorStage:'NO_RESULT'});
  if (intent.subIntent === 'TENURE' && !intent.searchParams.personRef && !isSelf && /^(?:ถาม(?:เรื่อง)?|สอบถาม)?\s*(?:อายุงาน|ทำงานมากี่ปีแล้ว)[\s?]*$/.test(query))
    return finish('ต้องการทราบอายุงานของคุณเองหรือของใครครับ?',0,false,{errorStage:'NEEDS_CLARIFICATION'});
  if (decision.outcome === "CLARIFY" || decision.outcome === "UNABLE_TO_DETERMINE") {
    // An unparseable question and a genuinely vague one both land here but are
    // different problems: one is a model/prompt failure, the other is the user.
    return finish(MSG.clarify, 0, true, {
      errorStage: intent.extractionFallback ? "INTENT_FALLBACK" : "POLICY_CLARIFY",
    });
  }

  // ALLOW — run retrieval over the live directory, minus anyone the employment
  // gate excludes (inert until HR fills the status column + configures it).
  const all = await deps.getDirectory();
  const directory = filterServable(all, deps.employmentPolicy ?? {});
  if (intent.contactKind === 'shared') {
    const evidence=await deps.getContacts?.(intent.searchParams.team??intent.searchParams.topic??'',directory)??[];
    const shared=evidence.filter(e=>e.sharedEmail);
    return shared.length?finish(shared.map(e=>`อีเมลกลาง: ${e.sharedEmail}\nอ้างอิง: ${e.sourceUrl}`).join('\n')):finish('ทะเบียนนี้มีอีเมลบุคคล แต่ยังไม่มีข้อมูลอีเมลกลางของแผนกที่ยืนยันได้ครับ หากต้องการรายชื่อสมาชิกและอีเมลงานของทีม ระบุชื่อทีมได้เลย',0,false,{errorStage:'NO_RESULT'});
  }
  if (intent.subIntent === 'TEAM_LIST') {
    const dimension=intent.dimension??'primary';
    const fields=dimension==='primary'?['org','subOrg'] as const:[dimension] as const;
    const lines=fields.map(f=>`${f==='org'?'Org (สังกัดหลัก)':f==='subOrg'?'Sub Org (ทีมย่อย)':f}:\n${[...new Set(Object.values(directory).map(p=>p[f]).filter(Boolean))].sort().map(n=>'• '+n).join('\n')}`);
    return finish(lines.join('\n\n')+await freshnessNote(deps));
  }

  // Bind the asker before retrieval when the question is about them. Each failure is
  // its own answer: telling someone "ไม่พบ" when we simply couldn't identify them is
  // the misleading behavior this WP exists to remove.
  let requester: Profile | undefined;
  if (isSelf) {
    const tId = Date.now();
    const res = resolveRequester({ servable: directory, all, identity: ctx.requester ?? {} });
    stages.identityMs = Date.now() - tId;
    identityOutcome = res.status;
    if (res.status === "SELF_RESOLVED") {
      requester = res.profile;
      identityKeyOut = res.key;
    } else {
      const msg =
        res.status === "IDENTITY_AMBIGUOUS"
          ? MSG.identityAmbiguous
          : res.status === "PROFILE_INACTIVE"
            ? MSG.profileInactive
            : MSG.identityNotFound;
      return finish(msg, 0, true, { errorStage: "IDENTITY" });
    }
  }

  const tags = deps.tags ?? tagMapFromDirectory(directory);
  const tRetrieval = Date.now();
  const response = retrieve({ intent: isSelf ? intent : { ...intent, targetType: undefined }, directory, tags, now, requester, offset:ctx.offset });
  matchedEmails = response.candidateIds;
  if (['OWNER_LOOKUP','EXPERT_FIND','EXPERIENCE_FIND','IDEA_CONNECT','TEAM_DISCOVERY'].includes(intent.subIntent) && (!response.totalMatches || response.inferred)) {
    const evidence=['OWNER_LOOKUP','TEAM_DISCOVERY'].includes(intent.subIntent)?await deps.getContacts?.(intent.searchParams.topic??'',directory)??[]:[];
    const answers:string[]=[];
    matchedEmails=[];
    for(const e of evidence){
      const contacts=retrieve({directory,now,intent:{subIntent:e.personEmail?'PERSON_LOOKUP':'TEAM_ROSTER',searchParams:e.personEmail?{personRef:e.personEmail}:{team:e.team},confidence:1}});
      if(!contacts.results.length)continue;
      matchedEmails.push(...contacts.candidateIds);
      const roster=contacts.results.map(r=>`${r.profile.displayName}${r.profile.nickname?` (${r.profile.nickname})`:''} — ${r.profile.email}`).join('\n');
      answers.push(`เอกสารระบุ: ${e.quote}\n${e.team?'สมาชิกทีมสำหรับติดต่อ (เอกสารไม่ได้ระบุผู้รับผิดชอบรายบุคคล):':'ช่องทางติดต่อ:'}\n${roster}\nอ้างอิง: ${e.sourceUrl}`);
    }
    if(answers.length)return finish(answers.join('\n\n')+await freshnessNote(deps),new Set(matchedEmails).size);
    // An explicit team can provide a coordination starting point, never proof
    // of expertise. Keep suggestions separate from approved ownership tags.
    const team=intent.searchParams.team??ctx.conversation?.requests[0]?.searchParams.team;
    if (team && ['EXPERT_FIND','EXPERIENCE_FIND','IDEA_CONNECT','TEAM_DISCOVERY'].includes(intent.subIntent)) {
      const roster=retrieve({directory,now,intent:{subIntent:'TEAM_ROSTER',searchParams:{team},confidence:1}});
      const leads=roster.results.filter(r=>/team lead|หัวหน้าทีม/i.test(r.profile.position??''));
      if (!roster.needsClarification && leads.length) {
        matchedEmails=leads.flatMap(r=>r.profile.email?[r.profile.email]:[]);
        return finish(`ยังไม่มีข้อมูลยืนยันความเชี่ยวชาญหรือจัดอันดับคนในเรื่องนี้ครับ ข้อเสนอสำหรับเริ่มประสานงาน: ลองถามหัวหน้าทีม ${team} ให้ช่วยชี้คนที่รับเรื่องได้\n${leads.map(r=>[r.profile.displayName,r.profile.position,r.profile.email].filter(Boolean).join(' — ')).join('\n')}\nนี่เป็นข้อเสนอจากตำแหน่งในทะเบียน ไม่ใช่การยืนยันว่าบุคคลนี้เชี่ยวชาญเรื่องที่ถาม`,leads.length);
      }
    }
    return finish('ยังไม่พบข้อมูลที่ยืนยันว่าใครรับผิดชอบหรือมีประสบการณ์ตรงเรื่องนี้ครับ หากทราบชื่อคนหรือทีม ผมช่วยค้นข้อมูลและอีเมลงานจากทะเบียนได้',0,false,{errorStage:'NO_RESULT'});
  }
  stages.retrievalMs = Date.now() - tRetrieval;

  if (response.noSupervisor) return finish(MSG.noSupervisor, 0, true, { errorStage: "NO_SUPERVISOR" });

  // The team term maps to more than one real team in the registry → ask which one.
  // Guessing here is how a confident wrong roster gets shipped (WP-05).
  if (response.needsClarification && response.clarifyOptions?.length) {
    const opts = response.clarifyOptions.map((o,i) => `${i+1}. ${o}`).join("\n");
    const question = response.clarificationKind === 'person' ? 'หมายถึงบุคคลใดครับ? ระบุชื่อเต็ม สังกัด หรือหมายเลขจากตัวเลือกได้เลย' : 'พบมากกว่า 1 ทีมที่ตรงกับที่ถามครับ หมายถึงทีมใด';
    return finish(`${question}\n${opts}`, 0, true, {
      errorStage: "NEEDS_CLARIFICATION",
    });
  }

  // A count question is answered from `totalMatches` with no rows and no LLM call,
  // so an empty `results` here is a real answer rather than a miss.
  if (response.totalMatches === 0) {
    if (response.teamHasNoMatchingRole) return finish(`พบทีม ${response.filtersApplied.team || response.filtersApplied.bu} แต่ไม่พบสมาชิกที่มีตำแหน่งตรงกับ ${intent.searchParams.role} ในทะเบียนครับ`,0,false,{errorStage:'NO_RESULT'});
    const target=[intent.searchParams.personRef,intent.searchParams.team,intent.searchParams.bu].filter(Boolean).join(' / ');
    if (!target && /(?:email|อีเมล|เมล).*(?:เขา|ด้วย)?/i.test(query)) return finish('หมายถึงอีเมลของใครหรือทีมไหนครับ? ระบุชื่อเพิ่มได้เลย',0,false,{errorStage:'NEEDS_CLARIFICATION'});
    if (!target && !isSelf && ['PERSON_LOOKUP', 'REPORTING_LINE', 'TENURE', 'TEAM_ROSTER'].includes(intent.subIntent)) {
      const question = intent.subIntent === 'TEAM_ROSTER' ? 'หมายถึงทีมไหนครับ? ระบุชื่อทีมหรือสังกัดได้เลย'
        : 'หมายถึงใครครับ? ระบุชื่อเต็มหรือชื่อเล่นพร้อมสังกัดได้เลย';
      return finish(question, 0, false, { errorStage: 'NEEDS_CLARIFICATION' });
    }
    return finish(target?`ยังไม่พบข้อมูลที่ตรงกับ ${target} ในทะเบียนครับ ลองระบุชื่อเต็มหรือ Org / Sub Org เพิ่มได้`:templateFallback([]), 0, true, { errorStage: "NO_RESULT", retrievalFallback: true });
  }
  if ((ctx.offset??0)>0 && !response.results.length) return finish('แสดงสมาชิกที่ตรงกับเงื่อนไขครบแล้วครับ',response.totalMatches);
  if(intent.subIntent==='CONTACT_HELP' && /ร่าง|draft/i.test(query) && response.results.length===1) return finish(`ร่างข้อความสำหรับตรวจและส่งเอง:\n${templateDraft(response.results[0]!,intent.searchParams.topic??'เรื่องงาน')}`,1);

  const knownNames = await deps.getKnownNames();
  const tResponder = Date.now();
  const composed = await compose({
    deterministic: deps.deterministicResponses,
    requestedFields: intent.requestedFields ?? requestedPeopleFields(query),
    results: response.results,
    query,
    llm: deps.responderLlm,
    knownNames,
    totalMatches: response.totalMatches,
    shownCount: response.shownCount,
    truncated: response.truncated,
    countOnly: response.countOnly,
    countGroups: response.countGroups,
    groupByPosition: intent.groupBy === 'position',
    filtersApplied: response.filtersApplied,
  });
  stages.responderMs = Date.now() - tResponder;

  // Inferred (Org/Sub Org guess) → append the "confirm with HR" note.
  const base = response.inferred ? composed.text + MSG.confirmHr : composed.text;
  const relation = intent.subIntent==='REPORTING_LINE' ? (intent.supervisorLevel===2?'หัวหน้าที่ดูแลภาพรวม (Supervisor 2)':'หัวหน้าโดยตรง (Supervisor 1)')+'\n' : '';
  const text = relation + base + (await freshnessNote(deps));
  return finish(text, response.totalMatches, composed.usedFallback, {
    partialGroups: response.countGroups?.some(g => g.count === null) ||
      response.results.some(r => intent.requestedFields?.some(f => r.profile[f as keyof typeof r.profile] == null || r.profile[f as keyof typeof r.profile] === '')),
    responderFallback: composed.usedFallback,
    // A discarded responder output is an answer we still shipped, but it's the signal
    // that the model is fighting the retrieval result — worth seeing in a trace.
    ...(composed.usedFallback && composed.reason && composed.reason !== "deterministic_count"
      ? { errorStage: "RESPONDER_VALIDATION_FAILED" as const }
      : {}),
  });
}

// ── Real wiring for the /people command ───────────────────────────────────

/** Audit accumulates in-memory per warm instance (resets on cold start) — fine
 *  for a low-volume admin shadow; a durable sink can come at pilot. */
const sharedAudit = createAuditLog();

/** Records one LLM call as a Langfuse generation. Injected so the connector stays
 *  unit-testable and so obs wiring lives at the call site (WP-07). */
export type GenRecorder = (gen: LFGeneration) => void;

/**
 * @param recordGeneration when supplied, the intent + responder calls are logged as
 * child generations. Without this, PEOPLE turns carried no generation at all, so
 * their tokens and cost were invisible to `/insight` — PEOPLE looked nearly free
 * while being the only category running two uninstrumented LLM calls.
 */
export function defaultPeopleDeps(recordGeneration?: GenRecorder): PeopleDeps {
  /**
   * Wrap a callLLM invocation: fetch the prompt (Langfuse `production`, falling back
   * to prompts/fallback/<name>.txt), call, and record the generation.
   *
   * `promptName` makes these editable without a deploy, like the router/HR prompts.
   * The inline constants remain the compiled-in last resort and are the source the
   * fallback files were generated from, so a Langfuse outage degrades to today's
   * exact behavior rather than an error.
   */
  const instrumented = (
    name: string,
    promptName: string,
    inlinePrompt: string,
    model: string,
    maxTokens: number,
    temperature: number,
  ): LlmCall =>
    async (user) => {
      let systemPrompt = applySystemPolicy(promptName, inlinePrompt);
      let version = "inline";
      try {
        const p = await getPrompt(promptName);
        systemPrompt = p.text;
        version = p.version;
      } catch {
        // getPrompt only throws if the fallback file is missing too — keep the answer.
      }
      const r = await callLLM({
        model,
        effort: modelSettings(name === 'people:intent' ? 'PEOPLE_INTENT' : 'PEOPLE').effort,
        systemPrompt,
        messages: [{ role: "user", content: user }],
        maxTokens,
        temperature,
      });
      recordGeneration?.({
        name,
        model,
        version,
        input: user,
        output: r.text,
        latencyMs: r.latencyMs,
        usage: {
          input: r.usage.inputTokens,
          output: r.usage.outputTokens,
          total: r.usage.inputTokens + r.usage.outputTokens,
          totalCost: r.costUsd,
        },
        metadata: { systemPolicyVersion: SYSTEM_POLICY_VERSION, requestedEffort: r.requestedEffort, effectiveEffort: r.effectiveEffort,
          actualModel: r.actualModel, provider: r.provider, finishReason: r.finishReason, reasoningTokens: r.usage.reasoningTokens },
      });
      return r.text;
    };

  const intentLlm = instrumented("people:intent", "people-intent-v2", INTENT_SYSTEM_PROMPT, env.MODEL_PEOPLE_INTENT, 2200, 0);
  // good Thai composing; only reached for answers that actually need phrasing —
  // counts and rosters are templated (WP-03).
  const responderLlm = instrumented("people:responder", "people-responder", RESPONDER_SYSTEM_PROMPT, env.MODEL_PEOPLE, 800, 0.3);

  return {
    intentLlm,
    getContacts:loadContactEvidence,
    deterministicResponses: true,
    responderLlm,
    getDirectory: getActiveDirectory,
    getKnownNames: getDirectoryNames,
    // tags omitted → derived from the directory ownership column each request.
    employmentPolicy: employmentPolicyFromEnv(env),
    selfEnabled: env.PEOPLE_SELF_ENABLED !== "0",
    getMeta: getDirectoryMeta,
    audit: sharedAudit,
  };
}
