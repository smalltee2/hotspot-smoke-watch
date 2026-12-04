// Health of every part of the system at the end of an hourly run (owner, 4 Dec 2026). Reads the parts from scripts/checklist.json
// (the one list of what "the whole system" is), and for each part checks what the list says a healthy run leaves behind: a file
// written within maxAgeH hours, and/or a line in the CAMS run's log (data/runlog.json). Writes data/health.json (published with
// the site) and one warning naming the parts that are not healthy; a part with a `known` outage is listed but not warned about
// every hour. It never fails the run and changes nothing in the forecast.
// Run: node scripts/health.mjs   (after the accuracy step)
import fs from 'node:fs/promises';
import path from 'node:path';

/** state of one part: { id, ok, why } ; files = path -> mtime (ms) or undefined, lines = the run's log lines */
export function checkPart(p, files, lines, now) {
  const why = [];
  if (p.file) { const t = files(p.file); if (t == null) why.push(`${p.file} missing`); else if (now - t > p.maxAgeH * 3600e3) why.push(`${p.file} is ${Math.round((now - t) / 3600e3)} h old (limit ${p.maxAgeH} h)`); }
  if (p.runlog) { const re = new RegExp(p.runlog); if (!lines) why.push('no run log'); else if (!lines.some(l => re.test(l))) why.push(`no log line /${p.runlog}/`); }
  return { id: p.id, what: p.what, checked: !!(p.file || p.runlog), ok: !why.length, ...(why.length ? { why: why.join('; ') } : {}), ...(p.known ? { known: p.known } : {}) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), now = Date.now();
  try {
    const list = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'checklist.json'), 'utf8'));
    const mt = new Map(); for (const p of list.parts) if (p.file) mt.set(p.file, await fs.stat(path.join(ROOT, p.file)).then(s => s.mtimeMs, () => null));
    const rl = await fs.readFile(path.join(ROOT, 'data', 'runlog.json'), 'utf8').then(JSON.parse, () => null);
    const lines = rl && now - rl.at < 2 * 3600e3 ? rl.log : null;   // an older log is the last run's: this run's CAMS step did not finish
    const res = list.parts.map(p => checkPart(p, f => mt.get(f), lines, now)), bad = res.filter(r => r.checked && !r.ok), fresh = bad.filter(r => !r.known);
    for (const r of res) if (r.checked) console.log(`${r.ok ? 'ok  ' : r.known ? 'known' : 'BAD '} ${r.id}: ${r.ok ? r.what : r.why}${!r.ok && r.known ? ` (${r.known})` : ''}`);
    console.log(`health: ${res.filter(r => r.checked && r.ok).length} of ${res.filter(r => r.checked).length} checked parts healthy${bad.length ? `; not healthy: ${bad.map(r => r.id).join(', ')}` : ''}`);
    if (fresh.length && process.env.GITHUB_ACTIONS) console.log(`::warning title=System health::${fresh.length} part(s) not healthy: ${fresh.map(r => `${r.id} (${r.why})`).join('; ')}`);
    await fs.writeFile(path.join(ROOT, 'data', 'health.json'), JSON.stringify({ at: now, runOk: !!rl?.ok, parts: res }));
  } catch (e) { console.log(`::warning title=System health::the check itself failed: ${e.message}`); }
}
