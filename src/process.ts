import { spawn } from 'node:child_process';

type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  timeout?: number;
  maxOutput?: number;
  killGraceMs?: number;
  onStdoutLine?: (line: string) => void;
};

export async function run(argv: string[], options: RunOptions = {}) {
  const { cwd, env, input, signal, timeout = 120_000, maxOutput = 8 * 1024 * 1024, killGraceMs = 2500, onStdoutLine } = options;
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    let stdout = '';
    let stderr = '';
    let lineStart = 0;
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
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length + stderr.length > maxOutput) stop(new Error('Process output limit exceeded'));
      if (onStdoutLine && !failure) {
        try {
          for (let end; (end = stdout.indexOf('\n', lineStart)) !== -1; lineStart = end + 1) {
            onStdoutLine(stdout.slice(lineStart, end));
          }
        } catch (error) {
          stop(error as Error);
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
      if (stdout.length + stderr.length > maxOutput) stop(new Error('Process output limit exceeded'));
    });
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (failure) reject(failure);
      else resolve({ code: code ?? 1, stdout, stderr });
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
