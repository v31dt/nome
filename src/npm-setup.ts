import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checked } from './process.ts';

export const npmInputs = ['package.json', 'package-lock.json', '.npmrc', 'npm-shrinkwrap.json'];
export const npmInstall = ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund',
  '--registry=https://registry.npmjs.org/', '--userconfig=/tmp/nome-user.npmrc', '--globalconfig=/tmp/nome-global.npmrc'];

export const podmanEnvironment = () => {
  const { PATH, HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  return { PATH, HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS };
};

export const dependencyCache = (stateDir: string, scope: string) =>
  join(stateDir, 'npm-cache', createHash('sha256').update(scope).digest('hex'));

export async function pruneDependencyCache(stateDir: string) {
  const root = join(stateDir, 'npm-cache');
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    const path = join(root, entry);
    const stat = await lstat(path).catch(() => undefined);
    if (stat && (entry.startsWith('pending-') || Date.now() - stat.mtimeMs > 24 * 3600_000)) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

async function ordinaryFile(dir: string, name: string) {
  const path = join(dir, name);
  if (!(await lstat(path)).isFile()) throw new Error(name + ' must be a regular file');
  return readFile(path, 'utf8');
}

export function validateNpmInputs(manifest: string, lockfile: string) {
  const pkg = JSON.parse(manifest);
  const lock = JSON.parse(lockfile);
  if (pkg.workspaces || ![2, 3].includes(lock.lockfileVersion) || !lock.packages?.['']) {
    throw new Error('npm setup requires a root npm lockfile (version 2 or 3) without workspaces');
  }
  for (const [path, entry] of Object.entries(lock.packages) as [string, { resolved?: string; integrity?: string; link?: boolean; inBundle?: boolean }][]) {
    if (!path) continue;
    // Bundled children inherit integrity from the enclosing package archive.
    const parent = path.lastIndexOf('/node_modules/');
    const bundled = entry.inBundle === true && parent > 0 && Object.hasOwn(lock.packages, path.slice(0, parent)) &&
      entry.resolved === undefined && entry.integrity === undefined;
    if (!/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(path) ||
        path.split('/').some(part => part === '.' || part === '..') || entry.link ||
        (!bundled && (!entry.integrity || !entry.resolved || !/^https:\/\/registry\.npmjs\.org\/[\w@.%/-]+\.tgz$/.test(entry.resolved)))) {
      throw new Error('npm setup supports locked packages with integrity hashes from registry.npmjs.org');
    }
  }
}

type Progress = (activity: string, detail?: Record<string, unknown>) => void;
type Install = (dir: string, imageId: string) => Promise<void>;

export async function prepareDependencies(options: {
  dir: string; image: string; stateDir: string; signal: AbortSignal;
  cacheScope?: string; progress?: Progress; install: Install;
}) {
  const { dir, image, stateDir, signal, cacheScope, progress, install } = options;
  const started = Date.now();
  const exists = (path: string) => lstat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const mount = join(dir, 'node_modules');
  if (await exists(mount)) throw new Error('npm setup requires an unused node_modules path');
  for (const name of npmInputs.slice(2)) {
    if (await exists(join(dir, name))) throw new Error('npm setup does not support ' + name);
  }
  const [manifest, lockfile] = await Promise.all(npmInputs.slice(0, 2).map(name => ordinaryFile(dir, name)));
  validateNpmInputs(manifest, lockfile);
  const env = podmanEnvironment();
  const imageId = (await checked(['podman', 'image', 'inspect', '--format', '{{.Id}}', '--', image], { env, signal })).trim();
  if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(imageId)) throw new Error('Could not resolve npm setup image');
  const key = createHash('sha256').update(JSON.stringify([manifest, lockfile, imageId, process.arch, npmInstall])).digest('hex');
  const cache = cacheScope ? dependencyCache(stateDir, cacheScope) : undefined;
  const work = await mkdtemp(join(dirname(dir), 'npm-'));
  const modules = join(work, 'node_modules');
  const copy = (from: string, to: string) => checked(['cp', '-a', '--reflink=auto', '--', from, to], { signal });
  let mounted = false;
  const close = async () => {
    if (mounted) await rm(mount, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  };
  try {
    let hit = false;
    if (cache && await ordinaryFile(cache, 'key').then(value => value === key, () => false)) {
      try {
        await copy(join(cache, 'node_modules'), modules);
        hit = (await lstat(modules)).isDirectory();
      } catch {
        signal.throwIfAborted();
      }
    }
    progress?.(hit ? 'Reusing prepared dependencies' : 'Installing locked dependencies');
    if (!hit) {
      await rm(modules, { recursive: true, force: true });
      await Promise.all([writeFile(join(work, 'package.json'), manifest), writeFile(join(work, 'package-lock.json'), lockfile)]);
      await install(work, imageId);
      await mkdir(modules, { recursive: true });
      if (cache) {
        const size = Number((await checked(['du', '-sm', '--', modules], { signal })).split(/\s/)[0]);
        await rm(cache, { force: true, recursive: true });
        if (size <= 512) {
          await mkdir(dirname(cache), { recursive: true, mode: 0o700 });
          const pending = await mkdtemp(join(dirname(cache), 'pending-' + randomUUID() + '-'));
          try {
            await copy(modules, join(pending, 'node_modules'));
            await writeFile(join(pending, 'key'), key);
            await rename(pending, cache);
          } finally {
            await rm(pending, { recursive: true, force: true });
          }
        }
      }
    }
    await mkdir(mount);
    mounted = true;
    progress?.('Dependencies ready', { cacheHit: hit, setupMs: Date.now() - started });
    return { imageId, flags: ['--volume', modules + ':/workspace/node_modules:rw,Z'], close };
  } catch (error) {
    await close();
    throw error;
  }
}
