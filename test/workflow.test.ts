import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { ModelLimitError, parsePi, PodmanRunner, ProcessRecordLimitError } from '../src/agents.ts';
import type { Runner } from '../src/agents.ts';
import type { Config, Repository } from '../src/config.ts';
import { loadConfig } from '../src/config.ts';
import { checked } from '../src/process.ts';
import { repoGit, refValue, targetRef } from '../src/repository.ts';
import { completeTranscript, markScribeWorkspaceReady, openScribeSession, pruneScribeSessions, retireScribeSession } from '../src/scribe-session.ts';
import { Workflow } from '../src/workflow.ts';

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'nome-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositories: Repository[] = [];
  for (const id of ['one', 'two']) {
    const source = join(root, id);
    await mkdir(source);
    await checked(['git', 'init', '-b', 'main', source]);
    await writeFile(join(source, 'hello.txt'), 'before\n');
    await writeFile(join(source, 'package.json'), '{}');
    await checked(['git', '-C', source, 'add', '.']);
    await checked(['git', '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost',
      'commit', '-m', 'Initial content']);
    const path = source + '.git';
    await checked(['git', 'clone', '--bare', source, path]);
    repositories.push({ id, path, target: 'main', testImage: 'fixture', checks: [['true']] });
  }
  const agent = { adapter: 'pi' as const, model: 'fixture', provider: 'fixture', image: 'fixture' };
  const config: Config = {
    port: 8765, stateDir: join(root, 'state'), timeoutMs: 2000, repositories,
    openspec: resolve('node_modules/.bin/openspec'), agents: { nomarch: agent, scribe: agent },
  };
  return { config, root, one: repositories[0], two: repositories[1] };
}

const blueprint = {
  message: 'Please review this change.',
  artifacts: {
    'proposal.md': '## Why\n\nUpdate the message.\n\n## What Changes\n\n- Update the contents of hello.txt.\n\n## Impact\n\n- hello.txt\n',
    'design.md': '## Context\n\nThe repository has a message file.\n\n## Goals / Non-Goals\n\n- Update the message.\n\n## Decisions\n\n- Store the message in the existing file.\n',
    'tasks.md': '## 1. Implementation\n\n- [ ] 1.1 Update hello.txt\n',
    'specs/message/spec.md': '## ADDED Requirements\n\n### Requirement: Updated message\nThe system SHALL store the updated message in hello.txt.\n\n#### Scenario: Reading the message\n- **WHEN** hello.txt is read\n- **THEN** its contents are updated\n',
  },
};
const passing = { passed: true, report: 'fixture passes' };

