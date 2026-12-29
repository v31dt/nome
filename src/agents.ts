import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { npmInstall, podmanEnvironment, prepareDependencies } from './npm-setup.ts';
import { checked, ProcessRecordLimitError, run } from './process.ts';
export { ProcessRecordLimitError } from './process.ts';
import { markScribeWorkspaceReady, type ScribeSession } from './scribe-session.ts';
import type { Config, Repository, Role } from './config.ts';

export type AgentRequest = {
  role: Role;
  phase: 'discuss' | 'implement' | 'review';
  prompt: string;
  change: string;
  cacheScope?: string;
  session?: ScribeSession;
};

export type CheckResult = { passed: boolean; report: string; setupFailure?: string };

export interface Runner {
  agent(request: AgentRequest, dir: string, signal: AbortSignal): Promise<unknown>;
  checks(repo: Repository, dir: string, signal: AbortSignal, progress?: (activity: string) => void): Promise<CheckResult>;
}

export const instructions = {
  discuss: 'Return one JSON object with message (string), and optionally artifacts (object mapping relative filename to complete Markdown). Only proposal.md, design.md, tasks.md and specs/<capability>/spec.md are accepted. Use standard OpenSpec spec-driven formatting with numbered Markdown task checkboxes, ADDED/MODIFIED/REMOVED Requirements headings and #### Scenario headings. Include at least one spec delta. Always return the complete set of artifacts when proposing a plan. Ask questions when needed.',
  implement: 'Make the requested code and test edits. Return one JSON object with summary (string) and completed (array of one-based checkbox positions in tasks.md). Read the current spec and latest review/test feedback. Leave OpenSpec files untouched. nome runs the configured project checks after this attempt.',
  review: 'Review the provided diff and candidate files against the approved OpenSpec artifacts and check evidence. Return one JSON object with verdict ("pass" or "changes"), and findings (string with actionable file and line references when appropriate).',
};

export const container = (name: string, label: string, dir: string, image: string, readOnly: boolean, network: boolean, extra: string[]) => [
  'podman', 'run', '--rm', '--name', name, '--label', label, '--pull=never', '-i', '--userns=keep-id',
  '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256',
  '--memory=2g', '--cpus=2', '--http-proxy=false', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev',
  '--workdir', '/workspace', '--env', 'HOME=/tmp',
  '--volume', `${dir}:/workspace:${readOnly ? 'ro' : 'rw'},Z`,
  '--network', network ? 'slirp4netns:allow_host_loopback=false' : 'none',
  ...extra, '--', image,
];

export class ModelLimitError extends Error {
  constructor(detail?: string) {
    super('Model token, rate, or quota limit reached.' + (detail ? ' ' + detail : ''));
  }
}

// The isolated worker uses this exit status to send a typed failure to the extension.
export const modelLimitExitCode = 75;
export const outputLimitExitCode = 76;

const providerLimit = /\b(?:429|insufficient[_ ](?:quota|credits)|quota(?:[_ ]exceeded| (?:has been )?exceeded)|(?:rate|usage|token)[_ ]limit(?:ed|[_ ](?:exceeded|reached))?|credit balance|context[_ ]length[_ ]exceeded|context window)\b/i;

export function redactDiagnostic(text: string, secrets: string[] = []) {
  for (const secret of secrets.filter(Boolean)) text = text.split(secret).join('[redacted]');
  return excerpt(text, 6000);
}

