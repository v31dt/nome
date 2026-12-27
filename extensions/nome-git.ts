import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { currentBranch, discoverRepo, findBranchRevision } from "./nome-project.ts";

const exec = promisify(execFile);
const operations = ["status", "log", "diff", "root", "branch", "switch", "init", "add", "unstage", "commit", "remotes", "push"] as const;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function inFolder(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function redactUrl(text: string) {
  return text.replace(/(https?:\/\/)[^/@\s]+@/gi, "$1[redacted]@");
}

async function git(root: string, args: string[], signal?: AbortSignal) {
  try {
    const result = await exec("git", ["--no-pager", "--no-optional-locks", "--literal-pathspecs",
      "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, LANG: "C", GIT_TERMINAL_PROMPT: "0",
        GIT_EDITOR: "false", GIT_SEQUENCE_EDITOR: "false", GIT_ALLOW_PROTOCOL: "file:https:http:ssh", GIT_NO_LAZY_FETCH: "1",
      },
      signal, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    });
    return [result.stdout, result.stderr].filter(Boolean).join("").trimEnd();
  } catch (error) {
    // execFile's generated error message includes its arguments, which may contain a remote URL.
    const detail = (error as { stderr?: string }).stderr?.trim();
    throw new Error(detail ? redactUrl(detail) : "Git did not complete the command.");
  }
}

async function requireBranch(root: string, branch: string | undefined, signal?: AbortSignal) {
  if (!branch || branch.startsWith("-") || branch.includes("\0")) throw new Error("Provide a local branch name.");
  await git(root, ["check-ref-format", `refs/heads/${branch}`], signal);
  return branch;
}

export function registerNomeGit(pi: ExtensionAPI, enabled: () => boolean) {
  pi.registerTool({
    name: "git", label: "Git", description: "Inspect and manage local Git in a Nome project. Push requires explicit user confirmation.",
    defaultActive: false,
    parameters: Type.Object({
      operation: Type.Union(operations.map(value => Type.Literal(value))),
      directory: Type.Optional(Type.String({ description: "Folder within the project, relative to the chat folder. Use this to select a nested checkout." })),
      paths: Type.Optional(Type.Array(Type.String(), { maxItems: 200, description: "Paths relative to the selected Git root, for status, diff, add, or unstage." })),
      branch: Type.Optional(Type.String({ description: "Branch name. Branch lists when omitted, or creates the named branch. Push defaults to the current branch." })),
      message: Type.Optional(Type.String({ description: "Commit message for already staged changes." })),
      staged: Type.Optional(Type.Boolean({ description: "Show staged changes with diff." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Number of commits for log. Defaults to 10." })),
      remote: Type.Optional(Type.String({ description: "Configured remote name for push. Defaults to origin." })),
    }),
    async execute(_id, input, signal, _update, ctx) {
      if (!enabled()) throw new Error("Run /nome in this coding folder first.");
      const cwd = await realpath(ctx.cwd);
      const scope = (await discoverRepo(cwd))?.root ?? cwd;
      const directory = await realpath(resolve(cwd, input.directory ?? "."));
      if (!inFolder(scope, directory)) throw new Error("Select a folder inside this Nome project.");
      const repo = await discoverRepo(directory);
      if (repo && !inFolder(scope, repo.root)) throw new Error("Select a Git checkout inside this Nome project.");
      if (!repo && !["init", "root"].includes(input.operation)) throw new Error("Open a Git checkout or use git init in the selected coding folder.");
      if (repo && input.operation === "init") throw new Error("This folder is already in a Git checkout.");
      const root = repo?.root ?? directory;
      const paths = input.paths ?? [];
      if (paths.some(path => !path || path.includes("\0") || isAbsolute(path) || !inFolder(root, resolve(root, path)))) {
        throw new Error("Use paths relative to the selected Git root.");
      }
      const pathArgs = paths.length ? ["--", ...paths] : [];
      const result = (text: string) => ({ content: [{ type: "text" as const, text: redactUrl(text) }], details: { root } });
      let args: string[];
      switch (input.operation) {
        case "root":
          return result(repo ? repo.root : `${directory} has no Git checkout.`);
        case "status":
          args = ["status", "--short", "--branch", ...pathArgs];
          break;
        case "log":
          args = ["log", "--oneline", `--max-count=${input.limit ?? 10}`];
          break;
        case "diff":
          args = ["diff", "--no-ext-diff", "--no-textconv", ...(input.staged ? ["--staged"] : []), ...pathArgs];
          break;
        case "branch":
          args = input.branch ? ["branch", await requireBranch(root, input.branch, signal)] : ["branch", "--list", "-vv"];
          break;
        case "switch":
          args = ["switch", "--no-recurse-submodules", await requireBranch(root, input.branch, signal)];
          break;
        case "init":
          args = ["init", "--template=", ...(input.branch ? [`--initial-branch=${await requireBranch(root, input.branch, signal)}`] : [])];
          break;
        case "add":
        case "unstage":
          if (!paths.length) throw new Error("List the paths to stage or unstage.");
          args = input.operation === "add" ? ["add", ...pathArgs] : ["restore", "--staged", ...pathArgs];
          break;
        case "commit":
          if (!input.message?.trim()) throw new Error("Provide a commit message.");
          args = ["commit", "--no-gpg-sign", "-m", input.message];
          break;
        case "remotes":
          args = ["remote"];
          break;
        case "push": {
          const remote = input.remote ?? "origin";
          if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(remote)) throw new Error("Use a configured Git remote name.");
          const branch = await requireBranch(root, input.branch ?? await currentBranch(root), signal);
          const revision = await findBranchRevision(root, branch);
          if (!revision || !oid.test(revision)) throw new Error("The branch needs a commit before pushing.");
          const destination = await git(root, ["remote", "get-url", "--push", "--all", remote], signal);
          if (!destination || destination.includes("\n")) throw new Error("Choose a remote with one push destination.");
          if (!ctx.hasUI) throw new Error("Pushing requires an interactive approval.");
          const approved = await ctx.ui.confirm("Push Git branch",
            `${root}\n${branch} at ${revision}\n${remote} · ${redactUrl(destination)}`, { signal, timeout: 120_000 });
          if (!approved) return result("Push declined.");
          signal?.throwIfAborted();
          if (destination !== await git(root, ["remote", "get-url", "--push", "--all", remote], signal)) {
            throw new Error("The push destination changed. Request approval again.");
          }
          args = ["push", "--no-follow-tags", "--no-mirror", "--recurse-submodules=no", "--receive-pack=git-receive-pack",
            "--", remote, `${revision}:refs/heads/${branch}`];
          break;
        }
      }
      return result(await git(root, args, signal) || "Git command completed.");
    },
  });
}
