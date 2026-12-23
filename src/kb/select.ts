// Per-question KB retrieval: trim the large HR bundle down to the docs relevant
// to THIS question, instead of sending all ~48K chars every turn. This attacks the
// root cause of HR latency/cost (huge context) while staying robust:
//   • every doc participates by lexical score — a doc added to Outline later is
//     selected automatically, no mapping/router change (the "add KB later" concern)
//   • broad questions ("สวัสดิการมีอะไรบ้าง") or no lexical signal → return the FULL
//     bundle, so we never silently drop relevant content (catch-all)
//   • deterministic: same question → same subset → still cacheable
//
// Scoring is character n-gram overlap (no Thai word segmentation needed).

import { canonicalQuery, retrievalQuery, queryConcepts, type QueryTurn } from './query.js';
import { sanitizeCredentials } from '../security/credentials.js';
const SEP = "\n\n---\n\n";

// Tunables. Conservative on the first cut — prove quality holds (via run-eval),
// then lower the budget for more savings.
const BUDGET_CHARS = 18_000; // ~1/3 of the full HR bundle
const MIN_DOCS = 2;
const TITLE_WEIGHT = 3; // a hit in the title counts more than in the body

// Broad questions without a topic use the full bundle. Topic-specific lists
// retain relevant chapters and their explicit references.
// "ได้บ้าง" / "อะไรบ้าง" / "กี่ประเภท" are the common enumerate markers.
const BROAD = /อะไร\S{0,6}บ้าง|มีอะไร|ได้บ้าง|บ้างไหม|กี่ประเภท|ประเภท(ไหน|ใด|อะไร)|ทั้งหมด|ทุกอย่าง|ทุกประเภท|สรุป(ให้|มา|ทั้ง)?|รายการ|list|overview|ภาพรวม/i;

/** A document that states the company's own details, not one that mentions invoices. */
const COMPANY_RECORD = /^\s*\|\s*ที่อยู่บริษัท\s*\||เลข(?:ประจำตัว)?ผู้เสียภาษี(?:อากร)?[^\d\n]{0,20}\d/m;
const evidenceConcepts = (block: string): string[] => [
  ...queryConcepts(block).filter(c => c !== 'company_billing'),
  ...(COMPANY_RECORD.test(block) ? ['company_billing'] : []),
];

function norm(s: string): string {
  return canonicalQuery(s).replace(/[^฀-๿a-z0-9]/g, "");
}

function ngrams(s: string, n = 3): Set<string> {
  const t = norm(s);
  const set = new Set<string>();
  for (let i = 0; i + n <= t.length; i++) set.add(t.slice(i, i + n));
  return set;
}

function overlap(q: Set<string>, doc: Set<string>): number {
  let c = 0;
  for (const g of q) if (doc.has(g)) c++;
  return c;
}

export interface SelectResult {
  bundle: string;
  selected: number;
  total: number;
  chars: number;
  fullChars: number;
  mode: "full" | "broad" | "retrieved";
  sources?: Array<{ title: string; url?: string }>;
  contextUsed?: boolean;
  referencedDocuments?: number;
  budgetExceeded?: boolean;
}

