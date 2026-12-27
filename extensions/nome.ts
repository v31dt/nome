import { workspace, snapshotReferences } from "./nome-workspace.ts";
import { basename, dirname as parentDir } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerNomeGit } from "./nome-git.ts";
import { inspectCandidate } from "./nome-inspect.ts";
import { handoffRecord, handoffResult, newHandoff, publishHandoff, snapshotHandoff, type Handoff } from "./nome-handoff.ts";
import {
  branchRevision, createTarget, currentBranch, discoverRepo, findBranchRevision, localBranches, managedProject, privateBranch,
  readSettings, refreshTarget, repoSettings, runSettings, saveSettings, sharedSettings, workflowState,
  type ModelChoice, type Project, type Settings, type TestSettings,
} from "./nome-project.ts";

const inspection = ["read", "find", "ls", "grep"];
const allowed = new Set([...inspection, "bash", "git", "nome", "edit", "write"]);
const nome = resolve(process.env.NOME_SOURCE || process.env.ALEXANDRIA_NOME_SOURCE || fileURLToPath(new URL("..", import.meta.url)));
const worker = fileURLToPath(new URL("../scripts/nome-scribe.mjs", import.meta.url));
const sessionEntry = "alexandria:nome";

function isAlexandria(ctx: ExtensionContext) {
  return ctx.sessionManager.getEntries().findLast(
    entry => entry.type === "custom" && entry.customType === "alexandria:research-mode",
  )?.data === true;
}
const dialog = { timeout: 120_000 };
type LegacyProject = TestSettings & { repository: string; branch: string; scribeImage?: string; provider?: string; model?: string };
type SessionProject = Project & { legacy?: Settings };
type SessionSelection = { cwd?: string; common?: string; branch?: string; explicit?: boolean };
const efforts = ["off", "minimal", "low", "medium", "high", "xhigh"];
type RunSettings = TestSettings & { scribe: ModelChoice; thinking: string };
function scribeEffort(value?: string) {
  return value && efforts.includes(value) ? value : "high";
}
type Revision = { oid: string; state: { id: string; base: string; phase: string; step?: string; error?: string; corrections?: number; partialWork?: boolean; infrastructureFailure?: boolean } };
type Answer = Record<string, unknown>;
type Review = { id: string; oid: string; reply: (answer: Answer) => void };
type Controller = {
  api: Awaited<ReturnType<typeof openProject>>;
  discussion: Map<string, Answer>;
  review?: Review;
};
// The same repository can have several Pi Web session objects.
const storage = globalThis as typeof globalThis & { [key: symbol]: Map<string, Promise<Controller>> };
const controllers = storage[Symbol.for("alexandria.nome.projects")] ??= new Map();
const handoffsStarting = new Set<string>();
const validArgv = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 &&
  value.every(arg => typeof arg === "string" && arg.length && !arg.includes("\0"));

function trimDetails(value: unknown, stringLimit: number, arrayLimit: number): unknown {
  if (typeof value === "string") {
    return value.length <= stringLimit ? value : value.slice(0, stringLimit) + "…[truncated]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, arrayLimit).map(item => trimDetails(item, stringLimit, arrayLimit));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, trimDetails(item, stringLimit, arrayLimit)]));
  }
  return value;
}

function output(details: unknown) {
  const max = 170_000;
  let stringLimit = 160_000;
  let arrayLimit = 500;
  let trimmed = details;
  let text = JSON.stringify(trimmed);
  for (let attempt = 0; attempt < 16 && text.length > max && stringLimit > 32; attempt++) {
    stringLimit = Math.max(32, Math.floor(stringLimit / 2));
    arrayLimit = Math.max(10, Math.floor(arrayLimit / 2));
    trimmed = trimDetails(details, stringLimit, arrayLimit);
    text = JSON.stringify(trimmed);
  }
  if (text.length > max) {
    trimmed = { truncated: true };
    text = JSON.stringify(trimmed);
  }
  return { content: [{ type: "text" as const, text }], details: trimmed };
}

type PiModel = Awaited<ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>>[number];

function scribeEndpoint(model: PiModel, baseUrl = model.baseUrl) {
  const codex = model.api === "openai-codex-responses" && model.provider === "openai-codex";
  if ((!codex && model.api !== "openai-completions") || !baseUrl || !URL.canParse(baseUrl)) return;
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
  if (codex && endpoint.origin !== "https://chatgpt.com") return;
  return endpoint;
}

const availableScribes = async (ctx: ExtensionContext) =>
  (await ctx.modelRegistry.getAvailable()).filter(model => scribeEndpoint(model));
const identify = (model: ModelChoice) => ({ provider: model.provider, id: model.id });
const label = (model: ModelChoice) => `${model.provider} / ${model.id}`;

async function pickScribe(ctx: ExtensionContext) {
  const models = await availableScribes(ctx);
  if (!models.length) throw new Error("Sign in to OpenAI Codex or configure a compatible HTTPS provider in Pi first.");
  const selected = await ctx.ui.select("Select the Scribe model", models.map(label), dialog);
  return models.find(model => label(model) === selected);
}

