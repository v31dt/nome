import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { npmInstall, podmanEnvironment, prepareDependencies } from './npm-setup.ts';
import { checked, run } from './process.ts';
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

export interface Runner {
  agent(request: AgentRequest, dir: string, signal: AbortSignal): Promise<unknown>;
  checks(repo: Repository, dir: string, signal: AbortSignal, progress?: (activity: string) => void): Promise<{ passed: boolean; report: string }>;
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
  constructor() { super('Model token, rate, or quota limit reached.'); }
}

// The isolated worker uses this exit status to send a typed failure to the extension.
export const modelLimitExitCode = 75;

const providerLimit = /\b(?:429|insufficient[_ ](?:quota|credits)|quota(?:[_ ]exceeded| (?:has been )?exceeded)|(?:rate|usage|token)[_ ]limit(?:ed|[_ ](?:exceeded|reached))?|credit balance|context[_ ]length[_ ]exceeded|context window)\b/i;

export function parsePi(stdout: string, exitCode = 0) {
  let final: string | undefined;
  let limited = false;
  let settled = false;
  for (const line of stdout.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch (error) {
      if (!exitCode) throw error;
      continue;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const { stopReason, errorMessage } = event.message;
      limited = stopReason === 'length' || (stopReason === 'error' && providerLimit.test(errorMessage ?? ''));
      final = undefined;
      if (event.message.stopReason === 'stop') {
        final = event.message.content.filter((block: { type: string }) => block.type === 'text')
          .map((block: { text: string }) => block.text).join('');
      }
    }
    if (event.type === 'agent_settled') settled = event.aborted === false;
  }
  if (limited) throw new ModelLimitError();
  if (exitCode) throw new Error(`Agent process exited with status ${exitCode}`);
  if (!settled || !final) throw new Error('Pi did not complete with a final text response');
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(final);
  return JSON.parse(fenced?.[1] ?? final);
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

  async execute(name: string, argv: string[], signal: AbortSignal, input?: string, env?: NodeJS.ProcessEnv, onRemoved?: () => Promise<void>) {
    try {
      return await run(argv, { signal, input, env, timeout: this.config.timeoutMs });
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
      let workspaceReady = false;
      const result = await this.execute(name, [
        ...container(name, this.label, dir, config.image, request.role === 'nomarch', true, flags), ...argv,
      ], signal, config.adapter === 'pi' ? prompt : JSON.stringify({
        ...request, prompt, provider: config.provider, model: config.model, thinking: config.thinking,
        workspace: '/workspace',
      }), env, async () => { workspaceReady = true; });
      if (config.adapter === 'pi') {
        try {
          return parsePi(result.stdout, result.code);
        } catch (error) {
          if (session && workspaceReady && error instanceof ModelLimitError) {
            await markScribeWorkspaceReady(this.config.stateDir, session);
          }
          throw error;
        }
      }
      if (result.code !== 0) throw new Error(`Agent process exited with status ${result.code}`);
      return JSON.parse(result.stdout);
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

  async checks(repo: Repository, dir: string, signal: AbortSignal, progress?: (activity: string) => void) {
    let passed = true;
    const reports: string[] = [];
    const prepared = repo.setup === 'npm-ci' ? await this.prepareNpm(dir, repo.testImage, signal, progress) : undefined;
    try {
      for (const [index, command] of repo.checks.entries()) {
        progress?.(`Verifying candidate · ${index + 1} of ${repo.checks.length} · ${command[0]}`);
        const name = `nome-check-${randomUUID()}`;
        const result = await this.execute(name, [
          ...container(name, this.label, dir, prepared?.imageId ?? repo.testImage, false, false, prepared?.flags ?? []), ...command,
        ], signal, undefined, podmanEnvironment());
        if (result.code === 125) throw new Error('Could not start independent check: ' + excerpt(result.stderr, 1200));
        passed &&= result.code === 0;
        reports.push(`${JSON.stringify(command)} → exit ${result.code}\n${excerpt(result.stdout + '\n' + result.stderr, 8000)}`);
      }
      return { passed, report: reports.join('\n\n') };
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
