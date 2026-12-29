import assert from 'node:assert/strict';
import test from 'node:test';
import { createPiParser } from '../src/agents.ts';
import { ProcessRecordLimitError, run } from '../src/process.ts';

const node = (script: string) => [process.execPath, '-e', script];
const assistant = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
  content: [{ type: 'text', text: '{"summary":"done ☃"}' }] } };
const settled = { type: 'agent_settled', aborted: false };

test('Pi consumes over 100 MiB without capturing stdout, including a large redundant agent_end', async () => {
  let tools = 0;
  const pi = createPiParser([], event => { if (event.type === 'tool_execution_end') tools++; });
  const result = await run(node(`
    const fs = require('node:fs');
    const write = data => { const buf = Buffer.from(data); for (let i = 0; i < buf.length;) i += fs.writeSync(1, buf, i); };
    const payload = 'x'.repeat(1024 * 1024);
    const event = JSON.stringify({ type: 'tool_execution_end', result: { text: payload } }) + '\\n';
    for (let i = 0; i < 104; i++) write(event);
    write(${JSON.stringify(JSON.stringify(assistant) + '\n')});
    write('{"type":"agent_');
    write('end","messages":["');
    for (let i = 0; i < 12; i++) write(payload);
    write('"]}\\n');
    write(${JSON.stringify(JSON.stringify(settled))});
  `), { streamStdout: pi.streamStdout });
  assert.equal(result.stdout, '');
  assert.equal(tools, 104);
  assert.deepEqual(pi.finish(result.code, result.stderr), { summary: 'done ☃' });
});

test('streaming preserves split UTF-8 and bounds the stderr tail', async () => {
  const lines: string[] = [];
  const result = await run(node(`
    const fs = require('node:fs');
    const text = Buffer.from('hi ☃\\nlast');
    fs.writeSync(1, text.subarray(0, 4));
    setTimeout(() => fs.writeSync(1, text.subarray(4)), 30);
    process.stderr.write('x'.repeat(128 * 1024) + '\\nerror at the end\\n');
  `), { streamStdout: { line: line => lines.push(line) } });
  assert.deepEqual(lines, ['hi ☃', 'last']);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error at the end\n');
});

test('streaming caps individual record bytes while buffered commands cap cumulative output', async () => {
  await assert.rejects(run(node(`process.stdout.write('☃'.repeat(40))`), {
    maxOutput: 100, streamStdout: { line: () => assert.fail('oversized record delivered') },
  }), ProcessRecordLimitError);
  await assert.rejects(run(node(`process.stdout.write('short\\n'.repeat(30))`), { maxOutput: 100 }),
    /Process output limit exceeded/);
});

test('streaming preserves aborts and timeouts', async () => {
  const streamStdout = { line: () => {} };
  const controller = new AbortController();
  const pending = run(node('setInterval(() => {}, 1000)'), { streamStdout, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /Run cancelled/);
  await assert.rejects(run(node('setInterval(() => {}, 1000)'), { streamStdout, timeout: 20 }), /Run timed out/);
});

test('malformed Pi events and responses do not leak raw output into errors', () => {
  const badEvent = createPiParser();
  badEvent.streamStdout.line('{"leak secret!');
  assert.throws(() => badEvent.finish(), { name: 'SyntaxError', message: 'Malformed Pi JSON event' });
  assert.throws(() => badEvent.finish(2, 'provider unavailable'), /status 2: provider unavailable/);
  const badResponse = createPiParser();
  badResponse.streamStdout.line(JSON.stringify({ ...assistant,
    message: { ...assistant.message, content: [{ type: 'text', text: 'leak secret!' }] } }));
  badResponse.streamStdout.line(JSON.stringify(settled));
  assert.throws(() => badResponse.finish(), { name: 'SyntaxError', message: 'Malformed Pi final JSON response' });
});
