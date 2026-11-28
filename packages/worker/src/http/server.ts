/**
 * The HTTP edge: bearer check, routing, body limit, envelope, error mapping. It knows
 * nothing about tasks beyond their names; everything else is the runner's job.
 */
import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { HEALTH_PATH, HTTP_STATUS, MAX_BODY_BYTES, REQUEST_ID_HEADER, isTaskName, type ErrorCode, type WorkerResponse } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { TaskError, isTaskError } from './errors.js';

/** Runs one task; returns its result or throws TaskError. */
export type TaskRunner = (name: string, body: unknown, reqId: string) => Promise<unknown>;

const TASK_PREFIX = '/v1/tasks/';
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function tokenMatches(expected: string, header: string | undefined): boolean {
  if (typeof header !== 'string') return false;
  const match = /^Bearer[ ]+(\S+)\s*$/i.exec(header);
  const presented = match?.[1] ?? '';
  // Both sides are hashed first so the comparison has equal lengths and constant time.
  const ok = timingSafeEqual(digest(expected), digest(presented));
  return ok && presented.length > 0;
}

class BodyTooLarge extends Error {}

/**
 * After an oversized body has been refused, at most this much more is read and thrown
 * away so a well-behaved client still sees the answer; beyond it the socket is dropped.
 */
const DISCARD_AFTER_LIMIT = 1024 * 1024;

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const tooLarge = (): void => {
      done = true;
      reject(new BodyTooLarge());
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) tooLarge();
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (done) {
        if (size > limit + DISCARD_AFTER_LIMIT) req.socket.destroy();
        return;
      }
      if (size > limit) {
        tooLarge();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

export function createServer(config: Config, log: Logger, run: TaskRunner): http.Server {
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  // Guard against slow clients; a task itself may take longer (the response is not limited).
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  function send(res: http.ServerResponse, status: number, payload: unknown, close = false): void {
    if (res.headersSent) return;
    const text = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', Buffer.byteLength(text));
    if (close) res.setHeader('connection', 'close');
    res.end(text);
  }

  function fail(res: http.ServerResponse, code: ErrorCode, message: string, details?: Record<string, unknown>, close = false): void {
    const body: WorkerResponse<never> = { ok: false, error: details ? { code, message, details } : { code, message } };
    send(res, HTTP_STATUS[code], body, close);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers[REQUEST_ID_HEADER];
    const reqId = typeof header === 'string' && REQUEST_ID.test(header) ? header : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, reqId);
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    try {
      if (path === HEALTH_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        send(res, 200, { ok: true });
        return;
      }

      if (!tokenMatches(config.token, req.headers.authorization)) {
        req.resume();
        fail(res, 'UNAUTHORIZED', 'Missing or wrong bearer token');
        return;
      }

      const name = path.startsWith(TASK_PREFIX) ? path.slice(TASK_PREFIX.length) : '';
      if (req.method !== 'POST' || !isTaskName(name)) {
        req.resume();
        fail(res, 'UNKNOWN_TASK', 'No such task');
        return;
      }

      let raw: Buffer;
      try {
        raw = await readBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLarge) {
          // Answer at once; the rest of the body is discarded (bounded, see readBody).
          fail(res, 'INVALID_INPUT', `Request body exceeds ${MAX_BODY_BYTES} bytes`, { field: 'body' });
          return;
        }
        throw err;
      }

      let body: unknown;
      try {
        body = raw.length === 0 ? undefined : JSON.parse(raw.toString('utf8'));
      } catch {
        fail(res, 'INVALID_INPUT', 'Request body is not valid JSON', { field: 'body' });
        return;
      }

      const result = await run(name, body, reqId);
      const ok: WorkerResponse<unknown> = { ok: true, result };
      send(res, 200, ok);
    } catch (err) {
      if (isTaskError(err)) {
        fail(res, err.code, err.message, err.details);
        return;
      }
      log.error('internal error', { reqId, path, err });
      fail(res, 'INTERNAL', 'Internal error');
    }
  }

  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    else socket.destroy();
  });

  return server;
}

export { TaskError };
