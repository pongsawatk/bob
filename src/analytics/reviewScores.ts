import type { FeedbackScore } from './answerReview.js';
import type { LangfuseCreds, Window } from './langfuse.js';

interface ScorePage {
  data: Array<{
    subject?: { kind: string; id: string };
    name: string; value: unknown; timestamp: string; source: string;
  }>;
  meta: { cursor?: string | null };
}

/** Scores v3 returns a typed value and a subject instead of a flat traceId. */
export async function fetchReviewScores(creds: LangfuseCreds, window: Window, request = fetch): Promise<FeedbackScore[]> {
  const scores: FeedbackScore[] = [];
  const authorization = 'Basic ' + Buffer.from(creds.publicKey + ':' + creds.secretKey).toString('base64');
  const query = new URLSearchParams({
    name: 'user-feedback,answer-review', fields: 'subject', limit: '100',
    fromTimestamp: new Date(window.fromMs).toISOString(), toTimestamp: new Date(window.toMs).toISOString(),
  });
  const seen = new Set<string>();
  for (;;) {
    const res = await request(creds.host.replace(/\/$/, '') + '/api/public/v3/scores?' + query, { headers: { authorization } });
    if (!res.ok) throw new Error('Scores HTTP ' + res.status);
    const body = await res.json() as ScorePage;
    if (!Array.isArray(body.data) || !body.meta) throw new Error('Incomplete score page');
    for (const { subject, name, value, timestamp, source } of body.data) {
      if (subject?.kind !== 'trace' || !subject.id) continue;
      const ts = Date.parse(timestamp);
      if (!(ts >= window.fromMs && ts < window.toMs)) continue;
      const base = { traceId: subject.id, timestamp, name };
      if (name === 'answer-review' && source === 'ANNOTATION' && typeof value === 'string')
        scores.push({ ...base, stringValue: value });
      if (name === 'user-feedback' && (typeof value === 'number' || typeof value === 'boolean'))
        scores.push({ ...base, value: Number(value) });
    }
    const cursor = body.meta.cursor;
    if (!cursor) return scores;
    if (typeof cursor !== 'string' || seen.has(cursor)) throw new Error('Invalid score cursor');
    seen.add(cursor);
    query.set('cursor', cursor);
  }
}
