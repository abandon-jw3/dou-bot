import type { HttpMethod, RequestOptions } from '../contracts.js';
import type { ResolvedQQAccount } from '../core/config.js';
import { FrameworkError, QQApiError } from '../core/errors.js';
import { bounded, isRecord, waitUntilIdle } from '../core/utils.js';
import { systemClock } from '../core/clock.js';
import type { Clock, Timer } from '../core/clock.js';
import type { Diagnostics } from '../diagnostics/observer.js';
import type { DiagnosticsOperation } from '../diagnostics/contracts.js';
import {
  hasQQFailure,
  markQQFailure,
  qqOperation,
  qqResponseCode,
} from './error-classification.js';

function operation(url: string): DiagnosticsOperation {
  try {
    const path = new URL(url).pathname;
    if (/\/messages(?:\/[^/]+)?$/u.test(path)) return 'message';
    if (path.endsWith('/files')) return 'upload';
    if (path.includes('/interactions/')) return 'interaction';
    if (path === '/gateway') return 'gateway';
  } catch {
    /* Diagnostics must not change the fetcher's URL handling. */
  }
  return 'other';
}

const httpTimeoutError = () => new FrameworkError('TRANSPORT', 'QQ HTTP request timed out');

/** QQ may return a business error with HTTP 200, including on token requests. */
export function decodeQQResponse(response: Response, text: string) {
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  const body = isRecord(data) ? data : undefined;
  const code = qqResponseCode(body);
  const traceId =
    response.headers.get('x-tps-trace-id') ||
    (typeof body?.trace_id === 'string' && body.trace_id.trim() ? body.trace_id : undefined);
  const failed = hasQQFailure(response.status, code);
  return { data, code, traceId, failed };
}

export function qqApiError(
  decoded: Pick<ReturnType<typeof decodeQQResponse>, 'data' | 'code' | 'traceId'>,
  details: {
    method: HttpMethod;
    path: string;
    httpStatus: number;
    fallbackMessage: string;
    redact: (value: string) => string;
  },
): QQApiError {
  const { data, code, traceId } = decoded;
  const { method, path, httpStatus, fallbackMessage, redact } = details;
  const message =
    isRecord(data) && typeof data.message === 'string' ? redact(data.message) : fallbackMessage;
  return new QQApiError(message, {
    method,
    path,
    httpStatus,
    ...(typeof code === 'number' || typeof code === 'string'
      ? { qqCode: typeof code === 'string' ? redact(code) : code }
      : {}),
    ...(traceId === undefined ? {} : { traceId: redact(traceId) }),
  });
}

export type FetchPort = typeof globalThis.fetch;
class GroupPacing {
  next = 0;
  readonly waiters = new Set<() => void>();
  timer: Timer | undefined;
}

export class HttpRuntime {
  private readonly groupInfo = new GroupPacing();
  private readonly groupState: GroupPacing | undefined;

