import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export type Role = 'nomarch' | 'scribe';
export type CompatibleEndpoint = {
  baseUrl: string;
  apiKeyEnv: string;
  contextWindow?: number;
  maxTokens?: number;
};
export type AgentConfig = {
  adapter: 'pi' | 'command';
  provider: string;
  model: string;
  thinking?: string;
  image: string;
  authDir?: string;
  endpoint?: CompatibleEndpoint;
  env?: string[];
  command?: string[];
};
export type Repository = { id: string; path: string; target: string; testImage: string; checks: string[][]; setup?: "npm-ci" };
export type Config = {
  port: number;
  stateDir: string;
  openspec: string;
  timeoutMs: number;
  repositories: Repository[];
  agents: Record<Role, AgentConfig>;
};

export const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const argv = (value: unknown) => Array.isArray(value) && value.length > 0 &&
  value.every(part => typeof part === 'string' && part.length > 0 && !part.includes('\0'));
const envName = /^[A-Z_][A-Z_0-9]*$/;
const positiveInt = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value > 0);

function validEndpoint(endpoint: CompatibleEndpoint) {
  if (!endpoint || typeof endpoint.baseUrl !== 'string' || typeof endpoint.apiKeyEnv !== 'string' ||
      !envName.test(endpoint.apiKeyEnv) || !positiveInt(endpoint.contextWindow) || !positiveInt(endpoint.maxTokens) ||
      (endpoint.maxTokens !== undefined && endpoint.maxTokens > (endpoint.contextWindow ?? 128_000))) return false;
  try {
    const url = new URL(endpoint.baseUrl);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export async function loadConfig(path: string): Promise<Config> {
  const raw = JSON.parse(await readFile(path, 'utf8'));
  const config: Config = {
    ...raw,
    port: raw.port ?? 8765,
    timeoutMs: raw.timeoutMs ?? 900_000,
    openspec: raw.openspec ?? resolve('node_modules/.bin/openspec'),
  };
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1000 ||
      typeof config.stateDir !== 'string' || !isAbsolute(config.stateDir) ||
      typeof config.openspec !== 'string' || !isAbsolute(config.openspec) ||
      !Array.isArray(config.repositories) || config.repositories.length === 0) {
    throw new Error('Invalid port, timeoutMs, stateDir, openspec, or repositories configuration');
  }
  const paths = new Set<string>();
  const ids = new Set<string>();
  for (const repo of config.repositories) {
    if (typeof repo.id !== 'string' || !slug.test(repo.id) || ids.has(repo.id) ||
        typeof repo.path !== 'string' || !isAbsolute(repo.path) ||
        typeof repo.target !== 'string' || !repo.target || repo.target.startsWith('nome/') ||
        typeof repo.testImage !== 'string' || !repo.testImage || repo.testImage.startsWith('-') ||
        !Array.isArray(repo.checks) || !repo.checks.length || !repo.checks.every(argv)) {
      throw new Error('Invalid repository configuration');
    }
    repo.path = await realpath(repo.path);
    if (paths.has(repo.path)) throw new Error('Each repository requires a distinct bare Git directory');
    ids.add(repo.id);
    paths.add(repo.path);
  }
  for (const role of ['nomarch', 'scribe'] as const) {
    const agent = config.agents?.[role];
    if (!agent || !['pi', 'command'].includes(agent.adapter) ||
        typeof agent.provider !== 'string' || !agent.provider ||
        typeof agent.model !== 'string' || !agent.model ||
        typeof agent.image !== 'string' || !agent.image || agent.image.startsWith('-') ||
        (agent.authDir !== undefined && (typeof agent.authDir !== 'string' || !isAbsolute(agent.authDir))) ||
        (agent.endpoint !== undefined && (agent.adapter !== 'pi' || agent.authDir !== undefined ||
          !slug.test(agent.provider) || !validEndpoint(agent.endpoint))) ||
        (agent.adapter === 'command' && !argv(agent.command)) ||
        (agent.env !== undefined && (!Array.isArray(agent.env) ||
          !agent.env.every(name => typeof name === 'string' && envName.test(name))))) {
      throw new Error(`Invalid agent configuration for ${role}`);
    }
  }
  if (config.agents.nomarch.authDir && config.agents.scribe.authDir &&
      await realpath(config.agents.nomarch.authDir) === await realpath(config.agents.scribe.authDir)) {
    throw new Error('Each agent requires a separate credential directory');
  }
  return config;
}
