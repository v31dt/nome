import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerNome } from "../extensions/nome.ts";
import { inspectCandidate } from "../extensions/nome-inspect.ts";
import { createTarget, discoverRepo, managedProject, readSettings, refreshTarget, repoSettings, saveSettings, sharedSettings } from "../extensions/nome-project.ts";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.test",
  "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
const model = { api: "openai-completions", provider: "test-provider", id: "fixture-model", baseUrl: "https://example.test/v1" };
const override = { ...model, id: "another-fixture" };
const codex = { api: "openai-codex-responses", provider: "openai-codex", id: "codex-fixture", baseUrl: "https://chatgpt.com/backend-api" };
const sessionIds = new WeakMap();
const nome = process.env.NOME_SOURCE || process.env.ALEXANDRIA_NOME_SOURCE || fileURLToPath(new URL("..", import.meta.url));

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "nome-config-")));
  const previous = process.env.NOME_STATE;
  const legacy = process.env.ALEXANDRIA_NOME_STATE;
  const state = process.env.NOME_STATE = join(directory, "state");
  delete process.env.ALEXANDRIA_NOME_STATE;
  t.after(async () => {
    if (previous === undefined) delete process.env.NOME_STATE;
    else process.env.NOME_STATE = previous;
    if (legacy === undefined) delete process.env.ALEXANDRIA_NOME_STATE;
    else process.env.ALEXANDRIA_NOME_STATE = legacy;
    await rm(directory, { force: true, recursive: true });
  });
  return { directory, state };
}

