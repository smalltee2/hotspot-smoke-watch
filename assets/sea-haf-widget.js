// SEA-HAF PM2.5 widget for iPhone (Scriptable app). https://sea-haf.pages.dev/widget.html
// PM2.5 where you are, as the SEA-HAF page shows it: the NowCast of the last 12 hours (US EPA) on the Thai PCD bands,
// with the 24-h mean and the highest hour of the next 6 h. Thailand only. Updated by the site once an hour.
// Widget parameter (optional): "en" for English; "lat,lon" for a fixed place instead of your location (e.g. "18.79,98.98");
// both: "18.79,98.98,en". Your location is rounded to a 2.5-km cell on the phone before it is sent, and is not stored.
const API = 'https://sea-haf.pages.dev/api/now', SITE = 'https://sea-haf.pages.dev/', CELL = 0.025, INK = Color.white();
// the background: the sky gradient of the page's phone Home view for the band (index_modern.html --sky1 to --sky2; dark mode a deeper
// one), white text on it at 4.9:1 or more everywhere, no transparency, so it stays readable
const SKY = { none: ['#1e3a5f', '#334155', '#0f172a'], aq1: ['#0369a1', '#0277b6', '#0c4a6e'], aq2: ['#047857', '#0f766e', '#064e3b'],
  aq3: ['#92400e', '#b45309', '#78350f'], aq4: ['#9a3412', '#c2410c', '#7c2d12'], aq5: ['#7f1d1d', '#b91c1c', '#450a0a'] };
function sky(key) {
  const [a, b, c] = SKY[key] || SKY.none, g = new LinearGradient();
  g.colors = [Color.dynamic(new Color(a), new Color(c)), Color.dynamic(new Color(b), new Color(a))]; g.locations = [0, 1];
  g.startPoint = new Point(0, 0); g.endPoint = new Point(1, 1); return g;
}
const par = String(args.widgetParameter || '').split(',').map(s => s.trim()).filter(Boolean);
const EN = par.includes('en'), nums = par.map(Number).filter(Number.isFinite), T = (en, th) => EN ? en : th;
const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), 'sea-haf-widget.json');

// the phone's position now; when iOS gives none to the widget (location allowed only "While Using the App", or no fix within
// LOC_WAIT s), the last position known is used and the widget says so, instead of showing an old place as if it were here
const LOC_WAIT = 10;
async function where() {
  if (nums.length >= 2) return { lat: nums[0], lon: nums[1], fixed: true };
  try {
    // 100 m: a 3-km fix (as before 13 Dec 2026) is coarser than the 2.5-km cell and put the widget in the cell next to the page's
    // (owner, 13 Dec 2026: Phayao 36.0 vs 35.6); the position is still rounded to the cell below before it leaves the phone
    Location.setAccuracyToHundredMeters();
    const l = await Promise.race([Location.current(), new Promise(ok => Timer.schedule(LOC_WAIT * 1000, false, () => ok(null)))]);
    if (l && Number.isFinite(l.latitude)) return { lat: l.latitude, lon: l.longitude, t: Date.now() };
  } catch (e) { /* not allowed or no fix */ }
  const c = readCache(); return c && c.at ? { ...c.at, stale: true } : null;
}
const readCache = () => { try { return fm.fileExists(cache) ? JSON.parse(fm.readString(cache)) : null; } catch (e) { return null; } };
const cellCentre = x => (Math.floor(x / CELL + 1e-9) + 0.5) * CELL;
const hm = t => { const d = new DateFormatter(); d.dateFormat = 'HH:mm'; return d.string(new Date(t)); };
const one = v => v == null ? '–' : v.toFixed(1);

async function load() {
  const at = await where(); if (!at) return { err: T('Location not available: allow Scriptable "While Using the App or Widgets"', 'ไม่ทราบตำแหน่ง: ให้ Scriptable ใช้ตำแหน่ง "ขณะใช้แอปหรือวิดเจ็ต"') };
  const q = { lat: cellCentre(at.lat).toFixed(3), lon: cellCentre(at.lon).toFixed(3) };
  try {
    const r = new Request(`${API}?lat=${q.lat}&lon=${q.lon}`); r.timeoutInterval = 20; const j = await r.loadJSON();
    if (r.response.statusCode === 404) return { err: T('No value here (Thailand only)', 'ไม่มีค่าที่นี่ (เฉพาะประเทศไทย)') };
    if (j && j.v != null) { const c = readCache(); fm.writeString(cache, JSON.stringify({ at: at.stale || at.fixed ? c && c.at : at, d: j })); return { d: j, stale: at.stale, since: at.t }; }
  } catch (e) { /* offline: the last answer below */ }
  const c = readCache(); return c && c.d ? { d: c.d, old: true, stale: at.stale, since: at.t } : { err: T('Could not load', 'โหลดข้อมูลไม่ได้') };
}

