import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pagePack } from './pagepack.js';

test('the warm-story pack lists every component with its doc and carries a benchmark page', () => {
  const t = pagePack('warm-story', ['engine/lib/warm.js']);
  for (const name of ['ground', 'snowball', 'jar', 'coin', 'tree', 'trail', 'hand', 'calendar', 'tag']) assert.ok(t.includes(`\`P.${name}(`), name);
  assert.ok(!t.includes('const shade'), 'no source code leaks into the component list');
  assert.match(t, /```js\n[\s\S]*ENGINE\.visual\('p\d+'/);
});

test('a style without components or example yields only the header', () => {
  assert.ok(pagePack('study', []).length < 400);   // the English header alone is about 250 characters
});

test('a style\'s components are headed by their path in the project, so a page that reads them reads the right file', () => {
  // under "## kit.js" a page went looking for extras/kit.js, which no film has (2026-12-19)
  assert.match(pagePack('warm-story', ['engine/lib/warm.js']), /^## engine\/lib\/warm\.js$/m);
});