/** Pick the question-relevant subset of an assembled KB bundle (split on SEP). */
export function selectDocs(question: string, fullBundle: string, history: readonly QueryTurn[] = []): SelectResult {
  fullBundle = sanitizeCredentials(fullBundle);
  const blocks = fullBundle.split(SEP).filter(Boolean);
  const fullChars = fullBundle.length;
  const query = retrievalQuery(question, history);
  const sources = (bs: string[]) => bs.map(b => ({ title: b.split('\n')[0]!.replace(/^##\s*/, ''), url: /แหล่งอ้างอิง:\s*(https?:\/\/\S+)/.exec(b)?.[1] }));
  const base = { total: blocks.length, fullChars, contextUsed: query !== canonicalQuery(question) };
  const asked = queryConcepts(query);
  // An address requested for an invoice is the registered company record, not the
  // directions to the office. Without such a record, keep the ordinary selection.
  const billing = asked.includes('company_billing') && blocks.some(b => COMPANY_RECORD.test(b));
  const concepts = asked.filter(c => c === 'company_billing' ? billing : !(billing && c === 'address' && !/เดินทาง/.test(query)));
  // Keep complete policy documents and their explicit references for these
  // narrow lookups. This also keeps the returned set small on short KB bundles.
  const focused = concepts.length > 0 && concepts.every(c =>
    ['uniform', 'overtime', 'meeting_room', 'org_chart', 'company_billing'].includes(c)) &&
    blocks.some(b => evidenceConcepts(b).some(c => concepts.includes(c)));

  // Already small, or an unscoped broad question → use everything.
  if (!focused && fullChars <= BUDGET_CHARS)
    return { bundle: fullBundle, selected: blocks.length, chars: fullChars, mode: "full", sources: sources(blocks), ...base };
  if (BROAD.test(question) && queryConcepts(query).length === 0)
    return { bundle: fullBundle, selected: blocks.length, chars: fullChars, mode: "broad", sources: sources(blocks), ...base };

  const qg = ngrams(query);
  const terms=[...new Set(query.match(/[a-z][a-z0-9_.-]{2,}/gi)??[])].filter(t=>!['the','for','with','how','what','and','can','you'].includes(t.toLowerCase()));
  // A prior citation is a locator only. Re-read the actual document from the
  // current bundle and require the same topic before giving it priority.
  const preceding = history.at(-1);
  const priorUrls = new Set(base.contextUsed && preceding?.role === 'assistant'
    ? preceding.content.match(/https?:\/\/[^\s)\]>]+/g) : []);
  const scored = blocks.map((b, i) => {
    const titleLine = b.split("\n", 1)[0] || "";
    // Explicit topic in a title outranks generic shared words such as สวัสดิการ.
    const topicHits = queryConcepts(titleLine).filter(c => concepts.includes(c)).length;
    const bodyHits = evidenceConcepts(b).filter(c => concepts.includes(c)).length;
    const technicalHits=terms.filter(t=>canonicalQuery(b).includes(t.toLowerCase())).length;
    const source = /แหล่งอ้างอิง:\s*(https?:\/\/\S+)/.exec(b)?.[1];
    const verifiedPrior = bodyHits && source && priorUrls.has(source) ? 2000 : 0;
    const score = verifiedPrior + 1000 * topicHits + 200 * technicalHits + 100 * bodyHits + overlap(qg, ngrams(b)) + TITLE_WEIGHT * overlap(qg, ngrams(titleLine));
    return { b, i, score, bodyHits, topicHits };
  });

  // No lexical signal at all → don't guess, send the full bundle (safe).
  if (scored.every((s) => s.score === 0))
    return { bundle: fullBundle, selected: blocks.length, chars: fullChars, mode: "full", sources: sources(blocks), ...base };

  // Highest score first (stable tie-break by original order).
  scored.sort((a, b) => b.score - a.score || a.i - b.i);

  const picked: typeof scored = [];
  let chars = 0;
  for (const s of scored) {
    if (focused && !s.bodyHits) continue;
    if (BROAD.test(question) && concepts.length && !s.bodyHits && !s.topicHits) continue;
    if (picked.length >= MIN_DOCS && chars + s.b.length > BUDGET_CHARS) continue;
    picked.push(s);
    chars += s.b.length;
  }
  // Follow explicit references, preserving entire documents and their exceptions.
  const initial = picked.length;
  const seen = new Set(picked.map(p => p.i));
  const hasTitleMatch=picked.some(p=>p.topicHits>0);
  for (let depth = 0; depth < 2; depth++) {
    // An index/contents page mentions every chapter. Follow references from
    // topic-matched documents when present so that index cannot pull all KB in.
    // The company record sits on such an index, so never follow it for billing.
    const bodies = picked.filter(p=>(!hasTitleMatch||p.topicHits>0) && !(billing && COMPANY_RECORD.test(p.b))).map(p => p.b.split('\n').slice(2).join('\n')).join('\n');
    const chapters = new Set([...bodies.matchAll(/(?:หมวด|บท)(?:ที่)?\s*(\d+)/g)].map(m => m[1]));
    const additions = scored.filter(s => !seen.has(s.i) && (
      [...s.b.split('\n')[0]!.matchAll(/(?:หมวด|บท)(?:ที่)?\s*(\d+)/g)].some(m => chapters.has(m[1])) ||
      (/แหล่งอ้างอิง:\s*(https?:\/\/\S+)/.exec(s.b)?.[1] && bodies.includes(/แหล่งอ้างอิง:\s*(https?:\/\/\S+)/.exec(s.b)![1]!))
    ));
    if (!additions.length) break;
    for (const s of additions) { seen.add(s.i); picked.push(s); chars += s.b.length; }
  }
  // Restore document order for a stable, readable bundle (and stable cache key).
  picked.sort((a, b) => a.i - b.i);
  return {
    bundle: picked.map((p) => p.b).join(SEP),
    selected: picked.length,
    chars: picked.map(p => p.b).join(SEP).length,
    mode: BROAD.test(question) ? 'broad' : 'retrieved',
    referencedDocuments: picked.length - initial,
    budgetExceeded: chars > BUDGET_CHARS,
    sources: sources(picked.map(p => p.b)),
    ...base,
  };
}
