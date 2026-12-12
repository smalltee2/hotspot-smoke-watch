// SEA-HAF PM2.5 widget for iPhone (Scriptable app). https://sea-haf.pages.dev/widget.html
// PM2.5 where you are, as the SEA-HAF page shows it: the NowCast of the last 12 hours (US EPA) on the Thai PCD bands,
// with the 24-h mean and the highest hour of the next 6 h. Thailand only. Updated by the site once an hour.
// Widget parameter (optional): "en" for English; "lat,lon" for a fixed place instead of your location (e.g. "18.79,98.98");
// both: "18.79,98.98,en". Your location is rounded to a 5-km cell on the phone before it is sent, and is not stored.
// dark text on the band colours (6.1:1 or more), no transparency, so it stays readable
const API = 'https://sea-haf.pages.dev/api/now', SITE = 'https://sea-haf.pages.dev/', CELL = 0.05, INK = new Color('#0b1220');
const par = String(args.widgetParameter || '').split(',').map(s => s.trim()).filter(Boolean);
const EN = par.includes('en'), nums = par.map(Number).filter(Number.isFinite), T = (en, th) => EN ? en : th;
const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), 'sea-haf-widget.json');

async function where() {
  if (nums.length >= 2) return { lat: nums[0], lon: nums[1] };
  try { Location.setAccuracyToThreeKilometers(); const l = await Location.current(); return { lat: l.latitude, lon: l.longitude }; }
  catch (e) { const c = readCache(); return c && c.at ? c.at : null; }
}
const readCache = () => { try { return fm.fileExists(cache) ? JSON.parse(fm.readString(cache)) : null; } catch (e) { return null; } };
const cellCentre = x => (Math.floor(x / CELL + 1e-9) + 0.5) * CELL;
const hm = t => { const d = new DateFormatter(); d.dateFormat = 'HH:mm'; return d.string(new Date(t)); };
const one = v => v == null ? '–' : v.toFixed(1);

async function load() {
  const at = await where(); if (!at) return { err: T('Location not available', 'ไม่ทราบตำแหน่ง') };
  const q = { lat: cellCentre(at.lat).toFixed(3), lon: cellCentre(at.lon).toFixed(3) };
  try {
    const r = new Request(`${API}?lat=${q.lat}&lon=${q.lon}`); r.timeoutInterval = 20; const j = await r.loadJSON();
    if (r.response.statusCode === 404) return { err: T('No value here (Thailand only)', 'ไม่มีค่าที่นี่ (เฉพาะประเทศไทย)') };
    if (j && j.v != null) { fm.writeString(cache, JSON.stringify({ at, d: j })); return { d: j }; }
  } catch (e) { /* offline: the last answer below */ }
  const c = readCache(); return c && c.d ? { d: c.d, old: true } : { err: T('Could not load', 'โหลดข้อมูลไม่ได้') };
}

function build(res) {
  const w = new ListWidget(), fam = config.widgetFamily || 'small', d = res.d;
  w.url = SITE; w.refreshAfterDate = new Date(Date.now() + 30 * 60e3);
  if (fam.startsWith('accessory')) {   // lock screen: plain text, the system colours it
    if (!d) { w.addText('PM2.5 –'); return w; }
    if (fam === 'accessoryInline') { w.addText(`PM2.5 ${one(d.v)} · ${EN ? d.band.en : d.band.th}`); return w; }
    const a = w.addText('PM2.5'); a.font = Font.semiboldSystemFont(10); a.centerAlignText();
    const b = w.addText(one(d.v)); b.font = Font.boldRoundedSystemFont(fam === 'accessoryCircular' ? 18 : 22); b.centerAlignText(); b.minimumScaleFactor = 0.6;
    if (fam === 'accessoryRectangular') { const c = w.addText(EN ? d.band.en : d.band.th); c.font = Font.systemFont(11); c.centerAlignText(); }
    return w;
  }
  w.backgroundColor = d ? new Color(d.band.color) : new Color('#e9ecef'); w.setPadding(12, 12, 10, 12);
  const txt = (s, font) => { const t = w.addText(s); t.font = font; t.textColor = INK; t.lineLimit = 1; t.minimumScaleFactor = 0.6; return t; };
  if (!d) { txt('SEA-HAF PM2.5', Font.semiboldSystemFont(12)); w.addSpacer(6); txt(res.err, Font.systemFont(13)); return w; }
  const name = d.place ? (EN ? `${d.place.en}, ${d.place.pen}` : `${/^TH10/.test(d.place.c) ? 'เขต' : 'อ.'}${d.place.th} ${d.place.pth === 'กรุงเทพมหานคร' ? '' : 'จ.' + d.place.pth}`.trim()) : '';
  txt(name || 'SEA-HAF', Font.semiboldSystemFont(12));
  w.addSpacer(2);
  const row = w.addStack(); row.bottomAlignContent();
  const n = row.addText(one(d.v)); n.font = Font.boldRoundedSystemFont(fam === 'small' ? 40 : 46); n.textColor = INK; n.minimumScaleFactor = 0.5; n.lineLimit = 1;
  row.addSpacer(4); const u = row.addText('µg/m³'); u.font = Font.semiboldSystemFont(11); u.textColor = INK;
  txt(d.nowcast ? T('NowCast 12 h', 'NowCast 12 ชม.') : T('1-h value', 'ค่า 1 ชม.'), Font.mediumSystemFont(10));
  w.addSpacer(3);
  txt(EN ? d.band.en : d.band.th, Font.boldSystemFont(fam === 'small' ? 12 : 14));
  if (fam !== 'small') {
    w.addSpacer(3);
    txt(T(`24-h mean ${one(d.v24)} · highest next ${d.hours} h ${one(d.max)}`, `เฉลี่ย 24 ชม. ${one(d.v24)} · สูงสุด ${d.hours} ชม. ข้างหน้า ${one(d.max)}`), Font.systemFont(12));
  }
  w.addSpacer();
  const late = d.ageH != null && d.ageH > 3;
  txt((res.old ? T('Offline · ', 'ออฟไลน์ · ') : '') + (late ? T(`⚠ data ${Math.floor(d.ageH)} h old`, `⚠ ข้อมูลช้า ${Math.floor(d.ageH)} ชม.`) : T(`SEA-HAF · ${hm(d.generated)}`, `SEA-HAF · ${hm(d.generated)} น.`)), Font.systemFont(10));
  return w;
}

const w = build(await load());
if (config.runsInWidget) Script.setWidget(w); else if ((config.widgetFamily || '') === '') await w.presentMedium();
Script.complete();
