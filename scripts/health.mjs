// Health of every part of the system at the end of an hourly run (owner, 4 Dec 2026). Reads the parts from scripts/checklist.json
// (the one list of what "the whole system" is), and for each part checks what the list says a healthy run leaves behind: a file
// written within maxAgeH hours, a log file of data/history with a recent stamp in its name (hist), and/or a line in the CAMS run's
// log (data/runlog.json). Writes data/health.json (published with
// the site) and one warning naming the parts that are not healthy; a part with a `known` outage is listed but not warned about
// every hour. It never fails the run and changes nothing in the forecast.
// A part that runs in a workflow of its own (workflow + wfMaxAgeH, e.g. the fast alerts of push-fast.yml) leaves nothing in this
// run: for it the newest successful run of that workflow is asked from the GitHub API (GH_TOKEN, read-only) and must have started
// within wfMaxAgeH hours; when the API cannot be asked the part is left unchecked, not marked unhealthy.
// `node scripts/health.mjs steps` is the last step of the run: it reads how every step ended (STEPS = the workflow's steps context)
// and warns about the parts whose step did not end in success, also the steps that may fail without failing the run.
// Run: node scripts/health.mjs   (after the accuracy step)   ·   node scripts/health.mjs steps   (last step)
import fs from 'node:fs/promises';
import path from 'node:path';

/** names a history log may have within its age limit: tpl = path under data/history with {YM} (2026-12), {YMD} (20261204) and
 *  {HH} (05), filled for every hour from 7 h ahead (files named by the Thai date) back to maxAgeH hours ago, newest first */
export function histNames(tpl, now, maxAgeH) {
  const out = new Set();
  for (let t = now + 7 * 3600e3; t >= now - maxAgeH * 3600e3; t -= 3600e3) { const iso = new Date(t).toISOString();
    out.add(tpl.replace('{YM}', iso.slice(0, 7)).replace('{YMD}', iso.slice(0, 10).replace(/-/g, '')).replace('{HH}', iso.slice(11, 13))); }
  return [...out];
}
/** state of one part: { id, ok, why } ; files = path -> mtime (ms) or undefined, lines = the run's log lines,
 *  has = path under data/history -> whether that file is there (for the part's hist logs: [{ f: template, h: maxAgeH }]) */
export function checkPart(p, files, lines, now, has = () => false) {
  const why = [];
  for (const h of p.hist || []) if (!histNames(h.f, now, h.h).some(has)) why.push(`no ${h.f} of the last ${h.h} h`);
  if (p.file) { const t = files(p.file); if (t == null) why.push(`${p.file} missing`); else if (now - t > p.maxAgeH * 3600e3) why.push(`${p.file} is ${Math.round((now - t) / 3600e3)} h old (limit ${p.maxAgeH} h)`); }
  if (p.runlog) { const re = new RegExp(p.runlog); if (!lines) why.push('no run log'); else if (!lines.some(l => re.test(l))) why.push(`no log line /${p.runlog}/`); }
  return { id: p.id, what: p.what, checked: !!(p.file || p.runlog || p.hist?.length), ok: !why.length, ...(why.length ? { why: why.join('; ') } : {}), ...(p.known ? { known: p.known } : {}) };
}

/** a part with a workflow of its own: runs = the workflow's newest successful runs (GitHub API objects with run_started_at);
 *  null when the newest started within p.wfMaxAgeH hours, else the reason */
export function checkWorkflow(p, runs, now) {
  const t = Math.max(-Infinity, ...(runs || []).map(r => Date.parse(r.run_started_at || r.created_at)).filter(Number.isFinite));
  if (now - t <= p.wfMaxAgeH * 3600e3) return null;
  return `no successful run of ${p.workflow} in the last ${p.wfMaxAgeH} h (${t > -Infinity ? `the newest started ${((now - t) / 3600e3).toFixed(1)} h ago` : 'none listed'})`;
}

