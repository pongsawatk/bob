import { IT_COLLECTION_URL } from './it.js';
import { isoNumbers } from './query.js';
import { selectDocs } from './select.js';

export type DocumentOutcome = 'attachment_link' | 'document_link' | 'not_found' | 'unavailable';

export function findITCertificates(codes: string[], bundle: string) {
  const lookup = selectDocs('', bundle);
  const blocks = lookup.bundle.split('\n\n---\n\n');
  const origin = new URL(IT_COLLECTION_URL).origin;
  const documents = lookup.sources?.flatMap((source, index) => {
    if (!/^ISO & Certificates \/ /i.test(source.title) || !source.url) return [];
    if (!source.url.startsWith(origin + '/') || !/^\/doc\/[\w-]+$/.test(source.url.slice(origin.length))) return [];
    return [{ ...source, url: source.url, index, codes: isoNumbers(source.title) }];
  }) ?? [];

  const results = codes.map(code => {
    const matches = documents.filter(doc => doc.codes.some(n => n === code || n.startsWith(code + '-')));
    const lines = matches.map(doc => {
      const targets = blocks[doc.index]!.matchAll(/\[(?:[^\]\n]+)\.pdf\]\(\s*<?([^\s)>]+)>?\s*\)/gi);
      const urls = new Set<string>();
      for (const match of targets) {
        const target = match[1]!;
        const path = target.startsWith(origin + '/') ? target.slice(origin.length) : target;
        if (/^\/api\/attachments\.redirect\?id=[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(path)) urls.add(origin + path);
      }
      const title = doc.title.split(' / ').slice(1).join(' / ').replace(/[\[\]<>\x60]/g, '');
      const attachment = matches.length === 1 && urls.size === 1 ? [...urls][0] : undefined;
      return { text: attachment
        ? `[เปิดไฟล์ PDF](${attachment}) · [${title}](${doc.url})`
        : `[${title}](${doc.url})`, attachment };
    });
    return { code, matches, lines };
  });
  const found = results.filter(r => r.lines.length);
  const sources = [...new Map(found.flatMap(r => r.matches).map(({ title, url }) => [url, { title, url }])).values()];
  const documentOutcome: DocumentOutcome = !found.length ? 'not_found'
    : results.every(r => r.lines.some(l => l.attachment)) ? 'attachment_link' : 'document_link';
  const text = results.map(r => {
    if (!r.lines.length) return `ยังไม่พบเอกสารใบรับรอง ISO/IEC ${r.code} ใน IT Shared doc ครับ`;
    if (r.lines.length > 1) return `พบเอกสาร ISO/IEC ${r.code} หลายฉบับครับ เลือกฉบับที่ต้องการจากหน้าเอกสารได้เลย\n${r.lines.map(l => `- ${l.text}`).join('\n')}`;
    const line = r.lines[0]!;
    return line.attachment ? line.text : `${line.text}\nตรวจไฟล์แนบจากหน้าเอกสารได้ครับ`;
  }).join('\n\n');
  const selected = [...new Set(found.flatMap(r => r.matches.map(m => m.index)))].map(i => blocks[i]).join('\n\n---\n\n');
  return { text, documentOutcome, kbSelect: {
    ...lookup, sources, selected: sources.length, mode: 'retrieved' as const, bundle: selected, chars: selected.length,
  } };
}