async function legacyProject(ctx: ExtensionContext, root: string): Promise<SessionProject | undefined> {
  if (!ctx.isProjectTrusted()) return;
  const file = join(root, ".pi/nome.json");
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  if (!info.isFile() || await realpath(file) !== file) throw new Error("Use a regular .pi/nome.json file in the project.");
  const value = JSON.parse(await readFile(file, "utf8")) as LegacyProject;
  if (!value.repository || !value.branch || !value.testImage || !Array.isArray(value.checks) || !value.checks.length ||
      !value.checks.every(validArgv) || [value.testImage, value.scribeImage].some(image => image?.startsWith("-"))) {
    throw new Error("Set a bare repository, target branch, container image, and check arguments in .pi/nome.json.");
  }
  const repository = await realpath(resolve(root, value.repository));
  return {
    repository, branch: value.branch, scribeImage: value.scribeImage, settingsFile: repoSettings(repository),
    legacy: {
      tests: { checks: value.checks, testImage: value.testImage },
    },
  };
}

const sharedScribe = () => readSettings<Settings>(sharedSettings()) ?? {};

async function pickTests(ctx: ExtensionContext, previous?: TestSettings): Promise<TestSettings | undefined> {
  let command = previous?.checks[0];
  let title = "First test command (JSON argument array, such as [\"npm\", \"test\"])";
  for (;;) {
    const input = await ctx.ui.input(title, command && JSON.stringify(command), dialog);
    if (input === undefined) return;
    if (!input.trim() && command) break;
    let value: unknown;
    try { value = JSON.parse(input); } catch { /* Prompt again. */ }
    if (validArgv(value)) {
      command = value;
      break;
    }
    title = 'Enter a JSON array of arguments, such as ["npm", "test"]';
  }
  const image = await ctx.ui.input("Locally installed check image with the project dependencies", previous?.testImage, dialog);
  if (image === undefined) return;
  const testImage = image.trim() || previous?.testImage;
  if (!testImage || /^-|\s/.test(testImage)) throw new Error("Enter a local container image name.");
  const setupChoice = await ctx.ui.select("Dependency setup: prepared image or npm-ci", [
    "Prepared image (dependencies already installed)",
    "npm-ci (download locked dependencies)",
  ], dialog);
  const setup = setupChoice === undefined
    ? previous?.setup
    : String(setupChoice).toLowerCase().includes("npm") ? "npm-ci" : undefined;
  return { checks: [command, ...(previous?.checks.slice(1) ?? [])], testImage, ...(setup ? { setup } : {}) };
}

async function implementationSettings(ctx: ExtensionContext, project: SessionProject, state: string, id: string, proposed?: TestSettings, root = project.source?.root, allowOverride = false) {
  const path = runSettings(state, id);
  const pinned = readSettings<RunSettings>(path);
  const settings = sharedScribe();
  const repoTests = readSettings<Settings>(project.settingsFile)?.tests ?? project.legacy?.tests;
  const models = await availableScribes(ctx);
  const findModel = (saved?: ModelChoice) => models.find(model => saved?.provider === model.provider && saved.id === model.id);
  const model = findModel(settings.scribe);
  if (!model) throw new Error("Choose an available Scribe model in /nome-config before starting implementation.");
  requirePodman();
  const configured = allowOverride && proposed
    ? proposed
    : pinned ?? repoTests ?? proposed ?? (root && await discoverTests(root));
  const tests = !pinned && configured && configured.setup === "npm-ci" && configured.testImage === "localhost/nome-pi:1"
    ? { ...configured, testImage: "localhost/nome-pi:2" }
    : configured;
  if (!tests) {
    throw new Error("No saved or inferred test setup. Inspect CI and the project scripts, then retry with testSetup. Explain any missing runtime or service.");
  }
  if (!validTestSettings(tests)) throw new Error("Provide a local image name and at least one test command.");
  if (tests.setup === "npm-ci" && root && !existsSync(join(root, "package-lock.json"))) {
    throw new Error("The npm dependency setup needs a package-lock.json in the project root.");
  }
  try {
    execFileSync("podman", ["image", "exists", tests.testImage], { stdio: "ignore" });
  } catch {
    throw new Error(`The check image ${tests.testImage} is missing from rootless Podman. Choose an installed image or explain what needs to be installed.`);
  }
  return { checks: tests.checks, testImage: tests.testImage, setup: tests.setup, scribe: identify(model), thinking: scribeEffort(settings.thinking) };
}

function validTestSettings(tests: TestSettings) {
  return typeof tests.testImage === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(tests.testImage) &&
    Array.isArray(tests.checks) && tests.checks.length > 0 && tests.checks.every(validArgv) &&
    (tests.setup === undefined || tests.setup === "npm-ci");
}

async function discoverTests(root: string): Promise<TestSettings | undefined> {
  if (!existsSync(join(root, "package-lock.json"))) return;
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const scripts = manifest.scripts ?? {};
  if (typeof scripts["test:unit"] === "string") {
    return { testImage: "localhost/nome-pi:2", setup: "npm-ci", checks: [["npm", "run", "test:unit"]] };
  }
  if (/^(?:node --test|vitest run|jest --ci)(?:\s|$)/.test(scripts.test ?? "")) {
    return { testImage: "localhost/nome-pi:2", setup: "npm-ci", checks: [["npm", "test"]] };
  }
}

function describeChecks(settings: RunSettings) {
  return "\n\nScribe · " + settings.scribe.id + " · thinking " + settings.thinking + "\nChecks in " + settings.testImage + ": " + settings.checks.map(argv => JSON.stringify(argv)).join(", ") +
    (settings.setup === "npm-ci" ? "\nSetup downloads locked npm dependencies from the public npm registry with install scripts disabled. Scribe runs offline with those tools. Independent verification installs its own dependencies." : "");
}

