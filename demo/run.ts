import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createHandler } from '../src/http.ts';
import { createDemo } from './workspace.ts';

const port = Number(process.env.NOME_DEMO_PORT ?? '8765');
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('NOME_DEMO_PORT must be an integer between 1024 and 65535');
}

const { workflow, close } = await createDemo(port);
const password = randomBytes(18).toString('base64url');
const server = createServer(createHandler(workflow, password));

try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
} catch (error) {
  await close();
  throw error;
}

console.log(`Open http://127.0.0.1:${port}\nUsername: nome\nPassword: ${password}`);
console.log('Create a change to update the greeting. Press Ctrl+C to stop the demo.');

async function stop() {
  server.close();
  await close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