// the face of the band, as on the page (index.html pmIcon: smile, straight, frown, mask), on a white disc as on the phone's Home view;
// drawn on a 64-unit grid
function face(key, color) {
  const k = ['aq1', 'aq2', 'aq3', 'aq4', 'aq5'].indexOf(key), c = new DrawContext(), S = 2, P = (x, y) => new Point(x * S, y * S);
  c.size = new Size(64 * S, 64 * S); c.opaque = false; c.respectScreenScale = true;
  const R = (x, y, w, h) => new Rect(x * S, y * S, w * S, h * S), ink = new Color('#000000', 0.72);
  c.setFillColor(new Color('#ffffff', 0.92)); c.fillEllipse(R(1, 1, 62, 62));
  c.setFillColor(new Color(color)); c.fillEllipse(R(6, 6, 52, 52));
  c.setStrokeColor(new Color('#000000', 0.18)); c.setLineWidth(1.5 * S); c.strokeEllipse(R(6, 6, 52, 52));
  c.setFillColor(ink); c.fillEllipse(R(20.5, 23, 6, 6)); c.fillEllipse(R(37.5, 23, 6, 6));
  const stroke = (path, col, w) => { c.addPath(path); c.setStrokeColor(col); c.setLineWidth(w * S); c.strokePath(); };
  const p = new Path();
  if (k <= 1) { p.move(P(22, 38)); p.addQuadCurve(P(42, 38), P(32, 47)); stroke(p, ink, 3.2); }
  else if (k === 2) { p.move(P(23, 40)); p.addLine(P(41, 40)); stroke(p, ink, 3.2); }
  else if (k === 3) { p.move(P(22, 43)); p.addQuadCurve(P(42, 43), P(32, 35)); stroke(p, ink, 3.2); }
  else {   // a mask with its straps
    const st = new Path(); st.move(P(7, 27)); st.addLine(P(14, 35)); st.move(P(57, 27)); st.addLine(P(50, 35)); stroke(st, new Color('#000000', 0.45), 1.6);
    const m = new Path(); m.move(P(13, 34)); m.addQuadCurve(P(51, 34), P(32, 29)); m.addLine(P(48, 47)); m.addQuadCurve(P(16, 47), P(32, 55)); m.closeSubpath();
    c.addPath(m); c.setFillColor(new Color('#f4f6f8')); c.fillPath(); stroke(m, new Color('#000000', 0.4), 1.6);
    const f = new Path(); f.move(P(18, 39)); f.addQuadCurve(P(46, 39), P(32, 36)); f.move(P(19, 44)); f.addQuadCurve(P(45, 44), P(32, 41)); stroke(f, new Color('#aeb7bb'), 1.6);
  }
  return c.getImage();
}

