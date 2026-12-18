import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checked, run } from './process.ts';
import type { Config, Repository, Role } from './config.ts';

export type AgentRequest = {
  role: Role;
  phase: 'discuss' | 'implement' | 'review';
  prompt: string;
  change: string;
};

export interface Runner {
  agent(request: AgentRequest, dir: string, signal: AbortSignal): Promise<unknown>;
  checks(repo: Repository, dir: string, signal: AbortSignal): Promise<{ passed: boolean; report: string }>;
}

const instructions = {
  discuss: 'Return one JSON object with message (string), and optionally artifacts (object mapping relative filename to complete Markdown). Only proposal.md, design.md, tasks.md and specs/<capability>/spec.md are accepted. Use standard OpenSpec spec-driven formatting with numbered Markdown task checkboxes, ADDED/MODIFIED/REMOVED Requirements headings and #### Scenario headings. Include at least one spec delta. Always return the complete set of artifacts when proposing a plan. Ask questions when needed.',
  implement: 'Make the requested code and test edits. Return one JSON object with summary (string) and completed (array of one-based checkbox positions in tasks.md). Read the current spec and latest review/test feedback. Leave OpenSpec files untouched. nome runs the configured project checks after this attempt.',
  review: 'Review the provided diff and candidate files against the approved OpenSpec artifacts and check evidence. Return one JSON object with verdict ("pass" or "changes"), and findings (string with actionable file and line references when appropriate).',
};

const container = (name: string, label: string, dir: string, image: string, readOnly: boolean, network: boolean, extra: string[]) => [
  'podman', 'run', '--rm', '--name', name, '--label', label, '--pull=never', '-i', '--userns=keep-id',
  '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256',
  '--memory=2g', '--cpus=2', '--http-proxy=false', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev',
  '--workdir', '/workspace', '--env', 'HOME=/tmp',
  '--volume', `${dir}:/workspace:${readOnly ? 'ro' : 'rw'},Z`,
  '--network', network ? 'slirp4netns:allow_host_loopback=false' : 'none',
  ...extra, '--', image,
];

export function parsePi(stdout: string) {
  let final: string | undefined;
  let settled = false;
  for (const line of stdout.split('\n').filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      final = undefined;
      if (event.message.stopReason === 'stop') {
        final = event.message.content.filter((block: { type: string }) => block.type === 'text')
          .map((block: { text: string }) => block.text).join('');
      }
    }
    if (event.type === 'agent_settled') settled = event.aborted === false;
  }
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

  async execute(name: string, argv: string[], signal: AbortSignal, input?: string, env?: NodeJS.ProcessEnv) {
    try {
      return await run(argv, { signal, input, env, timeout: this.config.timeoutMs });
    } finally {
      await run(['podman', 'rm', '--ignore', '--force', name], { timeout: 15_000 }).catch(() => undefined);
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
      const result = await this.execute(name, [
        ...container(name, this.label, dir, config.image, request.role === 'nomarch', true, flags), ...argv,
      ], signal, config.adapter === 'pi' ? prompt : JSON.stringify({
        ...request, prompt, provider: config.provider, model: config.model, thinking: config.thinking,
        workspace: '/workspace',
      }), env);
      if (result.code !== 0) throw new Error(`Agent process exited with status ${result.code}`);
      return config.adapter === 'pi' ? parsePi(result.stdout) : JSON.parse(result.stdout);
    } finally {
      if (temporaryProfile) await rm(temporaryProfile, { recursive: true, force: true });
    }
  }

  async checks(repo: Repository, dir: string, signal: AbortSignal) {
    let passed = true;
    const reports: string[] = [];
    for (const command of repo.checks) {
      const name = `nome-check-${randomUUID()}`;
      const result = await this.execute(name, [
        ...container(name, this.label, dir, repo.testImage, false, false, []), ...command,
      ], signal);
      passed &&= result.code === 0;
      reports.push(`${JSON.stringify(command)} → exit ${result.code}\n${(result.stdout + result.stderr).slice(-8000)}`);
    }
    return { passed, report: reports.join('\n\n') };
  }
}
