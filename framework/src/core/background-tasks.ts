import { BackgroundTasks } from '../background.js';
import type {
  BackgroundSchedule,
  BackgroundTask,
  BackgroundTaskContext,
  BackgroundTaskOptions,
  BackgroundTaskSnapshot,
  BackgroundTasksSnapshot,
} from '../background.js';
import type { Diagnostics } from '../diagnostics/observer.js';
import type { Logger } from '../contracts.js';
import type { Clock, Timer } from './clock.js';
import { everyDense, integer, keys } from './config-validation.js';
import { FrameworkError } from './errors.js';

const MAX_TIMER = 2_147_483_647;

function checkSchedule(schedule: BackgroundSchedule): BackgroundSchedule {
  if (!schedule || typeof schedule !== 'object')
    throw new FrameworkError('CONFIG', 'Expected a background task schedule');
  if ('intervalMs' in schedule) {
    keys(schedule, ['intervalMs', 'initialDelayMs', 'cadence'], 'interval schedule');
    if (schedule.intervalMs === undefined)
      throw new FrameworkError('CONFIG', 'Missing task interval');
    const intervalMs = integer(schedule.intervalMs, 0, 'intervalMs');
    const initialDelayMs = integer(schedule.initialDelayMs, intervalMs, 'initialDelayMs', 0);
    if (
      schedule.cadence !== undefined &&
      schedule.cadence !== 'rate' &&
      schedule.cadence !== 'delay'
    )
      throw new FrameworkError('CONFIG', 'Invalid interval cadence');
    return { intervalMs, initialDelayMs, cadence: schedule.cadence ?? 'delay' };
  } else if ('delayMs' in schedule) {
    keys(schedule, ['delayMs'], 'one-off schedule');
    if (schedule.delayMs === undefined) throw new FrameworkError('CONFIG', 'Missing task delay');
    return { delayMs: integer(schedule.delayMs, 0, 'delayMs', 0) };
  } else {
    keys(schedule, ['nextAt'], 'calendar schedule');
    if (typeof schedule.nextAt !== 'function')
      throw new FrameworkError('CONFIG', 'Expected a nextAt function');
    return { nextAt: schedule.nextAt };
  }
}

function settings(input: BackgroundTaskOptions): BackgroundTaskOptions {
  keys(input, ['schedule', 'run', 'retry'], 'background task');
  if (typeof input.run !== 'function')
    throw new FrameworkError('CONFIG', 'Expected a background task function');
  const options = { schedule: checkSchedule(input.schedule), run: input.run };
  if (input.retry === undefined) return options;
  const retry = input.retry;
  keys(retry, ['delaysMs', 'shouldRetry'], 'background retry');
  if (
    !Array.isArray(retry.delaysMs) ||
    !retry.delaysMs.length ||
    retry.delaysMs.length > 10 ||
    !everyDense(
      retry.delaysMs,
      (ms) => typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER,
    ) ||
    typeof retry.shouldRetry !== 'function'
  )
    throw new FrameworkError('CONFIG', 'Expected a retry predicate and 1 to 10 positive delays');
  return {
    ...options,
    retry: { delaysMs: [...(retry.delaysMs as readonly number[])], shouldRetry: retry.shouldRetry },
  };
}

interface TaskServices {
  readonly logger: Logger;
  readonly observer: Diagnostics | undefined;
}

class Job {
  private state: BackgroundTaskSnapshot['state'] = 'pending';
  private timer: Timer | undefined;
  private current: Promise<void> | undefined;
  private controller: AbortController | undefined;
  private slot = 0;
  private scheduledAt = 0;
  private nextRunAt: number | undefined;
  private started = 0;
  private runs = 0;
  private retries = 0;
  private failures = 0;
  private lastStartedAt: number | undefined;
  private lastFinishedAt: number | undefined;
  private lastDurationMs: number | undefined;
  private lastOutcome: BackgroundTaskSnapshot['lastOutcome'];