  private wakeGroup(pacing: GroupPacing): void {
    if (!pacing.waiters.size) {
      pacing.timer?.cancel();
      pacing.timer = undefined;
      return;
    }
    if (pacing.timer) return;
    const remaining = pacing.next - this.clock.monotonic();
    if (remaining <= 0) pacing.waiters.values().next().value?.();
    else
      pacing.timer = this.clock.timeout(() => {
        pacing.timer = undefined;
        this.wakeGroup(pacing);
      }, Math.ceil(remaining));
  }
  private state: 'open' | 'draining' | 'closed' = 'open';
  private readonly requests = new Set<AbortController>();
  private readonly waiters = new Set<() => void>();
  managed: (signal: AbortSignal | undefined) => boolean = () => false;
  constructor(
    private readonly options: ResolvedQQAccount & { readonly paceGroupState?: boolean },
    private readonly fetcher: FetchPort = fetch,
    private readonly clock: Clock = systemClock,
    readonly observer?: Diagnostics,
  ) {
    if (options.paceGroupState) this.groupState = new GroupPacing();
  }
  private groupPacing(url: string) {
    const endpoint = /^\/v2\/groups\/[^/]+\/(info|bot_state)$/u.exec(new URL(url).pathname)?.[1];
    if (endpoint === 'info') return this.groupInfo;
    if (endpoint === 'bot_state') return this.groupState;
  }
  assertAllowed(signal?: AbortSignal, internal = false): void {
    signal?.throwIfAborted();
    if (
      this.state === 'closed' ||
      (this.state === 'draining' && !internal && !this.managed(signal))
    )
      throw new FrameworkError('INVALID_STATE', 'Application no longer accepts this request');
  }
  deadline(timeoutMs?: number): number {
    const timeout = timeoutMs ?? this.options.api.requestTimeoutMs;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
      throw new FrameworkError('CONFIG', 'Invalid request timeout');
    return this.clock.monotonic() + timeout;
  }
  async request(
    url: string,
    init: RequestInit,
    options: RequestOptions = {},
    internal = false,
    deadline = this.deadline(options.timeoutMs),
  ): Promise<{ response: Response; text: string }> {
    this.assertAllowed(options.signal, internal);
    const controller = new AbortController();
    const signals = [controller.signal, ...(options.signal ? [options.signal] : [])];
    const signal = AbortSignal.any(signals);
    const inherited = this.observer?.context(options.signal);
    const context = this.observer
      ? {
          ...(inherited ?? this.observer.root(this.options.appId)),
          appId: this.options.appId,
          operation: inherited?.operation ?? operation(url),
        }
      : undefined;
    const total = this.observer?.start('qq.http', context, signal);
    let headers: ReturnType<Diagnostics['start']>;
    let body: ReturnType<Diagnostics['start']>;
    this.requests.add(controller);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let decoding = false;
    try {
      // A backlog or token refresh can bunch up calls admitted at different times.
      // Pace at the last synchronous boundary before fetch, independently for each account.
      const pacing = init.method === 'GET' ? this.groupPacing(url) : undefined;
      if (pacing) {
        const now = this.clock.monotonic();
        if (now >= deadline) throw httpTimeoutError();
        if (!pacing.waiters.size && now >= pacing.next) pacing.next = now + 40;
        else {
          // FIFO with one pacing timer. Each caller still owns its cancellation and deadline.
          const { promise, resolve } = Promise.withResolvers<void>();
          pacing.waiters.add(resolve);
          this.wakeGroup(pacing);
          try {
            await bounded(promise, deadline, signal, this.clock, httpTimeoutError);
            signal.throwIfAborted();
            pacing.next = this.clock.monotonic() + 40;
          } finally {
            pacing.waiters.delete(resolve);
            this.wakeGroup(pacing);
          }
        }
      }
      headers = this.observer?.start('qq.http.headers', total?.context ?? context, signal);
      const response = await bounded(
        this.fetcher(url, { ...init, redirect: 'manual', signal }),
        deadline,
        signal,
        this.clock,
        httpTimeoutError,
      );
      headers?.end(response.ok ? 'success' : 'rejected');
      body = this.observer?.start('qq.http.body', total?.context ?? context, signal);
      reader = response.body?.getReader();
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > this.options.api.maxResponseBytes)
        throw new FrameworkError('RESOURCE_LIMIT', 'QQ response is too large');
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      if (reader) {
        while (true) {
          const result = await bounded(
            reader.read(),
            deadline,
            signal,
            this.clock,
            httpTimeoutError,
          );
          if (result.done) break;
          bytes += result.value.byteLength;
          if (bytes > this.options.api.maxResponseBytes)
            throw new FrameworkError('RESOURCE_LIMIT', 'QQ response is too large');
          chunks.push(result.value);
        }
      }
      const content = Buffer.concat(chunks, bytes);
      decoding = true;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
      body?.end();
      total?.end(response.ok ? 'success' : 'rejected');
      return { response, text };
    } catch (error) {
      const operation = internal
        ? 'getToken'
        : qqOperation(init.method ?? 'GET', URL.parse(url)?.pathname ?? '');
      if (signal.aborted)
        markQQFailure(
          error,
          operation,
          error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'cancelled',
        );
      else if (decoding) markQQFailure(error, operation, 'invalid-response');
      else if (error instanceof FrameworkError) {
        if (error.code === 'TRANSPORT') markQQFailure(error, operation, 'timeout');
        if (error.code === 'RESOURCE_LIMIT') markQQFailure(error, operation, 'invalid-response');
      } else markQQFailure(error, operation, 'transport');
      headers?.fail(error, signal);
      body?.fail(error, signal);
      total?.fail(error, signal);
      controller.abort(error);
      if (reader) reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      headers?.end();
      body?.end();
      total?.end();
      reader?.releaseLock();
      this.requests.delete(controller);
      for (const waiter of [...this.waiters]) waiter();
    }
  }
  beginDrain(): void {
    this.state = 'draining';
  }
  drain(deadline: number): Promise<void> {
    return waitUntilIdle(this.waiters, () => !this.requests.size, deadline, this.clock);
  }
  close(): void {
    this.state = 'closed';
    for (const controller of this.requests)
      controller.abort(new FrameworkError('INVALID_STATE', 'QQ client is closed'));
  }
}
