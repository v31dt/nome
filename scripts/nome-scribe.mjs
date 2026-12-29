import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const agents = resolve(process.argv[2]);
const { ModelLimitError, modelLimitExitCode, ProcessRecordLimitError, outputLimitExitCode } = await import(pathToFileURL(agents).href);
const { runScribe } = await import(pathToFileURL(resolve(dirname(agents), '../integrations/pi/scribe.mjs')).href);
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
  process.exitCode = error instanceof ModelLimitError ? modelLimitExitCode
    : error instanceof ProcessRecordLimitError ? outputLimitExitCode : 1;
}
