// Run with node --test on a machine with rootless Podman, localhost/nome-pi:1 and Pi on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PodmanRunner } from '../src/agents.ts';
import { checked } from '../src/process.ts';
import { runScribe } from '../integrations/pi/scribe.mjs';

test('Pi authenticates while the only worker tool executes offline in Podman', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nome-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'work');
  await mkdir(directory);
  const marker = 'nome-fixture-key';
  await writeFile(join(root, 'host-only'), 'outside checkout');
  const command = 'ls /workspace > /dev/null && test ! -e ' + join(root, 'host-only') + ' && test ! -S /run/podman/podman.sock && env > env.txt && ls /sys/class/net > interfaces.txt && pwd > result.txt';
  const requests = [];
  let pausedProviderRequest;
  let hold = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ auth: req.headers.authorization, tools: body.tools, messages: body.messages });
    if (hold) {
      pausedProviderRequest();
      return;
    }
    const first = requests.length === 1;
    if (!first) await delay(1300);
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function',
      function: { name: 'workspace_shell', arguments: JSON.stringify({ command }) } }] }
      : { role: 'assistant', content: JSON.stringify({
        summary: requests.length === 2 ? 'First task complete' : 'Correction complete',
        completed: requests.length === 2 ? [1] : [2],
      }) };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [part, finish] of [[delta, null], [{}, first ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta: part, finish_reason: finish }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  process.env.NOME_TEST_CREDENTIAL = marker;
  t.after(() => { delete process.env.NOME_TEST_CREDENTIAL; });
  const input = { config: { stateDir: root, timeoutMs: 500, agents: { scribe: {
    provider: 'fixture', model: 'fixture', image: 'localhost/nome-pi:1', endpoint: {
      apiKeyEnv: 'NOME_TEST_CREDENTIAL', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      maxTokens: 4096, contextWindow: 32000,
    },
  } } }, directory, scribeTimeoutMs: 0, request: { change: 'fixture', prompt: 'Implement task 1.' } };

  const firstSession = randomUUID();
  input.request.session = { scope: 'fixture', attempt: firstSession };
  const bridge = process.env.NOME_TEST_BRIDGE;
  const attempt = signal => bridge ? checked([process.execPath, bridge, fileURLToPath(new URL('../src/agents.ts', import.meta.url))], {
    signal, input: JSON.stringify(input), timeout: 0, killGraceMs: 20000,
  }).then(JSON.parse) : runScribe(input, signal);
  const completed = attempt(AbortSignal.timeout(90000));
  let progress;
  for (let i = 0; i < 400; i++) {
    progress = await readFile(join(root, 'scribe-progress.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    if (progress?.completed === 1) break;
    await delay(100);
  }
  assert.equal(progress?.completed, 1);
  assert.equal(progress.outcome, undefined, 'Scribe progress should be written before the result');
  assert.equal(progress.activity, 'Last action: ls /workspace … (exit 0)');
  const result = await completed;
  assert.deepEqual(result.completed, [1]);
  assert.match(result.summary, /→ 0/);
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.auth, 'Bearer ' + marker);
    assert.deepEqual(req.tools.map(tool => tool.function.name), ['workspace_shell']);
  }
  assert.equal(await readFile(join(directory, 'result.txt'), 'utf8'), '/workspace\n');
  assert.equal((await readFile(join(directory, 'interfaces.txt'), 'utf8')).trim(), 'lo');
  assert.doesNotMatch(await readFile(join(directory, 'env.txt'), 'utf8'), /nome-fixture-key|NOME_SCRIBE_API_KEY/);
  input.request = { change: 'fixture', prompt: 'Check the correction.', session: {
    scope: 'fixture', attempt: randomUUID(), previous: firstSession,
  } };
  const correction = await attempt(AbortSignal.timeout(90000));
  assert.deepEqual(correction.completed, [2]);
  assert.match(JSON.stringify(requests.at(-1).messages), /Implement task 1/);
  assert.match(JSON.stringify(requests.at(-1).messages), /Check the correction/);
  input.request.session.attempt = randomUUID();
  hold = true;
  const controller = new AbortController();
  const requestStarted = new Promise(resolve => { pausedProviderRequest = resolve; });
  const cancelled = assert.rejects(attempt(controller.signal), /cancelled/i);
  try {
    await Promise.race([requestStarted, delay(15000, undefined, { ref: false }).then(() => { throw new Error('No provider request'); })]);
  } finally {
    controller.abort();
    await cancelled;
  }
  const runner = new PodmanRunner(input.config);
  assert.equal((await checked(['podman', 'ps', '-aq', '--filter', 'label=' + runner.label])).trim(), '');
  const stopped = JSON.parse(await readFile(join(root, 'scribe-progress.json'), 'utf8'));
  assert.equal(stopped.outcome, 'cancelled');

});

test('prepared npm tools are offline, reusable and isolated from verification', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nome-npm-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'work');
  const work = join(directory, 'files');
  await mkdir(work, { recursive: true });
  const { packages } = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const manifest = { name: 'nome-npm-fixture', version: '1.0.0', devDependencies: { which: '2.0.2' } };
  await writeFile(join(work, 'package.json'), JSON.stringify(manifest));
  const lock = { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
    '': manifest, 'node_modules/which': packages['node_modules/which'], 'node_modules/isexe': packages['node_modules/isexe'],
  } };
  await writeFile(join(work, 'package-lock.json'), JSON.stringify(lock));
  const runner = new PodmanRunner({ stateDir: root, timeoutMs: 120000 });
  const image = 'localhost/nome-pi:2';
  const signal = AbortSignal.timeout(240000);
  const progress = [];
  const report = (activity, detail) => progress.push({ activity, ...detail });
  const { container } = await import('../src/agents.ts');
  const { dependencyCache } = await import('../src/npm-setup.ts');
  for (const [label, warm] of [['cold', false], ['warm', true], ['corrupt', false]]) {
    if (label === 'corrupt') {
      await rm(join(dependencyCache(root, 'fixture'), 'node_modules'), { recursive: true });
    }
    const prepared = await runner.prepareNpm(work, image, signal, report, 'fixture');
    try {
      assert.equal(progress.at(-1).cacheHit, warm);
      t.diagnostic(label + ' npm setup took ' + progress.at(-1).setupMs + ' ms');
      const name = 'nome-fixture-npm-' + label;
      const result = await runner.execute(name, [
        ...container(name, runner.label, work, prepared.imageId, false, false, prepared.flags),
        'sh', '-ec', 'test "$(ls /sys/class/net)" = lo; node_modules/.bin/node-which git; python3 --version; make --version; g++ --version; echo worker-tamper > node_modules/which/which.js',
      ], signal);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /\/usr\/bin\/git/);
    } finally {
      await prepared.close();
    }
    await assert.rejects(readFile(join(work, 'node_modules', 'which', 'which.js')), { code: 'ENOENT' });
  }
  const verificationStarted = Date.now();
  const check = await runner.checks({ setup: 'npm-ci', testImage: image, checks: [['node_modules/.bin/node-which', 'git']] }, work, signal);
  t.diagnostic('Independent verification took ' + (Date.now() - verificationStarted) + ' ms');
  assert.equal(check.passed, true, check.report);
  assert.match(check.report, /\/usr\/bin\/git/);
  lock.packages['node_modules/which'] = { ...lock.packages['node_modules/which'], resolved: 'https://other.invalid/pkg.tgz' };
  await writeFile(join(work, 'package-lock.json'), JSON.stringify(lock));
  await assert.rejects(runner.prepareNpm(work, image, signal, report, 'fixture'), /registry.npmjs.org/);
});