export function createPiParser(secrets: string[] = [], onEvent?: (event: any) => void) {
  let final: string | undefined;
  let failure: string | undefined;
  let limited = false;
  let settled = false;
  let malformed = false;
  const line = (record: string) => {
    let event;
    try { event = JSON.parse(record); } catch {
      malformed = true;
      return;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const { stopReason, errorMessage } = event.message;
      failure = typeof errorMessage === 'string' && errorMessage.trim()
        ? redactDiagnostic(errorMessage, secrets) : undefined;
      limited = stopReason === 'length' || (stopReason === 'error' && providerLimit.test(errorMessage ?? ''));
      final = undefined;
      if (event.message.stopReason === 'stop') {
        final = event.message.content.filter((block: { type: string }) => block.type === 'text')
          .map((block: { text: string }) => block.text).join('');
      }
    }
    if (event.type === 'agent_settled') settled = event.aborted === false;
    onEvent?.(event);
  };
  return {
    streamStdout: {
      line,
      // Pi serializes these events with the type first. agent_end contains all new
      // messages; turn_end repeats the turn's messages. Neither signals settlement.
      skip: (prefix: string) => /^\{"type":"(?:agent_end|turn_end|message_update)",/.test(prefix),
    },
    finish(exitCode = 0, stderr = '') {
      if (!exitCode && malformed) throw new SyntaxError('Malformed Pi JSON event');
      const diagnostic = failure ?? (stderr.trim() ? redactDiagnostic(stderr, secrets) : undefined);
      const detail = diagnostic ? ': ' + diagnostic : '';
      if (limited) throw new ModelLimitError(diagnostic);
      if (exitCode) throw new Error(`Agent process exited with status ${exitCode}${detail}`);
      if (!settled || !final) throw new Error('Pi did not complete with a final text response' + detail);
      const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(final);
      try { return JSON.parse(fenced?.[1] ?? final); }
      catch { throw new SyntaxError('Malformed Pi final JSON response'); }
    },
  };
}

export function parsePi(stdout: string, exitCode = 0, stderr = '', secrets: string[] = []) {
  const parser = createPiParser(secrets);
  for (const line of stdout.split('\n').filter(Boolean)) parser.streamStdout.line(line);
  return parser.finish(exitCode, stderr);
}


const toolAliases: Record<string, string[]> = {
  typescript: ['tsc', 'tsserver'],
  'ts-node': ['ts-node', 'ts-script'],
  'ts-node-dev': ['ts-node-dev'],
  eslint: ['eslint'],
  vitest: ['vitest'],
  jest: ['jest'],
  mocha: ['mocha'],
  tsx: ['tsx'],
  webpack: ['webpack'],
  'webpack-cli': ['webpack'],
  vite: ['vite'],
  next: ['next'],
  nodemon: ['nodemon'],
  prettier: ['prettier'],
  '@playwright/test': ['playwright'],
  '@angular/cli': ['ng'],
  '@vue/cli-service': ['vue-cli-service'],
  '@vue/cli': ['vue'],
  '@nestjs/cli': ['nest'],
  esbuild: ['esbuild'],
  rollup: ['rollup'],
  tsup: ['tsup'],
  'create-react-app': ['cra'],
};

async function regularJson(dir: string, name: string) {
  const path = join(dir, name);
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  });
  if (!info?.isFile()) return;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return;
  }
}

function npmScriptName(command: string[]) {
  if (!command.length) return;
  const executable = basename(command[0]);
  if (executable !== 'npm' && executable !== 'npm.cmd') return;
  const args = command.slice(1);
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) {
    const option = args[index];
    index += ['--prefix', '-C', '--workspace', '-w'].includes(option) ? 2 : 1;
  }
  const first = args[index];
  if (!first) return;
  if (first === 'run' || first === 'run-script') {
    let next = index + 1;
    while (next < args.length && args[next].startsWith('-')) next++;
    return args[next];
  }
  if (first === 't') return 'test';
  if (['test', 'start', 'stop', 'restart'].includes(first)) return first;
}

