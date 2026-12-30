import type { ErrorContext, ErrorHandler, Logger } from '../contracts.js';
import { errorOf, FrameworkError, GroupIdentityError, QQApiError } from './errors.js';
import { classifyQQError, copyQQFailure } from '../qq/error-classification.js';
import { bounded } from './utils.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';

export const LOGGER: unique symbol = Symbol('dou-bot.logger');

export function orderedSecrets(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
}

export class ErrorReporter {
  readonly logger: Logger;
  private readonly queue: { error: Error; context: ErrorContext }[] = [];
  private active = false;
  private disabled = false;
  private closed = false;
  private dropped = 0;
  private readonly closing = new AbortController();
  constructor(
    private readonly sensitive: () => readonly string[],
    private readonly handler?: ErrorHandler,
    private readonly timeout = 1000,
    sink?: Logger,
    private readonly clock: Clock = systemClock,
  ) {
    const fallback = (
      level: string,
      message: string,
      fields?: Readonly<Record<string, unknown>>,
    ) => {
      try {
        process.stderr.write(
          `${JSON.stringify({ ...fields, level, time: new Date(this.clock.wallTime()).toISOString(), message })}\n`,
        );
      } catch {
        /* Logging cannot stop the runtime. */
      }
    };
    const log = (
      level: keyof Logger,
      message: string,
      fields?: Readonly<Record<string, unknown>>,
    ) => {
      if (!sink && level === 'debug') return;
      try {
        const secrets = orderedSecrets(this.sensitive());
        const safeMessage = this.redact(message, secrets);
        const safeFields = this.sanitize(fields, secrets) as
          Readonly<Record<string, unknown>> | undefined;
        if (sink) sink[level](safeMessage, safeFields);
        else fallback(level, safeMessage, safeFields);
      } catch {
        fallback('error', 'Logger failed');
      }
    };
    this.logger = {
      debug: (message, fields) => log('debug', message, fields),
      info: (message, fields) => log('info', message, fields),
      warn: (message, fields) => log('warn', message, fields),
      error: (message, fields) => log('error', message, fields),
    };
  }

  redact(
    value: string,
    secrets: readonly string[] = orderedSecrets(this.sensitive()),
    maxLength = 2048,
  ): string {
    let result = value;
    for (const secret of secrets) if (secret) result = result.split(secret).join('[redacted]');
    return result.length > maxLength ? `${result.slice(0, maxLength)}…` : result;
  }

