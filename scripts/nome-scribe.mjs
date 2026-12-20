import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { runScribe } = await import(pathToFileURL(resolve(dirname(process.argv[2]), '../integrations/pi/scribe.mjs')).href);
const signal = new AbortController();
process.once('SIGTERM', () => signal.abort());
process.once('SIGINT', () => signal.abort());
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const result = await runScribe(JSON.parse(Buffer.concat(chunks).toString('utf8')), signal.signal);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : "Scribe failed") + "\n");
  process.exitCode = 1;
}