  constructor(
    private readonly name: string,
    private readonly clock: Clock,
    // A retained task handle must not keep an application or its callback closure alive.
    private work: (TaskServices & { options: BackgroundTaskOptions }) | undefined,
  ) {}

  start() {
    if (!this.work || this.state !== 'pending') return;
    this.plan(true);
  }

  private plan(first: boolean) {
    if (!this.work) return;
    const { schedule } = this.work.options;
    const now = this.clock.wallTime();
    const mono = this.clock.monotonic();
    if ('nextAt' in schedule) {
      const after = first ? now : Math.max(now, this.scheduledAt);
      let at: number | undefined;
      try {
        at = schedule.nextAt(after);
        if (at !== undefined && (!Number.isSafeInteger(at) || at <= after)) {
          // JavaScript callers may accidentally provide an asynchronous planner.
          void Promise.resolve(at).catch(() => {});
          throw new RangeError();
        }
      } catch {
        if (!this.work) return;
        this.failures++;
        const { logger } = this.work;
        this.work = undefined;
        this.state = 'failed';
        logger.warn('Invalid background task schedule', { task: this.name });
        return;
      }
      if (!this.work) return;
      if (at === undefined) {
        this.work = undefined;
        this.state = this.lastOutcome === 'error' ? 'failed' : 'completed';
        return;
      }
      this.scheduledAt = at;
      this.arm(at, true, 1);
      return;
    }

    if ('delayMs' in schedule) {
      if (!first) {
        this.work = undefined;
        this.state = this.lastOutcome === 'error' ? 'failed' : 'completed';
        return;
      }
      this.slot = mono + schedule.delayMs;
    } else if (first) this.slot = mono + (schedule.initialDelayMs ?? schedule.intervalMs);
    else if (schedule.cadence === 'rate') {
      const missed = Math.max(0, Math.floor((mono - this.slot) / schedule.intervalMs));
      this.slot += (missed + 1) * schedule.intervalMs;
    } else this.slot = mono + schedule.intervalMs;
    this.scheduledAt = now + Math.ceil(this.slot - mono);
    this.arm(this.slot, false, 1);
  }

  // A calendar deadline can move relative to monotonic time. Never fire early
  // after a wall-clock correction or overflow Node's maximum timer delay.
  private arm(due: number, calendar: boolean, attempt: number) {
    this.state = attempt > 1 ? 'retrying' : 'scheduled';
    this.nextRunAt = calendar
      ? due
      : this.clock.wallTime() + Math.max(0, Math.ceil(due - this.clock.monotonic()));
    const remaining = () => due - (calendar ? this.clock.wallTime() : this.clock.monotonic());
    const wait = () => {
      this.timer = this.clock.timeout(
        () => {
          this.timer = undefined;
          if (!this.work) return;
          if (remaining() > 0) return wait();
          this.nextRunAt = undefined;
          this.controller = new AbortController();
          const context = Object.freeze({
            attempt,
            scheduledAt: this.scheduledAt,
            signal: this.controller.signal,
          });
          // Set current before invoking user code, including synchronously thrown errors.
          this.current = Promise.resolve().then(() => this.execute(context));
        },
        Math.max(1, Math.min(MAX_TIMER, Math.ceil(remaining()))),
      );
      this.timer.unref();
    };
    wait();
  }