  private sanitize(
    value: unknown,
    secrets: readonly string[],
    depth = 0,
    seen = new WeakSet<object>(),
  ): unknown {
    if (typeof value === 'bigint') return this.redact(String(value), secrets);
    if (typeof value === 'string') return this.redact(value, secrets);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= 3 || seen.has(value)) return '[truncated]';
    seen.add(value);
    try {
      if (value instanceof Error)
        return {
          name: this.redact(value.name, secrets),
          message: this.redact(value.message, secrets),
          ...(value instanceof AggregateError && Array.isArray(value.errors)
            ? {
                errors: value.errors
                  .slice(0, 20)
                  .map((child: unknown) => this.sanitize(child, secrets, depth + 1, seen)),
              }
            : {}),
        };
      if (Array.isArray(value))
        return value
          .slice(0, 20)
          .map((item: unknown) => this.sanitize(item, secrets, depth + 1, seen));
      return Object.fromEntries(
        Object.entries(value)
          .slice(0, 30)
          .map(([key, item]: [string, unknown]) => [
            this.redact(key, secrets),
            /secret|password|token|authorization|signature|file_data|body/i.test(key)
              ? '[redacted]'
              : this.sanitize(item, secrets, depth + 1, seen),
          ]),
      );
    } finally {
      seen.delete(value);
    }
  }

  private safeError(value: unknown, depth = 0, seen = new WeakSet<object>()): Error {
    const original = errorOf(value);
    const secrets = orderedSecrets(this.sensitive());
    const message = this.redact(original.message, secrets);
    let cause: Error | undefined;
    if (depth < 2 && original.cause !== undefined) {
      try {
        if (
          typeof original.cause !== 'object' ||
          original.cause === null ||
          !seen.has(original.cause)
        ) {
          const objCause =
            typeof original.cause === 'object' && original.cause !== null
              ? original.cause
              : undefined;
          if (objCause) seen.add(objCause);
          try {
            cause = this.safeError(original.cause, depth + 1, seen);
          } finally {
            if (objCause) seen.delete(objCause);
          }
        }
      } catch {
        /* Uninspectable cause cannot block error reporting. */
      }
    }
    const error =
      original instanceof AggregateError && Array.isArray(original.errors)
        ? new AggregateError(
            depth < 2
              ? original.errors
                  .slice(0, 20)
                  .map((child: unknown) => this.safeError(child, depth + 1, seen))
              : [],
            message,
            cause ? { cause } : undefined,
          )
        : original instanceof QQApiError
          ? new QQApiError(message, {
              method: original.method,
              path: this.redact(original.path, secrets),
              ...(original.httpStatus === undefined ? {} : { httpStatus: original.httpStatus }),
              ...(original.qqCode === undefined
                ? {}
                : {
                    qqCode:
                      typeof original.qqCode === 'string'
                        ? this.redact(original.qqCode, secrets)
                        : original.qqCode,
                  }),
              ...(original.traceId === undefined
                ? {}
                : { traceId: this.redact(original.traceId, secrets) }),
              ...(cause === undefined ? {} : { cause }),
            })
          : original instanceof GroupIdentityError
            ? new GroupIdentityError(original.reason, cause ? { cause } : undefined)
            : original instanceof FrameworkError
              ? new FrameworkError(
                  original.code,
                  message,
                  cause === undefined ? undefined : { cause },
                )
              : new Error(message, cause === undefined ? undefined : { cause });
    copyQQFailure(original, error);
    if (!(error instanceof FrameworkError)) error.name = this.redact(original.name, secrets);
    try {
      if (typeof original.stack === 'string') {
        error.stack = this.redact(original.stack, secrets, 4096);
      }
    } catch {
      /* Uninspectable stack cannot block error reporting. */
    }
    return error;
  }
  report(value: unknown, context: ErrorContext): void {
    let error: Error;
    try {
      error = this.safeError(value);
    } catch {
      error = new Error('Thrown error details could not be inspected');
    }
    const qq = classifyQQError(error);
    this.logger.error(error.message, {
      ...(qq.operation === 'unknown' ? {} : { qqOperation: qq.operation, qqErrorKind: qq.kind }),
      ...context,
      error: error.name,
      ...(error instanceof AggregateError ? { errors: error.errors as unknown[] } : {}),
      ...(error instanceof FrameworkError ? { errorCode: error.code } : {}),
      ...(error instanceof QQApiError
        ? { qqCode: error.qqCode, httpStatus: error.httpStatus, traceId: error.traceId }
        : {}),
      ...(error.cause instanceof Error && !(error instanceof GroupIdentityError)
        ? { cause: error.cause }
        : {}),
    });
    if (!this.handler || this.disabled || this.closed) return;
    if (this.queue.length >= 32) {
      this.dropped++;
      return;
    }
    this.queue.push({ error, context });
    if (!this.active)
      this.consume().catch(() => {
        this.disabled = true;
      });
  }

  private async consume(): Promise<void> {
    this.active = true;
    try {
      while (this.queue.length && !this.disabled && !this.closed) {
        const entry = this.queue.shift();
        if (!entry || !this.handler) break;
        try {
          await bounded(
            Promise.resolve().then(() => this.handler?.(entry.error, entry.context)),
            this.clock.monotonic() + this.timeout,
            this.closing.signal,
            this.clock,
          );
        } catch {
          if (this.closed) return;
          this.disabled = true;
          this.queue.length = 0;
          this.logger.error('Custom error handler failed or exceeded its deadline; it is disabled');
        }
        this.flushDropped();
      }
    } finally {
      this.active = false;
    }
  }
  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.flushDropped();
    this.closing.abort(new FrameworkError('INVALID_STATE', 'Error reporter is closed'));
  }
  private flushDropped(): void {
    if (!this.dropped) return;
    const dropped = this.dropped;
    this.dropped = 0;
    this.logger.warn('Error handler queue was full; additional reports were dropped', { dropped });
  }
}
