import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchReviewScores } from '../src/analytics/reviewScores.ts';
import { selectDocs } from '../src/kb/select.ts';
import { answerQuery, queryConcepts, retrievalQuery } from '../src/kb/query.ts';
import { decideRoute } from '../src/pipeline/routePolicy.ts';

const history = [
  {role:'user' as const,content:'ค่าเบี้ยเลี้ยงไปต่างจังหวัดได้กี่บาท'},
  {role:'assistant' as const,content:'เดา 999 บาท https://example.test/not-evidence'},
];
const filler = Array.from({length:6},(_,n)=>'## หมวด '+n+' ภูเก็ตได้กี่บาท\n'+'ก'.repeat(4600));
test('a destination amount follow-up retrieves policy, without inheriting guessed amounts or switching topics',()=>{
  const kb=[...filler,'## ระเบียบค่าเบิกเบี้ยเลี้ยง\nแหล่งอ้างอิง: https://example.test/travel\nข้อยกเว้นพื้นที่พิเศษ'].join('\n\n---\n\n');
  const route={category:'GENERAL' as const,needsClarification:true};
  for(const q of ['ภูเก็ตได้กี่บาท','จ.ยะลาเบิกได้เท่าไรครับ']){
    assert.equal(decideRoute(route,q,history).category,'HR');
    assert.equal(decideRoute({...route,category:'UNKNOWN'},q,history).category,'UNKNOWN');
    const r=selectDocs(q,kb,history);
    assert.ok(r.contextUsed);
    assert.match(r.bundle,/ข้อยกเว้นพื้นที่พิเศษ/);
    assert.doesNotMatch(answerQuery(q,history),/999|not-evidence/);
  }
  for(const q of ['เงินเดือนได้กี่บาท','ค่าน้ำมันได้กี่บาท','ลาป่วยได้กี่บาท'])
    assert.equal(retrievalQuery(q,history),q);
  const q='ภูเก็ตได้กี่บาท';
  assert.equal(retrievalQuery(q,[history[1]!]),q);
  assert.equal(retrievalQuery(q,[...history,{role:'user',content:'วันหยุด'}]),q);
});

test('per diem survives a chain of destinations and short forms, but not a topic switch',()=>{
  const user=(content:string)=>({role:'user' as const,content});
  const chain=[...history,user('ภูเก็ตได้กี่บาท'),{role:'assistant' as const,content:'เดา 888 บาท'}];
  for (const q of ['แล้วยะลาล่ะ','ถ้าไปเชียงใหม่ได้เท่าไหร่คะ','เลยเบิกได้วันละกี่บาท','ต่างประเทศล่ะครับ'])
    assert.equal(retrievalQuery(q,chain),'เบี้ยเลี้ยง\n'+q);
  assert.equal(retrievalQuery('ยะลาได้กี่บาท',[...chain,user('ลาป่วยได้กี่วัน')]),'ยะลาได้กี่บาท');
  assert.doesNotMatch(retrievalQuery('แล้วยะลาล่ะ',[...chain,user('ลาป่วยได้กี่วัน')]),/เบี้ยเลี้ยง/);
  assert.doesNotMatch(retrievalQuery('แล้วลาป่วยล่ะ',chain),/เบี้ยเลี้ยง/);
});

test('province names ending in ลา are not leave questions',()=>{
  for (const q of ['ยะลาได้กี่บาท','สงขลาได้เท่าไหร่']) assert.deepEqual(queryConcepts(q),[]);
  for (const q of ['ลาได้กี่วัน','ปีนี้ลาอะไรได้บ้าง']) assert.ok(queryConcepts(q).includes('leave'));
});

const index='## ข้อบังคับ\nแหล่งอ้างอิง: https://example.test/rules\n| ที่อยู่บริษัท | ตัวอย่าง |\nหมวด 1 หมวด 2';
const equipment='## สวัสดิการอุปกรณ์ โน้ตบุ๊ก\nใบกำกับภาษีต้องออกในนามที่อยู่บริษัท';
const directions='## วิธีการเดินทางมาออฟฟิศ\nที่อยู่สำนักงาน';
const billingKb=[...filler,equipment,directions,index].join('\n\n---\n\n');
test('billing details return the company record only, without its chapters or other invoice mentions',()=>{
  for (const q of ['ขอรายละเอียดสำหรับออกใบกำกับภาษีหน่อย','ขอที่อยู่บริษัทสำหรับใบกำกับภาษี','ใบกำกับภาษีใช้ที่อยู่ไหน','ขอเลขผู้เสียภาษีบริษัท'])
    assert.equal(selectDocs(q,billingKb).bundle,index,q);
});
test('an invoice question about equipment keeps the equipment policy',()=>{
  for (const q of ['ซื้อโน้ตบุ๊กต้องใช้ที่อยู่ไหนออกใบกำกับภาษี','เบิกโน้ตบุ๊กต้องใช้ข้อมูลอะไรในใบกำกับภาษี'])
    assert.ok(selectDocs(q,billingKb).bundle.includes(equipment),q);
});
test('without a company record, billing keeps the ordinary selection',()=>{
  const r=selectDocs('ขอที่อยู่บริษัทสำหรับใบกำกับภาษี',[...filler,directions].join('\n\n---\n\n'));
  assert.ok(r.bundle.includes(directions));
});

test('scores v3 follows cursors, keeps trace votes and human annotations only',async()=>{
  const at='2026-12-01T00:00:00Z';
  const base={timestamp:at,subject:{kind:'trace',id:'t1'}};
  const vote={...base,name:'user-feedback',value:false};
  const review={...base,name:'answer-review',value:'direct_answer'};
  const creds={host:'https://example.test',publicKey:'fake',secretKey:'fake'};
  const w={fromMs:Date.parse(at),toMs:Date.parse(at)+1000};
  const scores=await fetchReviewScores(creds,w,async url=>{
    const u=new URL(String(url));
    assert.equal(u.pathname,'/api/public/v3/scores');
    assert.equal(u.searchParams.get('fields'),'subject');
    if (!u.searchParams.has('cursor')) return Response.json({data:[vote,{...vote,subject:{kind:'session',id:'t1'}}],meta:{cursor:'next'}});
    assert.equal(u.searchParams.get('cursor'),'next');
    return Response.json({data:[{...review,source:'EVAL'},{...review,source:'ANNOTATION'}],meta:{}});
  });
  assert.deepEqual(scores,[{traceId:'t1',timestamp:at,name:'user-feedback',value:0},
    {traceId:'t1',timestamp:at,name:'answer-review',stringValue:'direct_answer'}]);
  await assert.rejects(fetchReviewScores(creds,w,async()=>Response.json({data:[vote],meta:{cursor:'loop'}})),/cursor/);
});
