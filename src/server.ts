import { createServer } from 'node:http';
import { loadConfig } from './config.ts';
import { PodmanRunner } from './agents.ts';
import { Workflow } from './workflow.ts';
import { createHandler } from './http.ts';

const config = await loadConfig(process.argv[2] ?? 'nome.config.json');
const password = process.env.NOME_PASSWORD;
if (!password || password.length < 20) throw new Error('NOME_PASSWORD must have at least 20 characters');
const runner = new PodmanRunner(config);
const workflow = new Workflow(config, runner);
let ready = false;
const server = createServer(createHandler(workflow, password, () => ready));

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(config.port, '127.0.0.1', resolve);
});
try {
  await runner.recover();
  await workflow.init();
  ready = true;
  console.info(`nome listening at http://127.0.0.1:${config.port}`);
} catch (error) {
  server.close();
  throw error;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    void workflow.shutdown();
  });
}