function build(res) {
  const w = new ListWidget(), fam = config.widgetFamily || 'small', d = res.d;
  // when to run again (a wish: iOS decides, and gives a widget only some dozens of runs a day): every 15 min for a new place, but aimed
  // at the moment the site's next hourly data is out (about 72 min after this data's time: runs of 16-22 UTC 12 Dec 2026 were on the
  // site 8-23 min after the hour's start), and every 5 min while that data is overdue, so the widget is behind the page for less time
  const now = Date.now(), due = d && d.generated ? d.generated + 72 * 60e3 : 0;
  w.url = SITE; w.refreshAfterDate = new Date(due && due <= now ? now + 5 * 60e3 : due && due - now < 15 * 60e3 ? due : now + 15 * 60e3);
  if (fam.startsWith('accessory')) {   // lock screen: plain text, the system colours it
    if (!d) { w.addText('PM2.5 –'); return w; }
    if (fam === 'accessoryInline') { w.addText(`PM2.5 ${one(d.v)} · ${EN ? d.band.en : d.band.th}`); return w; }
    const a = w.addText('PM2.5'); a.font = Font.mediumSystemFont(10); a.centerAlignText();
    const b = w.addText(one(d.v)); b.font = Font.mediumSystemFont(fam === 'accessoryCircular' ? 18 : 22); b.centerAlignText(); b.minimumScaleFactor = 0.6;
    if (fam === 'accessoryRectangular') { const c = w.addText(EN ? d.band.en : d.band.th); c.font = Font.systemFont(11); c.centerAlignText(); }
    return w;
  }
  w.backgroundGradient = sky(d ? d.band.key : 'none'); w.setPadding(12, 12, 10, 12);
  const txt = (s, font) => { const t = w.addText(s); t.font = font; t.textColor = INK; t.lineLimit = 1; t.minimumScaleFactor = 0.6; return t; };
  if (!d) { txt('SEA-HAF PM2.5', Font.mediumSystemFont(12)); w.addSpacer(6); txt(res.err, Font.systemFont(13)); return w; }
  const name = d.place ? (EN ? `${d.place.en}, ${d.place.pen}` : `${/^TH10/.test(d.place.c) ? 'เขต' : 'อ.'}${d.place.th} ${d.place.pth === 'กรุงเทพมหานคร' ? '' : 'จ.' + d.place.pth}`.trim()) : '';
  txt(name || 'SEA-HAF', Font.mediumSystemFont(13));
  w.addSpacer(2);
  const row = w.addStack(); row.centerAlignContent();
  const ic = row.addImage(face(d.band.key, d.band.color)), isz = fam === 'small' ? 30 : 36; ic.imageSize = new Size(isz, isz);
  row.addSpacer(fam === 'small' ? 4 : 8);
  const n = row.addText(one(d.v)); n.font = Font.lightSystemFont(fam === 'small' ? 38 : 44); n.textColor = INK; n.minimumScaleFactor = 0.5; n.lineLimit = 1;   // light, as the system's own widgets (Weather) set their large number
  const meth = d.nowcast ? T('NowCast 12 h', 'NowCast 12 ชม.') : T('1-h value', 'ค่า 1 ชม.');
  if (fam === 'small') txt(`µg/m³ · ${meth}`, Font.systemFont(10));   // no room for the unit beside the face and the number
  else { row.addSpacer(3); const u = row.addText('µg/m³'); u.font = Font.systemFont(11); u.textColor = INK; txt(meth, Font.systemFont(10)); }
  w.addSpacer(3);
  txt(EN ? d.band.en : d.band.th, Font.mediumSystemFont(fam === 'small' ? 12 : 14));
  if (fam !== 'small') {
    w.addSpacer(3);
    txt(T(`24-h mean ${one(d.v24)} · highest next ${d.hours} h ${one(d.max)}`, `เฉลี่ย 24 ชม. ${one(d.v24)} · สูงสุด ${d.hours} ชม. ข้างหน้า ${one(d.max)}`), Font.systemFont(12));
  }
  w.addSpacer();
  // the age of the data now, on the phone: ageH in the answer is the age when it was fetched, and an answer kept through hours
  // offline (or while the site had no data) would never show as old
  const ageH = d.generated ? (Date.now() - d.generated) / 36e5 : d.ageH, late = ageH != null && ageH > 3;
  // the place is the last one known when iOS gave the widget no position: say so (and since when) in place of the time line
  if (res.stale) txt(T(`📍 last place${res.since ? ' · ' + hm(res.since) : ''}`, `📍 ตำแหน่งเดิม${res.since ? ' · ' + hm(res.since) + ' น.' : ''}`), Font.systemFont(10));
  else txt((res.old ? T('Offline · ', 'ออฟไลน์ · ') : '') + (late ? T(`⚠ data ${Math.floor(ageH)} h old`, `⚠ ข้อมูลช้า ${Math.floor(ageH)} ชม.`) : T(`SEA-HAF · ${hm(d.generated)}`, `SEA-HAF · ${hm(d.generated)} น.`)), Font.systemFont(10));
  return w;
}

// the hour now: the answer holds the following hours too (as the page would show them with the same run), so a late or failed fetch
// still shows the current hour's value
function nowSlot(res) {
  const d = res.d; if (!d || !Array.isArray(d.ahead)) return res;
  let cur = d; for (const a of d.ahead) if (a.hour <= Date.now() && a.v != null) cur = { ...d, ...a };
  return { ...res, d: cur };
}
const w = build(nowSlot(await load()));
if (config.runsInWidget) Script.setWidget(w); else if ((config.widgetFamily || '') === '') await w.presentMedium();
Script.complete();
