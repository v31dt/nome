import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config, Repository } from './config.ts';
import { slug } from './config.ts';
import type { Runner } from './agents.ts';
import { checked } from './process.ts';
import { Checkout, changePath, changeRef, integrate, targetRef, refValue, repoGit, updateChange, verifyRepo } from './repository.ts';

type Step = 'discuss' | 'implement' | 'test' | 'review';
type Phase = 'draft' | 'queued' | 'running' | 'paused' | 'approval' | 'integrated' | 'cancelled';
type State = {
  id: string;
  phase: Phase;
  base: string;
  step?: Step;
  approved?: string;
  corrections: number;
  error?: string;
};
type Change = { state: State; oid: string; path: string };
type Action = { type: string; id: string; expected?: string; message?: string };

const terminal = (state: State) => ['integrated', 'cancelled'].includes(state.phase);
const taskLine = /^([ \t]*[-*] \[)([ xX])(\][ \t]+.+)$/gm;
const artifact = /^(?:proposal\.md|design\.md|tasks\.md|specs\/[a-z0-9][a-z0-9-]*\/spec\.md)$/;
const stateFile = 'workflow.md';
const stateText = (state: State) => '# nome workflow\n\n```json\n' + JSON.stringify(state, null, 2) + '\n```\n';
const readState = (text: string): State => JSON.parse(text.split('```')[1].slice(4));

export class WorkflowError extends Error {
  status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

const object = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid agent response');
  return value as Record<string, unknown>;
};

const field = (value: unknown, name: string) => {
  if (typeof value !== 'string' || value.length > 200_000) throw new Error(`Invalid agent field ${name}`);
  return value;
};

export class Workflow {
  config: Config;
  runner: Runner;
  tail: Promise<unknown> = Promise.resolve();
  active?: { repo: string; id: string; controller: AbortController };
  stopping = false;

  constructor(config: Config, runner: Runner) {
    this.config = config;
    this.runner = runner;
  }

  private serial<T>(job: () => Promise<T>) {
    const next = this.tail.then(job);
    this.tail = next.catch(() => undefined);
    return next;
  }

