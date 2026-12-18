import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Runner } from '../src/agents.ts';
import { checked } from '../src/process.ts';
import { Workflow } from '../src/workflow.ts';

const greeting = 'Hello from nome!\n';

const demoRunner: Runner = {
  async agent(request, dir) {
    switch (request.phase) {
      case 'discuss':
        return {
          message: 'This demo uses a scripted change. I drafted a proposal to update hello.txt to “Hello from nome!” Review the artifacts and approve the spec to try the scribe handoff.',
          artifacts: {
            'proposal.md': '## Why\n\nGive the demo repository a recognizable greeting.\n\n## What Changes\n\n- Update the greeting in hello.txt.\n\n## Impact\n\n- hello.txt\n',
            'design.md': '## Context\n\nThe repository stores its greeting in hello.txt.\n\n## Decisions\n\n- Replace the existing greeting in place.\n',
            'tasks.md': '## 1. Update the greeting\n\n- [ ] 1.1 Set the greeting in hello.txt.\n',
            'specs/greeting/spec.md': '## ADDED Requirements\n\n### Requirement: Demo greeting\nThe repository SHALL provide the greeting “Hello from nome!” in hello.txt.\n\n#### Scenario: Reading the greeting\n- **WHEN** hello.txt is read\n- **THEN** it contains “Hello from nome!” followed by a newline\n',
          },
        };
      case 'implement':
        await writeFile(join(dir, 'hello.txt'), greeting);
        return { summary: 'Updated hello.txt with the approved greeting.', completed: [1] };
      case 'review':
        return await readFile(join(dir, 'hello.txt'), 'utf8') === greeting
          ? { verdict: 'pass', findings: 'hello.txt matches the approved spec and the greeting check passed.' }
          : { verdict: 'changes', findings: 'hello.txt must match the greeting in the approved spec.' };
    }
  },
  async checks(_repo, dir) {
    const passed = await readFile(join(dir, 'hello.txt'), 'utf8') === greeting;
    return { passed, report: passed ? 'PASS: hello.txt matches the approved greeting.' : 'FAIL: Unexpected greeting.' };
  },
};

export async function createDemo(port: number) {
  const root = await mkdtemp(join(tmpdir(), 'nome-demo-'));
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    const source = join(root, 'source');
    const path = join(root, 'demo.git');
    await checked(['git', 'init', '--template=', '-b', 'main', source]);
    await writeFile(join(source, 'hello.txt'), 'Hello, world!\n');
    await checked(['git', '-C', source, 'add', '--', 'hello.txt']);
    await checked(['git', '-C', source, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=nome demo', '-c', 'user.email=demo@localhost', 'commit', '-m', 'Initial greeting']);
    await checked(['git', 'clone', '--bare', source, path]);
    const repo = { id: 'nome-demo', path, target: 'main', testImage: 'demo', checks: [] };
    const agent = { adapter: 'pi' as const, model: 'demo', provider: 'demo', image: 'demo' };
    const workflow = new Workflow({
      port, stateDir: join(root, 'state'), timeoutMs: 15_000, repositories: [repo],
      openspec: fileURLToPath(new URL('../node_modules/.bin/openspec', import.meta.url)), agents: { nomarch: agent, scribe: agent },
    }, demoRunner);
    await workflow.init();
    return {
      workflow, repo,
      async close() {
        await workflow.shutdown();
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
