import { execFile } from "node:child_process";
import { mkdir, readdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { discoverRepo } from "./nome-project.ts";

const exec = promisify(execFile);

export async function workspace(cwd: string) {
  const local = await discoverRepo(cwd);
  const parent = local ? dirname(local.root) : await realpath(cwd);
  const roots = new Map<string, string>();
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\w.-]+$/.test(entry.name) || entry.name.startsWith(".")) continue;
    const root = join(parent, entry.name);
    if ((await discoverRepo(root))?.root === root) roots.set(entry.name, root);
  }
  return roots;
}

export async function snapshotReferences(state: string, roots: string[]) {
  for (const root of roots) {
    const directory = join(state, "references", basename(root));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const archive = join(state, "reference.tar");
    await exec("git", ["-C", root, "archive", "--format=tar", "--output", archive, "HEAD"]);
    try { await exec("tar", ["-xf", archive, "-C", directory]); }
    finally { await unlink(archive); }
  }
}