  async init() {
    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.config.stateDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^checkout-[A-Za-z0-9]{6}$/.test(entry.name)) {
        await rm(join(this.config.stateDir, entry.name), { recursive: true, force: true });
      }
    }
    for (const repo of this.config.repositories) {
      await verifyRepo(repo);
      for (const change of await this.list(repo)) {
        if (['running', 'queued'].includes(change.state.phase)) {
          await this.save(repo, change, { ...change.state, phase: 'paused', error: 'Interrupted. Resume to continue.' });
        }
      }
    }
  }

  shutdown() {
    this.stopping = true;
    this.active?.controller.abort();
    return this.jobs.then(() => this.tail);
  }

  repo(id: string) {
    const repo = this.config.repositories.find(item => item.id === id);
    if (!repo) throw new WorkflowError('Repository not found', 404);
    return repo;
  }

  async list(repo: Repository) {
    const refs = await repoGit(repo, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/nome/']);
    return Promise.all(refs.trim().split('\n').filter(Boolean).map(id => this.get(repo, id)));
  }

  async get(repo: Repository, id: string): Promise<Change> {
    if (!slug.test(id)) throw new WorkflowError('Invalid change ID', 400);
    const oid = await refValue(repo, changeRef(id));
    if (!oid) throw new WorkflowError('Change not found', 404);
    const files = await repoGit(repo, ['ls-tree', '-r', '--name-only', oid, '--', 'openspec/changes']);
    const archived = new RegExp(`^openspec/changes/archive/\\d{4}-\\d{2}-\\d{2}-${id}/${stateFile}$`);
    const paths = files.split('\n');
    const active = `${changePath(id)}/${stateFile}`;
    const match = paths.includes(active) ? active : paths.find(path => archived.test(path));
    if (!match) throw new Error(`Missing workflow record for ${id}`);
    const state = readState(await repoGit(repo, ['show', `${oid}:${match}`]));
    if (state.id !== id) throw new Error('Change record does not match branch');
    return { oid, state, path: match.slice(0, -stateFile.length - 1) };
  }

  async detail(repo: Repository, id: string) {
    const change = await this.get(repo, id);
    const files = (await repoGit(repo, ['ls-tree', '-r', '--name-only', change.oid, '--', change.path]))
      .split('\n').filter(path => path.startsWith(change.path + '/') && path.endsWith('.md'));
    const entries = await Promise.all(files.map(async path => [
      path.slice(change.path.length + 1), await repoGit(repo, ['show', `${change.oid}:${path}`]),
    ]));
    return { ...change, artifacts: Object.fromEntries(entries), diff: await this.diff(repo, change) };
  }

  private diff(repo: Repository, change: Change) {
    return repoGit(repo, ['diff', '--no-ext-diff', '--no-textconv', change.state.base, change.oid, '--', '.', ':(exclude)openspec']);
  }

  private async checkout<T>(repo: Repository, oid: string, job: (checkout: Checkout) => Promise<T>) {
    const checkout = await Checkout.open(repo, oid, this.config.stateDir);
    try { return await job(checkout); } finally { await checkout.close(); }
  }

  private async record(checkout: Checkout, path: string, heading: string, text: string) {
    const previous = await checkout.read(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    await checkout.write(path, `${previous}## ${heading}\n\n${text}\n\n`);
  }

  private async save(repo: Repository, change: Change, state: State, edit?: (co: Checkout) => Promise<void>, create = false) {
    return this.checkout(repo, change.oid, async co => {
      await edit?.(co);
      const path = `${change.path}/${stateFile}`;
      await co.write(path, stateText(state));
      const oid = await co.export(repo, `nome: ${state.id} ${state.phase}`, [change.path]);
      await updateChange(repo, state.id, oid, create ? '0'.repeat(oid.length) : change.oid);
      return { oid, state, path: change.path };
    });
  }

  private openspec(co: Checkout, args: string[]) {
    return checked([this.config.openspec, ...args], {
      cwd: co.dir,
      env: { PATH: process.env.PATH, HOME: co.root, LANG: 'C.UTF-8', OPENSPEC_TELEMETRY: '0' },
    });
  }

  private validate(co: Checkout, id: string) {
    return this.openspec(co, ['validate', id, '--type', 'change', '--strict', '--no-interactive']);
  }

  action(repo: Repository, action: Action) {
    if (!action || typeof action.id !== 'string' || !slug.test(action.id) || action.id.length > 80) {
      throw new WorkflowError('Invalid change ID', 400);
    }
    if (action.type === 'cancel' && this.active?.repo === repo.id && this.active.id === action.id) {
      const job = this.active;
      return this.get(repo, action.id).then(change => {
        if (change.oid !== action.expected || this.active !== job) throw new WorkflowError('Change revision has moved');
        job.controller.abort();
        return change;
      });
    }
    return this.serial(async () => {
      if (this.stopping) throw new WorkflowError('Service is shutting down', 503);
      const message = () => {
        if (typeof action.message !== 'string' || !action.message.trim() || action.message.length > 20_000) {
          throw new WorkflowError('Enter a message of 1–20,000 characters', 400);
        }
        return action.message.trim();
      };
      if (action.type === 'create') {
        const input = message();
        const changes = await this.list(repo);
        if (changes.some(change => !terminal(change.state))) throw new WorkflowError('Repository already has an active change');
        if (changes.some(change => change.state.id === action.id)) throw new WorkflowError('Change ID is already in use');
        const base = (await refValue(repo, targetRef(repo)))!;
        const created = await this.save(repo, {
          oid: base, path: changePath(action.id),
          state: { id: action.id, base, phase: 'draft', corrections: 0 },
        }, { id: action.id, base, phase: 'queued', step: 'discuss', corrections: 0 },
        co => this.record(co, `${changePath(action.id)}/discussion.md`, 'Human', input), true);
        this.schedule(repo, created.state.id);
        return created;
      }
      const change = await this.get(repo, action.id);
      if (change.oid !== action.expected) throw new WorkflowError('Change revision has moved');
      const state = change.state;
      if (terminal(state)) throw new WorkflowError('Change has ended');
      if (action.type === 'integrate' && state.phase === 'approval') {
        return this.finish(repo, change);
      }
      if (action.type === 'cancel') {
        return this.save(repo, change, { ...state, phase: 'cancelled', error: undefined });
      }
      let next: State;
      let edit: ((co: Checkout) => Promise<void>) | undefined;
      if (action.type === 'message' && ['draft', 'approval', 'paused'].includes(state.phase)) {
        const input = message();
        next = { ...state, phase: 'queued', step: 'discuss', approved: undefined, corrections: 0, error: undefined };
        edit = co => this.record(co, `${change.path}/discussion.md`, 'Human', input);
      } else if (action.type === 'approve' && state.phase === 'draft') {
        await this.checkout(repo, change.oid, async co => {
          try {
            for (const artifactName of ['proposal.md', 'design.md', 'tasks.md']) {
              const content = await co.read(`${change.path}/${artifactName}`).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return '';
              });
              if (!content.trim()) throw new Error(`Missing OpenSpec artifact ${artifactName}`);
            }
            await this.validate(co, state.id);
            const tasks = await co.read(`${change.path}/tasks.md`);
            if (![...tasks.matchAll(taskLine)].length) throw new Error('At least one task is required');
          } catch (error) {
            throw new WorkflowError((error as Error).message);
          }
        });
        next = { ...state, phase: 'queued', step: 'implement', approved: change.oid, corrections: 0 };
      } else if (action.type === 'resume' && state.phase === 'paused' && state.step) {
        next = { ...state, phase: 'queued', corrections: 0, error: undefined };
      } else {
        throw new WorkflowError('Action is unavailable in this phase');
      }
      const saved = await this.save(repo, change, next, edit);
      this.schedule(repo, state.id);
      return saved;
    });
  }

  private schedule(repo: Repository, id: string) {
    // Defer work until after the action response and let other repositories enqueue.
    setImmediate(() => void this.execute(repo, id).catch(error => console.error(`${repo.id}/${id}: ${error.message}`)));
  }

  private jobs: Promise<void> = Promise.resolve();
  private execute(repo: Repository, id: string) {
    const scheduled = this.jobs.then(() => this.executeOne(repo, id));
    this.jobs = scheduled.catch(() => undefined);
    return scheduled;
  }

  private async executeOne(repo: Repository, id: string) {
    const controller = new AbortController();
    const signal = controller.signal;
    let change = await this.serial(async () => {
      if (this.stopping) return;
      const queued = await this.get(repo, id);
      if (queued.state.phase !== 'queued') return;
      const running = await this.save(repo, queued, { ...queued.state, phase: 'running' });
      this.active = { repo: repo.id, id, controller };
      return running;
    });
    if (!change) return;
    try {
      while (change.state.phase === 'running') {
        const current: Change = change;
        const state = current.state;
        const step = state.step!;
        signal.throwIfAborted();
        change = await this.checkout(repo, current.oid, async co => {
          const notes = `${current.path}/review.md`;
          const prompt = `Read ${current.path}/ and the repository. Change ID: ${id}.`;
          if (step === 'discuss') {
            const answer = object(await this.runner.agent({ role: 'nomarch', phase: step, change: id, prompt }, co.dir, signal));
            const reply = field(answer.message, 'message');
            const artifacts = answer.artifacts === undefined ? {} : object(answer.artifacts);
            if (Object.keys(artifacts).length) {
              const tracked = (await co.git(['ls-files', '-z', '--', current.path])).split('\0').filter(Boolean);
              const superseded = tracked.filter(path => artifact.test(path.slice(current.path.length + 1)));
              if (superseded.length) await co.git(['rm', '--', ...superseded]);
            }
            for (const [file, text] of Object.entries(artifacts)) {
              if (!artifact.test(file)) throw new Error('Invalid OpenSpec artifact name');
              await co.write(`${current.path}/${file}`, file === 'tasks.md' ? field(text, file).replace(taskLine, '$1 $3') : field(text, file));
            }
            await this.record(co, `${current.path}/discussion.md`, 'Nomarch', reply);
            return this.commitStep(repo, current, co, { ...state, phase: 'draft', step: undefined }, signal);
          }
          if (!state.approved) throw new Error('Missing spec approval');
          if (step === 'implement') {
            const tasksPath = `${current.path}/tasks.md`;
            const original = await co.read(tasksPath);
            const answer = object(await this.runner.agent({ role: 'scribe', phase: step, change: id, prompt }, co.dir, signal));
            await co.git(['add', '-f', '-A', '--', 'openspec']);
            const paths = await co.stage();
            const modifications = await co.git(['diff', '--cached', '--raw', '--no-renames']);
            if (/^:\d{6} 160000 /m.test(modifications)) throw new Error('scribe added a Git submodule');
            if (paths.some(path => path === 'openspec' || path.startsWith('openspec/'))) {
              throw new Error('scribe changed protected OpenSpec files');
            }
            if ((await co.read(tasksPath)) !== original) throw new Error('Task text changed');
            const completed = answer.completed;
            const count = [...original.matchAll(taskLine)].length;
            if (!Array.isArray(completed) || completed.some(i => !Number.isInteger(i) || i < 1 || i > count)) {
              throw new Error('Invalid task positions');
            }
            let position = 0;
            await co.write(tasksPath, original.replace(taskLine, (_, prefix, mark, suffix) =>
              prefix + (completed.includes(++position) ? 'x' : mark) + suffix));
            await this.record(co, notes, 'scribe', field(answer.summary, 'summary'));
            return this.commitStep(repo, current, co, { ...state, step: 'test' }, signal);
          }
          if (step === 'test') {
            const result = await this.runner.checks(repo, co.dir, signal);
            return this.serial(async () => {
              signal.throwIfAborted();
              const next = result.passed ? { ...state, step: 'review' as const } : this.correction(state, 'Project checks failed');
              return this.save(repo, current, next, clean =>
                this.record(clean, notes, `Checks at ${current.oid.slice(0, 12)}`, result.report));
            });
          }
          const diff = (await this.diff(repo, current)).slice(0, 150_000);
          const answer = object(await this.runner.agent({
            role: 'nomarch', phase: 'review', change: id, prompt: `${prompt}\n\nCandidate diff (up to 150,000 characters):\n${diff}`,
          }, co.dir, signal));
          const findings = field(answer.findings, 'findings');
          if (!['pass', 'changes'].includes(String(answer.verdict))) throw new Error('Invalid review verdict');
          const tasks = await co.read(`${current.path}/tasks.md`);
          const complete = [...tasks.matchAll(taskLine)].every(match => match[2] !== ' ');
          const next = answer.verdict === 'pass' && complete
            ? { ...state, phase: 'approval' as const, step: undefined }
            : this.correction(state, complete ? 'Nomarch requested changes' : 'Tasks are incomplete');
          await this.record(co, notes, `Nomarch at ${current.oid.slice(0, 12)}`, `${answer.verdict}\n\n${findings}`);
          return this.commitStep(repo, current, co, next, signal);
        });
      }
    } catch (error) {
      const current: Change = change;
      const cancelled = signal.aborted && !this.stopping;
      await this.serial(() => this.save(repo, current, {
        ...current.state, phase: cancelled ? 'cancelled' : 'paused',
        error: cancelled ? undefined : this.stopping ? 'Interrupted. Resume to continue.' : (error as Error).message,
      }));
    } finally {
      this.active = undefined;
    }
  }

  private correction(state: State, error: string): State {
    if (state.corrections >= 2) return { ...state, phase: 'paused', step: 'implement', error };
    return { ...state, step: 'implement', corrections: state.corrections + 1 };
  }

  private async commitStep(repo: Repository, change: Change, co: Checkout, state: State, signal: AbortSignal) {
    return this.serial(async () => {
      signal.throwIfAborted();
      await co.write(`${change.path}/${stateFile}`, stateText(state));
      const oid = await co.export(repo, `nome: ${state.id} ${state.phase} ${state.step ?? ''}`.trim(), [change.path]);
      signal.throwIfAborted();
      await updateChange(repo, state.id, oid, change.oid);
      return { ...change, oid, state };
    });
  }

  private async finish(repo: Repository, change: Change) {
    const state = change.state;
    if (await refValue(repo, targetRef(repo)) !== state.base) {
      throw new WorkflowError('Target branch moved. Cancel and open a fresh change from the updated target.');
    }
    return this.checkout(repo, change.oid, async co => {
      await this.validate(co, state.id);
      if ([...(await co.read(`${change.path}/tasks.md`)).matchAll(taskLine)].some(match => match[2] === ' ')) {
        throw new WorkflowError('OpenSpec tasks are incomplete');
      }
      await this.record(co, `${change.path}/review.md`, 'Human integration approval', change.oid);
      await co.write(`${change.path}/${stateFile}`, stateText({ ...state, phase: 'integrated' }));
      await this.openspec(co, ['archive', state.id, '--yes']);
      if ((await co.stage()).some(path => !path.startsWith('openspec/'))) throw new Error('Archive changed project code');
      const archives = await readdir(join(co.dir, 'openspec', 'changes', 'archive'));
      const archive = archives.find(name => new RegExp('^\\d{4}-\\d{2}-\\d{2}-' + state.id + '$').test(name));
      if (!archive) throw new Error('OpenSpec did not archive the change');
      const archivePath = 'openspec/changes/archive/' + archive;
      if (readState(await co.read(archivePath + '/' + stateFile)).phase !== 'integrated') {
        throw new Error('Archive is missing the integration record');
      }
      const oid = await co.export(repo, 'nome: archive ' + state.id, [archivePath, 'openspec/specs']);
      await integrate(repo, state.id, oid, change.oid, state.base);
      return this.get(repo, state.id);
    });
  }
}
