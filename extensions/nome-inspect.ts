import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DEFAULT_LIMIT = 8000;
const MAX_LIMIT = 20000;

const gitEnv = {
  PATH: process.env.PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
};

async function privateGit(repository: string, args: string[]) {
  const { stdout } = await exec("git", [
    "--no-pager", "--no-optional-locks", "--literal-pathspecs", `--git-dir=${repository}`,
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", ...args,
  ], { env: gitEnv, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" });
  return stdout;
}

export function validateInspectPath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 1024) throw new Error("Provide a repository-relative file path.");
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Use a literal repository-relative path.");
  if (value.startsWith("/") || value.startsWith("-") || value.includes("\\") || value.includes(":")) {
    throw new Error("Use a literal repository-relative path, not a host path, revision, or option.");
  }
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Use a literal repository-relative path.");
  }
  return value;
}

function checkEntry(entry: { mode: string; type: string; oid: string } | undefined, label: string) {
  if (!entry) return;
  if (entry.mode === "120000") throw new Error("Symlinks cannot be inspected.");
  if (entry.mode === "160000" || entry.type === "commit") throw new Error("Submodules cannot be inspected.");
  if (entry.type !== "blob") throw new Error(`${label} is not a regular file.`);
}

async function treeEntry(repository: string, revision: string, path: string) {
  const output = await privateGit(repository, ["ls-tree", "-z", revision, "--", path]);
  for (const record of output.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    if (record.slice(tab + 1) === path) return { mode, type, oid };
  }
}

function integer(value: unknown, fallback: number, min: number, max: number, label: string) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error(`Invalid ${label}.`);
  return Math.min(value, max);
}

export type InspectOptions = {
  path: unknown;
  kind?: unknown;
  offset?: unknown;
  limit?: unknown;
};

export async function inspectCandidate(repository: string, revision: string, base: string, options: InspectOptions) {
  if (!oidPattern.test(revision) || !oidPattern.test(base)) throw new Error("Invalid candidate revision.");
  const path = validateInspectPath(options.path);
  const kind = options.kind === undefined ? "file" : String(options.kind);
  if (kind !== "file" && kind !== "diff") throw new Error("Choose file or diff inspection.");
  const offset = integer(options.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
  const limit = integer(options.limit, DEFAULT_LIMIT, 1, MAX_LIMIT, "limit");

  if (kind === "diff") {
    const current = await treeEntry(repository, revision, path);
    const previous = await treeEntry(repository, base, path);
    checkEntry(current, "Candidate path");
    checkEntry(previous, "Baseline path");
    if (!current && !previous) throw new Error("Path is not present at this revision or baseline.");
    const diff = await privateGit(repository, [
      "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--full-index", base, revision, "--", path,
    ]);
    const result = slice(diff, offset, limit);
    return { revision, base, path, kind: "diff", diff: result.content, ...result.metadata };
  }

  const entry = await treeEntry(repository, revision, path);
  if (!entry) {
    const previous = await treeEntry(repository, base, path);
    if (previous) throw new Error("This file was removed at the candidate revision. Inspect its diff to see the removal.");
    throw new Error("File not found at this revision.");
  }
  checkEntry(entry, "Path");
  const content = await privateGit(repository, ["cat-file", "blob", entry.oid]);
  const result = slice(content, offset, limit);
  return { revision, path, kind: "file", content: result.content, ...result.metadata };
}

function slice(content: string, offset: number, limit: number) {
  const end = Math.min(content.length, offset + limit);
  const text = offset < content.length ? content.slice(offset, end) : "";
  const truncated = end < content.length;
  return {
    content: text,
    metadata: {
      offset,
      limit,
      totalChars: content.length,
      truncated,
      ...(truncated ? { nextOffset: end } : {}),
    },
  };
}
