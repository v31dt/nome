import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, rmSync, rmdirSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { currentBranch, discoverRepo, nomeState, readSettings, replaceSettings, saveSettings, type ModelChoice, type Project, type RepoSource, type TestSettings } from "./nome-project.ts";

const exec = promisify(execFile);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const gitEnv = {
  PATH: process.env.PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Nome", GIT_AUTHOR_EMAIL: "nome@localhost", GIT_COMMITTER_NAME: "Nome", GIT_COMMITTER_EMAIL: "nome@localhost",
};

async function git(root: string, args: string[]) {
  const { stdout } = await exec("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "core.fsmonitor=false", ...args], { env: gitEnv, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

const list = (value: string) => value.split("\0").filter(Boolean);
const local = (root: string, path: string) => lstat(join(root, path)).catch(error => {
  if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
});

export type Handoff = { id: string; root: string; state: string; project: Project; checkout?: { common: string; branch: string | null }; provisional?: boolean };
export type HandoffResult =
  | { phase: "ready"; oid?: string; files: string[]; filesTruncated?: boolean; checks: string; review: string; summary?: string; latestCheck?: string }
  | { phase: "conflict"; files?: string[]; patch: string; reason: string };

export type PendingReferenceIdentity = {
  name: string;
  root: string;
  common: string;
  head: string;
  rootDevice: string;
  rootInode: string;
  commonDevice: string;
  commonInode: string;
};

export type PendingHandoff = {
  version: 1;
  id: string;
  description: string;
  artifacts: Record<string, string>;
  target: {
    root: string;
    repository?: string;
    checkout?: { common: string; branch: string | null };
  };
  references: string[];
  referenceIdentities?: PendingReferenceIdentity[];
  checkProfile: TestSettings & { scribe: ModelChoice; thinking: string };
  timestamp: string;
};

export const handoffRecord = (sessionId: string) => join(nomeState(), "handoffs", digest(sessionId), "current.json");
export const pendingHandoffRecord = (sessionId: string, root: string) =>
  join(nomeState(), "handoffs", digest(sessionId), "pending", digest(root) + ".json");
export const readPendingHandoff = (sessionId: string, root: string) =>
  readSettings<PendingHandoff>(pendingHandoffRecord(sessionId, root));
export function listPendingHandoffs(sessionId: string): PendingHandoff[] {
  const directory = join(nomeState(), "handoffs", digest(sessionId), "pending");
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .map(name => readSettings<PendingHandoff>(join(directory, name)))
    .filter((pending): pending is PendingHandoff => !!pending && pending.version === 1);
}
export function savePendingHandoff(sessionId: string, pending: PendingHandoff) {
  replaceSettings(pendingHandoffRecord(sessionId, pending.target.root), pending);
}
export function removePendingHandoff(sessionId: string, root: string) {
  const path = pendingHandoffRecord(sessionId, root);
  rmSync(path, { force: true });
  try { rmdirSync(dirname(path)); } catch { /* Another pending slot in this session remains. */ }
}
export function removePendingIfCurrent(sessionId: string, pending: PendingHandoff) {
  const current = readPendingHandoff(sessionId, pending.target.root);
  if (current && JSON.stringify(current) === JSON.stringify(pending)) {
    removePendingHandoff(sessionId, pending.target.root);
  }
}
const resultFile = (handoff: Handoff) => join(handoff.state, "result.json");
export const handoffResult = (handoff: Handoff) => readSettings<HandoffResult>(resultFile(handoff));

export function newHandoff(record: string, root: string, id: string, project: Pick<Project, "settingsFile" | "scribeImage">): Handoff {
  const state = join(dirname(record), randomUUID());
  return { id, root, state, project: { ...project, repository: join(state, "repository.git"), branch: "baseline" } };
}

async function sameCheckout(handoff: Handoff) {
  if (!handoff.checkout) return true;
  const source = await discoverRepo(handoff.root);
  return source?.common === handoff.checkout.common &&
    (await currentBranch(handoff.root) ?? null) === handoff.checkout.branch;
}

export async function snapshotHandoff(handoff: Handoff, source?: RepoSource) {
  if (!await sameCheckout(handoff)) throw new Error("The checkout changed after the handoff was proposed. Review the current branch and delegate again.");
  const { root, state, project } = handoff;
  const gitDir = [`--git-dir=${project.repository}`, `--work-tree=${root}`];
  await mkdir(state, { recursive: true, mode: 0o700 });
  await git(state, ["init", "--bare", "--template=", "--object-format=sha1", "-b", project.branch, project.repository]);
  // The index and all objects live in the private repository. Git reads the working folder's ignore rules.
  await git(root, [...gitDir, "add", "--all", "--", "."]);
  if (source) {
    // Files tracked by the original repo still belong to the baseline when its ignore rules now cover them.
    const tracked = list(await git(root, ["ls-files", "-z", "--cached"]));
    const included = [];
    for (const path of new Set(tracked)) {
      const info = await local(root, path);
      if (info?.isFile() || info?.isSymbolicLink()) included.push(path);
    }
    if (included.length) {
      const paths = join(state, "tracked-paths");
      await writeFile(paths, included.join("\0") + "\0", { mode: 0o600 });
      await git(root, ["--literal-pathspecs", ...gitDir, "add", "-f", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"]);
    }
  }
  const entries = list(await git(state, [...gitDir, "ls-files", "-z", "--stage"]));
  if (!source && entries.some(line => line.startsWith("160000 "))) {
    throw new Error("This folder contains a nested Git checkout. Open the intended checkout to hand off a change.");
  }
  await git(state, [...gitDir, "commit", "--allow-empty", "-m", "Nome working-folder baseline"]);
}

const publishing = new Map<string, Promise<HandoffResult>>();
const applying = new Map<string, Promise<void>>();

export function publishHandoff(handoff: Handoff, base: string, revision: string, review: string,
  extra: { summary?: string; latestCheck?: string } = {}): Promise<HandoffResult> {
  const prior = publishing.get(handoff.state);
  if (prior) return prior;
  const published = (applying.get(handoff.root) ?? Promise.resolve()).then(() => publish(handoff, base, revision, review, extra));
  const done = published.then(() => {}, () => {});
  publishing.set(handoff.state, published);
  applying.set(handoff.root, done);
  return published.finally(() => {
    publishing.delete(handoff.state);
    if (applying.get(handoff.root) === done) applying.delete(handoff.root);
  });
}

async function publish(handoff: Handoff, base: string, revision: string, review: string,
  extra: { summary?: string; latestCheck?: string } = {}): Promise<HandoffResult> {
  const previous = handoffResult(handoff);
  if (previous) return previous;
  const { root, state, project, id } = handoff;
  const privateGit = [`--git-dir=${project.repository}`];
  const workTree = [`--work-tree=${root}`];
  const path = `openspec/changes/${id}`;
  const range = ["--no-ext-diff", "--no-textconv", "--no-renames", base, revision, "--", ".",
    ...["workflow.md", "discussion.md", "review.md"].map(file => `:(exclude,literal)${path}/${file}`)];
  const files = list(await git(state, [...privateGit, "diff", "--name-only", "-z", ...range]));
  const patch = join(state, "reviewed.patch");
  await writeFile(patch, await git(state, [...privateGit, "diff", "--binary", "--full-index", ...range]), { mode: 0o600 });
  const conflict = (fields: Omit<Extract<HandoffResult, { phase: "conflict" }>, "phase" | "patch">) => {
    const result = { phase: "conflict" as const, patch, ...fields };
    saveSettings<HandoffResult>(resultFile(handoff), result);
    return result;
  };
  if (await realpath(root).catch(() => undefined) !== root) {
    return conflict({ reason: "The original working folder moved while Scribe was working." });
  }
  if (files.length) {
    const original = new Set(list(await git(state, [...privateGit, "ls-tree", "-r", "--name-only", "-z", base])));
    // Diff against the private baseline using a separate index to detect edits to any touched file, even outside the patch hunks.
    const tracked = files.filter(file => original.has(file)).map(file => `:(literal)${file}`);
    const changed = tracked.length ? list(await git(root, [...privateGit, ...workTree, "diff", "--name-only", "-z",
      "--no-ext-diff", "--no-textconv", base, "--", ...tracked])) : [];
    for (const file of files) {
      if (!original.has(file) && await local(root, file)) changed.push(file);
    }
    if (changed.length) return conflict({ files: changed, reason: "These files changed while Scribe was working." });
    if (!await sameCheckout(handoff)) return conflict({ reason: "The Git checkout changed while Scribe was working." });
    try {
      // git apply validates the whole patch before writing and leaves the original index alone.
      await git(root, ["apply", "--whitespace=nowarn", patch]);
    } catch (error) {
      return conflict({ reason: (error as { stderr?: string }).stderr?.trim() || "The patch could not be applied to the working folder." });
    }
  }
  const clip = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit - 1) + "…";
  const usableFiles = files.filter(file => file.length <= 300);
  const visibleFiles = usableFiles.slice(0, 100);
  const filesTruncated = usableFiles.length !== files.length || usableFiles.length > 100;
  const result = {
    phase: "ready" as const, oid: revision, files: visibleFiles,
    ...(filesTruncated ? { filesTruncated: true } : {}),
    checks: "passed",
    review: clip(review, 1500),
    ...(extra.summary ? { summary: clip(extra.summary, 1500) } : {}),
    ...(extra.latestCheck ? { latestCheck: clip(extra.latestCheck, 2000) } : {}),
  };
  saveSettings<HandoffResult>(resultFile(handoff), result);
  return result;
}
