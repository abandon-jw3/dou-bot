import type { PromptConfig, PromptMessage, PromptOptions, PromptResult } from '../contracts.js';
import { FrameworkError, errorOf } from './errors.js';
import type { FrameworkErrorCode } from '../contracts.js';
import type { Clock, Timer } from './clock.js';
import { everyDense, integer, keys } from './config-validation.js';

type PromptSettings = Readonly<Required<PromptConfig>>;
type Outcome =
  { status: 'received' | 'cancelled' | 'timeout' } | { status: 'failed'; error: Error };

function words(
  value: unknown,
  fallback: readonly string[],
  code: FrameworkErrorCode,
): readonly string[] {
  if (value === undefined) return fallback;
  if (
    !Array.isArray(value) ||
    !everyDense(value, (word) => typeof word === 'string' && !!word.trim())
  )
    throw new FrameworkError(code, 'Prompt cancelWords must be nonempty strings');
  return Object.freeze([...new Set((value as string[]).map((word) => word.trim()))]);
}
export function resolvePrompts(raw: PromptConfig = {}): PromptSettings {
  keys(raw, ['timeoutMs', 'cancelWords', 'maxPending', 'maxTimeoutMs'], 'prompt options');
  const maxTimeoutMs = integer(raw.maxTimeoutMs, 300000, 'prompts.maxTimeoutMs');
  const timeoutMs = integer(
    raw.timeoutMs,
    Math.min(60000, maxTimeoutMs),
    'prompts.timeoutMs',
    1,
    maxTimeoutMs,
  );
  return Object.freeze({
    timeoutMs,
    maxTimeoutMs,
    maxPending: integer(raw.maxPending, 1000, 'prompts.maxPending'),
    cancelWords: words(raw.cancelWords, Object.freeze(['取消']), 'CONFIG'),
  });
}

interface PromptTicket<Task> {
  readonly key: string;
  readonly owner: Task;
  readonly signal: AbortSignal;
  readonly receive: (input: Task, received: boolean) => PromptMessage | Promise<PromptMessage>;
  readonly cancelWords: readonly string[];
  readonly resolve: (result: PromptResult) => void;
  readonly reject: (error: Error) => void;
  readonly abort: () => void;
  input: Task | undefined;
  outcome: Outcome | undefined;
  timer: Timer | undefined;
  deadline: number;
  sent: boolean;
  suspended: boolean;
  scheduled: boolean;
  done: boolean;
}

interface Hooks<Task> {
  suspend(owner: Task): void;
  resume(owner: Task, continuation: () => void, outcome: Outcome['status'] | undefined): void;
  abort(owner: Task, reason: Error): void;
  fallback(input: Task): void;
}

/** Per-application waiters. No network or routing: ownership stays with Execution. */
export class PromptManager<Task> {
  private readonly entries = new Map<string, PromptTicket<Task>>();
  private readonly owners = new Map<Task, PromptTicket<Task>>();
  private closed = false;
  constructor(
    private readonly settings: PromptSettings,
    private readonly clock: Clock,
    private readonly hooks: Hooks<Task>,
  ) {}
  get size(): number {
    return this.entries.size;
  }

  request(
    owner: Task,
    key: string,
    signal: AbortSignal,
    send: () => Promise<unknown>,
    receive: (input: Task, received: boolean) => PromptMessage | Promise<PromptMessage>,
    options: PromptOptions = {},
  ): Promise<PromptResult> {
    if (this.closed || signal.aborted)
      throw new FrameworkError('INVALID_STATE', 'Prompt context is stopping');
    keys(options, ['timeoutMs', 'cancelWords'], 'prompt options', 'HANDLER_CONTRACT');
    const timeoutMs = integer(
      options.timeoutMs,
      this.settings.timeoutMs,
      'prompt.timeoutMs',
      1,
      this.settings.maxTimeoutMs,
      'HANDLER_CONTRACT',
    );
    const cancelWords = words(options.cancelWords, this.settings.cancelWords, 'HANDLER_CONTRACT');
    if (this.entries.has(key) || this.owners.has(owner))
      throw new FrameworkError(
        'INVALID_STATE',
        'A prompt is already pending for this conversation and user',
      );
    if (this.size >= this.settings.maxPending)
      throw new FrameworkError('RESOURCE_LIMIT', 'Too many pending prompts');
    const { promise, resolve, reject } = Promise.withResolvers<PromptResult>();
    const ticket: PromptTicket<Task> = {
      key,
      owner,
      signal,
      receive,
      cancelWords,
      resolve,
      reject,
      abort: () => this.cancel(ticket, errorOf(signal.reason), false),
      input: undefined,
      outcome: undefined,
      timer: undefined,
      deadline: Infinity,
      sent: false,
      suspended: false,
      scheduled: false,
      done: false,
    };
    // Reserve synchronously, before starting the question request, so fast input cannot slip past.
    this.entries.set(key, ticket);
    this.owners.set(owner, ticket);
    signal.addEventListener('abort', ticket.abort, { once: true });
    try {
      send()
        .then(() => {
          if (ticket.done) return;
          ticket.sent = true;
          if (ticket.outcome) {
            this.complete(ticket);
            return;
          }
          ticket.deadline = this.clock.monotonic() + timeoutMs;
          ticket.timer = this.clock.timeout(() => this.timeout(ticket), timeoutMs);
          ticket.timer.unref();
          ticket.suspended = true;
          this.hooks.suspend(owner);
        })
        .catch((error: unknown) => this.cancel(ticket, errorOf(error), false));
    } catch (error) {
      this.cancel(ticket, errorOf(error), false);
    }
    return promise;
  }

