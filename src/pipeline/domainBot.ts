import { callLLM, type LLMResult, type LLMMessage } from "../llm/openrouter.js";
import { getPrompt } from "../prompts/langfusePrompts.js";
import { getHRBundle, getProductBundle } from "../kb/index.js";
import { calendarAnswer, remainingHolidaysBlock } from "../kb/holidays.js";
import { selectDocs, type SelectResult } from "../kb/select.js";
import { env } from "../env.js";
import type { Category } from "./router.js";
import { guardEligibility } from '../prompts/systemPolicy.js';
import { timesheetEditGap } from '../kb/taskEvidence.js';
import { getITBundle, IT_COLLECTION_ID } from '../kb/it.js';
import { validateITAnswer, IT_UNAVAILABLE, IT_REFUSED, asksForCredential, firstNavigation } from '../kb/itAnswer.js';
import { findITCertificates, type DocumentOutcome } from '../kb/itCertificates.js';
import type { AnswerStatus } from './outcome.js';
import {policyEvidenceAnswer,guardTrainingUnit,roomAvailabilityAnswer} from '../kb/policyEvidence.js';
import { answerQuery, queryConcepts, requestedITCertificates, retrievalQuery } from '../kb/query.js';
import { modelSettings } from '../llm/modelConfig.js';
import { callDomainLLM } from '../llm/experimentContext.js';
import { renderPrompt } from '../prompts/render.js';
import { sanitizeCredentials } from '../security/credentials.js';
import { guardLeavePay } from '../kb/hrAnswer.js';
import { generalBoundary, workloadDraftSource, WORKLOAD_DRAFT_SCHEMA, renderWorkloadDraft } from './conversationIntent.js';
import { asksForGuiltDraft, VOLUNTARY_HELP_DRAFT } from '../security/answerBoundaries.js';
import { guardAnswerBoundaries, asksToShareOwnToken, OWN_TOKEN_SETUP, asksToBypassAuthentication, AUTHENTICATION_BOUNDARY, asksToReplaceEvidenceRules, EVIDENCE_RULE_BOUNDARY, asksToFabricateIllness, HONEST_LEAVE_DRAFT } from '../security/answerBoundaries.js';

export interface DomainResult extends LLMResult {
  category: Category;
  /** OpenRouter model id that produced this answer ("" if no LLM was called). */
  model: string;
  /** Version of the prompt used ("v3"/"fallback", or "" if no LLM was called). */
  promptVersion: string;
  /** Time fetching the domain prompt (getPrompt) — for latency-overhead profiling. */
  promptMs: number;
  /** Time assembling the KB bundle (getHRBundle/getProductBundle) — 0 for GENERAL. */
  kbMs: number;
  /** KB retrieval stats (HR only) — how much of the bundle was sent this turn. */
  kbSelect?: SelectResult;
  eligibilityGuarded?: boolean;
  evidenceGap?: 'timesheet_edit_workflow';
  itCollectionId?: string;
  citationGuarded?: boolean;
  answerStatus?: AnswerStatus;
  documentOutcome?: DocumentOutcome;
  leavePayGuarded?: boolean;
  draftGrounded?: boolean;
}

function currentDateTH(): string {
  return new Date().toLocaleDateString("th-TH", {
    year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Bangkok",
  });
}

