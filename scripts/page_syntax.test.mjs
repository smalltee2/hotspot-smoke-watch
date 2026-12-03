// The pages' inline code must parse: one broken line stops the whole page (3 Dec 2026, a // comment that swallowed a line).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
for (const f of ['index.html', 'index_modern.html']) test(`${f}: inline scripts parse`, () => {
  const html = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/g; let m, n = 0;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    if (/\bsrc=|type="(application\/json|module)"/.test(attrs) || !m[2].trim()) continue;
    assert.doesNotThrow(() => new vm.Script(m[2], { filename: f }), `${f} script ${n}`); n++;
  }
  assert.ok(n >= 1);
});