async function openProject(registry: ExtensionContext["modelRegistry"], project: SessionProject, stateDir: string, holder: Omit<Controller, "api">) {
  const [{ Workflow }, { PodmanRunner, ModelLimitError, modelLimitExitCode }, { run }] = await Promise.all(["workflow", "agents", "process"].map(name =>
    import(pathToFileURL(join(nome, "src", name + ".ts")).href)));
  const repo = {
    id: "project", path: project.repository, target: privateBranch(project),
    checks: [] as string[][], testImage: "",
  };
  const config = {
    stateDir, repositories: [repo], openspec: join(nome, "node_modules/.bin/openspec"), timeoutMs: 900_000,
  };
  const scribeTimeoutMs = Number(process.env.NOME_SCRIBE_TIMEOUT_MS ?? process.env.ALEXANDRIA_NOME_SCRIBE_TIMEOUT_MS ?? config.timeoutMs);
  if (!Number.isSafeInteger(scribeTimeoutMs) || scribeTimeoutMs < 0 || scribeTimeoutMs > 86_400_000) {
    throw new Error("Set NOME_SCRIBE_TIMEOUT_MS to 0 or a duration in milliseconds up to one day.");
  }
  const podman = new PodmanRunner(config);
  const workflow = new Workflow(config, {
    checks(repository, directory, signal, progress) {
      return podman.checks(repository, directory, signal, repository.setup === "npm-ci" ? progress : undefined);
    },
    async agent(request, directory, signal) {
      if (request.phase === "discuss") {
        const answer = holder.discussion.get(request.change);
        if (!answer) throw new Error("Submit the proposal and specs from the Pi chat.");
        holder.discussion.delete(request.change);
        return answer;
      }
      if (request.phase === "review") {
        const { oid } = await workflow.get(repo, request.change);
        return new Promise((done, reject) => {
          const stop = () => {
            holder.review = undefined;
            reject(new Error("Review interrupted."));
          };
          if (signal.aborted) { stop(); return; }
          signal.addEventListener("abort", stop, { once: true });
          holder.review = { id: request.change, oid, reply(answer) {
            signal.removeEventListener("abort", stop);
            holder.review = undefined;
            done(answer);
          } };
        });
      }
      const settings = readSettings<RunSettings>(runSettings(stateDir, request.change));
      const shared = sharedScribe();
      const selected = shared.scribe;
      const model = selected && registry.find(selected.provider, selected.id);
      if (!model || !scribeEndpoint(model)) throw new Error("The selected Scribe model is unavailable. Choose a model in /nome-config, then resume.");
      const auth = await registry.getApiKeyAndHeaders(model);
      if (!auth.ok || !auth.apiKey) throw new Error("Sign in to the selected scribe provider in Pi.");
      const endpoint = scribeEndpoint(model, auth.baseUrl);
      if (!endpoint) throw new Error("The isolated Scribe needs a supported HTTPS endpoint.");
      const scribe = {
        adapter: "pi", provider: model.provider, model: model.id, thinking: scribeEffort(shared.thinking),
        image: project.scribeImage ?? "localhost/nome-pi:1",
        endpoint: { baseUrl: endpoint.href, apiKeyEnv: "NOME_SCRIBE_API_KEY", contextWindow: model.contextWindow, maxTokens: model.maxTokens },
      };
      const result = await run([process.execPath, worker, join(nome, "src/agents.ts")], {
        env: {
          PATH: process.env.PATH, HOME: homedir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          NOME_SCRIBE_API_KEY: auth.apiKey,
        },
        input: JSON.stringify({ request, directory, api: model.api, compat: model.compat, scribeTimeoutMs,
          setup: settings && { setup: settings.setup, testImage: settings.testImage, checks: settings.checks }, config: {
          ...config, agents: { scribe },
        } }),
        timeout: scribeTimeoutMs === 0 ? 0 : scribeTimeoutMs + config.timeoutMs + 150_000, killGraceMs: 20_000, signal,
      });
      if (result.code === modelLimitExitCode) throw new ModelLimitError();
      if (result.code !== 0) throw new Error(result.stderr.trim().split(auth.apiKey).join("[redacted]").slice(-1200) || "Scribe exited with code " + result.code);
      return JSON.parse(result.stdout);
    },
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (existsSync(join(stateDir, "scribe-logs"))) await podman.recover();
  await workflow.init();
  return { workflow, repo };
}

async function pruneClosedScribeSessions(record: string) {
  const root = dirname(dirname(record));
  const { pruneScribeSessions } = await import(pathToFileURL(join(nome, "src/scribe-session.ts")).href);
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory() || !/^[a-f0-9]{64}$/.test(project.name)) continue;
    const directory = join(root, project.name);
    for (const handoff of await readdir(directory, { withFileTypes: true })) {
      if (handoff.isDirectory() && /^[a-f0-9-]{36}$/.test(handoff.name)) {
        await pruneScribeSessions(join(directory, handoff.name));
      }
    }
  }
}

function getController(ctx: ExtensionContext, project: SessionProject, stateDir: string, initialize?: () => Promise<void>) {
  let existing = controllers.get(stateDir);
  if (!existing) {
    const holder = { discussion: new Map() };
    const registry = ctx.modelRegistry;
    existing = (async () => {
      await initialize?.();
      const api = await openProject(registry, project, stateDir, holder);
      return Object.assign(holder, { api }) as Controller;
    })();
    controllers.set(stateDir, existing);
    void existing.catch(() => { if (controllers.get(stateDir) === existing) controllers.delete(stateDir); });
  }
  return existing;
}

type ScribeProgress = {
  thinking?: string;
  change: string;
  activity: string;
  completed: number;
  failed: number;
  time: number;
  outcome?: string;
};