function missingExecutables(stderr: string) {
  const names = new Set<string>();
  const add = (value: string) => {
    const name = value.trim().replace(/^["']|["']$/g, '');
    if (name) names.add(name);
  };
  const shell = /^[ \t]*(?:npm (?:error|ERR!)[ \t]+)?(?:\/bin\/)?(?:sh|bash|dash|zsh):[ \t]*(?:(?:line[ \t]+)?\d+:[ \t]*)?([^\s:]+):[ \t]*(?:command[ \t]+)?not found[ \t\r]*$/gim;
  const runtimeExec = /^[ \t]*(?:Error:[ \t]*)?(?:.*?[:\s])?exec:[ \t]*["']?([^"':\s]+)["']?:[ \t]*executable file not found\b/gim;
  const runtimePath = /^[ \t]*(?:Error:[ \t]*)?(?:.*?[:\s])?["']?([^"':\s]+)["']?:[ \t]*executable file not found in \$PATH\b/gim;
  for (const pattern of [shell, runtimeExec, runtimePath]) {
    for (const match of stderr.matchAll(pattern)) add(match[1] ?? '');
  }
  return [...names];
}

function scriptCommands(script: string) {
  const commands = new Set<string>();
  let tokens: string[] = [];
  let current = '';
  let quote: string | undefined;
  let escaped = false;
  const pushToken = () => {
    if (current) {
      tokens.push(current);
      current = '';
    }
  };
  const finishCommand = () => {
    pushToken();
    let index = 0;
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index++;
    while (index < tokens.length) {
      const command = basename(tokens[index]);
      if (['cross-env', 'cross-env-shell', 'env-cmd'].includes(command)) {
        index++;
        while (index < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]) || tokens[index].startsWith('-'))) index++;
        continue;
      }
      if (command === 'npx') {
        index++;
        while (index < tokens.length && tokens[index].startsWith('-')) {
          if (tokens[index++] === '--') break;
        }
        continue;
      }
      if (command === 'npm' && ['exec', 'x'].includes(tokens[index + 1] ?? '')) {
        index += 2;
        while (index < tokens.length && tokens[index].startsWith('-')) {
          if (tokens[index++] === '--') break;
        }
        continue;
      }
      break;
    }
    if (index < tokens.length) commands.add(basename(tokens[index]));
    tokens = [];
  };
  for (let index = 0; index < script.length; index++) {
    const character = script[index];
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === ';' || character === '\n' || character === '\r') {
      finishCommand();
      continue;
    }
    if (character === '&' || character === '|') {
      finishCommand();
      if (script[index + 1] === character) index++;
      continue;
    }
    if (character === '(' || character === ')') {
      finishCommand();
      continue;
    }
    if (/\s/.test(character)) {
      pushToken();
      continue;
    }
    current += character;
  }
  finishCommand();
  return commands;
}

function scriptInvokes(script: string, executable: string) {
  return scriptCommands(script).has(basename(executable));
}

async function declaredBins(dir: string, pkg: Record<string, unknown>) {
  const bins = new Set<string>();
  const deps = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const section = pkg[field];
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      for (const name of Object.keys(section)) deps.add(name);
    }
  }
  const rootBins = pkg.bin;
  if (typeof rootBins === 'string') bins.add(basename(rootBins));
  else if (rootBins && typeof rootBins === 'object' && !Array.isArray(rootBins)) {
    for (const name of Object.keys(rootBins)) bins.add(name);
  }
  const lock = await regularJson(dir, 'package-lock.json') as { packages?: Record<string, { bin?: string | Record<string, string> }> } | undefined;
  for (const name of deps) {
    if (!name.startsWith('@')) bins.add(name);
    for (const alias of toolAliases[name] ?? []) bins.add(alias);
    const entry = lock?.packages?.['node_modules/' + name];
    if (typeof entry?.bin === 'string') bins.add(basename(entry.bin));
    else if (entry?.bin && typeof entry.bin === 'object') {
      for (const key of Object.keys(entry.bin)) bins.add(key);
    }
  }
  return bins;
}

export async function checkSetupFailure(command: string[], code: number, stderr: string, dir: string, setup?: 'npm-ci') {
  if (code !== 127) return;
  const missing = missingExecutables(stderr);
  if (!missing.length) return;
  const commandBase = command[0] ? basename(command[0]) : '';
  if (missing.some(name => name === command[0] || name === commandBase)) {
    return `Check setup failed: the configured check runner ${JSON.stringify(command[0])} is unavailable in the check image. ` +
      `Install it or choose an image with the runner. Diagnostics: ${excerpt(stderr, 1200)}`;
  }
  if (setup === 'npm-ci') return;
  const scriptName = npmScriptName(command);
  if (!scriptName) return;
  const pkg = await regularJson(dir, 'package.json');
  if (!pkg) return;
  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return;
  const script = (scripts as Record<string, unknown>)[scriptName];
  if (typeof script !== 'string') return;
  const bins = await declaredBins(dir, pkg);
  const missingTool = missing.find(name => {
    const base = basename(name);
    if (!bins.has(name) && !bins.has(base)) return false;
    return scriptInvokes(script, name) || scriptInvokes(script, base);
  });
  if (!missingTool) return;
  return `Check setup failed: ${JSON.stringify(command)} could not run because local npm script executable ` +
    `"${missingTool}" (declared in package.json for script "${scriptName}") is absent and no dependency setup was selected. ` +
    `Choose npm-ci or a prepared image with dependencies installed. Diagnostics: ${excerpt(stderr, 1200)}`;
}

