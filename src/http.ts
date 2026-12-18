import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Workflow, WorkflowError } from './workflow.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function body(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw new WorkflowError('Expected JSON request', 415);
  }
  let text = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 30_000) throw new WorkflowError('Request is too large', 413);
  }
  try { return JSON.parse(text); } catch { throw new WorkflowError('Invalid JSON', 400); }
}

export function createHandler(workflow: Workflow, password: string, ready = () => true) {
  const expected = createHash('sha256').update('nome:' + password).digest();
  return async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const host = request.headers.host ?? '';
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host)) {
      return json(response, 403, { error: 'Use the SSH tunnel with a loopback URL' });
    }
    const authorization = request.headers.authorization;
    const supplied = createHash('sha256').update(
      authorization?.startsWith('Basic ') ? Buffer.from(authorization.slice(6), 'base64') : '',
    ).digest();
    if (!timingSafeEqual(expected, supplied)) {
      response.setHeader('WWW-Authenticate', 'Basic realm="nome", charset="UTF-8"');
      return json(response, 401, { error: 'Sign in to nome' });
    }
    if (!ready()) return json(response, 503, { error: 'nome is starting' });

    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      const asset = assets.get(url.pathname);
      if (request.method === 'GET' && asset) {
        response.writeHead(200, { 'Content-Type': asset[1] });
        return response.end(await readFile(new URL('../public/' + asset[0], import.meta.url)));
      }
      if (parts[0] !== 'api' || parts[1] !== 'repos') throw new WorkflowError('Endpoint not found', 404);
      if (request.method === 'GET' && parts.length === 2) {
        return json(response, 200, workflow.config.repositories.map(({ id, target }) => ({ id, target })));
      }
      const repo = workflow.repo(parts[2]);
      if (request.method === 'GET' && parts.length === 3) return json(response, 200, await workflow.list(repo));
      if (request.method === 'GET' && parts.length === 4) return json(response, 200, await workflow.detail(repo, parts[3]));
      if (request.method === 'POST' && parts.length === 3) {
        if (request.headers['x-nome-action'] !== '1' ||
            (request.headers.origin && request.headers.origin !== `http://${host}`)) {
          throw new WorkflowError('Invalid action origin', 403);
        }
        return json(response, 202, await workflow.action(repo, await body(request)));
      }
      throw new WorkflowError('Endpoint not found', 404);
    } catch (error) {
      const status = error instanceof WorkflowError ? error.status : 500;
      if (status === 500) console.error(error);
      if (!response.headersSent) json(response, status, { error: (error as Error).message });
      else response.end();
    }
  };
}