/** end of the run: parts whose step did not end in success; steps = the workflow's `steps` context ({ id: { outcome } }) */
export function checkSteps(parts, steps, self = 'healthend') {
  const seen = new Set(), out = [];
  for (const p of parts) { if (!p.stepId || p.stepId === self || seen.has(p.stepId)) continue; seen.add(p.stepId);
    const o = steps[p.stepId]?.outcome || 'did not run'; if (o !== 'success') out.push({ stepId: p.stepId, outcome: o, parts: parts.filter(q => q.stepId === p.stepId).map(q => q.id) }); }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === 'steps') {
  try {
    const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const list = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'checklist.json'), 'utf8')), steps = JSON.parse(process.env.STEPS || '{}');
    const bad = checkSteps(list.parts, steps), n = new Set(list.parts.filter(p => p.stepId && p.stepId !== 'healthend').map(p => p.stepId)).size;
    for (const b of bad) console.log(`BAD  step ${b.stepId}: ${b.outcome} (parts: ${b.parts.join(', ')})`);
    console.log(`health, end of run: ${n - bad.length} of ${n} steps ended in success${bad.length ? `; not: ${bad.map(b => `${b.stepId} ${b.outcome}`).join(', ')}` : ''}`);
    if (bad.length && process.env.GITHUB_ACTIONS) console.log(`::warning title=System health::${bad.length} step(s) did not end in success: ${bad.map(b => `${b.stepId} ${b.outcome} (${b.parts.join(', ')})`).join('; ')}`);
  } catch (e) { console.log(`::warning title=System health::the end-of-run check itself failed: ${e.message}`); }
} else if (import.meta.url === `file://${process.argv[1]}`) {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), now = Date.now();
  try {
    const list = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'checklist.json'), 'utf8'));
    const mt = new Map(); for (const p of list.parts) if (p.file) mt.set(p.file, await fs.stat(path.join(ROOT, p.file)).then(s => s.mtimeMs, () => null));
    const rl = await fs.readFile(path.join(ROOT, 'data', 'runlog.json'), 'utf8').then(JSON.parse, () => null);
    const lines = rl && now - rl.at < 2 * 3600e3 ? rl.log : null;   // an older log is the last run's: this run's CAMS step did not finish
    const there = new Set(); for (const p of list.parts) for (const h of p.hist || []) for (const f of histNames(h.f, now, h.h)) if (await fs.access(path.join(ROOT, 'data', 'history', f)).then(() => true, () => false)) there.add(f);
    const res = list.parts.map(p => checkPart(p, f => mt.get(f), lines, now, f => there.has(f)));
    // parts with a workflow of their own: its newest successful runs, from the GitHub API (in the Actions run only)
    for (const p of list.parts) if (p.workflow && process.env.GITHUB_REPOSITORY && process.env.GH_TOKEN) try {
      const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/${p.workflow}/runs?status=success&per_page=5`,
        { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'sea-haf-health' }, signal: AbortSignal.timeout(15e3) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const why = checkWorkflow(p, (await r.json()).workflow_runs, now), q = res.find(x => x.id === p.id);
      q.checked = true; if (why) { q.ok = false; q.why = [q.why, why].filter(Boolean).join('; '); }
    } catch (e) { console.log(`     ${p.id}: ${p.workflow} could not be asked about (${e.message}); not checked`); }
    const bad = res.filter(r => r.checked && !r.ok), fresh = bad.filter(r => !r.known);
    for (const r of res) if (r.checked) console.log(`${r.ok ? 'ok  ' : r.known ? 'known' : 'BAD '} ${r.id}: ${r.ok ? r.what : r.why}${!r.ok && r.known ? ` (${r.known})` : ''}`);
    console.log(`health: ${res.filter(r => r.checked && r.ok).length} of ${res.filter(r => r.checked).length} checked parts healthy${bad.length ? `; not healthy: ${bad.map(r => r.id).join(', ')}` : ''}`);
    if (fresh.length && process.env.GITHUB_ACTIONS) console.log(`::warning title=System health::${fresh.length} part(s) not healthy: ${fresh.map(r => `${r.id} (${r.why})`).join('; ')}`);
    await fs.writeFile(path.join(ROOT, 'data', 'health.json'), JSON.stringify({ at: now, runOk: !!rl?.ok, parts: res }));
  } catch (e) { console.log(`::warning title=System health::the check itself failed: ${e.message}`); }
}