  private async execute(context: BackgroundTaskContext) {
    if (!this.work) {
      this.state = 'stopped';
      this.current = undefined;
      this.controller = undefined;
      return;
    }
    const { observer, logger, options } = this.work;
    const span = observer?.start('background.run', observer.root());
    this.state = 'running';
    this.started = this.clock.monotonic();
    this.lastStartedAt = this.clock.wallTime();
    this.runs++;
    if (context.attempt > 1) this.retries++;
    let retryIn: number | undefined;
    let failed = false;
    try {
      await options.run(context);
    } catch (error) {
      if (this.work) {
        failed = true;
        this.failures++;
        const retry = options.retry;
        const delay = retry?.delaysMs[context.attempt - 1];
        if (retry && delay !== undefined) {
          try {
            const decision: unknown = retry.shouldRetry(error, context);
            if (decision === true) retryIn = delay;
            else if (typeof decision !== 'boolean') void Promise.resolve(decision).catch(() => {});
          } catch {
            // A faulty policy cannot make replay safe.
          }
        }
        if (retryIn === undefined)
          logger.warn('Background task failed', { task: this.name, attempt: context.attempt });
      }
    }
    this.lastFinishedAt = this.clock.wallTime();
    this.lastDurationMs = Math.max(0, this.clock.monotonic() - this.started);
    this.lastOutcome = !this.work ? 'cancelled' : failed ? 'error' : 'success';
    span?.end(this.lastOutcome);
    this.current = undefined;
    this.controller = undefined;
    if (!this.work) this.state = 'stopped';
    else if (retryIn !== undefined)
      this.arm(this.clock.monotonic() + retryIn, false, context.attempt + 1);
    else this.plan(false);
  }

  stop(): Promise<void> {
    if (this.work) {
      this.work = undefined;
      this.timer?.cancel();
      this.timer = undefined;
      this.nextRunAt = undefined;
      this.state = this.current ? 'draining' : 'stopped';
      this.controller?.abort();
    }
    return this.current ?? Promise.resolve();
  }

  snapshot(): BackgroundTaskSnapshot {
    return Object.freeze({
      name: this.name,
      state: this.state,
      runs: this.runs,
      failures: this.failures,
      retries: this.retries,
      ...(this.lastStartedAt === undefined ? {} : { lastStartedAt: this.lastStartedAt }),
      ...(this.lastFinishedAt === undefined ? {} : { lastFinishedAt: this.lastFinishedAt }),
      ...(this.lastDurationMs === undefined ? {} : { lastDurationMs: this.lastDurationMs }),
      ...(this.lastOutcome === undefined ? {} : { lastOutcome: this.lastOutcome }),
      ...(this.state === 'running' || this.state === 'draining'
        ? { runningMs: Math.max(0, this.clock.monotonic() - this.started) }
        : {}),
      ...(this.nextRunAt === undefined ? {} : { nextRunAt: this.nextRunAt }),
    });
  }
}

export class ApplicationTasks extends BackgroundTasks {
  private readonly jobs = new Map<string, Job>();
  private ready = false;
  private services: TaskServices | undefined;

  constructor(
    private readonly clock: Clock,
    logger: Logger,
    observer?: Diagnostics,
  ) {
    super();
    this.services = { logger, observer };
  }

  get size() {
    return this.jobs.size;
  }

  schedule(name: string, options: BackgroundTaskOptions): BackgroundTask {
    if (!this.services) throw new FrameworkError('INVALID_STATE', 'Application tasks are stopping');
    if (
      typeof name !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(name) ||
      this.jobs.size >= 256 ||
      this.jobs.has(name)
    )
      throw new FrameworkError(
        'CONFIG',
        'Expected a unique static task name (maximum 256 tasks per application)',
      );
    const job = new Job(name, this.clock, { ...this.services, options: settings(options) });
    this.jobs.set(name, job);
    if (this.ready) job.start();
    return Object.freeze({ stop: () => job.stop(), snapshot: () => job.snapshot() });
  }

  start() {
    if (!this.services) return;
    this.ready = true;
    for (const job of this.jobs.values()) job.start();
  }

  stop(): Promise<void> {
    this.services = undefined;
    return Promise.all([...this.jobs.values()].map((job) => job.stop())).then(() => undefined);
  }

  snapshot(): BackgroundTasksSnapshot {
    const tasks = Object.freeze(Array.from(this.jobs.values(), (job) => job.snapshot()));
    return Object.freeze({
      running: tasks.filter((task) => task.state === 'running' || task.state === 'draining').length,
      draining: tasks.filter((task) => task.state === 'draining').length,
      tasks,
    });
  }
}
