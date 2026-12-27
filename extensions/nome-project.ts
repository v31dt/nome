import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function nomeState() {
  const configured = process.env.NOME_STATE || process.env.ALEXANDRIA_NOME_STATE;
  if (configured) return configured;
  const root = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
  const current = join(root, "nome");
  const legacy = join(root, "alexandria/nome");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export type ModelChoice = { provider: string; id: string };
export type TestSettings = { checks: string[][]; testImage: string; setup?: "npm-ci" };
export type Settings = { scribe?: ModelChoice; thinking?: string; tests?: TestSettings };
export type RepoSource = { root: string; common: string };
export type Project = { repository: string; branch: string; settingsFile: string; source?: RepoSource; scribeImage?: string };

export const sharedSettings = () => join(nomeState(), "settings.json");
export const repoSettings = (common: string) => join(nomeState(), "projects", digest(common), "settings.json");
// Keep the state location of previously configured bare repositories.
export const workflowState = (repository: string) => join(nomeState(), digest(repository));
export const runSettings = (state: string, id: string) => join(state, "runs", digest(id) + ".json");

export function readSettings<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function saveSettings<T extends object>(path: string, update: Partial<T>) {
  // Keep the read/modify/write together across sessions in the same Agegr process.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}`;
  try {
    const data = { ...readSettings<T>(path), ...update };
    writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    return data;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function replaceSettings<T extends object>(path: string, value: T) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    return value;
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function git(cwd: string, args: string[], allowFailure = false) {
  const result = await exec("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
    env: { PATH: process.env.PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  }).catch((error: NodeJS.ErrnoException) => {
    if (!allowFailure || typeof error.code !== "number") throw error;
  });
  return result?.stdout.trimEnd();
}

export async function discoverRepo(cwd: string): Promise<RepoSource | undefined> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"], true);
  if (!root) return;
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { root: await realpath(root), common: await realpath(common!) };
}

export const currentBranch = (root: string) => git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
export async function localBranches(root: string) {
  return (await git(root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])).split("\n").filter(Boolean);
}

const targetRef = (branch: string) => "refs/heads/" + branch;
export const findBranchRevision = (root: string, branch: string) =>
  git(root, ["show-ref", "--verify", "--hash", targetRef(branch)], true);

export async function branchRevision(root: string, branch: string) {
  const oid = await findBranchRevision(root, branch);
  if (!oid) throw new Error(`Local branch ${branch} needs an existing commit.`);
  return oid;
}

export function managedProject(source: RepoSource, branch: string): Project {
  const directory = join(dirname(repoSettings(source.common)), "branches", digest(branch));
  return { repository: join(directory, "repository.git"), branch, settingsFile: repoSettings(source.common), source };
}

// Nome stores change refs under refs/heads/nome/.
export function privateBranch(project: Project) {
  if (project.source && (project.branch === "nome" || project.branch.startsWith("nome/"))) return "target";
  return project.branch;
}

async function fetchCommit(target: string, source: string, oid: string) {
  await git(target, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", source, oid]);
}

export async function createTarget(project: Project) {
  if (!project.source || existsSync(project.repository)) return;
  const { root } = project.source;
  const oid = await branchRevision(root, project.branch);
  const parent = dirname(project.repository);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(parent, "repository-"));
  try {
    const format = (await git(root, ["rev-parse", "--show-object-format"]))!;
    await git(temporary, ["init", "--bare", "--template=", `--object-format=${format}`]);
    await fetchCommit(temporary, root, oid);
    const ref = targetRef(privateBranch(project));
    await git(temporary, ["update-ref", ref, oid]);
    await git(temporary, ["symbolic-ref", "HEAD", ref]);
    await rename(temporary, project.repository).catch(error => {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function refreshTarget(project: Project) {
  if (!project.source) return;
  const { root } = project.source;
  const target = project.repository;
  const sourceOid = await branchRevision(root, project.branch);
  const branch = privateBranch(project);
  const targetOid = await branchRevision(target, branch);
  if (sourceOid === targetOid) return;
  await fetchCommit(target, root, sourceOid);
  if (await git(target, ["merge-base", "--is-ancestor", targetOid, sourceOid], true) !== undefined) {
    await git(target, ["update-ref", targetRef(branch), sourceOid, targetOid]);
  } else if (await git(target, ["merge-base", "--is-ancestor", sourceOid, targetOid], true) === undefined) {
    throw new Error(`The checkout and Nome's ${project.branch} branch have diverged. Reconcile them before starting another change.`);
  }
}