  find(key: string): PromptTicket<Task> | undefined {
    const ticket = this.entries.get(key);
    if (!ticket || ticket.done || ticket.outcome) return undefined;
    if (this.clock.monotonic() >= ticket.deadline) {
      this.timeout(ticket);
      return undefined;
    }
    return ticket;
  }
  claim(ticket: PromptTicket<Task>, input: Task, content: string): boolean {
    if (this.find(ticket.key) !== ticket) return false;
    ticket.input = input;
    ticket.outcome = {
      status: ticket.cancelWords.includes(content.trim()) ? 'cancelled' : 'received',
    };
    if (ticket.sent) this.complete(ticket);
    return true;
  }
  private timeout(ticket: PromptTicket<Task>): void {
    if (ticket.done || ticket.outcome) return;
    ticket.outcome = { status: 'timeout' };
    this.complete(ticket);
  }
  private complete(ticket: PromptTicket<Task>): void {
    if (ticket.done) return;
    ticket.timer?.cancel();
    ticket.timer = undefined;
    if (!ticket.suspended) {
      this.publish(ticket);
      return;
    }
    if (ticket.scheduled) return;
    ticket.scheduled = true;
    this.hooks.resume(ticket.owner, () => this.publish(ticket), ticket.outcome?.status);
  }
  private publish(ticket: PromptTicket<Task>): void {
    if (ticket.done || !ticket.outcome) return;
    ticket.done = true;
    ticket.timer?.cancel();
    ticket.timer = undefined;
    ticket.signal.removeEventListener('abort', ticket.abort);
    this.entries.delete(ticket.key);
    this.owners.delete(ticket.owner);
    const input = ticket.input;
    ticket.input = undefined;
    if (ticket.outcome.status === 'failed') {
      if (input !== undefined) this.hooks.fallback(input);
      ticket.reject(ticket.outcome.error);
      return;
    }
    try {
      // Cancel input is also owned by the workflow, keeping deduplication and reply scopes alive.
      const message =
        input === undefined
          ? undefined
          : ticket.receive(input, ticket.outcome.status === 'received');
      if (ticket.outcome.status === 'received') {
        if (!message) throw new FrameworkError('INVALID_STATE', 'Prompt input is missing');
        if (message instanceof Promise) {
          message
            .then((value) => ticket.resolve({ status: 'received', message: value }))
            .catch((error: unknown) => ticket.reject(errorOf(error)));
        } else ticket.resolve({ status: 'received', message });
      } else ticket.resolve({ status: ticket.outcome.status });
    } catch (error) {
      if (input !== undefined) this.hooks.fallback(input);
      ticket.reject(errorOf(error));
    }
  }
  private cancel(ticket: PromptTicket<Task>, reason: Error, force: boolean): void {
    if (ticket.done) return;
    ticket.outcome = { status: 'failed', error: reason };
    if (force) this.publish(ticket);
    else this.complete(ticket);
  }
  // Normal handler completion has no pending prompt; avoid capturing an unused error stack.
  cancelSignal(owner: Task, signal: AbortSignal, reason: () => Error): void {
    const ticket = this.owners.get(owner);
    if (ticket?.signal === signal) this.cancel(ticket, reason(), false);
  }
  cancelOwner(owner: Task, reason: () => Error): void {
    const ticket = this.owners.get(owner);
    if (ticket) this.cancel(ticket, reason(), true);
  }
  close(reason: Error, force = false): void {
    this.closed = true;
    for (const ticket of [...this.entries.values()]) {
      this.hooks.abort(ticket.owner, reason);
      this.cancel(ticket, reason, force);
    }
  }
}
