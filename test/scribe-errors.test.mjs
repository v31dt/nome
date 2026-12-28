import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScribe } from '../integrations/pi/scribe.mjs';

// Model/process fixtures only: no provider request or container is started.
test('Scribe retains redacted provider diagnostics in events and final failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nome-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const work = join(root, 'work');
  await mkdir(bin);
  await mkdir(work);
  const oldPath = process.env.PATH;
  const oldKey = process.env.NOME_TEST_ERROR_KEY;
  process.env.PATH = bin + ':' + oldPath;
  process.env.NOME_TEST_ERROR_KEY = 'fixture-provider-secret';
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldKey === undefined) delete process.env.NOME_TEST_ERROR_KEY;
    else process.env.NOME_TEST_ERROR_KEY = oldKey;
  });
  await writeFile(join(bin, 'podman'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(bin, 'pi'), `#!${process.execPath}
const reason = 'Provider rejected model: ' + process.env.NOME_SCRIBE_API_KEY + ' Bearer private-token';
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: reason } }));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
`, { mode: 0o700 });
  const config = { stateDir: root, timeoutMs: 5000, agents: { scribe: {
    provider: 'fixture', model: 'fixture', image: 'fixture', endpoint: {
      apiKeyEnv: 'NOME_TEST_ERROR_KEY', baseUrl: 'https://example.test/v1',
    },
  } } };
  await assert.rejects(runScribe({ config, directory: work, request: {
    change: 'fixture', prompt: 'Do not retain this prompt.',
  } }), error => /Provider rejected model/.test(error.message) &&
    !/fixture-provider-secret|private-token/.test(error.message));
  const progress = JSON.parse(await readFile(join(root, 'scribe-progress.json'), 'utf8'));
  assert.equal(progress.outcome, 'failed');
  assert.match(progress.reason, /Provider rejected model/);
  const files = await readdir(join(root, 'scribe-logs'));
  const events = await readFile(join(root, 'scribe-logs', files.find(name => name.endsWith('.events.jsonl'))), 'utf8');
  const rows = events.trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row => row.stopReason === 'error' && /Provider rejected model/.test(row.reason)));
  assert.doesNotMatch(events, /fixture-provider-secret|private-token|Do not retain this prompt/);
});
