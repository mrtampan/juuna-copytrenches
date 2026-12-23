import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { readEntries } from '../src/journal.js';

test('readEntries parses JSONL, skips corrupt lines, and dedupes by id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'juuna-journal-'));
  const file = path.join(dir, 'journal.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ id: 'a', mode: 'dryrun', status: 'executed' }),
    'not json at all',
    JSON.stringify({ id: 'a', mode: 'dryrun', status: 'executed' }),
    JSON.stringify({ id: 'b', mode: 'dryrun', status: 'skipped' }),
  ].join('\n'));
  const entries = readEntries(file);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(entry => entry.id), ['a', 'b']);
});

test('appendJournal appends JSONL, dedupes by id, and reads legacy journal.json when JSONL is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'juuna-journal-'));
  const projectRoot = process.cwd();
  const moduleUrl = pathToFileURL(path.join(projectRoot, 'src/journal.js')).href;
  const script = `
    const { appendJournal, readJournal } = await import(${JSON.stringify(moduleUrl)});
    const first = appendJournal({ mode: 'dryrun', targetSignature: 'sig1', action: 'BUY', tokenMint: 'mint1', status: 'executed' });
    const dup = appendJournal({ mode: 'dryrun', targetSignature: 'sig1', action: 'BUY', tokenMint: 'mint1', status: 'executed' });
    const second = appendJournal({ mode: 'dryrun', targetSignature: 'sig2', action: 'BUY', tokenMint: 'mint1', status: 'skipped' });
    console.log(JSON.stringify({ first, dup, second, entries: readJournal().length }));
  `;
  const env = { ...process.env, DATA_DIR: dir, CONFIG_DIR: dir };
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
  const result = JSON.parse(output.trim().split('\n').pop());
  assert.equal(result.first, true);
  assert.equal(result.dup, false);
  assert.equal(result.second, true);
  assert.equal(result.entries, 2);
  const lines = fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).id, 'dryrun:sig1:BUY:mint1:executed');

  // Legacy fallback when JSONL is missing
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'juuna-journal-legacy-'));
  fs.writeFileSync(path.join(legacyDir, 'journal.json'), JSON.stringify([{ mode: 'dryrun', tokenMint: 'legacy' }]));
  const legacyScript = `
    const { readJournal } = await import(${JSON.stringify(moduleUrl)});
    console.log(JSON.stringify(readJournal()));
  `;
  const legacyOut = execFileSync(process.execPath, ['--input-type=module', '-e', legacyScript], {
    env: { ...process.env, DATA_DIR: legacyDir, CONFIG_DIR: legacyDir }, encoding: 'utf8',
  });
  const legacy = JSON.parse(legacyOut.trim().split('\n').pop());
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].tokenMint, 'legacy');
});
