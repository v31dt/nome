import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checked, run } from './process.ts';
import type { Repository } from './config.ts';

const gitEnv = {
  PATH: process.env.PATH,
  LANG: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'nome',
  GIT_AUTHOR_EMAIL: 'nome@localhost',
  GIT_COMMITTER_NAME: 'nome',
  GIT_COMMITTER_EMAIL: 'nome@localhost',
};

const git = (dir: string, work?: string) => [
  'git', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
  `--git-dir=${dir}`, ...(work ? [`--work-tree=${work}`] : []),
];

export function repoGit(repo: Repository, args: string[], input?: string) {
  return checked([...git(repo.path), ...args], { env: gitEnv, input });
}

export const changeRef = (id: string) => `refs/heads/nome/${id}`;
export const targetRef = (repo: Repository) => `refs/heads/${repo.target}`;
export const changePath = (id: string) => `openspec/changes/${id}`;
export const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export async function refValue(repo: Repository, ref: string) {
  const result = await run([...git(repo.path), 'show-ref', '--verify', '--hash', ref], { env: gitEnv });
  return result.code === 0 ? result.stdout.trim() : null;
}

export async function verifyRepo(repo: Repository) {
  if ((await repoGit(repo, ['rev-parse', '--is-bare-repository'])).trim() !== 'true') {
    throw new Error(`${repo.id} requires a bare Git repository`);
  }
  await repoGit(repo, ['check-ref-format', targetRef(repo)]);
  if (!await refValue(repo, targetRef(repo))) throw new Error(`Missing target branch for ${repo.id}`);
}

export class Checkout {
  readonly root: string;
  readonly dir: string;
  readonly gitDir: string;

  constructor(root: string) {
    this.root = root;
    this.dir = join(root, 'work');
    this.gitDir = join(root, 'git');
  }

  git(args: string[]) {
    return checked([...git(this.gitDir, this.dir), ...args], { env: gitEnv, cwd: this.dir });
  }

  static async open(repo: Repository, oid: string, stateDir: string) {
    if (!oidPattern.test(oid)) throw new Error('Invalid checkout revision');
    const checkout = new Checkout(await mkdtemp(join(stateDir, 'checkout-')));
    try {
      await mkdir(checkout.dir);
      const format = (await repoGit(repo, ['rev-parse', '--show-object-format'])).trim();
      await checked(['git', 'init', '--bare', '--template=', `--object-format=${format}`, checkout.gitDir], { env: gitEnv });
      await checkout.git(['fetch', '--no-tags', repo.path, oid]);
      await checkout.git(['checkout', '--detach', oid]);
      const openspec = await checkout.git(['ls-files', '--stage', '-z', '--', 'openspec']);
      if (openspec.split('\0').some(entry => /^(120000|160000) /.test(entry))) {
        throw new Error('OpenSpec paths must be regular files and directories');
      }
      return checkout;
    } catch (error) {
      await checkout.close();
      throw error;
    }
  }

  async write(path: string, content: string) {
    if (!/^[a-zA-Z0-9._/-]+$/.test(path) || path.split('/').some(part => !part || part === '..' || part === '.')) {
      throw new Error('Invalid artifact path');
    }
    const parts = path.split('/');
    const file = parts.pop()!;
    let parent = this.dir;
    for (const part of parts) {
      parent = join(parent, part);
      await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid artifact directory');
    }
    const destination = join(parent, file);
    const existing = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('Invalid artifact file');
    await writeFile(destination, content);
  }

  read(path: string) { return readFile(join(this.dir, path), 'utf8'); }

  async stage() {
    await this.git(['add', '-A']);
    return (await this.git(['diff', '--cached', '--name-only', '-z', '--no-renames'])).split('\0').filter(Boolean);
  }

  async export(repo: Repository, message: string, requiredPaths: string[] = []) {
    await this.stage();
    if (requiredPaths.length) await this.git(['add', '-f', '--', ...requiredPaths]);
    await this.git(['commit', '--allow-empty', '-m', message]);
    const oid = (await this.git(['rev-parse', 'HEAD'])).trim();
    await repoGit(repo, ['fetch', '--no-write-fetch-head', '--no-tags', this.gitDir, oid]);
    return oid;
  }

  async close() { await rm(this.root, { recursive: true, force: true }); }
}

export function updateChange(repo: Repository, id: string, oid: string, expected: string) {
  return repoGit(repo, ['update-ref', changeRef(id), oid, expected]);
}

export async function integrate(repo: Repository, id: string, archived: string, reviewed: string, base: string) {
  await repoGit(repo, ['merge-base', '--is-ancestor', base, archived]);
  await repoGit(repo, ['update-ref', '--stdin'], [
    'start',
    `update ${changeRef(id)} ${archived} ${reviewed}`,
    `update ${targetRef(repo)} ${archived} ${base}`,
    'prepare', 'commit', '',
  ].join('\n'));
}
