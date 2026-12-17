import type {
  Attachment,
  BotTarget,
  CanActivate,
  GuardContext,
  GuardResult,
  Type,
} from '../contracts.js';
import type { Clock } from './clock.js';
import type { EventTask } from './event-task.js';
import { FrameworkError } from './errors.js';
import { bounded, callable, isObject, isRecord } from './utils.js';

export function guardContext(
  task: EventTask,
  controller: Type,
  method: string,
  route: string,
  matchedAttachments?: readonly Attachment[],
): GuardContext {
  const event = task.event;
  if (event.kind === 'event')
    throw new FrameworkError('INVALID_STATE', 'Raw observers do not have guards');
  const base = task.contextBase();
  const scene =
    event.target.scene === 'group'
      ? {
          scene: 'group' as const,
          group: event.identity.group!,
          groupId: event.target.groupId,
          ...(event.kind !== 'message' || event.memberRole === undefined
            ? {}
            : { memberRole: event.memberRole }),
          target: task.target(event) as Extract<BotTarget, { scene: 'group' }>,
        }
      : {
          scene: 'private' as const,
          target: task.target(event) as Extract<BotTarget, { scene: 'private' }>,
        };
  return Object.freeze({
    ...base,
    state: task.contextReader({ controller: controller.name || '(anonymous)', method }),
    ...scene,
    userId: event.userId,
    user: event.identity.user,
    controller,
    method,
    route,
    ...(event.kind === 'message'
      ? {
          ...(matchedAttachments === undefined
            ? { kind: 'command' as const }
            : { kind: 'attachment' as const, matchedAttachments }),
          content: event.content,
          rawContent: event.rawContent,
          messageId: event.messageId,
          ...(event.msgIdx && { msgIdx: event.msgIdx }),
          ...(event.ark && { ark: event.ark }),
          attachments: event.attachments,
          mentions: event.mentions,
          mentionedBot: event.mentionedBot,
          faces: event.faces,
          ...(event.reference === undefined ? {} : { reference: event.reference }),
        }
      : {
          kind: 'button' as const,
          interactionId: event.interactionId,
          buttonId: event.buttonId,
          data: event.data,
        }),
  });
}

export function assertGuard(guard: unknown): asserts guard is CanActivate {
  if (!isObject(guard) || !callable(Reflect.get(guard, 'canActivate')))
    throw new FrameworkError('HANDLER_CONTRACT', 'Guard provider must implement canActivate()');
}

export async function runGuard(
  guard: CanActivate,
  context: GuardContext,
  clock: Clock,
): Promise<GuardResult> {
  context.signal.throwIfAborted();
  assertGuard(guard);
  const result: unknown = await bounded(
    Promise.resolve(guard.canActivate(context)),
    Infinity,
    context.signal,
    clock,
  );
  context.signal.throwIfAborted();
  if (typeof result === 'boolean') return result;
  if (
    !isRecord(result) ||
    result.allow !== false ||
    Object.keys(result).some((key) => key !== 'allow' && key !== 'message') ||
    (result.message !== undefined && (typeof result.message !== 'string' || !result.message.trim()))
  )
    throw new FrameworkError(
      'HANDLER_CONTRACT',
      'Guard must return boolean or { allow: false, message?: string }',
    );
  return { allow: false, ...(result.message === undefined ? {} : { message: result.message }) };
}
