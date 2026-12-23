import { createHash } from 'node:crypto';
import { getRedis } from '../../store/redis.js';
import type { IntentResult } from '../pcTypes.js';
import { queryConcepts } from '../../kb/query.js';

export interface PeopleConversation {
  version: 1;
  at: number;
  requests: IntentResult[];
  /** References only. Every next turn resolves again against the current directory. */
  shown: string[];
  pending: string[];
  pendingRequest?: IntentResult;
  /** Only set for a field question with no person, never for a list of candidates. */
  awaitingSubject?: boolean;
  served: number;
}
const TTL = 30 * 60;
export function peopleContextKey(userId: string, sessionId: string): string {
  return 'bob:people:context:v1:' + createHash('sha256').update(JSON.stringify([userId,sessionId])).digest('hex');
}
export async function readPeopleConversation(userId?: string, sessionId?: string): Promise<PeopleConversation | undefined> {
  if (!userId || !sessionId) return;
  try {
    const state = await getRedis()?.get<PeopleConversation>(peopleContextKey(userId,sessionId));
    if (state?.version === 1 && Date.now() - state.at < TTL * 1000 && state.requests.length <= 4) return state;
  } catch { /* Missing context must never lead to a guessed person. */ }
}
export async function writePeopleConversation(userId: string | undefined, sessionId: string | undefined, state?: PeopleConversation): Promise<void> {
  if (!userId || !sessionId) return;
  try {
    const redis = getRedis();
    if (state) await redis?.set(peopleContextKey(userId,sessionId),state,{ ex: TTL });
    else await redis?.del(peopleContextKey(userId,sessionId));
  } catch { /* The next turn can ask again if the context store is unavailable. */ }
}

const fresh = (state: PeopleConversation): boolean => Date.now() - state.at < TTL * 1000;

/** The field question BOB is still waiting to hear a subject for, if it is recent. */
export function pendingSubjectRequest(state?: PeopleConversation): IntentResult | undefined {
  if (!state?.awaitingSubject || !fresh(state) || state.requests.length !== 1 || state.pending.length || state.shown.length) return;
  const request = state.pendingRequest;
  return request?.targetType === 'UNKNOWN' && !Object.keys(request.searchParams).length ? request : undefined;
}

export function confirmsSelf(query: string, state?: PeopleConversation): boolean {
  return !!pendingSubjectRequest(state) &&
    /^(?:ของ\s*)?(?:ผม|ฉัน|ดิฉัน|เรา|ตัวเอง)(?:เอง|ไง)*(?:\s|ครับ|ค่ะ|คะ|นะ|[.!?])*$/u.test(query.trim());
}

/** The one person the last answer was about. A roster, a list of candidates, or a
 * supervisor answer (employee or supervisor?) leaves the subject open, so ask. */
export function confirmedSubject(state?: PeopleConversation): Pick<IntentResult, 'targetType' | 'searchParams'> | undefined {
  const request = state?.requests[0];
  if (!state || !request || !fresh(state) || state.requests.length !== 1 || state.pending.length || state.pendingRequest ||
      state.shown.length !== 1 || state.served !== 1 || !['PERSON_LOOKUP', 'TENURE'].includes(request.subIntent)) return;
  return request.targetType === 'SELF' ? { targetType: 'SELF', searchParams: {} }
    : { targetType: 'NAMED_PERSON', searchParams: { personRef: state.shown[0]! } };
}

/** Only short, recognizable references may bypass a redundant router clarification. */
export function isPeopleFollowUp(query: string, state?: PeopleConversation): boolean {
  query=query.replace(/ขอ\s+/g,'ขอ').replace(/\s+ด้วย/g,'ด้วย');
  if (!state || query.length > 160) return false;
  if (state.awaitingSubject) return confirmsSelf(query, state);
  if (queryConcepts(query).length) return false;
  if (/^เรียง(?:ตาม|จาก)?\s*อายุงาน/.test(query.trim())) return true;
  return /^(?:มีใครบ้าง|ใครบ้าง|ขอ(?:ราย)?ชื่อ(?:ด้วย)?|ขอ(?:อีเมล|อีเมล์|เมล|เมล์|email|e-mail)(?:ด้วย)?|ดูต่อ|มี(?:คนอื่น|อีก)|คน(?:ที่|แรก|สุดท้าย|\s)|เอา(?:คน|เฉพาะ)|ไม่ใช่|แล้ว.{1,50}(?:ล่ะ|ละ)|หัวหน้า(?:ของ)?(?:เขา|คนนี้)|แล้วใครดูแลภาพรวม)/i.test(query.trim())
    || (!!state.pending.length && /^(?:IT|HR|คน|ฝั่ง|ทีม|แผนก|[1-5](?:\s|$))/i.test(query.trim()));
}
