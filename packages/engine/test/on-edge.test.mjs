import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProject } from '../tools/project.mjs';
import { findChrome } from '../tools/bins.mjs';

const chrome = findChrome();
// A film of 2026-12-08: five labels meant to sit in five boxes were given the box's left as x with align:'c' (x is the
// text's centre), so each was written across its box's left side, and every check passed.
test('the page check reports text written across the side of a box, and not a label inside its box or above it', { skip: !chrome && 'no Chrome' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-on-edge-'));
  try {
    createProject(path.join(dir, 'film'), { title: 'On edge', style: 'warm-story' });
    const film = path.join(dir, 'film');
    fs.writeFileSync(path.join(film, 'pages', 'p01.js'), `ENGINE.visual('p01', (P) => {
  const by = 400, bw = 300, bh = 130;
  P.box(200, by, bw, bh, { color: 'ink' });
  P.text('wrong', { x: 200, w: bw, align: 'c', y: by + 35, size: 52 });
  P.box(700, by, bw, bh, { color: 'ink' });
  P.text('right', { x: 700 + bw / 2, w: bw, align: 'c', y: by + 35, size: 52 });
  P.rect(1200, by, bw, bh, { color: 'ink' });
  P.text('over', { x: 1200, w: bw, align: 'c', y: by - 90, size: 52 });
  P.text('inner', { x: 1220, y: by + 35, size: 52 });
});
`);
    const out = execFileSync(process.execPath, ['engine/tools/lint.mjs', '--json'], { cwd: film, encoding: 'utf8', env: { ...process.env, CHROME_PATH: chrome } });
    const issues = JSON.parse(out.trim().split('\n').at(-1));
    const cut = issues.filter((i) => i.kind === 'on-edge');
    assert.equal(cut.length, 1, JSON.stringify(cut));
    assert.equal(cut[0].page, 'p01');
    assert.equal(cut[0].level, 'error');
    assert.equal(cut[0].data.text, 'wrong');
    assert.equal(cut[0].data.side, 'left');
    assert.match(cut[0].msg, /x is the text's centre \(x: boxX \+ boxW \/ 2\)/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
