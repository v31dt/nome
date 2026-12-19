import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type ScribeSession = {
  scope: string;
  attempt: string;
  previous?: string;
};

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const folder = (state: string, scope: string) => join(state, 'scribe-sessions', digest(scope));
const sealedPath = (state: string, scope: string, id: string) => join(folder(state, scope), id + '.json');

export async function savedSession(state: string, scope: string, id: string | undefined) {
  if (!id || !uuid.test(id)) return;
  try {
    if (await stat(join(folder(state, scope), 'closed')).then(() => true, () => false)) return;
    const saved = JSON.parse(await readFile(sealedPath(state, scope, id), 'utf8'));
    if (typeof saved.transcript === 'string' && saved.hash === digest(saved.transcript) &&
        typeof saved.provider === 'string') return saved as { transcript: string; provider: string };
  } catch { /* Missing or damaged context can be rebuilt from the candidate. */ }
}

export async function openScribeSession(state: string, session: ScribeSession, providerIdentity: string) {
  if (!uuid.test(session.attempt)) throw new Error('Invalid Scribe attempt ID');
  const root = folder(state, session.scope);
  const cwd = join(root, 'client');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const dir = join(root, session.attempt);
  await mkdir(dir, { mode: 0o700 });
  const file = join(dir, 'session.jsonl');
  const provider = digest(providerIdentity);
  const previous = await savedSession(state, session.scope, session.previous);
  const resumed = previous?.provider === provider;
  if (resumed) await writeFile(file, previous.transcript, { flag: 'wx', mode: 0o600 });
  return { cwd, dir, file, resumed, async close() {
    try {
      const transcript = await readFile(file, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const boundary = completeTranscript(transcript, cwd);
      if (boundary && (!resumed || boundary !== previous.transcript)) {
        const path = sealedPath(state, session.scope, session.attempt);
        const temporary = path + '.' + randomUUID();
        try {
          await writeFile(temporary, JSON.stringify({ provider, transcript: boundary, hash: digest(boundary) }),
            { flag: 'wx', mode: 0o600, flush: true });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } };
}

export function completeTranscript(raw: string, cwd: string) {
  // Pi appends JSONL synchronously. A killed writer can leave a partial line or
  // an assistant tool call whose result was never recorded.
  const lines = raw.split('\n').slice(0, -1);
  const pending = new Set<string>();
  let boundary = 0;
  let activeTurn = false;
  let atBoundary = false;
  for (const [index, line] of lines.entries()) {
    let entry;
    try { entry = JSON.parse(line); } catch { break; }
    if (index === 0 && (entry.type !== 'session' || entry.cwd !== cwd)) return '';
    if (entry.type === 'compaction' && atBoundary) boundary = index + 1;
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role === 'user') {
      if (pending.size) break;
      activeTurn = true;
      atBoundary = false;
    } else if (activeTurn && message.role === 'assistant') {
      if (pending.size || message.stopReason === 'aborted' || message.stopReason === 'error') break;
      for (const block of message.content ?? []) {
        if (block.type === 'toolCall') pending.add(block.id);
      }
      atBoundary = !pending.size;
      if (atBoundary) boundary = index + 1;
    } else if (activeTurn && message.role === 'toolResult') {
      if (!pending.delete(message.toolCallId)) break;
      atBoundary = !pending.size;
      if (atBoundary) boundary = index + 1;
    }
  }
  return boundary ? lines.slice(0, boundary).join('\n') + '\n' : '';
}

export async function releaseScribeAttempt(state: string, session: ScribeSession, keep: string | undefined) {
  const { scope, previous, attempt } = session;
  const obsolete = [previous, attempt].filter((id): id is string => !!id && uuid.test(id) && id !== keep);
  await Promise.all([
    rm(scribeWorkspaceMarker(state, session), { force: true }),
    ...obsolete.map(id => rm(sealedPath(state, scope, id), { force: true })),
  ]);
}

export function scribeWorkspaceMarker(state: string, session: ScribeSession) {
  if (!uuid.test(session.attempt)) throw new Error('Invalid Scribe attempt ID');
  return join(folder(state, session.scope), session.attempt + '.ready');
}

export async function markScribeWorkspaceReady(state: string, session: ScribeSession) {
  const marker = scribeWorkspaceMarker(state, session);
  await mkdir(folder(state, session.scope), { recursive: true, mode: 0o700 });
  await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
}

export async function retireScribeSession(state: string, scope: string) {
  await writeFile(join(folder(state, scope), 'closed'), '', { mode: 0o600, flag: 'wx' }).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'EEXIST') throw error;
  });
}

export async function pruneScribeSessions(state: string, now = Date.now()) {
  const parent = join(state, 'scribe-sessions');
  const directories = await readdir(parent, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const dir of directories) {
    if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
    const path = join(parent, dir.name);
    const closed = await stat(join(path, 'closed')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (closed && now - closed.mtimeMs >= 7 * 24 * 60 * 60 * 1000) await rm(path, { recursive: true, force: true });
  }
}