function session(cwd, entries = []) {
  const handlers = new Map(), commands = new Map(), tools = new Map(), notices = [], prompts = [];
  let active = ["read", "bash", "write"];
  const choices = [], inputs = [], confirmations = [], approvalDetails = [], updates = [];
  if (!sessionIds.has(entries)) sessionIds.set(entries, randomUUID());
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    modelRegistry: {
      getAvailable: async () => [model, override, codex],
      find: (provider, id) => [model, override, codex].find(item => item.provider === provider && item.id === id),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }),
    },
    sessionManager: { getEntries: () => entries, getSessionId: () => sessionIds.get(entries) },
    ui: {
      select: title => { prompts.push(title); return choices.shift(); },
      input: title => { prompts.push(title); return inputs.shift(); },
      confirm: (title, message) => { prompts.push(title); approvalDetails.push(message); return confirmations.shift(); },
      notify: message => notices.push(message),
    },
  };
  registerNome({
    on(name, handler) { handlers.set(name, handler); },
    registerTool(config) { tools.set(config.name, config); },
    registerCommand(name, config) { commands.set(name, config.handler); },
    getActiveTools: () => active,
    setActiveTools: next => { active = next; },
    setModel() { assert.fail("Nome must leave the Agegr chat model alone"); },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  return {
    entries, choices, inputs, confirmations, approvalDetails, prompts, notices, updates, active: () => active,
    setTools: tools => { active = tools; },
    command: (name, args = "") => commands.get(name)(args, ctx),
    event: (name, args = {}) => handlers.get(name)(args, ctx),
    action: async (input, signal, onProgress) => (await tools.get("nome").execute("", input, signal, result => {
      const status = result.content[0].text;
      updates.push(status);
      onProgress?.(status);
    }, ctx)).details,
    git: async input => (await tools.get("git").execute("", input, undefined, undefined, ctx)).content[0].text,
  };
}

async function repository(path) {
  await mkdir(join(path, "src"), { recursive: true });
  git(path, "init", "--quiet", "-b", "main");
  await writeFile(join(path, "src", "hello.txt"), "hello\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "Initial commit");
}

test("Nome saves the shared Scribe model and per-repo checks outside the checkout", async t => {
  const { directory } = await fixture(t);
  const cwd = join(directory, "source");
  await repository(cwd);
  const chat = session(cwd);
  const file = repoSettings((await discoverRepo(cwd)).common);
  chat.choices.push("Shared Scribe model", "test-provider / fixture-model");
  await chat.command("nome-config");
  assert.deepEqual(readSettings(sharedSettings()), { scribe: { provider: model.provider, id: model.id } });
  chat.choices.push("Repository tests");
  chat.inputs.push('["npm"', '["node", "--test"]', "runtime-image");
  await chat.command("nome-config");
  assert.ok(chat.prompts.some(title => /Enter a JSON array/.test(title)));
  chat.choices.push("Shared Scribe thinking", "high");
  await chat.command("nome-config");
  assert.equal(readSettings(sharedSettings()).thinking, "high");
  const saved = readSettings(file);
  assert.deepEqual(saved, { tests: { checks: [["node", "--test"]], testImage: "runtime-image" } });
  chat.choices.push("Repository tests");
  chat.inputs.push("   ", "");
  await chat.command("nome-config");
  assert.deepEqual(readSettings(file), saved);
  chat.choices.push("Repository tests", "npm-ci (download locked dependencies)");
  chat.inputs.push("   ", "");
  await chat.command("nome-config");
  const npmSaved = readSettings(file);
  assert.deepEqual(npmSaved, { tests: { checks: [["node", "--test"]], testImage: "runtime-image", setup: "npm-ci" } });
  chat.choices.push("Repository tests");
  chat.inputs.push("   ", "");
  await chat.command("nome-config");
  assert.deepEqual(readSettings(file), npmSaved);
  chat.choices.push("Repository tests", "Prepared image (dependencies already installed)");
  chat.inputs.push("   ", "");
  await chat.command("nome-config");
  assert.deepEqual(readSettings(file), saved);
  assert.equal(git(cwd, "status", "--porcelain"), "");
});

test("candidate inspection paginates overlong lines and rejects unsafe paths", async t => {
  const { directory } = await fixture(t);
  const work = join(directory, "source");
  const repo = join(directory, "repo.git");
  await mkdir(work);
  git(work, "init", "--quiet", "-b", "main");
  await writeFile(join(work, "long.txt"), "x".repeat(50) + "\nnext\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "Base");
  const base = git(work, "rev-parse", "HEAD");
  await writeFile(join(work, "long.txt"), "x".repeat(50) + "END\nnext\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "Candidate");
  const revision = git(work, "rev-parse", "HEAD");
  execFileSync("git", ["clone", "--bare", "--quiet", work, repo]);
  let offset = 0;
  let text = "";
  let pages = 0;
  for (;;) {
    const page = await inspectCandidate(repo, revision, base, { path: "long.txt", offset, limit: 7 });
    text += page.content;
    pages++;
    if (page.nextOffset === undefined) {
      assert.equal(page.truncated, false);
      break;
    }
    assert.equal(page.truncated, true);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
    assert.ok(pages < 20);
  }
  assert.equal(text, "x".repeat(50) + "END\nnext\n");
  assert.ok(pages > 3);
  await assert.rejects(inspectCandidate(repo, revision, base, { path: "../secret" }), /literal repository-relative path/i);
  await assert.rejects(inspectCandidate(repo, revision, base, { path: "/etc/passwd" }), /literal repository-relative path/i);
  await assert.rejects(inspectCandidate(repo, revision, base, { path: "--output=patch" }), /literal repository-relative path/i);
});

test("one handoff approval leads to checked, reviewed, unstaged edits and preserves conflicts", {
  skip: !existsSync(join(nome, "node_modules/.bin/openspec")),
}, async t => {
  const { directory } = await fixture(t);
  const bin = join(directory, "bin");
  await mkdir(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  await writeFile(join(bin, "podman"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "info") console.log("true");
if (args[0] === "run") {
  const workspace = args.find(arg => arg.endsWith(":/workspace:rw,Z")).split(":/workspace:")[0];
  if (args.includes("--detach")) {
    fs.writeFileSync(join(__dirname, "workspace"), workspace);
  } else {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
    const [image, ...command] = args.slice(args.indexOf("--") + 1);
    const result = spawnSync(command[0], command.slice(1), { cwd: workspace, stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  }
}
`, { mode: 0o700 });
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const workspace = fs.readFileSync(join(__dirname, "workspace"), "utf8");
if (process.argv[process.argv.indexOf("--thinking") + 1] !== "high") process.exit(3);
if (!JSON.parse(fs.readFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"))).providers["test-provider"].models[0].reasoning) process.exit(4);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
const file = join(workspace, "src/hello.txt");
const current = fs.readFileSync(file, "utf8");
if (!current.startsWith("local work")) process.exit(2);
const limit = join(__dirname, "limit-next");
const requirePartial = join(__dirname, "require-partial");
if (fs.existsSync(limit)) {
  fs.unlinkSync(limit);
  fs.writeFileSync(requirePartial, "");
  fs.writeFileSync(file, "local work partial from quota\\n");
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error",
    errorMessage: "429 insufficient_quota", content: [] } }));
  process.exitCode = 1;
} else {
  if (fs.existsSync(requirePartial)) {
    fs.unlinkSync(requirePartial);
    if (!current.includes("partial from quota")) process.exit(5);
  }
  const revision = current.includes("attempt two") ? "reviewed" :
    current.includes("attempt one") ? "attempt two" : "attempt one";
  fs.writeFileSync(file, "local work " + revision + "\\n");
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({ summary: revision, completed: [1] }) }] } }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
}
`, { mode: 0o700 });
  saveSettings(sharedSettings(), { scribe: { provider: model.provider, id: model.id } });
  const plan = {
    action: "delegate", id: "change-greeting", message: "Update the greeting.",
    artifacts: {
      "proposal.md": "## Why\n\nRevise the greeting.\n\n## What Changes\n\n- Update the greeting.\n\n## Impact\n\n- src/hello.txt\n",
      "design.md": "## Context\n\nThe repository has a greeting file.\n\n## Goals / Non-Goals\n\n- Update the greeting.\n\n## Decisions\n\n- Update the file in place.\n",
      "tasks.md": "## 1. Greeting\n\n- [ ] 1.1 Update the greeting.\n",
      "specs/greeting/spec.md": "## ADDED Requirements\n\n### Requirement: Greeting\nThe app SHALL show a greeting.\n\n#### Scenario: Greeting\n- **WHEN** the app runs\n- **THEN** it shows the greeting\n",
    },
  };
  for (const [mode, conflict] of [["fresh", false], ["checkout", true], ["checkout-ready", false], ["checkout-switched", true]]) {
    const cwd = join(directory, mode);
    if (mode === "fresh") await mkdir(join(cwd, "src"), { recursive: true });
    else await repository(cwd);
    const head = mode === "fresh" ? undefined : git(cwd, "rev-parse", "HEAD");
    const file = join(cwd, "src", "hello.txt");
    await writeFile(file, "local work\n");
    if (head) {
      await writeFile(join(cwd, "unrelated.txt"), "already staged\n");
      git(cwd, "add", "unrelated.txt");
    }
    const before = head && git(cwd, "diff", "--cached");
    const source = await discoverRepo(cwd);
    const tests = { checks: [[process.execPath, "-e", "if (require('node:fs').readFileSync('src/hello.txt','utf8').includes('attempt one')) process.exit(1)"]], testImage: "fixture" };
    const sibling = mode === "checkout-ready";
    const request = sibling ? { ...plan, repository: mode, branch: "ready", references: ["checkout"] }
      : mode === "fresh" ? { ...plan, testSetup: tests } : plan;
    if (mode !== "fresh") saveSettings(repoSettings(source?.common ?? cwd), { tests, scribe: override, thinking: "off" });
    const chat = session(sibling ? join(directory, "checkout") : cwd);
    await chat.command("nome");
    if (mode === "fresh") {
      chat.confirmations.push(false);
      const missed = await chat.action(request);
      assert.equal(missed.approved, false);
      assert.equal(missed.id, plan.id);
      assert.equal(missed.pending.target, await realpath(cwd));
      assert.match(missed.next, /nome approve/);
      assert.equal(await readFile(file, "utf8"), "local work\n");
      assert.equal(existsSync(join(cwd, "openspec")), false);
      chat.prompts.length = 0;
    }
    if (mode === "checkout-ready") git(cwd, "switch", "-c", "ready");
    chat.confirmations.push(true);
    let first;
    if (mode === "fresh") {
      const stop = new AbortController();
      const paused = await chat.action(request, stop.signal, status => {
        if (status.startsWith("Scribe · attempt 1")) stop.abort();
      });
      assert.equal(paused.state.phase, "paused");
      assert.equal(paused.state.step, "implement");
      assert.match(paused.state.error, /Stopped/);
      assert.ok(chat.updates.includes("Stopping…"));
      assert.ok(chat.updates.includes("Paused"));
      assert.equal(await readFile(file, "utf8"), "local work\n");
      first = await chat.action({ action: "review", id: plan.id, expected: paused.oid, verdict: "changes", findings: "Resume after stop." });
    } else if (sibling) {
      await writeFile(join(bin, "limit-next"), "");
      const paused = await chat.action(request);
      assert.equal(paused.state.phase, "paused");
      assert.equal(paused.state.step, "implement");
      assert.equal(paused.state.partialWork, true, paused.state.error);
      assert.match(paused.state.error, /quota limit reached.*Partial edits saved/);
      assert.equal(paused.diff, undefined);
      assert.equal(paused.artifacts, undefined);
      assert.ok(paused.files.includes("src/hello.txt"));
      const partial = await chat.action({ action: "inspect", repository: mode, id: plan.id, expected: paused.oid, path: "src/hello.txt" });
      assert.match(partial.content, /partial from quota/);
      assert.equal(await readFile(file, "utf8"), "local work\n");
      first = await chat.action({ action: "resume", repository: mode, id: plan.id, expected: paused.oid });
    } else {
      first = await chat.action(request);
    }
    if (mode === "checkout-ready") assert.match(chat.approvalDetails.at(-1), /Branch ready/);
    assert.match(chat.approvalDetails.at(-1), /fixture-model · thinking high/);
    assert.equal(first.reviewRequested, true, first.state?.error);
    assert.equal(first.diff, undefined);
    assert.equal(first.artifacts, undefined);
    assert.match(first.summary, /attempt two/);
    assert.doesNotMatch(first.summary, /attempt one|Shell commands/);
    assert.match(first.checks, /exit 0/);
    assert.doesNotMatch(first.checks, /exit 1/);
    assert.ok(first.files.includes("src/hello.txt"));
    assert.ok(chat.updates.some(status => status.startsWith(sibling ? "Scribe · checkout-ready · attempt 1" : "Scribe · attempt 1")));
    assert.ok(chat.updates.includes("Running independent checks"));
    assert.ok(chat.updates.includes("Waiting for Nomarch review"));
    assert.equal(await readFile(file, "utf8"), "local work\n");
    const inspectBase = input => chat.action({ action: "inspect", ...(sibling ? { repository: mode } : {}), id: plan.id, ...input });
    const inspected = await inspectBase({ expected: first.oid, path: "src/hello.txt" });
    assert.match(inspected.content, /attempt two/);
    assert.equal(inspected.truncated, false);
    const inspectedDiff = await inspectBase({ expected: first.oid, path: "src/hello.txt", kind: "diff" });
    assert.match(inspectedDiff.diff, /attempt two/);
    await assert.rejects(inspectBase({ expected: first.oid, path: "../secret" }), /literal repository-relative path/i);
    await assert.rejects(inspectBase({ expected: first.oid, path: "/etc/passwd" }), /literal repository-relative path/i);
    await assert.rejects(inspectBase({ expected: first.oid, path: "--output=patch" }), /literal repository-relative path/i);
    await assert.rejects(inspectBase({ expected: first.oid, path: ":(glob)src/hello.txt" }), /literal repository-relative path/i);
    assert.equal(await readFile(file, "utf8"), "local work\n");
    const next = await chat.action({ action: "review", id: plan.id, expected: first.oid, verdict: "changes", findings: "Revise the greeting." });
    assert.equal(next.reviewRequested, true, next.state?.error);
    assert.equal(next.diff, undefined);
    assert.match(next.summary, /reviewed/);
    assert.match(next.checks, /exit 0/);
    await assert.rejects(inspectBase({ expected: first.oid, path: "src/hello.txt" }), /revision changed/i);
    const nextInspect = await inspectBase({ expected: next.oid, path: "src/hello.txt", kind: "diff" });
    assert.match(nextInspect.diff, /reviewed/);
    if (mode === "checkout-switched") git(cwd, "switch", "-c", "other");
    else if (conflict) await writeFile(file, "modified during Scribe\n");
    const final = await chat.action({ action: "review", id: plan.id, expected: next.oid, verdict: "pass", findings: "Ready." });
    assert.deepEqual(chat.prompts, ["Hand off to Scribe"]);
    assert.deepEqual(await chat.action({ action: "status" }), final);
    if (mode === "checkout-switched") {
      assert.equal(final.phase, "conflict");
      assert.match(final.reason, /checkout changed/);
      assert.equal(await readFile(file, "utf8"), "local work\n");
      assert.equal(existsSync(join(cwd, "openspec")), false);
    } else if (conflict) {
      assert.equal(final.phase, "conflict");
      assert.deepEqual(final.files, ["src/hello.txt"]);
      assert.ok(existsSync(final.patch));
      assert.equal(await readFile(file, "utf8"), "modified during Scribe\n");
      assert.equal(existsSync(join(cwd, "openspec")), false);
    } else {
      assert.equal(final.phase, "ready", final.reason);
      assert.match(final.review, /Ready\./);
      assert.doesNotMatch(final.review, /attempt one|Shell commands/);
      assert.ok(JSON.stringify(final).length < 20_000);
      assert.match(final.summary, /reviewed/);
      assert.match(final.latestCheck, /exit 0/);
      assert.equal(await readFile(file, "utf8"), "local work reviewed\n");
      assert.match(await readFile(join(cwd, "openspec/changes/change-greeting/tasks.md"), "utf8"), /\[x\]/);
      assert.equal(existsSync(join(cwd, "openspec/changes/change-greeting/workflow.md")), false);
    }
    if (head) {
      assert.equal(git(cwd, "rev-parse", "HEAD"), head);
      assert.equal(git(cwd, "diff", "--cached"), before);
    } else assert.equal(existsSync(join(cwd, ".git")), false);
  }
});

test("pending handoff approvals survive a missed dialog, reopen exactly, and stay isolated", {
  skip: !existsSync(join(nome, "node_modules/.bin/openspec")),
}, async t => {
  const { directory, state } = await fixture(t);
  const bin = join(directory, "bin");
  await mkdir(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  await writeFile(join(bin, "podman"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "info") console.log("true");
if (args[0] === "image") process.exit(0);
if (args[0] === "run") {
  const workspace = args.find(arg => arg.endsWith(":/workspace:rw,Z")).split(":/workspace:")[0];
  if (args.includes("--detach")) fs.writeFileSync(join(__dirname, "workspace"), workspace);
  else {
    const [image, ...command] = args.slice(args.indexOf("--") + 1);
    const result = spawnSync(command[0], command.slice(1), { cwd: workspace, stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  }
}
`, { mode: 0o700 });
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const workspace = fs.readFileSync(join(__dirname, "workspace"), "utf8");
const file = join(workspace, "src/hello.txt");
if (!fs.readFileSync(file, "utf8").startsWith("local work")) process.exit(2);
fs.writeFileSync(file, "local work reviewed\\n");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop",
  content: [{ type: "text", text: JSON.stringify({ summary: "implemented", completed: [1] }) }] } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`, { mode: 0o700 });
  saveSettings(sharedSettings(), { scribe: { provider: model.provider, id: model.id } });
  const cwd = join(directory, "source");
  await repository(cwd);
  await writeFile(join(cwd, "src", "hello.txt"), "local work\n");
  const tests = { checks: [[process.execPath, "-e", "process.exit(0)"]], testImage: "fixture" };
  const artifacts = {
    "proposal.md": "## Why\n\nRevise the greeting.\n\n## What Changes\n\n- Update the greeting.\n\n## Impact\n\n- src/hello.txt\n",
    "design.md": "## Context\n\nThe repository has a greeting file.\n\n## Goals / Non-Goals\n\n- Update the greeting.\n\n## Decisions\n\n- Update the file in place.\n",
    "tasks.md": "## 1. Greeting\n\n- [ ] 1.1 Update the greeting.\n",
    "specs/greeting/spec.md": "## ADDED Requirements\n\n### Requirement: Greeting\nThe app SHALL show a greeting.\n\n#### Scenario: Greeting\n- **WHEN** the app runs\n- **THEN** it shows the greeting\n",
  };
  const request = { action: "delegate", id: "pending-one", message: "Update the greeting.", artifacts, testSetup: tests };
  const pendingFiles = async () => (await readdir(join(state, "handoffs"), { recursive: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(path => path.includes("pending") && path.endsWith(".json"));
  const chat = session(cwd);
  await chat.command("nome");
  chat.confirmations.push(false);
  const missed = await chat.action(request);
  assert.equal(missed.approved, false);
  assert.equal(missed.id, "pending-one");
  assert.equal(missed.pending.target, await realpath(cwd));
  assert.match(missed.next, /nome approve/);
  assert.equal(existsSync(join(cwd, "openspec")), false);
  assert.equal((await pendingFiles()).length, 1);
  const sessionDir = (await readdir(join(state, "handoffs"))).find(name => /^[a-f0-9]{64}$/.test(name));
  assert.deepEqual(await readdir(join(state, "handoffs", sessionDir)), ["pending"]);
  const status = await chat.action({ action: "status" });
  assert.equal(status.scribe, "awaiting-approval");
  assert.equal(status.id, "pending-one");
  assert.equal(status.pending.target, await realpath(cwd));
  const reopened = session(cwd, chat.entries);
  await reopened.event("session_start");
  assert.equal((await reopened.action({ action: "status" })).pending.id, "pending-one");
  reopened.confirmations.push(true);
  const first = await reopened.action({ action: "approve", id: "pending-one" });
  assert.equal(reopened.approvalDetails.at(-1), chat.approvalDetails[0]);
  assert.equal(first.reviewRequested, true, first.state?.error);
  for (const name of ["current.json", "repo-source.json"]) {
    const pointer = JSON.parse(await readFile(join(state, "handoffs", sessionDir, name), "utf8"));
    assert.equal(pointer.provisional, undefined);
    assert.equal(pointer.id, "pending-one");
  }
  assert.equal((await pendingFiles()).length, 0);
  const final = await reopened.action({ action: "review", id: "pending-one", expected: first.oid, verdict: "pass", findings: "Ready." });
  assert.equal(final.phase, "ready", final.reason);
  assert.equal(await readFile(join(cwd, "src", "hello.txt"), "utf8"), "local work reviewed\n");

  const otherChat = session(cwd);
  await otherChat.command("nome");
  otherChat.confirmations.push(false);
  await otherChat.action({ ...request, id: "pending-two", message: "Second plan." });
  const thirdChat = session(cwd);
  await thirdChat.command("nome");
  thirdChat.confirmations.push(false);
  await thirdChat.action({ ...request, id: "pending-three", message: "Third plan." });
  assert.equal((await pendingFiles()).length, 2);
  assert.deepEqual(await otherChat.action({ action: "cancel", id: "pending-two" }), { discarded: true, id: "pending-two", target: await realpath(cwd) });
  assert.equal((await thirdChat.action({ action: "status" })).pending.id, "pending-three");
  assert.equal((await pendingFiles()).length, 1);

  thirdChat.confirmations.push(false);
  await thirdChat.action({ ...request, id: "pending-four", message: "Fourth plan.", artifacts: { ...artifacts, "proposal.md": "## Why\n\nFourth plan.\n" } });
  assert.equal((await thirdChat.action({ action: "status" })).pending.id, "pending-four");
  await assert.rejects(thirdChat.action({ action: "cancel", id: "pending-three" }));
  assert.equal((await thirdChat.action({ action: "status" })).pending.id, "pending-four");
  assert.deepEqual(await thirdChat.action({ action: "cancel", id: "pending-four" }), { discarded: true, id: "pending-four", target: await realpath(cwd) });
  assert.equal((await pendingFiles()).length, 0);

  otherChat.confirmations.push(false);
  await otherChat.action({ ...request, id: "pending-stale", message: "Stale plan." });
  git(cwd, "switch", "-c", "other");
  otherChat.confirmations.push(true);
  await assert.rejects(otherChat.action({ action: "approve", id: "pending-stale" }), /checkout changed|branch/i);
  assert.equal((await otherChat.action({ action: "status" })).pending.id, "pending-stale");
  git(cwd, "switch", "main");
  otherChat.confirmations.push(true, true);
  const duplicate = await Promise.allSettled([
    otherChat.action({ action: "approve", id: "pending-stale" }),
    otherChat.action({ action: "approve", id: "pending-stale" }),
  ]);
  assert.equal(duplicate.filter(result => result.status === "fulfilled").length, 1);
  const rejected = duplicate.find(result => result.status === "rejected");
  assert.match(rejected.reason.message, /already starting/i);
  const started = duplicate.find(result => result.status === "fulfilled").value;
  assert.equal(started.reviewRequested, true, started.state?.error);
  assert.equal((await pendingFiles()).length, 0);
  const finalStale = await otherChat.action({ action: "review", id: "pending-stale", expected: started.oid, verdict: "pass", findings: "Ready." });
  assert.equal(finalStale.phase, "ready", finalStale.reason);
});

test("sibling pending approvals are visible, reference identity is checked, and saved checks survive reopen", {
  skip: !existsSync(join(nome, "node_modules/.bin/openspec")),
}, async t => {
  const { directory, state } = await fixture(t);
  const bin = join(directory, "bin");
  await mkdir(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  await writeFile(join(bin, "podman"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "info") console.log("true");
if (args[0] === "image") process.exit(0);
if (args[0] === "run") {
  const workspace = args.find(arg => arg.endsWith(":/workspace:rw,Z")).split(":/workspace:")[0];
  if (args.includes("--detach")) fs.writeFileSync(join(__dirname, "workspace"), workspace);
  else {
    const [image, ...command] = args.slice(args.indexOf("--") + 1);
    const result = spawnSync(command[0], command.slice(1), { cwd: workspace, stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  }
}
`, { mode: 0o700 });
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
if (process.argv[process.argv.indexOf("--thinking") + 1] !== "high") process.exit(3);
const workspace = fs.readFileSync(join(__dirname, "workspace"), "utf8");
const file = join(workspace, "src/hello.txt");
if (!fs.readFileSync(file, "utf8").startsWith("local work")) process.exit(2);
fs.writeFileSync(file, "local work reviewed\\n");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop",
  content: [{ type: "text", text: JSON.stringify({ summary: "implemented", completed: [1] }) }] } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`, { mode: 0o700 });
  saveSettings(sharedSettings(), { scribe: { provider: model.provider, id: model.id } });
  const source = join(directory, "source");
  const siblingOne = join(directory, "sibling-one");
  const siblingTwo = join(directory, "sibling-two");
  const reference = join(directory, "ref");
  for (const path of [source, siblingOne, siblingTwo, reference]) await repository(path);
  await writeFile(join(siblingOne, "src", "hello.txt"), "local work\n");
  await writeFile(join(siblingTwo, "src", "hello.txt"), "local work\n");
  const tests = { checks: [[process.execPath, "-e", "process.exit(0)"]], testImage: "fixture" };
  const artifacts = {
    "proposal.md": "## Why\n\nRevise the greeting.\n\n## What Changes\n\n- Update the greeting.\n\n## Impact\n\n- src/hello.txt\n",
    "design.md": "## Context\n\nThe repository has a greeting file.\n\n## Goals / Non-Goals\n\n- Update the greeting.\n\n## Decisions\n\n- Update the file in place.\n",
    "tasks.md": "## 1. Greeting\n\n- [ ] 1.1 Update the greeting.\n",
    "specs/greeting/spec.md": "## ADDED Requirements\n\n### Requirement: Greeting\nThe app SHALL show a greeting.\n\n#### Scenario: Greeting\n- **WHEN** the app runs\n- **THEN** it shows the greeting\n",
  };
  const chat = session(source);
  await chat.command("nome");
  chat.confirmations.push(false);
  const refMissed = await chat.action({
    action: "delegate", repository: "sibling-one", id: "ref-plan", message: "Reference plan.",
    artifacts, references: ["ref"], testSetup: tests,
  });
  assert.equal(refMissed.approved, false);
  assert.equal(refMissed.pending.id, "ref-plan");
  assert.equal(refMissed.pending.repository, "sibling-one");
  assert.equal(refMissed.pending.target, await realpath(siblingOne));
  assert.match(refMissed.next, /repository sibling-one/);
  await rm(reference, { recursive: true, force: true });
  await repository(reference);
  await writeFile(join(reference, "src", "hello.txt"), "replacement\n");
  git(reference, "add", ".");
  git(reference, "commit", "-qm", "Replacement reference");
  chat.confirmations.push(true);
  await assert.rejects(chat.action({ action: "approve", id: "ref-plan", repository: "sibling-one" }), /reference repository ref changed/i);
  chat.confirmations.length = 0;
  assert.equal((await chat.action({ action: "status", repository: "sibling-one" })).pending.id, "ref-plan");
  assert.deepEqual(await chat.action({ action: "cancel", id: "ref-plan", repository: "sibling-one" }), {
    discarded: true, id: "ref-plan", target: await realpath(siblingOne),
  });

  const base = { action: "delegate", message: "Sibling plan.", artifacts, testSetup: tests };
  chat.confirmations.push(false);
  await chat.action({ ...base, repository: "sibling-one", id: "sib-one" });
  chat.confirmations.push(false);
  await chat.action({ ...base, repository: "sibling-two", id: "sib-two" });
  const both = await chat.action({ action: "status" });
  assert.equal(both.scribe, "awaiting-approval");
  assert.equal(both.ambiguous, true);
  assert.deepEqual(both.pendingProposals.map(item => item.id).sort(), ["sib-one", "sib-two"]);
  const siblingOneReal = await realpath(siblingOne);
  assert.ok(both.pendingProposals.some(item => item.repository === "sibling-one" && item.target === siblingOneReal));
  await assert.rejects(chat.action({ action: "approve", id: "sib-one" }), /repository sibling-one/i);
  await assert.rejects(chat.action({ action: "cancel", id: "sib-one" }), /repository sibling-one/i);
  assert.deepEqual(await chat.action({ action: "cancel", id: "sib-two", repository: "sibling-two" }), {
    discarded: true, id: "sib-two", target: await realpath(siblingTwo),
  });
  const single = await chat.action({ action: "status" });
  assert.equal(single.id, "sib-one");
  assert.equal(single.pending.repository, "sibling-one");
  assert.equal(single.pending.target, await realpath(siblingOne));

  saveSettings(sharedSettings(), { thinking: "off" });
  saveSettings(repoSettings((await discoverRepo(siblingOne)).common), {
    tests: { checks: [[process.execPath, "-e", "process.exit(1)"]], testImage: "fixture" },
  });
  chat.confirmations.push(true);
  const started = await chat.action({ action: "approve", id: "sib-one", repository: "sibling-one" });
  assert.equal(started.reviewRequested, true, started.state?.error);
  assert.match(chat.approvalDetails.at(-1), /Sibling plan\./);
  assert.match(chat.approvalDetails.at(-1), /thinking high/);
  const remaining = (await readdir(join(state, "handoffs"), { recursive: true })).filter(path => path.includes("pending") && path.endsWith(".json"));
  assert.equal(remaining.length, 0);
  const final = await chat.action({ action: "review", repository: "sibling-one", id: "sib-one", expected: started.oid, verdict: "pass", findings: "Ready." });
  assert.equal(final.phase, "ready", final.reason);
  assert.equal(await readFile(join(siblingOne, "src", "hello.txt"), "utf8"), "local work reviewed\n");
});

test("pending approval interruption is recoverable and implicit and explicit starts cannot overlap", {
  skip: !existsSync(join(nome, "node_modules/.bin/openspec")),
}, async t => {
  const { directory, state } = await fixture(t);
  const bin = join(directory, "bin");
  await mkdir(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  await writeFile(join(bin, "podman"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "info") console.log("true");
if (args[0] === "image") process.exit(0);
if (args[0] === "run") {
  const workspace = args.find(arg => arg.endsWith(":/workspace:rw,Z")).split(":/workspace:")[0];
  if (args.includes("--detach")) fs.writeFileSync(join(__dirname, "workspace"), workspace);
  else {
    const [image, ...command] = args.slice(args.indexOf("--") + 1);
    const result = spawnSync(command[0], command.slice(1), { cwd: workspace, stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  }
}
`, { mode: 0o700 });
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
fs.writeFileSync(join(__dirname, "scribe-ran"), "");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
const workspace = fs.readFileSync(join(__dirname, "workspace"), "utf8");
const file = join(workspace, "src/hello.txt");
if (!fs.readFileSync(file, "utf8").startsWith("local work")) process.exit(2);
fs.writeFileSync(file, "local work reviewed\\n");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop",
  content: [{ type: "text", text: JSON.stringify({ summary: "implemented", completed: [1] }) }] } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`, { mode: 0o700 });
  saveSettings(sharedSettings(), { scribe: { provider: model.provider, id: model.id } });
  const cwd = join(directory, "source");
  await repository(cwd);
  await writeFile(join(cwd, "src", "hello.txt"), "local work\n");
  const tests = { checks: [[process.execPath, "-e", "process.exit(0)"]], testImage: "fixture" };
  const artifacts = {
    "proposal.md": "## Why\n\nRevise the greeting.\n\n## What Changes\n\n- Update the greeting.\n\n## Impact\n\n- src/hello.txt\n",
    "design.md": "## Context\n\nThe repository has a greeting file.\n\n## Goals / Non-Goals\n\n- Update the greeting.\n\n## Decisions\n\n- Update the file in place.\n",
    "tasks.md": "## 1. Greeting\n\n- [ ] 1.1 Update the greeting.\n",
    "specs/greeting/spec.md": "## ADDED Requirements\n\n### Requirement: Greeting\nThe app SHALL show a greeting.\n\n#### Scenario: Greeting\n- **WHEN** the app runs\n- **THEN** it shows the greeting\n",
  };
  const request = { action: "delegate", id: "interrupted", message: "Update the greeting.", artifacts, testSetup: tests };
  const chat = session(cwd);
  await chat.command("nome");
  chat.confirmations.push(false);
  await chat.action(request);
  const stop = new AbortController();
  chat.confirmations.push(true);
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.join(" ")); };
  let interrupted;
  try {
    interrupted = await chat.action({ action: "approve", id: "interrupted" }, stop.signal, status => {
      if (status === "Preparing handoff") stop.abort();
    });
  } catch (error) {
    assert.match(error.message, /abort/i);
  } finally {
    console.error = originalError;
  }
  if (interrupted) assert.notEqual(interrupted.state?.phase, "running");
  assert.ok(!logged.some(line => line.includes("project/interrupted")));
  assert.equal((await chat.action({ action: "status" })).pending.id, "interrupted");
  const sessionDir = (await readdir(join(state, "handoffs"))).find(name => /^[a-f0-9]{64}$/.test(name));
  const entries = await readdir(join(state, "handoffs", sessionDir));
  assert.ok(!entries.includes("current.json"));
  assert.ok(!entries.some(name => name.startsWith("repo-")));
  chat.confirmations.push(true);
  const first = await chat.action({ action: "approve", id: "interrupted" });
  assert.equal(first.reviewRequested, true, first.state?.error);
  const final = await chat.action({ action: "review", id: "interrupted", expected: first.oid, verdict: "pass", findings: "Ready." });
  assert.equal(final.phase, "ready", final.reason);

  const marker = join(bin, "scribe-ran");
  await rm(marker, { force: true });
  chat.confirmations.push(false);
  await chat.action({ ...request, id: "pointer-fail", message: "Pointer failure plan." });
  const repoPointer = join(state, "handoffs", sessionDir, "repo-source.json");
  await rm(repoPointer, { recursive: true, force: true });
  await mkdir(repoPointer);
  chat.confirmations.push(true);
  await assert.rejects(chat.action({ action: "approve", id: "pointer-fail" }));
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(state, "handoffs", sessionDir, "current.json")), false);
  await rm(repoPointer, { recursive: true, force: true });
  assert.equal((await chat.action({ action: "status" })).pending.id, "pointer-fail");
  assert.equal(existsSync(repoPointer), false);
  chat.confirmations.push(true);
  const pointerRetry = await chat.action({ action: "approve", id: "pointer-fail" });
  assert.equal(pointerRetry.reviewRequested, true, pointerRetry.state?.error);
  const pointerFinal = await chat.action({ action: "review", id: "pointer-fail", expected: pointerRetry.oid, verdict: "pass", findings: "Ready." });
  assert.equal(pointerFinal.phase, "ready", pointerFinal.reason);

  await rm(marker, { force: true });
  const invalid = { ...artifacts };
  delete invalid["design.md"];
  chat.confirmations.push(false);
  await chat.action({ ...request, id: "approve-fail", message: "Invalid plan.", artifacts: invalid });
  chat.confirmations.push(true);
  await assert.rejects(chat.action({ action: "approve", id: "approve-fail" }), /Missing OpenSpec artifact design\.md/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(state, "handoffs", sessionDir, "current.json")), false);
  assert.equal(existsSync(join(state, "handoffs", sessionDir, "repo-source.json")), false);
  assert.equal((await chat.action({ action: "status" })).pending.id, "approve-fail");
  await chat.action({ action: "cancel", id: "approve-fail" });

  chat.confirmations.push(false);
  await chat.action({ ...request, id: "approved-paused", message: "Approved paused plan." });
  const pendingDir = join(state, "handoffs", sessionDir, "pending");
  const pendingName = (await readdir(pendingDir))[0];
  const pendingPath = join(pendingDir, pendingName);
  const savedPending = await readFile(pendingPath, "utf8");
  const stopApproved = new AbortController();
  chat.confirmations.push(true);
  const pausedApproved = await chat.action({ action: "approve", id: "approved-paused" }, stopApproved.signal, status => {
    if (status.startsWith("Scribe · attempt 1")) stopApproved.abort();
  });
  assert.equal(pausedApproved.state?.phase, "paused", pausedApproved.state?.error);
  assert.ok(pausedApproved.state?.approved);
  await mkdir(pendingDir, { recursive: true, mode: 0o700 });
  await writeFile(pendingPath, savedPending, { mode: 0o600 });
  for (const name of ["current.json", "repo-source.json"]) {
    const path = join(state, "handoffs", sessionDir, name);
    const pointer = JSON.parse(await readFile(path, "utf8"));
    pointer.provisional = true;
    await writeFile(path, JSON.stringify(pointer, null, 2) + "\n");
  }
  chat.confirmations.push(true);
  await assert.rejects(chat.action({ action: "approve", id: "approved-paused" }), /already in progress.*approved|approved work/i);
  chat.confirmations.length = 0;
  const pointerAfter = JSON.parse(await readFile(join(state, "handoffs", sessionDir, "current.json"), "utf8"));
  assert.equal(pointerAfter.provisional, true);
  const pausedStatus = await chat.action({ action: "status" });
  assert.equal(pausedStatus.state.phase, "paused");
  assert.equal(pausedStatus.pending.id, "approved-paused");
  const resumed = await chat.action({ action: "resume", id: "approved-paused", expected: pausedApproved.oid });
  assert.equal(resumed.reviewRequested, true, resumed.state?.error);
  const finalPaused = await chat.action({ action: "review", id: "approved-paused", expected: resumed.oid, verdict: "pass", findings: "Ready." });
  assert.equal(finalPaused.phase, "ready", finalPaused.reason);
  await chat.action({ action: "cancel", id: "approved-paused" });

  chat.confirmations.push(true);
  const outcomes = await Promise.allSettled([
    chat.action({ ...request, id: "contention" }),
    chat.action({ ...request, id: "contention", repository: "source" }),
  ]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  const rejected = outcomes.find(result => result.status === "rejected");
  assert.match(rejected.reason.message, /already (?:starting|in progress)/i);
  const started = outcomes.find(result => result.status === "fulfilled").value;
  assert.equal(started.reviewRequested, true, started.state?.error);
  const finalContention = await chat.action({ action: "review", id: "contention", expected: started.oid, verdict: "pass", findings: "Ready." });
  assert.equal(finalContention.phase, "ready", finalContention.reason);
});

test("Nome opens and restores a chat in a fresh folder before Git is needed", async t => {
  const { directory } = await fixture(t);
  const cwd = join(directory, "fresh");
  await mkdir(cwd);
  const chat = session(cwd);
  await chat.command("nome");
  assert.ok(chat.notices[0].includes(cwd));
  assert.match(chat.notices[0], /Nome is ready/);
  const reopened = session(cwd, chat.entries);
  await reopened.event("session_start");
  assert.ok(reopened.active().includes("nome"));
  const prompt = { systemPrompt: "Base", systemPromptOptions: { sections: {} } };
  await reopened.event("before_agent_start", prompt);
  assert.match(prompt.systemPromptOptions.sections.nome, /ping Scribe or check its progress/);
  const status = await reopened.action({ action: "status" });
  assert.equal(status.scribe, "idle");
  assert.match(status.next, /hand it off to Scribe/);
  await assert.rejects(reopened.action({ action: "draft", id: "setup" }), /needs a Git baseline/);
  assert.equal(existsSync(join(cwd, ".git")), false);
});

test("/nome keeps the chat model and /nome-config selects Scribe", async t => {
  const { directory } = await fixture(t);
  const folder = join(directory, "coding");
  await mkdir(folder);
  const chat = session(folder);
  saveSettings(sharedSettings(), { nomarch: { provider: model.provider, id: model.id } });
  await chat.command("nome");
  assert.deepEqual(chat.prompts, []);
  assert.equal(readSettings(sharedSettings()).scribe, undefined);
  chat.choices.push("Shared Scribe model", "openai-codex / codex-fixture");
  await chat.command("nome-config");
  assert.deepEqual(chat.prompts, ["Nome settings", "Select the Scribe model"]);
  assert.deepEqual(readSettings(sharedSettings()).scribe, { provider: codex.provider, id: codex.id });
});

test("Nomarch can use Bash and confirms each push", async t => {
  const { directory } = await fixture(t);
  const cwd = join(directory, "parent"), checkout = join(cwd, "client"), remote = join(directory, "remote");
  await repository(checkout);
  await mkdir(remote);
  git(remote, "init", "--bare", "--quiet");
  git(checkout, "remote", "add", "origin", remote);
  git(checkout, "config", "user.name", "Test");
  git(checkout, "config", "user.email", "test@example.test");
  const chat = session(cwd);
  await assert.rejects(chat.git({ operation: "status", directory: "client" }), /Run \/nome/);
  await chat.command("nome");
  assert.ok(chat.active().includes("git"));
  assert.ok(chat.active().includes("bash"));
  assert.equal(await chat.event("tool_call", { toolName: "bash" }), undefined);
  assert.match(await chat.git({ operation: "status", directory: "client" }), /## main/);
  await assert.rejects(chat.git({ operation: "status", directory: "../remote" }), /inside this Nome project/);
  const fresh = join(cwd, "fresh");
  await mkdir(fresh);
  await chat.git({ operation: "init", directory: "fresh", branch: "main" });
  assert.equal(git(fresh, "symbolic-ref", "--short", "HEAD"), "main");
  await writeFile(join(checkout, "src/hello.txt"), "updated\n");
  assert.match(await chat.git({ operation: "diff", directory: "client" }), /\+updated/);
  await chat.git({ operation: "add", directory: "client", paths: ["src/hello.txt"] });
  await chat.git({ operation: "commit", directory: "client", message: "Update greeting" });
  assert.equal(git(checkout, "log", "-1", "--format=%s"), "Update greeting");
  assert.deepEqual(chat.prompts, []);
  const push = { operation: "push", directory: "client" };
  chat.confirmations.push(false, true, false);
  const revision = git(checkout, "rev-parse", "HEAD");
  assert.equal(await chat.git(push), "Push declined.");
  assert.equal(git(remote, "for-each-ref", "--format=%(refname)"), "");
  await chat.git(push);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), revision);
  assert.equal(await chat.git(push), "Push declined.");
  assert.deepEqual(chat.prompts, ["Push Git branch", "Push Git branch", "Push Git branch"]);
  assert.ok(chat.approvalDetails.every(message => message.includes(remote) && message.includes(revision)));
});

test("Nome selects an existing branch and restores its tools and settings on reopen", async t => {
  const { directory, state } = await fixture(t);
  const cwd = join(directory, "source");
  const second = join(directory, "second");
  await repository(cwd);
  await repository(second);
  git(cwd, "branch", "feature");
  const setup = session(cwd);
  setup.choices.push("Shared Scribe model", "test-provider / fixture-model");
  await setup.command("nome-config");
  const chat = session(join(cwd, "src"));
  await chat.event("session_start");
  assert.deepEqual(chat.active(), ["read", "bash", "write"]);
  await chat.command("nome", "feature");
  assert.match(chat.notices.at(-1), /feature at \w+/);
  assert.deepEqual(chat.prompts, []);
  assert.deepEqual(chat.active(), ["read", "find", "ls", "grep", "bash", "git", "nome", "edit", "write"]);
  const status = await chat.action({ action: "status" });
  assert.equal(status.scribe, "idle");
  assert.equal(status.branch, "feature");
  assert.equal(existsSync(join(state, "projects")), false);
  const reopened = session(join(cwd, "src"), chat.entries);
  await reopened.event("session_start");
  assert.deepEqual(reopened.prompts, []);
  assert.ok(reopened.active().includes("nome"));
  reopened.setTools(["bash", "write"]);
  await reopened.event("before_agent_start", { systemPrompt: "Base" });
  assert.equal(reopened.active().includes("bash"), true);
  assert.equal(await reopened.event("tool_call", { toolName: "bash" }), undefined);
  assert.equal(await reopened.event("tool_call", { toolName: "write" }), undefined);
  assert.equal(await reopened.event("tool_call", { toolName: "edit" }), undefined);
  const fresh = session(second);
  await fresh.command("nome");
  assert.deepEqual(fresh.prompts, []);
  assert.deepEqual(readSettings(sharedSettings()).scribe, { provider: model.provider, id: model.id });
});

test("the private Git target uses committed history and preserves checkout changes", async t => {
  const { directory } = await fixture(t);
  const cwd = join(directory, "source");
  await repository(cwd);
  const initial = git(cwd, "rev-parse", "HEAD");
  git(cwd, "switch", "-qc", "feature");
  await writeFile(join(cwd, "feature.txt"), "feature\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "Feature commit");
  const baseline = git(cwd, "rev-parse", "HEAD");
  const path = join(cwd, "src", "hello.txt");
  await writeFile(path, "uncommitted source edits\n");
  const changes = git(cwd, "status", "--porcelain");
  const source = await discoverRepo(cwd);
  const project = managedProject(source, "feature");
  await Promise.all([createTarget(project), createTarget(project)]);
  assert.equal(git(project.repository, "rev-parse", "HEAD"), baseline);
  assert.equal(git(project.repository, "rev-parse", "HEAD^"), initial);
  assert.equal(git(project.repository, "show", "HEAD:src/hello.txt"), "hello");
  git(cwd, "commit", "--allow-empty", "-qm", "Forward commit");
  await refreshTarget(project);
  assert.equal(git(project.repository, "rev-parse", "HEAD"), git(cwd, "rev-parse", "HEAD"));
  assert.equal(git(cwd, "branch", "--show-current"), "feature");
  assert.equal(git(cwd, "status", "--porcelain"), changes);
  assert.equal(await readFile(path, "utf8"), "uncommitted source edits\n");
});

test("a real Nome draft adopts a baseline created after the chat starts", {
  skip: !existsSync(join(nome, "node_modules/.bin/openspec")),
}, async t => {
  const { directory } = await fixture(t);
  const cwd = join(directory, "source");
  await mkdir(cwd);
  const chat = session(cwd);
  await chat.command("nome");
  git(cwd, "init", "--quiet", "-b", "main");
  const started = session(cwd, chat.entries);
  await started.event("session_start");
  assert.ok(started.active().includes("nome"));
  git(cwd, "commit", "--allow-empty", "-qm", "Initial commit");
  const baseline = git(cwd, "rev-parse", "HEAD");
  const input = {
    action: "draft", id: "change-greeting", message: "Change the greeting.",
    artifacts: {
      "proposal.md": "## Why\n\nRevise the greeting.\n\n## What Changes\n\n- Update the greeting.\n",
      "design.md": "## Context\n\nThe repository has a greeting file.\n",
      "tasks.md": "## 1. Greeting\n\n- [ ] 1.1 Update the greeting.\n",
      "specs/greeting/spec.md": "## ADDED Requirements\n\n### Requirement: Greeting\nThe app SHALL show a greeting.\n\n#### Scenario: Greeting\n- **WHEN** the app runs\n- **THEN** it shows the greeting\n",
    },
  };
  await started.action(input);
  const reopened = session(cwd, chat.entries);
  await reopened.event("session_start");
  let detail;
  for (let attempt = 0; attempt < 100; attempt++) {
    detail = await reopened.action({ action: "status", id: input.id });
    if (["draft", "paused"].includes(detail.state.phase)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(detail.state.base, baseline);
  assert.equal(detail.state.phase, "draft", detail.state.error);
  assert.equal((await reopened.action({ action: "status" })).state.id, input.id);
  assert.equal(detail.artifacts["proposal.md"], input.artifacts["proposal.md"]);
  await assert.rejects(reopened.action({ action: "approve", id: input.id, expected: detail.oid }), /Scribe model in \/nome-config/);
  assert.deepEqual(reopened.prompts, []);
  assert.equal(git(cwd, "status", "--porcelain"), "");
});