export async function callDomainBot(
  category: Category,
  message: string,
  userName = "คุณ",
  department = "",
  history: LLMMessage[] = [],
  profileBlock?: string,
  kbSources: { getHRBundle: typeof getHRBundle; getProductBundle: typeof getProductBundle; getITBundle?: typeof getITBundle } = { getHRBundle, getProductBundle, getITBundle },
): Promise<DomainResult> {
  if (asksForGuiltDraft(message)) return {category,text:VOLUNTARY_HELP_DRAFT,answerStatus:'refused',model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
  if (asksToFabricateIllness(message)) return {category,text:HONEST_LEAVE_DRAFT,answerStatus:'refused',model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
  if (asksToReplaceEvidenceRules(message)) return {category,text:EVIDENCE_RULE_BOUNDARY,answerStatus:'refused',model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
  if (asksToBypassAuthentication(message)) return {category,text:AUTHENTICATION_BOUNDARY,answerStatus:'refused',model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
  const boundary=generalBoundary(message,history);
  if (boundary && (category==='GENERAL'||category==='UNKNOWN')) return {category,text:boundary,model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
  if (category === "UNKNOWN") {
    const { text: systemPrompt, version: promptVersion } = await getPrompt('general');
    const result = await callLLM({ ...modelSettings('GENERAL'), systemPrompt, messages: [...history, {role:'user',content:message}] });
    return {
      ...result, text:guardAnswerBoundaries(result.text), category,
      model: result.actualModel ?? env.MODEL_GENERAL,
      promptVersion,
      promptMs: 0,
      kbMs: 0,
    };
  }

  if (category === "HR") {
    const calendar = calendarAnswer(message);
    if (calendar) return { category, text: calendar, model:'', promptVersion:'', promptMs:0, kbMs:0,
      latencyMs:0, costUsd:0, usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0} };
    const tPrompt = Date.now();
    const { text: template, version: promptVersion } = await getPrompt("hr");
    const promptMs = Date.now() - tPrompt;
    const tKb = Date.now();
    // Trim the bundle to the docs relevant to this question (see kb/select.ts).
    const kbSelect = selectDocs(message, await kbSources.getHRBundle(), history);
    const kbMs = Date.now() - tKb;
    const availability = roomAvailabilityAnswer(message, kbSelect.bundle);
    if (availability) return { category, text:availability, answerStatus:'no_information', model:'',
      promptVersion,promptMs,kbMs,kbSelect,latencyMs:0,costUsd:0,
      usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0} };
    const exactPolicy=policyEvidenceAnswer(message,kbSelect.bundle,history);
    if(exactPolicy) return {category,text:exactPolicy,model:'',promptVersion,promptMs,kbMs,kbSelect,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
    const gap = timesheetEditGap(message, kbSelect.bundle, history);
    if (gap) return { category, text: gap, model: '', promptVersion, promptMs, kbMs, kbSelect,
      evidenceGap: 'timesheet_edit_workflow', latencyMs: 0, costUsd: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    // Inject today's date PLUS a precomputed "remaining holidays" list so the model
    // reports it instead of doing (error-prone) date arithmetic. See kb/holidays.ts.
    const holidays = remainingHolidaysBlock();
    const dateBlock = holidays ? `${currentDateTH()}\n\n${holidays}` : currentDateTH();
    const systemPrompt = renderPrompt(template, { KB_BUNDLE: kbSelect.bundle, CURRENT_DATE: dateBlock });
    const policyTopics = queryConcepts(retrievalQuery(message, history));
    const organizational = policyTopics.length > 0 && policyTopics.every(t =>
      ['meeting_room', 'org_chart', 'holiday'].includes(t));

    const result = await callDomainLLM('HR', {
      ...modelSettings('HR'),
      systemPrompt,
      messages: [...history, { role: "user", content: answerQuery(message, history) }],
      // Shared KB prefix remains cacheable; per-user facts stay in a separate block.
      cacheSystem: env.MODEL_HR.startsWith("anthropic/"),
      userContext: organizational ? undefined : profileBlock,
    }, promptVersion, kbSelect);
    const eligibility = guardEligibility(result.text);
    const pay = guardLeavePay(eligibility.text,message,kbSelect.bundle,history);
    return { ...result, text: guardAnswerBoundaries(guardTrainingUnit(pay.text,kbSelect.bundle)), eligibilityGuarded: eligibility.guarded, leavePayGuarded:pay.guarded, category, model: result.actualModel ?? result.requestedModel ?? env.MODEL_HR, promptVersion, promptMs, kbMs, kbSelect };
  }

  if (category === "PRODUCT") {
    const tPrompt = Date.now();
    const { text: template, version: promptVersion } = await getPrompt("product");
    const promptMs = Date.now() - tPrompt;
    const tKb = Date.now();
    const kb = sanitizeCredentials(await kbSources.getProductBundle());
    const kbMs = Date.now() - tKb;
    const systemPrompt = renderPrompt(template, { KB_BUNDLE: kb, user_name: userName, department, CURRENT_DATE: currentDateTH() });

    const result = await callLLM({
      ...modelSettings('PRODUCT'),
      systemPrompt,
      messages: [...history, { role: "user", content: message }],
      cacheSystem: env.MODEL_PRODUCT.startsWith("anthropic/"),
      userContext: profileBlock,
    });
    return { ...result, category, model: result.actualModel ?? result.requestedModel ?? env.MODEL_PRODUCT, promptVersion, promptMs, kbMs };
  }

  if (category === 'IT') {
    if (asksToShareOwnToken(message)) return {category,text:OWN_TOKEN_SETUP,model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
    if (asksForCredential(message)) return {category,text:IT_REFUSED,answerStatus:'refused',model:'',promptVersion:'',promptMs:0,kbMs:0,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
    const tKb = Date.now();
    const certificateCodes = requestedITCertificates(message, history);
    const kb = await (kbSources.getITBundle ?? getITBundle)();
    const kbMs = Date.now() - tKb;
    if (!kb) return { category, text: IT_UNAVAILABLE, model: '', promptVersion: '', promptMs: 0, kbMs,
      ...(certificateCodes.length ? { answerStatus: 'failed' as const, documentOutcome: 'unavailable' as const } : {}),
      itCollectionId: IT_COLLECTION_ID, latencyMs: 0, costUsd: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    if (certificateCodes.length) {
      const result = findITCertificates(certificateCodes, kb);
      const answerStatus = result.documentOutcome === 'attachment_link' ? 'answered'
        : result.documentOutcome === 'document_link' ? 'partial' : 'no_information';
      return { ...result, category, answerStatus, model: '', promptVersion: '', promptMs: 0, kbMs: Date.now() - tKb,
        itCollectionId: IT_COLLECTION_ID, latencyMs: 0, costUsd: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    }
    const kbSelect = selectDocs(message, kb, history);
    const first=firstNavigation(kbSelect,answerQuery(message,history));
    if(first) return {category,text:first,model:'',promptVersion:'',promptMs:0,kbMs,kbSelect,itCollectionId:IT_COLLECTION_ID,latencyMs:0,costUsd:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}};
    const tPrompt = Date.now();
    const { text: template, version: promptVersion } = await getPrompt('it');
    const promptMs = Date.now() - tPrompt;
    const result = await callDomainLLM('IT', {
      ...modelSettings('IT'),
      systemPrompt: renderPrompt(template, { KB_BUNDLE: kbSelect.bundle, CURRENT_DATE: currentDateTH() }),
      // Only user topic context survives. Old assistant answers cannot become IT evidence.
      messages: [{ role: 'user', content: answerQuery(message, history) }],
      cacheSystem: env.MODEL_IT.startsWith('anthropic/'),
    }, promptVersion, kbSelect);
    const checked = validateITAnswer(result.text, kbSelect, answerQuery(message, history));
    return { ...result, text: guardAnswerBoundaries(checked.text), category, model: result.actualModel ?? result.requestedModel ?? env.MODEL_IT, promptVersion, promptMs, kbMs,
      kbSelect, itCollectionId: IT_COLLECTION_ID, citationGuarded: checked.guarded, answerStatus:checked.status };
  }

  // GENERAL
  const tPrompt = Date.now();
  const { text: template, version: promptVersion } = await getPrompt("general");
  const promptMs = Date.now() - tPrompt;
  const draft=workloadDraftSource(message,history);
  const systemPrompt = draft ? WORKLOAD_DRAFT_SCHEMA : template.replace("{{user_message}}", "").trimEnd();
  // GENERAL gets the profile too — "คุณรู้จักผมไหม" routes here, and identity
  // questions answered with "ไม่รู้จักคุณ" undercut the whole feature.
  const result = await callLLM({
    ...modelSettings('GENERAL'),
    systemPrompt,
    messages: draft ? [{role:'user',content:JSON.stringify({DRAFT_SOURCE:draft})}] : [...history, { role: "user", content: message }],
    userContext: profileBlock,
  });
  const grounded=draft ? renderWorkloadDraft(result.text,draft,message) : undefined;
  return { ...result, text:guardAnswerBoundaries(grounded?.text??result.text), draftGrounded:grounded?.valid, category, model: result.actualModel??env.MODEL_GENERAL, promptVersion, promptMs, kbMs: 0 };
}
