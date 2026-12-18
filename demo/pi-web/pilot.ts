import { setTimeout as sleep } from 'node:timers/promises';
import { createDemo } from '../workspace.ts';
import { repoGit } from '../../src/repository.ts';

type PilotUI = {
  confirm(title: string, message: string): Promise<boolean>;
  select(title: string, options: string[]): Promise<string | undefined>;
  notify(message: string, type?: 'info' | 'warning' | 'error'): void;
};

type PiCommands = {
  registerCommand(name: string, options: {
    description: string;
    handler: (args: string, context: { hasUI: boolean; ui: PilotUI }) => Promise<void>;
  }): void;
};

export async function runPilot(ui: PilotUI) {
  const request = await ui.select('What should Nomarch try?', ['Update the demo greeting', 'Cancel']);
  if (request !== 'Update the demo greeting') return;

  const { workflow, repo, close } = await createDemo(8765);
  const id = 'update-greeting';

  async function waitFor(phase: 'draft' | 'approval') {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const current = await workflow.get(repo, id);
      if (current.state.phase === phase) return workflow.detail(repo, id);
      if (current.state.phase === 'paused') throw new Error(current.state.error ?? 'Workflow paused');
      await sleep(50);
    }
    throw new Error(`The demo did not reach ${phase}`);
  }

  try {
    await workflow.action(repo, { type: 'create', id, message: request });
    const spec = await waitFor('draft');
    if (!await ui.confirm('Nomarch · Approve spec?', [
      spec.artifacts['proposal.md'],
      spec.artifacts['tasks.md'],
      'Spec revision ' + spec.oid.slice(0, 12),
    ].join('\n\n'))) {
      ui.notify('Spec declined. scribe did not run.', 'info');
      return;
    }
    await workflow.action(repo, { type: 'approve', id, expected: spec.oid });
    const review = await waitFor('approval');
    if (!await ui.confirm('Nomarch · Approve integration?', [
      review.artifacts['review.md'],
      review.diff,
      'Reviewed revision ' + review.oid.slice(0, 12),
    ].join('\n\n'))) {
      ui.notify('Integration declined. The demo target did not move.', 'info');
      return;
    }
    const result = await workflow.action(repo, { type: 'integrate', id, expected: review.oid });
    const greeting = (await repoGit(repo, ['show', 'main:hello.txt'])).trim();
    ui.notify(`Integrated ${result.oid.slice(0, 12)} in the demo repository. ${greeting}`, 'info');
  } finally {
    await close();
  }
}

export default function pilot(pi: PiCommands) {
  pi.registerCommand('nome-pilot', {
    description: 'Try nome questions and approvals in a disposable Git repository',
    async handler(_args, ctx) {
      if (!ctx.hasUI) throw new Error('The nome pilot needs an interactive Pi session');
      try {
        await runPilot(ctx.ui);
      } catch (error) {
        ctx.ui.notify(`nome pilot: ${(error as Error).message}`, 'error');
      }
    },
  });
}
