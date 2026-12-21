import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { GroupRole, QQDispatch, Type } from 'dou-bot';
import { createTestApplication } from 'dou-bot/testing';
import type { TestOptions } from 'dou-bot/testing';

let sequence = 0;

export function nextId(prefix = 'docs-test'): string {
  return `${prefix}-${++sequence}`;
}

export interface MessageFixtureOptions {
  scene?: 'private' | 'group';
  user?: string;
  group?: string;
  role?: GroupRole | undefined;
  attachments?: unknown[] | undefined;
}

export function message(content: string, options: MessageFixtureOptions = {}): QQDispatch {
  const {
    scene = 'private',
    user = 'USER_OPENID',
    group = 'GROUP_OPENID',
    role,
    attachments,
  } = options;
  const id = nextId();
  return scene === 'private'
    ? {
        op: 0,
        t: 'C2C_MESSAGE_CREATE',
        d: {
          id,
          author: { user_openid: user },
          content,
          ...(attachments ? { attachments } : {}),
        },
      }
    : {
        op: 0,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id,
          group_openid: group,
          author: { member_openid: user, ...(role ? { member_role: role } : {}) },
          content,
          ...(attachments ? { attachments } : {}),
        },
      };
}

export async function setup(t: TestContext, module: Type, options: TestOptions = {}) {
  const bot = await createTestApplication(module, {
    ...options,
    commands: { prefix: '/', invalidInput: 'reply', ...options.commands },
  });
  t.after(() => bot.app.close());
  await bot.app.start();
  return bot;
}

export async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('等待文档示例超时');
    await delay(1);
  }
}