async function waitForChange(controller: Controller, id: string, signal: AbortSignal | undefined,
  waiting: (revision: Revision) => boolean, update?: (message: string) => void) {
  const { workflow, repo } = controller.api;
  let nextUpdate = 0;
  let lastStage = "";
  const stop = async (): Promise<Revision> => {
    try { update?.("Stopping…"); } catch { /* The chat may already be stopped. */ }
    const revision = await workflow.pause(repo, id);
    try { if (revision.state.phase === "paused") update?.(revision.state.partialWork ? "Paused · partial edits saved" : "Paused"); } catch { /* Status is persisted. */ }
    return revision;
  };
  for (;;) {
    if (signal?.aborted) return stop();
    const revision: Revision = await workflow.get(repo, id);
    if (signal?.aborted) return stop();
    const now = Date.now();
    const { phase, step, corrections = 0 } = revision.state;
    const review = controller.review?.oid === revision.oid;
    const stage = [phase, step, corrections, review].join("/");
    if (update && (now >= nextUpdate || stage !== lastStage)) {
      nextUpdate = now + 2000;
      lastStage = stage;
      const progress = step === "implement" && phase === "running"
        ? readSettings<ScribeProgress>(join(workflow.config.stateDir, "scribe-progress.json"))
        : undefined;
      let status = "Preparing handoff";
      if (review || step === "review") status = "Waiting for Nomarch review";
      else if (phase === "queued" && step === "implement") status = "Scribe queued";
      else if (phase === "running" && step === "test") {
        status = workflow.checkProgress?.id === id ? workflow.checkProgress.activity : "Running independent checks";
      }
      else if (phase === "running" && step === "implement") {
        status = "Scribe · attempt " + (corrections + 1);
        if (progress?.change === id && !progress.outcome) {
          const age = Math.max(0, Math.floor((now - progress.time) / 1000));
          if (progress.thinking) status += " · thinking " + progress.thinking;
          status += " · " + progress.activity + " · " + progress.completed + " commands";
          if (progress.failed) status += " (" + progress.failed + " failed)";
          status += " · last activity " + age + "s ago";
        }
      } else if (phase === "paused") status = "Paused";
      else if (phase === "cancelled") status = "Cancelled";
      else if (phase === "approval") status = "Applying reviewed changes";
      update(status);
    }
    if (!waiting(revision)) return revision;
    try {
      await delay(250, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
      return stop();
    }
  }
}

async function handoffStatus(ctx: ExtensionContext, handoff: Handoff, wait: boolean, signal?: AbortSignal, update?: (message: string) => void) {
  const saved = handoffResult(handoff);
  if (saved) return saved;
  const controller = await getController(ctx, handoff.project, handoff.state);
  const { workflow, repo } = controller.api;
  const id = handoff.id;
  const revision: Revision = wait
    ? await waitForChange(controller, id, signal, item =>
      ["queued", "running"].includes(item.state.phase) && controller.review?.oid !== item.oid, update)
    : await workflow.get(repo, id);
  const compact = await workflow.summary(repo, id);
  if (compact.state.phase === "approval" && !signal?.aborted) {
    return publishHandoff(handoff, compact.state.base, compact.oid, compact.latestReview ?? "", {
      summary: compact.summary, latestCheck: compact.checks,
    });
  }
  return { ...compact, reviewRequested: controller.review?.oid === compact.oid };
}

export default function (pi: ExtensionAPI) {
  registerNome(pi);
}

export function registerNome(pi: ExtensionAPI) {
  let project: SessionProject | undefined;
  let selection: SessionSelection | undefined;
  let active = false;
  let requestedBranch: string | undefined;
  const applyTools = () => {
    const tools = pi.getActiveTools();
    if (tools.length !== allowed.size || tools.some(name => !allowed.has(name))) pi.setActiveTools([...allowed]);
  };
  registerNomeGit(pi, () => active);
  pi.on("session_start", async (_event, ctx) => {
    project = undefined;
    selection = undefined;
    active = false;
    requestedBranch = undefined;
    if (isAlexandria(ctx)) return;
    const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
    const entry = ctx.sessionManager.getEntries().findLast(item => item.type === "custom" && item.customType === sessionEntry);
    if (entry?.type === "custom") {
      active = true;
      applyTools();
      const saved = entry.data as SessionSelection | undefined;
      requestedBranch = saved?.explicit ? saved.branch : undefined;
      if (saved?.cwd === cwd) {
        selection = saved;
      } else if (saved?.common && !saved.cwd) {
        const source = await discoverRepo(cwd);
        if (source && saved.common === source.common && typeof saved.branch === "string") {
          project = managedProject(source, saved.branch);
        } else {
          ctx.ui.notify("Nome could not reopen the original Git checkout.", "error");
        }
      }
    } else {
      project = await legacyProject(ctx, cwd);
      active = !!project;
      if (active) applyTools();
    }
  });
  pi.on("tool_call", event => {
    if (active && !allowed.has(event.toolName)) {
      return { block: true, reason: "This tool is unavailable in Nome mode. Use the enabled tools for the agreed task." };
    }
  });
  pi.on("before_agent_start", event => {
    if (!active) return;
    applyTools();
    const instructions = "You are Nomarch. Plan with the user in this chat and ask questions needed to agree on the work. Requests to read, inspect, research, or plan are planning only, even when the user says go ahead and plan. Reply in chat with the plan. Call delegate only after the user clearly asks to implement the agreed scope. " +
      "Make small, well-scoped changes directly when the user asks you to do the work, such as a documentation update or a simple fix. Use edit or write, verify the result, and report it in chat. If the user says to do it yourself, do not delegate or retry a declined handoff. " +
      "For larger changes, or when the user explicitly asks for Scribe, use nome delegate with a change id, the plan summary, and complete OpenSpec proposal.md, design.md, " +
      "tasks.md and specs/<capability>/spec.md. Nome asks for approval once and starts Scribe from a private snapshot of the current files. " +
      "Keep cross-repository work in this chat. Use nome workspace to list repositories. Set repository and branch for a sibling delegate or draft, and references for read-only companion source. Use repository on later actions for that target. Preview with the project development commands. " +
      "Inspect CI, Dockerfiles and test scripts to choose checks for the plan. For a new repo, pass testSetup when automatic npm unit checks are unsuitable. " +
      "Use localhost/nome-pi:2 for compatible Node projects. Set setup to npm-ci if a root package-lock.json supplies dependencies. " +
      "Explain service dependencies or checks that need a different environment. " +
      "The coding folder may have uncommitted changes or no Git repository. " +
      "Use Bash for routine Git operations and read, ls, find and grep to explore the project. While planning, inspect and fetch freely, but leave the checkout, index and local branches alone. " +
      "Once the user asks you to do the work, you may prepare branches, run checks, stage and commit locally within the agreed scope without an extra confirmation. " +
      "Never push through Bash or any other route. When the user explicitly asks you to push, use only the git push tool and wait for its approval dialog. " +
      "When asked to ping Scribe or check its progress, use nome status without an id. " +
      "For a paused handoff, use resume with findings to send corrections to Scribe, or resume without findings to retry the paused step. Inspect the candidate diff and check results, then submit nome review using the candidate revision. " +
      "Use nome inspect with the current candidate revision and a literal repository-relative path to read a bounded file slice or path-scoped diff from the private candidate without touching the working folder. Pass kind file or diff and offset/limit, following nextOffset for continuation; stale revisions are rejected. " +
      "Give actionable feedback when changes are needed. Nome reruns Scribe and the checks before your next review. " +
      "After a passing review, Nome applies the result to the working folder as unstaged changes. Report the result and checks, or explain what blocked it. " +
      "The draft, approve and integrate actions are for workflows already started under the older process.";
    if (event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections.nome = instructions;
    } else {
      return { systemPrompt: event.systemPrompt + "\n\n" + instructions };
    }
  });
  pi.registerCommand("nome", {
    description: "Start Nome in this coding folder, optionally with a local branch name.",
    async handler(args, ctx) {
      if (isAlexandria(ctx)) {
        ctx.ui.notify("Open a new chat to start Nome from an Alexandria session.", "warning");
        return;
      }
      const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
      if (active) {
        ctx.ui.notify(project
          ? `Nome is already active on ${project.branch}. Open a new chat to choose another branch.`
          : selection ? "Nome is already active in this folder."
            : "Open a new Nome chat to reconnect to a Git checkout.", "info");
        return;
      }
      const source = await discoverRepo(cwd);
      requestedBranch = args.trim() || undefined;
      const branch = requestedBranch || (source && await currentBranch(source.root));
      const oid = source && branch ? await findBranchRevision(source.root, branch) : undefined;
      const chosen = source && branch && oid ? managedProject(source, branch) : undefined;
      selection = chosen ? undefined : { cwd, common: source?.common, branch, explicit: !!requestedBranch };
      pi.appendEntry(sessionEntry, chosen ? { common: chosen.source!.common, branch, explicit: !!requestedBranch } : selection);
      project = chosen;
      active = true;
      applyTools();
      ctx.ui.notify(chosen && oid
        ? `Nome is ready in ${chosen.source!.root}\n${branch} at ${oid.slice(0, 12)}`
        : `Nome is ready in ${cwd}.`, "info");
    },
  });
  pi.registerCommand("nome-config", {
    description: "Configure the shared Scribe model, thinking effort or repository tests.",
    async handler(_args, ctx) {
      const choice = await ctx.ui.select("Nome settings", ["Shared Scribe model", "Shared Scribe thinking", "Repository tests"], dialog);
      if (!choice) return;
      if (choice === "Shared Scribe thinking") {
        const current = scribeEffort(sharedScribe().thinking);
        const thinking = await ctx.ui.select("Scribe thinking (current " + current + ")", efforts, dialog);
        if (!thinking) return;
        saveSettings<Settings>(sharedSettings(), { thinking });
      } else if (choice === "Repository tests") {
        const cwd = await realpath(ctx.cwd);
        const source = await discoverRepo(cwd);
        const configured = project ?? await legacyProject(ctx, source?.root ?? cwd);
        const file = configured?.settingsFile ?? repoSettings(source?.common ?? cwd);
        const tests = readSettings<Settings>(file)?.tests ?? configured?.legacy?.tests;
        const updated = await pickTests(ctx, tests);
        if (!updated) return;
        saveSettings<Settings>(file, { tests: updated });
      } else {
        const model = await pickScribe(ctx);
        if (!model) return;
        saveSettings<Settings>(sharedSettings(), { scribe: identify(model) });
      }
      ctx.ui.notify("Saved for new Scribe runs.", "info");
    },
  });
  pi.registerTool({
    name: "nome", label: "Nome workflow", description: "Start an approved implementation handoff to Scribe, check status, inspect candidate files or diffs, and review results. For planning requests, reply in chat without delegating.",
    defaultActive: false,
    parameters: Type.Object({
      action: Type.Union(["workspace", "delegate", "status", "review", "resume", "cancel", "inspect", "draft", "revise", "approve", "integrate"].map(action => Type.Literal(action))),
      id: Type.Optional(Type.String({ description: "Omit for status of the current Scribe workflow. Required for other actions." })),
      repository: Type.Optional(Type.String({ description: "Target Git repository name in this workspace." })),
      branch: Type.Optional(Type.String({ description: "Expected checked-out target branch." })),
      references: Type.Optional(Type.Array(Type.String({ description: "Sibling repo to read at HEAD under /references." }))),
      expected: Type.Optional(Type.String()), message: Type.Optional(Type.String()),
      testSetup: Type.Optional(Type.Object({
        testImage: Type.String({ description: "An installed rootless Podman image." }),
        checks: Type.Array(Type.Array(Type.String()), { description: "Checks to run, each as an argument array." }),
        setup: Type.Optional(Type.Literal("npm-ci")),
      })),
      artifacts: Type.Optional(Type.Record(Type.String(), Type.String())),
      verdict: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("changes")])), findings: Type.Optional(Type.String()),
      path: Type.Optional(Type.String({ description: "Repository-relative candidate file path for inspect." })),
      kind: Type.Optional(Type.Union([Type.Literal("file"), Type.Literal("diff")])),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for a bounded slice." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000, description: "Maximum characters to return." })),
    }),
    async execute(_id, input, signal, onUpdate, ctx) {
      const id = input.id?.trim() ?? "";
      if (!id && input.action !== "status" && input.action !== "workspace") throw new Error("Provide the Nome change ID.");
      let progressRepo = input.repository ?? "";
      const update = onUpdate && ((message: string) =>
        onUpdate({ content: [{ type: "text", text: progressRepo && message.startsWith("Scribe ·") ? message.replace("Scribe ·", "Scribe · " + progressRepo + " ·") : message }], details: undefined }));
      if (!active || (project?.legacy && !ctx.isProjectTrusted())) throw new Error("Run /nome in this coding folder first.");
      const sessionRecord = handoffRecord(ctx.sessionManager.getSessionId());
      const roots = input.action === "workspace" || input.repository || input.references?.length
        ? await workspace(ctx.cwd) : new Map<string, string>();
      if (input.action === "workspace") return output(await Promise.all([...roots].map(async ([repository, root]) => ({
        repository, root, change: readSettings<Handoff>(join(parentDir(sessionRecord), "repo-" + repository + ".json"))?.id, branch: await currentBranch(root), status: execFileSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" }).trimEnd(),
      }))));
      const selected = input.repository && roots.get(input.repository);
      if (input.repository && !selected) throw new Error("Unknown workspace repository.");
      const record = selected ? join(parentDir(sessionRecord), "repo-" + input.repository + ".json") : sessionRecord;
      const latest = readSettings<Handoff>(sessionRecord);
      const handoff = readSettings<Handoff>(record) ?? (selected === latest?.root ? latest : undefined);
      if (!progressRepo && handoff && handoff.root !== ctx.cwd) progressRepo = basename(handoff.root);
      const target = selected || ctx.cwd;
      const references = [...new Set<string>(input.references ?? [])].map(name => {
        const root = roots.get(name);
        if (!root || root === target) throw new Error("Choose a sibling repository as a reference.");
        return root;
      });
      const expectedBranch = input.branch ?? (selected ? undefined : requestedBranch);
      if (input.action === "inspect") {
        if (!handoff || (id && id !== handoff.id)) throw new Error("Inspect requires the current handoff and its change ID.");
        const expected = input.expected;
        if (!expected || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected)) {
          throw new Error("Provide the current candidate revision.");
        }
        const controller = await getController(ctx, handoff.project, handoff.state);
        const { workflow, repo } = controller.api;
        const revision: Revision = await workflow.get(repo, id);
        if (revision.oid !== expected) {
          throw new Error("The candidate revision changed. Read the current status before inspecting.");
        }
        const result = await inspectCandidate(repo.path, revision.oid, revision.state.base, {
          path: input.path, kind: input.kind, offset: input.offset, limit: input.limit,
        });
        return output(result);
      }
      if (input.action === "delegate") {
        if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || !input.message || !input.artifacts) {
          throw new Error("Include a change ID, plan summary, and the complete OpenSpec artifacts.");
        }
        if (handoffsStarting.has(record)) throw new Error("A handoff is already starting in this chat.");
        handoffsStarting.add(record);
        let next: Handoff;
        try {
          for (const existing of new Set([latest, handoff])) {
            if (!existing || handoffResult(existing)) continue;
            const previous = await getController(ctx, existing.project, existing.state);
            const revision: Revision = await previous.api.workflow.get(previous.api.repo, existing.id);
            if (["queued", "running", "approval"].includes(revision.state.phase) || (existing.root === (selected || ctx.cwd) && revision.state.phase === "paused" && existing.id !== id)) {
              throw new Error("A handoff is already in progress. Check its status before starting another.");
            }
          }
          if (!ctx.hasUI) throw new Error("Delegation requires the Pi Web or terminal approval dialog.");
          const cwd = await realpath(target);
          const source = await discoverRepo(cwd);
          const root = source?.root ?? cwd;
          const branch = source ? await currentBranch(root) : undefined;
          if (expectedBranch && expectedBranch !== branch) {
            throw new Error(`Open a working folder on ${expectedBranch} before delegating changes to that branch.`);
          }
          const settings = { settingsFile: selected ? repoSettings(source!.common) : project?.settingsFile ?? repoSettings(source?.common ?? root), scribeImage: project?.scribeImage };
          next = newHandoff(record, root, id, settings);
          if (source) next.checkout = { common: source.common, branch: branch ?? null };
          const implementation = await implementationSettings(ctx, { ...next.project, legacy: selected ? undefined : project?.legacy }, next.state, id, input.testSetup, root);
          const preview = `${root}${source ? "\nBranch " + (branch ?? "(detached HEAD)") : ""}\n\n${input.message}\n\n${input.artifacts["proposal.md"] ?? ""}\n\n${input.artifacts["tasks.md"] ?? ""}`;
          const approved = await ctx.ui.confirm("Hand off to Scribe",
            preview + (references.length ? "\nRead-only references at HEAD: " + references.map(root => basename(root)).join(", ") : "") + describeChecks(implementation) + "\n\nAfter the checks and review pass, the edits will be applied to this folder as unstaged changes.", { signal, ...dialog });
          if (!approved) return output({ approved: false });
          signal?.throwIfAborted();
          const controller = await getController(ctx, next.project, next.state, async () => { await snapshotHandoff(next, source); await snapshotReferences(next.state, references); });
          const { workflow, repo } = controller.api;
          controller.discussion.set(id, { message: input.message, artifacts: input.artifacts });
          await workflow.action(repo, { type: "create", id, message: input.message });
          saveSettings<Handoff>(join(parentDir(sessionRecord), "repo-" + basename(root) + ".json"), next);
          saveSettings<Handoff>(sessionRecord, next);
          void pruneClosedScribeSessions(record).catch(() => undefined);
          const draft = await waitForChange(controller, id, signal, revision => ["queued", "running"].includes(revision.state.phase), update);
          if (draft.state.phase !== "draft") return output(draft);
          signal?.throwIfAborted();
          saveSettings(runSettings(next.state, id), implementation);
          await workflow.action({ ...repo, checks: implementation.checks, testImage: implementation.testImage, setup: implementation.setup },
            { type: "approve", id, expected: draft.oid });
        } finally {
          handoffsStarting.delete(record);
        }
        return output(await handoffStatus(ctx, next, true, signal, update));
      }
      if (handoff && (!id || id === handoff.id)) {
        if (input.action === "status") return output(await handoffStatus(ctx, handoff, false, signal));
        if (["review", "resume", "cancel", "revise"].includes(input.action)) {
          const completed = handoffResult(handoff);
          if (completed) return output(completed);
          const controller = await getController(ctx, handoff.project, handoff.state);
          const { workflow, repo } = controller.api;
          if (input.action === "review" && (controller.review || input.verdict !== "changes")) {
            const review = controller.review;
            if (!review || review.id !== id || review.oid !== input.expected || !input.verdict || !input.findings) {
              throw new Error("Review must name the current candidate revision and include a verdict and findings.");
            }
            const currentRevision: Revision = await workflow.get(repo, id);
            if (currentRevision.oid !== input.expected) {
              throw new Error("The candidate revision changed. Read the current status before reviewing.");
            }
            review.reply({ verdict: input.verdict, findings: input.findings });
            return output(await handoffStatus(ctx, handoff, true, signal, update));
          }
          if (input.action === "cancel") return output(await workflow.action(repo, { type: "cancel", id, expected: input.expected }));
          const revision: Revision = await workflow.get(repo, id);
          if (revision.oid !== input.expected || revision.state.phase !== "paused") throw new Error("Read the current paused revision first.");
          if (revision.state.step === "discuss") throw new Error("Correct the OpenSpec artifacts and delegate the plan again.");
          const feedback = input.findings?.trim() || input.message?.trim();
          if (input.action !== "resume" && !feedback) throw new Error("Provide the corrections for Scribe.");
          if (input.action === "revise" && input.artifacts) throw new Error("Delegate the revised scope for approval.");
          const repair = input.action === "resume" && !feedback && revision.state.step === "test" && revision.state.infrastructureFailure === true;
          const implementation = await implementationSettings(ctx, handoff.project, handoff.state, id, input.testSetup, handoff.root, repair);
          saveSettings(runSettings(handoff.state, id), implementation);
          await workflow.action({ ...repo, checks: implementation.checks, testImage: implementation.testImage, setup: implementation.setup },
            { type: "resume", id, expected: input.expected, message: feedback });
          return output(await handoffStatus(ctx, handoff, true, signal, update));
        }
      }
      if (!selected && !project && active && selection && input.action === "status" && !id) {
        const source = await discoverRepo(ctx.cwd);
        return output({
          scribe: "idle", folder: source?.root ?? ctx.cwd,
          next: source
            ? "Agree on the plan in chat and hand it off to Scribe."
            : "Agree on the plan in this coding folder and hand it off to Scribe. Open the intended checkout if the project is in a subfolder.",
        });
      }
      if (!selected && !project && active && selection && input.action === "draft") {
        const source = await discoverRepo(ctx.cwd);
        if (!source) throw new Error("Nome needs a Git baseline to draft. Propose the files and message for an initial commit.");
        if (selection.common && selection.common !== source.common) throw new Error("The project Git checkout changed. Open a new Nome chat to use it.");
        let branch = selection.branch || await currentBranch(source.root);
        if (!branch) {
          const branches = await localBranches(source.root);
          if (branches.length) branch = await ctx.ui.select("Select a local branch for Nome", branches, dialog);
        }
        if (!branch) throw new Error("Select a committed local branch before drafting.");
        await branchRevision(source.root, branch);
        project = managedProject(source, branch);
        pi.appendEntry(sessionEntry, { common: source.common, branch });
        selection = undefined;
      }
      const sourceRepo = selected ? await discoverRepo(selected) : undefined;
      const targetBranch = sourceRepo && (input.branch ?? await currentBranch(sourceRepo.root));
      const current = sourceRepo && targetBranch ? managedProject(sourceRepo, targetBranch) : project;
      if (!current || (current.legacy && !ctx.isProjectTrusted())) {
        throw new Error(active && selection ? "Create a draft from a committed Git branch before using this action." : "Run /nome in this coding folder first.");
      }
      if (input.action === "status" && !existsSync(current.repository)) {
        return output({ scribe: "idle", branch: current.branch, next: "Agree on the plan in chat and hand it off to Scribe." });
      }
      const stateDir = workflowState(current.repository);
      const controller = await getController(ctx, current, stateDir, input.action === "draft" ? () => createTarget(current) : undefined);
      const { workflow, repo } = controller.api;
      if (input.action === "status") {
        if (!id) {
          const changes: Revision[] = await workflow.list(repo);
          const change = changes.find(item => !["integrated", "cancelled"].includes(item.state.phase));
          if (!change) return output({ scribe: "idle", branch: current.branch, next: "Draft the requested change, then ask for spec approval." });
          return output({ ...change, branch: current.branch, reviewRequested: controller.review?.id === change.state.id });
        }
        const detail = await workflow.detail(repo, id);
        return output({ ...detail, reviewRequested: controller.review?.id === id });
      }
      if (input.action === "review") {
        const review = controller.review;
        if (!review || review.id !== id || review.oid !== input.expected || !input.verdict || !input.findings) {
          throw new Error("Review must name the current candidate revision and include a verdict and findings.");
        }
        review.reply({ verdict: input.verdict, findings: input.findings });
        return output({ reviewed: review.oid });
      }
      let implementation: RunSettings | undefined;
      if (input.action === "approve" || input.action === "integrate") {
        const revision: Revision = await workflow.get(repo, id);
        if (revision.oid !== input.expected) throw new Error("The revision changed. Read the current status first.");
        if (revision.state.phase !== (input.action === "approve" ? "draft" : "approval")) {
          throw new Error("This revision is not ready for that approval.");
        }
        if (!ctx.hasUI) throw new Error("Approval requires the Pi Web or terminal dialog.");
        if (input.action === "approve") {
          implementation = await implementationSettings(ctx, current, stateDir, id, input.testSetup);
        }
        const action = input.action === "approve" ? "Approve spec" : "Integrate reviewed change";
        const detail = await workflow.detail(repo, id);
        if (detail.oid !== revision.oid) throw new Error("The revision changed. Read the current status first.");
        const preview = input.action === "approve" ? detail.artifacts["proposal.md"] : detail.artifacts["review.md"];
        const approved = await ctx.ui.confirm(action,
          `${current.source?.root ?? repo.path}\nBranch ${current.branch}\n${id}\nRevision ${revision.oid}\n\n${preview?.slice(-2500) ?? ""}${implementation ? describeChecks(implementation) : ""}`,
          { signal, ...dialog });
        if (!approved) return output({ approved: false });
      }
      if (input.action === "resume") {
        const revision: Revision = await workflow.get(repo, id);
        if (revision.oid !== input.expected || revision.state.phase !== "paused") throw new Error("Read the current paused revision first.");
        if (revision.state.step === "discuss") throw new Error("Submit the proposal and specs again using nome revise.");
        const feedback = input.findings?.trim() || input.message?.trim();
        const repair = !feedback && revision.state.step === "test" && revision.state.infrastructureFailure === true;
        implementation = await implementationSettings(ctx, current, stateDir, id, input.testSetup, undefined, repair);
      }
      const drafting = input.action === "draft" || input.action === "revise";
      if (drafting) {
        if (!input.message || !input.artifacts) throw new Error("Include the proposal, design, tasks and at least one spec delta after discussion.");
        if (controller.discussion.has(id)) throw new Error("The previous draft is still being recorded.");
        controller.discussion.set(id, { message: input.message, artifacts: input.artifacts });
      }
      try {
        if (input.action === "draft" && !(await workflow.list(repo)).some(change =>
          !["integrated", "cancelled"].includes(change.state.phase))) await refreshTarget(current);
        const runRepo = implementation ? { ...repo, checks: implementation.checks, testImage: implementation.testImage, setup: implementation.setup } : repo;
        const result = await workflow.action(runRepo, {
          type: input.action === "draft" ? "create" : input.action === "revise" ? "message" : input.action,
          id, expected: input.expected, message: input.message,
        });
        // The workflow schedules the worker on the next setImmediate, after this record has been written.
        if (implementation) saveSettings(runSettings(stateDir, id), implementation);
        if (input.action === "cancel") controller.discussion.delete(id);
        if (input.action === "integrate") return output({ ...result, repository: repo.path, branch: repo.target });
        return output(result);
      } catch (error) {
        if (drafting) controller.discussion.delete(id);
        throw error;
      }
    },
  });
}

function requirePodman() {
  try {
    const rootless = execFileSync("podman", ["info", "--format", "{{.Host.Security.Rootless}}"], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    });
    if (rootless.trim() === "true") return;
  } catch { /* Report the runtime dependency consistently. */ }
  throw new Error("Rootless Podman is unavailable. Install it to run Scribe and project checks.");
}