async function waitFor(workflow: Workflow, repo: Repository, id: string, phase: string) {
  const deadline = Date.now() + 15_000;
  do {
    const change = await workflow.get(repo, id);
    if (change.state.phase === phase) return change;
    if (change.state.phase === 'paused') throw new Error(change.state.error);
    await sleep(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${id} to reach ${phase}`);
}

test('two repositories, approval gates, check and review corrections, and real OpenSpec archive', async t => {
  const { config, one, two } = await fixture(t);
  let implementations = 0;
  let reviews = 0;
  let checks = 0;
  const runner: Runner = {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') {
        return ++reviews === 1 ? { verdict: 'changes', findings: 'Revise hello.txt:1' } : { verdict: 'pass', findings: 'Spec met' };
      }
      if (implementations > 0) {
        assert.match(request.prompt, implementations === 1 ? /fixture fails/ : /Revise hello.txt:1/);
        assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), `updated ${implementations}\n`);
      }
      await writeFile(join(dir, 'hello.txt'), `updated ${++implementations}\n`);
      return { summary: 'Updated file', completed: [1] };
    },
    async checks() {
      return ++checks === 1 ? { passed: false, report: 'fixture fails' } : passing;
    },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  t.after(() => workflow.shutdown());
  const base = await refValue(one, targetRef(one));
  await workflow.action(one, { type: 'create', id: 'update-message', message: 'Update it' });
  await workflow.action(two, { type: 'create', id: 'update-message', message: 'Independently update it' });
  const draft = await waitFor(workflow, one, 'update-message', 'draft');
  await waitFor(workflow, two, 'update-message', 'draft');
  assert.equal(implementations, 0);
  await assert.rejects(workflow.action(one, { type: 'integrate', id: draft.state.id, expected: draft.oid }), /unavailable/);
  await workflow.action(one, { type: 'approve', id: draft.state.id, expected: draft.oid });
  await assert.rejects(workflow.action(one, { type: 'approve', id: draft.state.id, expected: draft.oid }), /revision/);
  const review = await waitFor(workflow, one, draft.state.id, 'approval');
  assert.equal(implementations, 3);
  assert.equal(await refValue(one, targetRef(one)), base);
  assert.equal((await workflow.get(two, draft.state.id)).state.phase, 'draft');
  const integrated = await workflow.action(one, { type: 'integrate', id: draft.state.id, expected: review.oid });
  assert.equal(integrated.state.phase, 'integrated');
  assert.match(integrated.path, /changes\/archive\//);
  assert.equal(await repoGit(one, ['show', 'main:hello.txt']), 'updated 3\n');
  assert.match(await repoGit(one, ['show', 'main:openspec/specs/message/spec.md']), /Updated message/);
  const detail = await workflow.detail(one, draft.state.id);
  assert.match(detail.artifacts['review.md'], /fixture fails[\s\S]*Revise hello.txt:1[\s\S]*Human integration approval/);
});

test('rejects scribe spec changes and resumes an interrupted review without integrating stale content', async t => {
  const { config, one, root } = await fixture(t);
  let mode = 'protected';
  let entered = false;
  const runner: Runner = {
    async agent(request, dir, signal) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') {
        if (mode === 'interrupt') {
          entered = true;
          await sleep(10_000, undefined, { signal });
        }
        return { verdict: 'pass', findings: 'Ready' };
      }
      if (mode === 'protected') await writeFile(join(dir, 'openspec/changes/update-message/proposal.md'), 'tampered');
      await writeFile(join(dir, 'hello.txt'), 'updated\n');
      return { summary: 'Updated', completed: [1] };
    },
    async checks() { return passing; },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  await workflow.action(one, { type: 'create', id: 'update-message', message: 'Update it' });
  const draft = await waitFor(workflow, one, 'update-message', 'draft');
  await workflow.action(one, { type: 'approve', id: draft.state.id, expected: draft.oid });
  const paused = await waitFor(workflow, one, draft.state.id, 'paused');
  assert.match(paused.state.error ?? '', /protected/);
  assert.match((await workflow.detail(one, draft.state.id)).artifacts['proposal.md'], /Update the message/);
  mode = 'interrupt';
  await workflow.action(one, { type: 'resume', id: draft.state.id, expected: paused.oid });
  for (let count = 0; count < 500 && !entered; count++) await sleep(10);
  assert.ok(entered);
  await workflow.shutdown();
  const restarted = new Workflow(config, runner);
  await restarted.init();
  t.after(() => restarted.shutdown());
  const interrupted = await restarted.get(one, draft.state.id);
  assert.equal(interrupted.state.phase, 'paused');
  assert.equal(interrupted.state.step, 'review');
  mode = 'finish';
  await restarted.action(one, { type: 'resume', id: draft.state.id, expected: interrupted.oid });
  const approved = await waitFor(restarted, one, draft.state.id, 'approval');
  await writeFile(join(root, 'one', 'another.txt'), 'new on target');
  await checked(['git', '-C', join(root, 'one'), 'add', '.']);
  await checked(['git', '-C', join(root, 'one'), '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-m', 'Moved']);
  await checked(['git', '-C', join(root, 'one'), 'push', one.path, 'main']);
  await assert.rejects(restarted.action(one, { type: 'integrate', id: draft.state.id, expected: approved.oid }), /Target branch moved/);
  assert.equal((await restarted.get(one, draft.state.id)).oid, approved.oid);
});

test('an npm setup failure pauses verification without consuming a correction', async t => {
  const { config, one } = await fixture(t);
  one.setup = 'npm-ci';
  let workers = 0;
  let checks = 0;
  const runner: Runner = {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      await writeFile(join(dir, 'hello.txt'), `updated ${++workers}\n`);
      return { summary: 'Updated file', completed: [1] };
    },
    async checks() {
      if (++checks === 1) return { passed: false, report: 'lint failed' };
      if (checks === 2) throw new Error('Dependency setup failed');
      return passing;
    },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'update-message';
  await workflow.action(one, { type: 'create', id, message: 'Update it' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  const paused = await waitFor(workflow, one, id, 'paused');
  assert.equal(paused.state.step, 'test');
  assert.equal(paused.state.corrections, 1);
  await workflow.action(one, { type: 'resume', id, expected: paused.oid });
  const approval = await waitFor(workflow, one, id, 'approval');
  assert.equal(approval.state.corrections, 1);
  assert.equal(workers, 2);
});

test('classifies only confirmed missing declared npm script tools as setup failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nome-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'work');
  await mkdir(dir);
  const manifest = (scripts: Record<string, string>, dependencies: Record<string, string> = { typescript: '^5.0.0' }) =>
    JSON.stringify({ scripts, devDependencies: dependencies });
  await writeFile(join(dir, 'package.json'), manifest({ check: 'tsc --noEmit', test: 'node --test' }));
  const runner = new PodmanRunner({ stateDir: join(root, 'state'), timeoutMs: 2000 } as Config);
  const signal = new AbortController().signal;
  const repo: Repository = { id: 'fixture', path: dir, target: 'main', testImage: 'fixture', checks: [['npm', 'run', 'check']] };
  let result = { code: 0, stdout: '', stderr: '' };
  runner.execute = async () => result;
  const check = async (value: typeof result, target: Repository = repo, directory = dir) => {
    result = value;
    return runner.checks(target, directory, signal);
  };

  const missing = await check({ code: 127, stdout: '', stderr: 'sh: 1: tsc: not found\n' });
  assert.equal(missing.passed, false);
  assert.match(missing.setupFailure ?? '', /tsc/);
  assert.match(missing.report, /exit 127/);

  const regression = await check({ code: 1, stdout: 'not ok 1 - failing test', stderr: 'sh: 1: tsc: not found\n' });
  assert.equal(regression.passed, false);
  assert.equal(regression.setupFailure, undefined);

  const printed = await check({ code: 127, stdout: 'sh: 1: tsc: not found\n', stderr: '' });
  assert.equal(printed.setupFailure, undefined);

  await writeFile(join(dir, 'package.json'), manifest({ check: 'echo "sh: 1: tsc: not found" >&2; exit 127' }));
  const misleading = await check({ code: 127, stdout: '', stderr: 'sh: 1: tsc: not found\n' });
  assert.equal(misleading.setupFailure, undefined);

  await writeFile(join(dir, 'package.json'), manifest({ check: 'mystery' }));
  const unknown = await check({ code: 127, stdout: '', stderr: 'sh: 1: mystery: not found\n' });
  assert.equal(unknown.setupFailure, undefined);

  const realManifest = join(root, 'manifest.json');
  await writeFile(realManifest, manifest({ check: 'tsc --noEmit' }));
  await rm(join(dir, 'package.json'));
  await symlink(realManifest, join(dir, 'package.json'));
  const linkedManifest = await check({ code: 127, stdout: '', stderr: 'sh: 1: tsc: not found\n' });
  assert.equal(linkedManifest.setupFailure, undefined);
  await rm(join(dir, 'package.json'));

  await writeFile(join(dir, 'package.json'), manifest({ check: 'foo-bin' }, { 'foo-pkg': '^1.0.0' }));
  const realLock = join(root, 'lock.json');
  await writeFile(realLock, JSON.stringify({ lockfileVersion: 3, packages: {
    '': {}, 'node_modules/foo-pkg': { bin: { 'foo-bin': 'bin/foo-bin.js' } },
  } }));
  await symlink(realLock, join(dir, 'package-lock.json'));
  const linkedLock = await check({ code: 127, stdout: '', stderr: 'sh: 1: foo-bin: not found\n' });
  assert.equal(linkedLock.setupFailure, undefined);
  await rm(join(dir, 'package-lock.json'));
  await writeFile(join(dir, 'package-lock.json'), await readFile(realLock, 'utf8'));
  const lockedBin = await check({ code: 127, stdout: '', stderr: 'sh: 1: foo-bin: not found\n' });
  assert.match(lockedBin.setupFailure ?? '', /foo-bin/);

  await writeFile(join(dir, 'package.json'), manifest({ check: 'tsc --noEmit', test: 'node --test' }));
  const outputs = [
    { code: 0, stdout: 'ok', stderr: '' },
    { code: 127, stdout: '', stderr: 'sh: 1: tsc: not found\n' },
  ];
  runner.execute = async () => outputs.shift()!;
  const crossCommand = await runner.checks({ ...repo, checks: [['npm', 'run', 'check'], ['npm', 'test']] }, dir, signal);
  assert.equal(crossCommand.passed, false);
  assert.equal(crossCommand.setupFailure, undefined);
  runner.execute = async () => result;

  const startup = await check({ code: 125, stdout: '', stderr: 'container startup failed' });
  assert.match(startup.setupFailure ?? '', /container could not start/);
  const runnerMissing = await check({ code: 127, stdout: '', stderr: 'exec: "missing-runner": executable file not found in $PATH\n' },
    { ...repo, checks: [['missing-runner']] });
  assert.match(runnerMissing.setupFailure ?? '', /missing-runner/);
});

test('a confirmed check setup failure pauses verification and resumes with repaired setup without rerunning Scribe', async t => {
  const { config, one } = await fixture(t);
  let workers = 0;
  let checks = 0;
  let seenSetup: string | undefined;
  const runner: Runner = {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      await writeFile(join(dir, 'hello.txt'), 'updated\n');
      workers++;
      return { summary: 'Updated file', completed: [1] };
    },
    async checks(repo) {
      seenSetup = repo.setup;
      checks++;
      return checks === 1
        ? { passed: false, report: '"npm run check" → exit 127\nsh: 1: tsc: not found', setupFailure: 'Check setup failed: missing tsc. Choose npm-ci or a prepared image.' }
        : passing;
    },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'setup-repair';
  await workflow.action(one, { type: 'create', id, message: 'Update it' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  const paused = await waitFor(workflow, one, id, 'paused');
  assert.equal(paused.state.step, 'test');
  assert.equal(paused.state.infrastructureFailure, true);
  assert.equal(paused.state.corrections, 0);
  assert.match(paused.state.error ?? '', /Check setup failed/);
  assert.equal(workers, 1);
  assert.equal(checks, 1);
  await workflow.action({ ...one, setup: 'npm-ci' }, { type: 'resume', id, expected: paused.oid });
  const approval = await waitFor(workflow, one, id, 'approval');
  assert.equal(approval.state.corrections, 0);
  assert.equal(workers, 1);
  assert.equal(checks, 2);
  assert.equal(seenSetup, 'npm-ci');
});

test('a combined check report without a structured setup failure stays on the correction path', async t => {
  const { config, one } = await fixture(t);
  let workers = 0;
  let checks = 0;
  const runner: Runner = {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      await writeFile(join(dir, 'hello.txt'), `updated ${++workers}\n`);
      return { summary: 'Updated file', completed: [1] };
    },
    async checks() {
      checks++;
      return checks === 1
        ? { passed: false, report: '["npm", "run", "check"] → exit 127\nsh: 1: tsc: not found' }
        : passing;
    },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'combined-report';
  await workflow.action(one, { type: 'create', id, message: 'Update it' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  const approval = await waitFor(workflow, one, id, 'approval');
  assert.equal(approval.state.corrections, 1);
  assert.equal(workers, 2);
});

test('Stop saves partial source and resume starts from that revision', async t => {
  const { config, one } = await fixture(t);
  let edits = 0;
  let started!: () => void;
  const editing = new Promise<void>(resolve => { started = resolve; });
  const runner: Runner = {
    async agent(request, dir, signal) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      if (++edits === 1) {
        await writeFile(join(dir, 'hello.txt'), 'partial\n');
        await markScribeWorkspaceReady(config.stateDir, request.session!);
        started();
        await sleep(10_000, undefined, { signal });
      }
      assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'partial\n');
      assert.match(request.prompt, /unfinished edits/);
      return { summary: 'Finished', completed: [1] };
    },
    async checks() { return passing; },
  };
  const workflow = new Workflow(config, runner);
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'update-message';
  await workflow.action(one, { type: 'create', id, message: 'Update it' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  await editing;
  const paused = await workflow.pause(one, id);
  assert.equal(paused.state.phase, 'paused');
  assert.equal(paused.state.partialWork, true);
  assert.equal(await repoGit(one, ['show', `${paused.oid}:hello.txt`]), 'partial\n');
  assert.match((await workflow.detail(one, id)).artifacts['tasks.md'], /\[ \]/);
  await workflow.action(one, { type: 'resume', id, expected: paused.oid });
  await waitFor(workflow, one, id, 'approval');
});

test('An oversized Pi event saves safe edits and waits for explicit resume', async t => {
  const { config, one } = await fixture(t);
  let attempts = 0;
  const workflow = new Workflow(config, {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      if (++attempts === 1) {
        await writeFile(join(dir, 'hello.txt'), 'partial\n');
        await markScribeWorkspaceReady(config.stateDir, request.session!);
        throw new ProcessRecordLimitError();
      }
      assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'partial\n');
      return { summary: 'Finished', completed: [1] };
    },
    async checks() { assert.equal(attempts, 2); return passing; },
  });
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'update-message';
  await workflow.action(one, { type: 'create', id, message: 'Update it' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  const paused = await waitFor(workflow, one, id, 'paused');
  assert.equal(attempts, 1);
  assert.equal(paused.state.partialWork, true);
  assert.match(paused.state.error!, /individual event was too large.*Partial edits saved/);
  assert.match((await workflow.detail(one, id)).artifacts['tasks.md'], /\[ \]/);
  await workflow.action(one, { type: 'resume', id, expected: paused.oid });
  await waitFor(workflow, one, id, 'approval');
});

test('Scribe keeps the previous revision when a limit leaves an unsafe or unconfirmed workspace', async t => {
  for (const ready of [true, false]) {
    await t.test(ready ? 'protected files changed' : 'workspace not confirmed', async t => {
      const { config, one } = await fixture(t);
      const runner: Runner = {
        async agent(request, dir) {
          if (request.phase === 'discuss') return blueprint;
          await writeFile(join(dir, 'hello.txt'), 'unsaved\n');
          if (ready) {
            await writeFile(join(dir, 'openspec', 'changes', request.change, 'tasks.md'), 'invalid\n');
            await markScribeWorkspaceReady(config.stateDir, request.session!);
          }
          throw ready ? new ModelLimitError() : new ProcessRecordLimitError();
        },
        async checks() { assert.fail('Paused attempts must not run checks'); },
      };
      const workflow = new Workflow(config, runner);
      await workflow.init();
      t.after(() => workflow.shutdown());
      const id = 'update-message';
      await workflow.action(one, { type: 'create', id, message: 'Update it' });
      const draft = await waitFor(workflow, one, id, 'draft');
      await workflow.action(one, { type: 'approve', id, expected: draft.oid });
      const paused = await waitFor(workflow, one, id, 'paused');
      assert.equal(paused.state.approved, draft.oid);
      assert.equal(paused.state.partialWork, undefined);
      assert.match(paused.state.error!, /Resume from the last saved revision/);
      assert.equal(await repoGit(one, ['show', `${paused.oid}:hello.txt`]), 'before\n');
    });
  }
});

test('Scribe remembers complete tool exchanges and keeps provider sessions separate', async t => {
  const { config } = await fixture(t);
  const scope = 'approved-change';
  const attempt = '00000000-0000-0000-0000-000000000001';
  const first = await openScribeSession(config.stateDir, { scope, attempt }, 'provider-one');
  const message = (role: string, value: object = {}) => ({ type: 'message', message: { role, ...value } });
  const entries = [
    { type: 'session', cwd: first.cwd },
    message('user'),
    message('assistant', { content: [{ type: 'toolCall', id: 'checked' }] }),
    message('toolResult', { toolCallId: 'checked' }),
    message('assistant', { content: [{ type: 'toolCall', id: 'interrupted' }] }),
  ];
  const transcript = (length: number) => entries.slice(0, length).map(entry => JSON.stringify(entry)).join('\n') + '\n';
  assert.equal(completeTranscript(transcript(5) + '{', first.cwd), transcript(4));
  for (const stopReason of ['length', 'error']) {
    const truncated = JSON.stringify(message('assistant', { stopReason, content: [] })) + '\n';
    assert.equal(completeTranscript(transcript(4) + truncated, first.cwd), transcript(4));
  }
  await writeFile(first.file, transcript(5) + '{');
  await first.close();
  const second = await openScribeSession(config.stateDir, {
    scope, previous: attempt, attempt: '00000000-0000-0000-0000-000000000002',
  }, 'provider-two');
  assert.equal(second.resumed, false);
  await second.close();
  await retireScribeSession(config.stateDir, scope);
  const closed = await openScribeSession(config.stateDir, {
    scope, previous: attempt, attempt: '00000000-0000-0000-0000-000000000003',
  }, 'provider-one');
  assert.equal(closed.resumed, false);
  await closed.close();
  await pruneScribeSessions(config.stateDir, Date.now() + 8 * 86400_000);
  await assert.rejects(readFile(first.cwd), { code: 'ENOENT' });
});

test('Pi adapter requires successful settlement and parses the final reply', () => {
  const events = [
    { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"message":"done"}' }] } },
    { type: 'agent_settled', aborted: false },
  ];
  assert.deepEqual(parsePi(events.map(event => JSON.stringify(event)).join('\n')), { message: 'done' });
  assert.throws(() => parsePi(JSON.stringify(events[0])), /did not complete/);
  assert.throws(() => parsePi('not JSON'), SyntaxError);
  const failed = (stopReason: string, errorMessage?: string) =>
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage } });
  assert.throws(() => parsePi(failed('length')), ModelLimitError);
  assert.throws(() => parsePi(failed('error', '429 insufficient_quota'), 1), ModelLimitError);
  assert.throws(() => parsePi(failed('error', '403 invalid API key')), /403 invalid API key/);
  assert.throws(() => parsePi(failed('error', 'Unsupported model'), 1), /status 1: Unsupported model/);
  assert.throws(() => parsePi('', 1, 'Provider initialization failed'), /Provider initialization failed/);
  assert.throws(() => parsePi(failed('error', '429 insufficient_quota: daily allowance exhausted')),
    error => error instanceof ModelLimitError && /daily allowance exhausted/.test(error.message));
  assert.throws(() => parsePi(failed('error', 'Authentication failed: fixture-secret; Bearer private-token'),
    0, '', ['fixture-secret']), error => error instanceof Error && /Authentication failed/.test(error.message) &&
      !/fixture-secret|private-token/.test(error.message));
  assert.throws(() => parsePi('', 1, 'API_KEY=private-key password=private-pass'),
    error => error instanceof Error && !/private-key|private-pass/.test(error.message));
  assert.throws(() => parsePi(failed('error', 'x'.repeat(20000))), error => error instanceof Error && error.message.length < 6200);
  assert.deepEqual(parsePi(failed('error', '429 rate limit') + '\n' + events.map(event => JSON.stringify(event)).join('\n')),
    { message: 'done' });
});

test('OpenAI-compatible scribe profiles use a private file and pass the key only by environment name', async t => {
  const { config, root } = await fixture(t);
  const configPath = join(root, 'config.json');
  const work = join(root, 'workspace');
  await mkdir(work);
  const keyName = 'NOME_TEST_SCRIBE_KEY';
  const endpoint = { baseUrl: 'https://models.example/v1', apiKeyEnv: keyName };
  const model = 'vendor/coder';
  config.agents.scribe = { ...config.agents.scribe, provider: 'scribe-api', model, endpoint };
  await writeFile(configPath, JSON.stringify(config));
  const loaded = await loadConfig(configPath);
  const runner = new PodmanRunner(loaded);
  const oldKey = process.env[keyName];
  delete process.env[keyName];
  t.after(() => {
    if (oldKey === undefined) delete process.env[keyName];
    else process.env[keyName] = oldKey;
  });

  const request = { role: 'scribe', phase: 'implement', change: 'fixture', prompt: 'Implement it.' } as const;
  const signal = new AbortController().signal;
  await assert.rejects(runner.agent(request, work, signal), new RegExp(keyName));
  const key = 'fixture-token-value';
  process.env[keyName] = key;
  let profile = '';
  runner.execute = async (_name, argv, _signal, _input, env) => {
    const mount = argv.find(arg => arg.endsWith(':/pi-auth:rw,Z'));
    assert.ok(mount);
    profile = mount.split(':/pi-auth:')[0];
    const contents = await readFile(join(profile, 'models.json'), 'utf8');
    assert.equal(contents.includes(key), false);
    assert.equal(argv.some(part => part.includes(key)), false);
    assert.equal(argv[argv.indexOf(keyName) - 1], '--env');
    assert.equal(argv[argv.indexOf('--model') + 1], model);
    assert.equal(env?.[keyName], key);
    const provider = JSON.parse(contents).providers['scribe-api'];
    assert.equal(provider.api, 'openai-completions');
    assert.equal(provider.baseUrl, endpoint.baseUrl);
    assert.equal(provider.apiKey, '$' + keyName);
    assert.equal(provider.models[0].id, model);
    return { code: 1, stdout: '', stderr: '' };
  };
  await assert.rejects(runner.agent(request, work, signal), /exited with status 1/);
  assert.ok(profile);
  await assert.rejects(readFile(join(profile, 'models.json')), { code: 'ENOENT' });

  config.agents.scribe.endpoint = { ...endpoint, baseUrl: 'https://user:token@models.example/v1' };
  await writeFile(configPath, JSON.stringify(config));
  await assert.rejects(loadConfig(configPath), /Invalid agent configuration for scribe/);
});

test('web handler serves the workspace UI and requires authenticated same-origin actions', async t => {
  const { config } = await fixture(t);
  const { createHandler } = await import('../src/http.ts');
  const { Readable } = await import('node:stream');
  const controller = new Workflow(config, {
    async agent() { return blueprint; },
    async checks() { return passing; },
  });
  const password = 'fixture-password-for-http';
  const handler = createHandler(controller, password);
  const authorization = 'Basic ' + Buffer.from('nome:' + password).toString('base64');

  async function request(url: string, method: string, headers: Record<string, string> = {}) {
    let status = 0;
    let text = '';
    const sent: Record<string, string> = {};
    const req = Object.assign(Readable.from(['{}']), {
      url, method, headers: { host: '127.0.0.1:8765', ...headers },
    });
    const res = {
      headersSent: false,
      setHeader(name: string, value: string) { sent[name] = value; },
      writeHead(code: number) { status = code; this.headersSent = true; },
      end(data?: string | Buffer) { text = data?.toString() ?? ''; },
    };
    await handler(req as unknown as import('node:http').IncomingMessage, res as unknown as import('node:http').ServerResponse);
    return { status, text, sent };
  }

  assert.equal((await request('/', 'GET')).status, 401);
  const page = await request('/', 'GET', { authorization });
  assert.equal(page.status, 200);
  assert.match(page.text, /Discuss with Nomarch/);
  assert.match(page.sent['Content-Security-Policy'], /frame-ancestors 'none'/);
  const repos = await request('/api/repos', 'GET', { authorization });
  assert.deepEqual(JSON.parse(repos.text), [{ id: 'one', target: 'main' }, { id: 'two', target: 'main' }]);
  assert.equal((await request('/api/repos/one', 'POST', { authorization })).status, 403);
  assert.equal((await request('/api/repos/one', 'POST', {
    authorization, 'x-nome-action': '1', origin: 'https://other.example',
  })).status, 403);
});

test('npm script changes reach tests and paused findings reach Scribe before retrying', async t => {
  const { config, one } = await fixture(t);
  one.setup = 'npm-ci';
  let workers = 0;
  let checks = 0;
  const workflow = new Workflow(config, {
    async agent(request, dir) {
      if (request.phase === 'discuss') return blueprint;
      if (request.phase === 'review') return { verdict: 'pass', findings: 'Verified' };
      if (++workers === 2) assert.match(request.prompt, /Correct the database test/);
      const pkg = workers === 1 ? { scripts: { shortcut: 'node example.js' } } : { dependencies: { changed: '1' } };
      await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
      return { summary: 'Updated manifest', completed: [1] };
    },
    async checks() {
      checks++;
      throw new Error('Verification unavailable');
    },
  });
  await workflow.init();
  t.after(() => workflow.shutdown());
  const id = 'update-scripts';
  await workflow.action(one, { type: 'create', id, message: 'Add a shortcut' });
  const draft = await waitFor(workflow, one, id, 'draft');
  await workflow.action(one, { type: 'approve', id, expected: draft.oid });
  const paused = await waitFor(workflow, one, id, 'paused');
  assert.equal(paused.state.error, 'Verification unavailable');
  await workflow.action(one, { type: 'resume', id, expected: paused.oid, message: 'Correct the database test' });
  const blocked = await waitFor(workflow, one, id, 'paused');
  assert.match(blocked.state.error ?? '', /npm install inputs changed/);
  assert.equal(workers, 2);
  assert.equal(checks, 1);
});
