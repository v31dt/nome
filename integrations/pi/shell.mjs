import { appendFile } from 'node:fs/promises';
import { excerpt } from '../../src/agents.ts';
import { run } from '../../src/process.ts';

export default function register(pi) {
  pi.registerTool({
    name: 'workspace_shell',
    label: 'Scribe shell',
    description: 'Run a shell command in /workspace inside the project container. Read, edit and test files here.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
    async execute(_id, { command }, signal) {
      if (typeof command !== 'string' || !command || command.includes('\0')) throw new Error('Invalid shell command');
      const { PATH, NOME_PODMAN_HOME, XDG_RUNTIME_DIR, NOME_CONTAINER, NOME_TRACE } = process.env;
      const result = await run(['podman', 'exec', '--', NOME_CONTAINER, '/bin/sh', '-c', command], {
        env: { PATH, HOME: NOME_PODMAN_HOME, XDG_RUNTIME_DIR }, signal,
        timeout: 120_000, maxOutput: 512_000,
      }).catch(async error => {
        await appendFile(NOME_TRACE, JSON.stringify({ command, error: error.message }) + '\n', { mode: 0o600 });
        throw error;
      });
      await appendFile(NOME_TRACE, JSON.stringify({ command, ...result }) + '\n', { mode: 0o600 });
      return { content: [{ type: 'text', text: 'Exit ' + result.code + '\n' + excerpt(result.stdout + '\n' + result.stderr, 20000) }], details: { code: result.code } };
    },
  });
}
