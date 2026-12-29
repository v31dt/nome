import { spawn } from 'node:child_process';

type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  timeout?: number;
  maxOutput?: number;
  killGraceMs?: number;
  streamStdout?: {
    line: (line: string) => void;
    // Receives at most the first 64 bytes of a record. Only skip known redundant records.
    skip?: (prefix: string) => boolean;
  };
};

export class ProcessRecordLimitError extends Error {
  constructor(message = 'Pi output safety limit exceeded: an individual event was too large.') {
    super(message);
  }
}

const stderrTailBytes = 64 * 1024;
const prefixBytes = 64;

export async function run(argv: string[], options: RunOptions = {}) {
  const { cwd, env, input, signal, timeout = 120_000, maxOutput = 8 * 1024 * 1024, killGraceMs = 2500, streamStdout } = options;
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    let stdout = '';
    let stderr = '';
    let record = Buffer.alloc(0);
    let size = 0;
    let skip = false;
    let stderrTail = Buffer.alloc(0);
    let stderrTruncated = false;
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      if (!child.pid) return;
      const kill = (sig: NodeJS.Signals) => {
        try { process.kill(-child.pid!, sig); } catch { /* Already exited. */ }
      };
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), killGraceMs);
      killTimer.unref();
    };
    const abort = () => stop(new Error('Run cancelled'));
    const timer = timeout === 0 ? undefined : setTimeout(() => stop(new Error('Run timed out')), timeout);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdin.on('error', () => { /* The process may exit before reading stdin. */ });
    child.stdin.end(input);
    if (streamStdout) {
      const finishLine = () => {
        const line = !skip && size ? record.toString('utf8', 0, size) : '';
        size = 0;
        skip = false;
        if (line) streamStdout.line(line);
      };
      child.stdout.on('data', (chunk: Buffer) => {
        try {
          for (let start = 0; start < chunk.length && !failure;) {
            const newline = chunk.indexOf(10, start);
            const end = newline === -1 ? chunk.length : newline;
            if (!skip && end > start) {
              const length = end - start;
              if (streamStdout.skip && size < prefixBytes && size + length >= prefixBytes) {
                const prefix = Buffer.concat([record.subarray(0, size), chunk.subarray(start, start + prefixBytes - size)], prefixBytes);
                skip = streamStdout.skip(prefix.toString('utf8'));
              }
              if (!skip) {
                if (size + length > maxOutput) throw new ProcessRecordLimitError();
                if (size + length > record.length) {
                  const next = Buffer.allocUnsafe(Math.min(maxOutput, Math.max(4096, record.length * 2, size + length)));
                  record.copy(next, 0, 0, size);
                  record = next;
                }
                chunk.copy(record, size, start, end);
                size += length;
              }
            }
            if (newline === -1) break;
            finishLine();
            start = end + 1;
          }
        } catch (error) { stop(error as Error); }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const size = stderrTail.length + chunk.length;
        if (size > stderrTailBytes) stderrTruncated = true;
        if (chunk.length >= stderrTailBytes) stderrTail = Buffer.from(chunk.subarray(-stderrTailBytes));
        else stderrTail = Buffer.concat([stderrTail.subarray(Math.max(0, size - stderrTailBytes)), chunk]);
      });
    } else {
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (failure) return;
        stdout += chunk;
        if (stdout.length + stderr.length > maxOutput) stop(new Error('Process output limit exceeded'));
      });
      child.stderr.setEncoding('utf8').on('data', chunk => {
        if (failure) return;
        stderr += chunk;
        if (stdout.length + stderr.length > maxOutput) stop(new Error('Process output limit exceeded'));
      });
    }
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (failure) return reject(failure);
      try {
        if (streamStdout) {
          if (!skip && size) streamStdout.line(record.toString('utf8', 0, size));
          // Do not surface the suffix of a diagnostic (or credential) split at the tail boundary.
          const firstLineEnd = stderrTruncated ? stderrTail.indexOf(10) : -1;
          stderr = stderrTruncated && firstLineEnd === -1 ? '' : stderrTail.subarray(firstLineEnd + 1).toString('utf8');
        }
        resolve({ code: code ?? 1, stdout, stderr });
      } catch (error) { reject(error); }
    });
  });
}

export async function checked(argv: string[], options?: RunOptions) {
  const result = await run(argv, options);
  if (result.code !== 0) {
    throw new Error(`${argv[0]} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(-3000)}`);
  }
  return result.stdout;
}