export class PodmanRunner implements Runner {
  config: Config;
  readonly label: string;

  constructor(config: Config) {
    this.config = config;
    this.label = 'io.nome.instance=' + createHash('sha256').update(config.stateDir).digest('hex');
  }

  async recover() {
    const ids = (await checked(['podman', 'ps', '-aq', '--filter', 'label=' + this.label])).trim();
    if (ids) await checked(['podman', 'rm', '--ignore', '--force', ...ids.split('\n')]);
  }

  async execute(name: string, argv: string[], signal: AbortSignal, input?: string, env?: NodeJS.ProcessEnv, onRemoved?: () => Promise<void>,
    streamStdout?: ReturnType<typeof createPiParser>['streamStdout']) {
    try {
      return await run(argv, { signal, input, env, timeout: this.config.timeoutMs, streamStdout });
    } finally {
      const cleanup = await run(['podman', 'rm', '--ignore', '--force', name], { timeout: 15_000 }).catch(() => undefined);
      if (cleanup?.code === 0) await onRemoved?.();
    }
  }

  async agent(request: AgentRequest, dir: string, signal: AbortSignal) {
    const config = this.config.agents[request.role];
    const endpoint = config.endpoint;
    const env: NodeJS.ProcessEnv = { ...process.env };
    const flags: string[] = [];
    const credentials = new Set(config.env);
    if (endpoint) credentials.add(endpoint.apiKeyEnv);
    for (const name of credentials) {
      if (!process.env[name]) throw new Error(`Missing credential environment variable ${name}`);
      flags.push('--env', name);
    }
    const temporaryProfile = endpoint ? await mkdtemp(join(dirname(dir), 'pi-profile-')) : undefined;
    try {
      if (endpoint && temporaryProfile) {
        const contextWindow = endpoint.contextWindow ?? 128_000;
        await writeFile(join(temporaryProfile, 'models.json'), JSON.stringify({ providers: {
          [config.provider]: {
            baseUrl: endpoint.baseUrl,
            api: 'openai-completions',
            apiKey: '$' + endpoint.apiKeyEnv,
            models: [{
              id: config.model,
              name: config.model,
              contextWindow,
              maxTokens: endpoint.maxTokens ?? Math.min(8192, contextWindow),
              reasoning: Boolean(config.thinking && config.thinking !== 'off'),
            }],
          },
        } }), { mode: 0o600 });
      }
      const profile = temporaryProfile ?? config.authDir;
      if (profile) {
        await mkdir(profile, { recursive: true, mode: 0o700 });
        const stat = await lstat(profile);
        if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error('Agent profile must be a private directory');
        flags.push('--volume', `${profile}:/pi-auth:rw,Z`, '--env', 'PI_CODING_AGENT_DIR=/pi-auth');
      }
      const name = `nome-agent-${randomUUID()}`;
      const tools = request.role === 'nomarch' ? 'read,grep,find,ls' : 'read,grep,find,ls,edit,write';
      const prompt = `${instructions[request.phase]}\n\n${request.prompt}`;
      const argv = config.adapter === 'pi'
        ? ['pi', '--mode', 'json', '--no-session', '--no-extensions', '--no-mcp', '--no-skills',
          '--no-context-files', '--no-prompt-templates', '--no-approve', '--tools', tools,
          '--provider', config.provider, '--model', config.model,
          ...(config.thinking ? ['--thinking', config.thinking] : [])]
        : config.command!;
      const session = request.role === 'scribe' && config.adapter === 'pi' ? request.session : undefined;
      const pi = config.adapter === 'pi' ? createPiParser([...credentials].map(name => env[name] ?? '')) : undefined;
      let workspaceReady = false;
      try {
        const result = await this.execute(name, [
          ...container(name, this.label, dir, config.image, request.role === 'nomarch', true, flags), ...argv,
        ], signal, pi ? prompt : JSON.stringify({
          ...request, prompt, provider: config.provider, model: config.model, thinking: config.thinking,
          workspace: '/workspace',
        }), env, async () => { workspaceReady = true; }, pi?.streamStdout);
        if (pi) return pi.finish(result.code, result.stderr);
        if (result.code !== 0) throw new Error(`Agent process exited with status ${result.code}`);
        return JSON.parse(result.stdout);
      } catch (error) {
        if (session && workspaceReady && (error instanceof ModelLimitError || error instanceof ProcessRecordLimitError)) {
          await markScribeWorkspaceReady(this.config.stateDir, session);
        }
        throw error;
      }
    } finally {
      if (temporaryProfile) await rm(temporaryProfile, { recursive: true, force: true });
    }
  }

