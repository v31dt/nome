import { appendFileSync, createReadStream, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { markScribeWorkspaceReady, openScribeSession } from '../../src/scribe-session.ts';
import { checked, run } from '../../src/process.ts';
import { container, instructions, createPiParser, ModelLimitError, ProcessRecordLimitError, PodmanRunner, redactDiagnostic } from '../../src/agents.ts';

import { commandActivity } from './activity.mjs';

export async function runScribe({ config, request, directory, api, compat, setup, scribeTimeoutMs = config.timeoutMs }, signal) {
  const agent = config.agents.scribe;
  const { endpoint } = agent;
  const thinking = agent.thinking ?? 'high';
  const key = process.env[endpoint.apiKeyEnv];
  if (!key) throw new Error('Missing selected provider credential');
  const { PATH, HOME, XDG_RUNTIME_DIR } = process.env;
  const runtime = { PATH, HOME, XDG_RUNTIME_DIR };
  const id = randomUUID();
  const name = 'nome-scribe-' + id;
  const client = await mkdtemp(join(config.stateDir, 'scribe-client-'));
  const logs = join(config.stateDir, 'scribe-logs');
  const trace = join(logs, id + '.jsonl');
  const events = join(logs, id + '.events.jsonl');
  const progress = join(config.stateDir, 'scribe-progress.json');
  const startedAt = Date.now();
  let completed = 0;
  let failed = 0;
  let records = 0;
  let stage = 'Starting Scribe container';
  let outcome = 'failed';
  let prepared;
  let conversation;

  function report(activity, detail = {}) {
    const event = { change: request.change, thinking, attempt: id, startedAt, time: Date.now(), activity, completed, failed, ...detail };
    try {
      // Progress is best effort. A dashboard or diagnostics failure must not stop implementation.
      writeFileSync(progress + '.' + id, JSON.stringify(event), { mode: 0o600 });
      renameSync(progress + '.' + id, progress);
      if (records++ < 2000 || detail.outcome) {
        appendFileSync(events, JSON.stringify(event) + '\n', { mode: 0o600 });
      }
    } catch { /* The worker can run without progress reporting. */ }
  }

  try {
    await mkdir(logs, { recursive: true, mode: 0o700 });
    await writeFile(trace, '', { flag: 'wx', mode: 0o600 });
    report(stage, { model: agent.model, timeoutMs: scribeTimeoutMs });
    const model = {
      id: agent.model, name: agent.model, reasoning: thinking !== 'off',
      contextWindow: endpoint.contextWindow, maxTokens: endpoint.maxTokens, compat,
    };
    if (agent.provider === 'deepinfra' && agent.model === 'deepseek-ai/DeepSeek-V4.1-Flash-1214') {
      // Pi clamps extended levels to high unless the profile declares them.
      model.reasoning = true;
      model.thinkingLevelMap = { off: 'none', minimal: 'low', xhigh: 'max' };
    }
    await writeFile(join(client, 'models.json'), JSON.stringify({ providers: { [agent.provider]: {
      baseUrl: endpoint.baseUrl, api: api || 'openai-completions', apiKey: '$NOME_SCRIBE_API_KEY', models: [model],
    } } }), { mode: 0o600 });
    const podman = new PodmanRunner(config);
    if (setup?.setup === 'npm-ci') {
      stage = 'Preparing Scribe dependencies';
      prepared = await podman.prepareNpm(directory, setup.testImage, signal, report, request.cacheScope);
    }
    stage = 'Starting Scribe container';
    const flags = ['--detach', ...(prepared?.flags ?? [])];
    const references = join(config.stateDir, 'references');
    const names = await readdir(references).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (names.length) {
      flags.push('--volume', references + ':/references:ro,Z');
      request = { ...request, prompt: request.prompt + '\nRead-only source snapshots: ' + names.map(name => '/references/' + name).join(', ') };
    }
    if (scribeTimeoutMs > 0) flags.push('--timeout', String(Math.ceil(scribeTimeoutMs / 1000) + 30));
    await checked([...container(name, podman.label, directory, prepared?.imageId ?? agent.image, false, false, flags),
      'sleep', 'infinity'], { env: runtime, signal });
    stage = 'Running Scribe model';
    if (request.session) {
      conversation = await openScribeSession(config.stateDir, request.session,
        JSON.stringify([agent.provider, agent.model, endpoint.baseUrl, api, compat]));
    }
    report(conversation?.resumed ? 'Continuing Scribe session'
      : request.session?.previous ? 'Starting fresh context from saved work' : 'Preparing first action');
    const activeCommands = new Map();
    let firstCheck = true;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const pi = createPiParser([key], event => {
      if (event.type === 'message_end' && event.message?.role === 'assistant' &&
          typeof event.message.errorMessage === 'string' && event.message.errorMessage.trim()) {
        report('Scribe model reported an error', {
          stopReason: event.message.stopReason,
          reason: redactDiagnostic(event.message.errorMessage, [key]),
        });
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message.usage) {
        const reported = event.message.usage;
        for (const field of ['input', 'output', 'cacheRead', 'cacheWrite']) {
          if (Number.isFinite(reported[field])) usage[field] += reported[field];
        }
        if (Number.isFinite(reported.cost?.total)) usage.cost += reported.cost.total;
      }
      if (event.type === 'auto_compaction_end' || event.type === 'compaction_end') report('Scribe compacted its context');
      if (event.toolName !== 'workspace_shell') return;
      if (event.type === 'tool_execution_start') {
        const action = commandActivity(event.args);
        activeCommands.set(event.toolCallId, action);
        const isCheck = /^(npm run |npm test|node --test|pytest|vitest)/.test(action);
        report('Current action: ' + action, firstCheck && isCheck ? { firstCheckMs: Date.now() - startedAt } : {});
        if (isCheck) firstCheck = false;
      }
      if (event.type === 'tool_execution_end') {
        const action = activeCommands.get(event.toolCallId) ?? 'run a workspace command';
        activeCommands.delete(event.toolCallId);
        completed++;
        const exitCode = event.result?.details?.code;
        const toolError = !!event.isError;
        if (toolError || (typeof exitCode === 'number' && exitCode !== 0)) failed++;
        const result = toolError ? 'failed' : typeof exitCode === 'number' ? 'exit ' + exitCode : 'finished';
        const current = [...activeCommands.values()].at(-1);
        report(current ? 'Current action: ' + current : 'Last action: ' + action + ' (' + result + ')',
          { exitCode, toolError });
      }
    });
    const extension = fileURLToPath(new URL('./shell.mjs', import.meta.url));
    const tooling = prepared
      ? 'Locked dependencies are installed. Run failing checks directly in the offline shell. Do not reinstall packages. Report any remaining failures.\nApproved checks: ' + JSON.stringify(setup.checks)
      : '';
    const sessionArgs = conversation ? ['--session-dir', conversation.dir, '--session', conversation.file] : ['--no-session'];
    const continuity = conversation?.resumed
      ? 'This is a new shell restored from the saved candidate. Check the current files before relying on earlier observations.'
      : '';
    const result = await run(['pi', '--mode', 'json', ...sessionArgs, '--no-builtin-tools', '--tools', 'workspace_shell',
      '--no-extensions', '-e', extension, '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates',
      '--no-approve', '--provider', agent.provider, '--model', agent.model, '--thinking', thinking], {
      cwd: conversation?.cwd ?? client, signal, timeout: scribeTimeoutMs, streamStdout: pi.streamStdout, input: [instructions.implement, tooling, continuity, request.prompt].join('\n\n'),
      env: { PATH, HOME: client, PI_CODING_AGENT_DIR: client, PI_OFFLINE: '1', XDG_RUNTIME_DIR,
        NOME_CONTAINER: name, NOME_PODMAN_HOME: HOME, NOME_TRACE: trace, NOME_SCRIBE_API_KEY: key },
    });
    stage = 'Reading Scribe result';
    const answer = pi.finish(result.code, result.stderr);
    if (typeof answer?.summary !== 'string') throw new Error('Missing Scribe summary');
    let commands = '';
    for await (const line of createInterface({ input: createReadStream(trace), crlfDelay: Infinity })) {
      const entry = JSON.parse(line);
      const status = entry.error ?? entry.code;
      commands = (commands + JSON.stringify(entry.command).slice(0, 512) + ' → ' + status + '\n').slice(-12000);
    }
    report('Saving Scribe result', { usage, elapsedMs: Date.now() - startedAt });
    outcome = 'finished';
    return { ...answer, summary: answer.summary + '\n\nShell commands and exit codes\n' + commands + '\nFull execution log: ' + trace };
  } catch (error) {
    outcome = signal?.aborted ? 'cancelled' : 'failed';
    const reason = error instanceof Error ? error.message : String(error);
    const safeReason = redactDiagnostic(reason, [key]);
    report(stage, { outcome, reason: safeReason });
    if (error instanceof ModelLimitError || error instanceof ProcessRecordLimitError) throw error;
    throw new Error(stage + ': ' + safeReason);
  } finally {
    let workspaceReady = false;
    try {
      await checked(['podman', 'rm', '--ignore', '--force', name], { env: runtime, timeout: 15000 });
      workspaceReady = true;
    } catch {
      report('Could not remove the Scribe container', { outcome });
      throw new Error('Could not remove the Scribe container');
    } finally {
      try {
        await prepared?.close();
        if (workspaceReady && request.session) await markScribeWorkspaceReady(config.stateDir, request.session);
        await conversation?.close().catch(() => report('Could not save Scribe conversation'));
      } finally {
        await rm(client, { recursive: true, force: true });
      }
    }
    if (outcome === 'finished') report('Scribe returned its result', { outcome });
  }
}
