import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { BridgeService } from '../src/service.js';
import type { BridgeOptions } from '../src/types.js';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  if (!(await predicate())) {
    throw new Error(`waitUntil condition not met within ${timeoutMs}ms`);
  }
}

export const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface StartedBridge {
  service: BridgeService;
  hookToken: string;
  pairToken: string;
  wsPort: number;
  hookPort: number;
}

export async function startBridge(
  t: TestContext,
  overrides: Partial<BridgeOptions> = {},
): Promise<StartedBridge> {
  const hookToken = overrides.hookToken ?? randomBytes(24).toString('hex');
  const pairToken = overrides.pairToken ?? randomBytes(24).toString('hex');
  const service = new BridgeService({
    wsPort: 0,
    hookPort: 0,
    ...overrides,
    hookToken,
    pairToken,
    logger: overrides.logger ?? silentLogger,
  });
  await service.start();
  t.after(async () => {
    await service.close();
  });
  return {
    service,
    hookToken,
    pairToken,
    get wsPort() {
      return service.wsPort;
    },
    get hookPort() {
      return service.hookPort;
    },
  };
}

interface PendingWaiter {
  predicate: (msg: Record<string, unknown>) => boolean;
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class PhoneClient {
  readonly ws: WebSocket;
  readonly url: string;
  readonly messages: Array<Record<string, unknown>> = [];
  closeInfo: { code: number; reason: string } | null = null;
  opened = false;

  private readonly matchedIndices = new Set<number>();
  private readonly waiters: PendingWaiter[] = [];
  private readonly closedResolvers: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(port: number, token: string | null, options: { origin?: string; path?: string; extraHeaders?: Record<string, string> } = {}) {
    const base = `ws://127.0.0.1:${port}${options.path ?? '/'}`;
    this.url =
      token === null
        ? base
        : `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;

    const headers: Record<string, string> = { ...options.extraHeaders };
    if (options.origin !== undefined) headers.origin = options.origin;

    this.ws = new WebSocket(this.url, { headers, maxPayload: 4 * 1024 * 1024 });
    this.ws.on('error', () => {
      // Tests assert close codes / hasPhone() rather than throwing on client errors.
    });
    this.ws.on('open', () => {
      this.opened = true;
    });
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        this.messages.push(parsed);
        this.flushWaiters();
      } catch {
        // Ignore non-JSON frames from server (server never sends them anyway).
      }
    });
    this.ws.on('close', (code, reason) => {
      this.closeInfo = { code, reason: reason.toString('utf8') };
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`Phone socket closed before expected message (code=${code} reason=${reason.toString()})`),
        );
      }
      for (const resolve of this.closedResolvers.splice(0)) {
        resolve(this.closeInfo);
      }
    });
  }

  private flushWaiters(): void {
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i]!;
      for (let idx = 0; idx < this.messages.length; idx++) {
        if (this.matchedIndices.has(idx)) continue;
        const msg = this.messages[idx]!;
        if (waiter.predicate(msg)) {
          this.matchedIndices.add(idx);
          this.waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          i--;
          waiter.resolve(msg);
          break;
        }
      }
    }
  }

  waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 3000,
  ): Promise<Record<string, unknown>> {
    for (let idx = 0; idx < this.messages.length; idx++) {
      if (this.matchedIndices.has(idx)) continue;
      const msg = this.messages[idx]!;
      if (predicate(msg)) {
        this.matchedIndices.add(idx);
        return Promise.resolve(msg);
      }
    }
    if (this.closeInfo) {
      return Promise.reject(
        new Error(`Socket already closed (${this.closeInfo.code}) while waiting for packet`),
      );
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        const types = this.messages.map((m) => String(m.type)).join(',');
        reject(new Error(`Timed out waiting for phone message. Seen types: [${types}]`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  ofType(type: string): Array<Record<string, unknown>> {
    return this.messages.filter((m) => m.type === type);
  }

  countType(type: string): number {
    return this.ofType(type).length;
  }

  send(packet: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(packet));
  }

  sendRaw(text: string): void {
    this.ws.send(text);
  }

  sendBinary(buffer: Buffer): void {
    this.ws.send(buffer, { binary: true });
  }

  close(code = 1000): void {
    try {
      this.ws.close(code);
    } catch {
      // ignore
    }
  }

  terminate(): void {
    try {
      this.ws.terminate();
    } catch {
      // ignore
    }
  }

  closed(): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve) => this.closedResolvers.push(resolve));
  }

  async closedWithin(ms: number): Promise<{ code: number; reason: string }> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.closed(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Socket not closed within ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export async function connectPhone(
  wsPort: number,
  token: string,
  options: ConstructorParameters<typeof PhoneClient>[2] = {},
  timeoutMs = 3000,
): Promise<PhoneClient> {
  const phone = new PhoneClient(wsPort, token, options);
  await phone.waitFor((m) => m.type === 'session_snapshot', timeoutMs);
  return phone;
}

export interface HookResponse {
  status: number;
  text: string;
  json: unknown;
  durationMs: number;
}

export interface PostHookOptions {
  token?: string | null;
  rawBody?: string | Buffer;
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  pathOverride?: string;
}

export async function postHook(
  hookPort: number,
  event: string,
  body?: unknown,
  options: PostHookOptions = {},
): Promise<HookResponse> {
  const start = performance.now();
  const headers: Record<string, string> = {
    connection: 'close',
    ...options.headers,
  };
  if (options.token !== undefined && options.token !== null) {
    headers.authorization = `Bearer ${options.token}`;
  }
  let bodyPayload: string | Buffer | undefined;
  if (options.rawBody !== undefined) {
    bodyPayload = options.rawBody;
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    bodyPayload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }

  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 6000);
  const response = await fetch(
    `http://127.0.0.1:${hookPort}${options.pathOverride ?? `/hooks/${event}`}`,
    {
      method: options.method ?? 'POST',
      headers,
      ...(bodyPayload !== undefined ? { body: bodyPayload } : {}),
      signal,
    },
  );
  const text = await response.text();
  let json: unknown;
  try {
    json = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json, durationMs: performance.now() - start };
}

export function hookBaseBody(sessionId: string, event: string): Record<string, unknown> {
  return {
    hook_event_name: event,
    session_id: sessionId,
    transcript_path: '/tmp/transcript.jsonl',
    cwd: 'D:/work/demo-project',
  };
}

export function postHookNode(
  hookPort: number,
  event: string,
  body: unknown,
  token: string,
): {
  promise: Promise<HookResponse>;
  destroy: () => void;
} {
  const payload = JSON.stringify(body);
  let clientReq: http.ClientRequest | undefined;
  const promise = new Promise<HookResponse>((resolve) => {
    const start = performance.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port: hookPort,
        path: `/hooks/${encodeURIComponent(event)}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({
            status: res.statusCode ?? 0,
            text,
            json,
            durationMs: performance.now() - start,
          });
        });
      },
    );
    clientReq = req;
    req.on('error', () => {
      resolve({ status: 0, text: '', json: undefined, durationMs: performance.now() - start });
    });
    req.end(payload);
  });
  return {
    promise,
    destroy: () => clientReq?.destroy(),
  };
}
