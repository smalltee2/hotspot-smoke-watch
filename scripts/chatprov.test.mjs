import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// the chat's chatFindProv (index.html), taken from the page itself with the page's own Thai provinces
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const geo = JSON.parse(html.match(/<script[^>]*id="geoProv"[^>]*>([\s\S]*?)<\/script>/)[1]);
const src = html.slice(html.indexOf('const CHAT_ALIAS='), html.indexOf('function chatProvPts('));
const find = new Function('PROV_IDX', `${src}; return chatFindProv;`)(geo.features.map(f => ({ p: f.properties })));
const name = q => find(q)?.p.n ?? null;

test('everyday words that hold a province name are not that province', () => {
  for (const q of ['ฝุ่นแถวนี้เยอะเลย ต้องใส่หน้ากากไหม', 'อยากรู้ค่าฝุ่นตรงนี้เลย', 'วันนี้ตากผ้าข้างนอกได้ไหม', 'ตากผ้าได้ไหม', 'ฝุ่นแพร่กระจายมาจากไหน', 'ออกไปวิ่งได้เลยไหม',
    'What is the PM2.5 concentration here?', 'Is it safe to take my kids outside today?', 'Is the air worse than an hour ago?', 'weather tomorrow near me, thanks'])
    assert.equal(name(q), null, q);
});

test('every province is found by its Thai and English name', () => {
  for (const f of geo.features) { const p = f.properties; if (p.c !== 'THA') continue;
    for (const q of [`${p.th} พรุ่งนี้`, `ฝุ่นที่${p.th}วันนี้`, `ฝุ่นจังหวัด${p.th}`, `จ. ${p.th}`, `PM2.5 in ${p.n} tomorrow`, `${p.n.toLowerCase().replace(/\s+/g, '')} now?`]) assert.equal(name(q), p.n, q); }
  for (const [q, n] of [['ฝุ่น เลย พรุ่งนี้', 'Loei'], ['อำเภอเมืองตาก', 'Tak'], ['กทม วันนี้', 'Bangkok'], ['โคราช', 'Nakhon Ratchasima']]) assert.ok(name(q)?.startsWith(n.slice(0, 7)), q);
});