  prepareNpm(dir: string, image: string, signal: AbortSignal, progress?: (activity: string) => void, cacheScope?: string) {
    return prepareDependencies({
      dir, image, stateDir: this.config.stateDir, signal, progress, cacheScope,
      install: async (root, imageId) => {
        const name = 'nome-setup-' + randomUUID();
        const result = await this.execute(name, [
          ...container(name, this.label, root, imageId, false, true, []), ...npmInstall,
        ], signal, undefined, podmanEnvironment());
        if (result.code !== 0) throw new Error('npm ci exited ' + result.code + ': ' + excerpt(result.stderr || result.stdout, 1500));
      },
    }).catch(error => {
      throw new Error('Dependency setup failed: ' + excerpt((error as Error).message, 1800));
    });
  }

  async checks(repo: Repository, dir: string, signal: AbortSignal, progress?: (activity: string) => void): Promise<CheckResult> {
    let passed = true;
    let setupFailure: string | undefined;
    const reports: string[] = [];
    const prepared = repo.setup === 'npm-ci' ? await this.prepareNpm(dir, repo.testImage, signal, progress) : undefined;
    try {
      for (const [index, command] of repo.checks.entries()) {
        progress?.(`Verifying candidate · ${index + 1} of ${repo.checks.length} · ${command[0]}`);
        const name = `nome-check-${randomUUID()}`;
        const result = await this.execute(name, [
          ...container(name, this.label, dir, prepared?.imageId ?? repo.testImage, false, false, prepared?.flags ?? []), ...command,
        ], signal, undefined, podmanEnvironment());
        const output = result.stdout + '\n' + result.stderr;
        reports.push(`${JSON.stringify(command)} → exit ${result.code}\n${excerpt(output, 8000)}`);
        if (result.code === 125) {
          setupFailure = 'Check setup failed: the check container could not start. Diagnostics: ' + excerpt(result.stderr || result.stdout, 1200);
          passed = false;
          break;
        }
        if (result.code !== 0) {
          passed = false;
          const failure = await checkSetupFailure(command, result.code, result.stderr, dir, repo.setup);
          if (failure) {
            setupFailure = failure;
            break;
          }
        }
      }
      return { passed: passed && !setupFailure, report: reports.join('\n\n'), ...(setupFailure ? { setupFailure } : {}) };
    } finally {
      await prepared?.close();
    }
  }
}

export function excerpt(output: string, limit: number) {
  const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/Bearer\s+\S+|https?:\/\/[^/\s@]+@|(?:api[_-]?key|token|password)\s*[:=]\s*[^\s]+/gi, '[redacted]');
  if (clean.length <= limit) return clean;
  const errors = clean.split('\n').filter(line => /\berror\b|\bFAIL\b|\bTS\d+\b/i.test(line))
    .slice(0, 30).map(line => line.slice(0, 500)).join('\n');
  const head = errors || clean.slice(0, Math.floor(limit / 2));
  return head.slice(0, Math.floor(limit / 2)) + '\n…\n' + clean.slice(-Math.floor(limit / 2) + 3);
}
