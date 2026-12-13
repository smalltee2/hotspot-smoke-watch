// The phone home-screen widget's data (owner, 12 Dec 2026). Once an hour, after the site is built and before it is deployed:
//   node scripts/widget.mjs _site
// opens the built page in headless Chrome (the same way as scripts/push.mjs) and asks it for the Home number at every 0.025° cell of
// the Thai districts (window.SEAHAF_widgetGrid: the NowCast of the last 12 hourly map values, else the 1-h value, the 24-h mean and
// the highest hour of the next 6 h), so the widget says what the page says, without a second copy of the map's corrections. Writes
// _site/data/widget/<ti>_<tj>.json (1° tiles, cloudflare/pages/functions/_widget.js), read by /api/now. Never fails the run: the step
// has continue-on-error, and a failure here ends it as failed, so that the end-of-run health line names the widget (12 Dec 2026,
// 15:48 UTC: the page threw, the step ended in success with only a warning, and the health line read 26 of 26 steps).
import fs from 'node:fs/promises';
import path from 'node:path';
import { pageEval } from './push.mjs';
import { toTiles } from '../cloudflare/pages/functions/_widget.js';

async function main() {
  const site = process.argv.slice(2).find(a => !a.startsWith('--')) || '_site', t0 = Date.now();
  const g = await pageEval(site, 'SEAHAF_widgetGrid', [], { timeoutMs: 300e3 });
  if (!g?.cells?.length) throw new Error('the page gave no grid');
  const tiles = toTiles(g), dir = path.join(site, 'data', 'widget');
  await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir, { recursive: true });
  let bytes = 0;
  for (const [name, t] of tiles) { const s = JSON.stringify(t); bytes += s.length; await fs.writeFile(path.join(dir, name), s); }
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify({ t: g.t, generated: g.generated, step: g.step, tiles: [...tiles.keys()] }));   // present = the data are there (a position in no tile is outside the cover)
  const nv = g.cells.filter(c => c[2] >= 0).length;
  console.log(`widget: ${g.cells.length} cells (${nv} with a value) in ${g.dist.length} districts, ${tiles.size} tiles, ${Math.round(bytes / 1024)} KB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.log(`::warning title=Widget::${e.message}`); process.exitCode = 1; });
