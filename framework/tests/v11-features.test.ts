import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Arg,
  Attachments,
  Command,
  ContextValue,
  Controller,
  createContextKey,
  Ctx,
  GroupOnly,
  image,
  Injectable,
  keyboard,
  markdown,
  Module,
  OnAttachment,
  OnButton,
  QQApi,
  QQClient,
  Route,
  Slot,
  button,
} from '../src/index.js';
import type {
  Attachment,
  CallbackButtonOptions,
  ContextMiddleware,
  GroupButtonContext,
  MessageContext,
  MiddlewareContext,
  SendOptions,
} from '../src/index.js';
import { createTestApplication } from '../src/testing/index.js';

class BusinessError extends Error {}
class AppSettings {
  constructor(readonly tag: string) {}
}
const SCOPE = createContextKey<string>('scope');

await test('v1.1: button passive reply, pattern/multi routes, @Route, Slot-before-Arg, global modules, app providers/middlewares, and onHandlerError', async (t) => {
  @Injectable()
  class SharedService {
    constructor(readonly settings: AppSettings) {}
  }

  @Module({ global: true, providers: [SharedService], exports: [SharedService] })
  class GlobalInfraModule {}

  @Injectable()
  class GlobalMiddleware implements ContextMiddleware {
    prepare(ctx: MiddlewareContext): void {
      ctx.state.set(SCOPE, `${ctx.appId}:${ctx.userId}`);
    }
  }

  @Controller()
  @GroupOnly()
  class FeatureController {
    constructor(private readonly shared: SharedService) {}

    @Command(['本周战功', '上周战功'], { description: '战功榜' })
    merit(
      @Route() route: string,
      @Slot('server', { choices: ['梦江南', '唯满侠'] }) server: string | undefined,
      @Arg(0, { name: '角色名' }) name: string | undefined,
      @Arg(1, { name: '页码', type: 'integer', min: 1, default: 1 }) page: number,
      @ContextValue(SCOPE) scope: string,
    ): string {
      return `${this.shared.settings.tag}|${route}|${server ?? '-'}|${name ?? '-'}|${page}|${scope}`;
    }

    @Command('报错')
    fail(@Arg(0) kind?: string): string {
      if (kind === 'biz') throw new BusinessError('业务提示');
      throw new Error('secret internal crash');
    }

    @OnButton(/^dps-/)
    dps(@Route() buttonId: string, @Ctx() ctx: GroupButtonContext) {
      return markdown(`点击:${buttonId}:${ctx.data}`);
    }

    @OnAttachment({ extension: 'txt' })
    doc(@Attachments({ maxCount: 1 }) files: readonly Attachment[]): string {
      return files[0]?.filename ?? '';
    }
  }

  @Module({
    imports: [GlobalInfraModule],
    controllers: [FeatureController],
    providers: [GlobalMiddleware],
  })
  class AppModule {}

  const bot = await createTestApplication(AppModule, {
    commands: { prefix: '', invalidInput: 'reply' },
    providers: [{ provide: AppSettings, useValue: new AppSettings('v11') }],
    middlewares: [GlobalMiddleware],
    onHandlerError: (error) => {
      if (error instanceof BusinessError) return { reply: error.message, report: false };
      return { reply: '查询失败，请稍后重试。', report: true };
    },
  });
  t.after(() => bot.app.close());
  await bot.app.start();

  // Slot matched before positional @Arg: unordered server + name + page both bind identically.
  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm1',
      group_openid: 'g1',
      author: { member_openid: 'u1' },
      content: '本周战功 小明 梦江南 2',
    },
  });
  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm2',
      group_openid: 'g1',
      author: { member_openid: 'u1' },
      content: '上周战功 梦江南 小明 3',
    },
  });
  assert.equal(bot.messages[0]?.payload.content, 'v11|本周战功|梦江南|小明|2|offline-app:u1');
  assert.equal(bot.messages[1]?.payload.content, 'v11|上周战功|梦江南|小明|3|offline-app:u1');

  // onHandlerError: BusinessError replies silently without reporting; technical error replies and reports.
  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'm3', group_openid: 'g1', author: { member_openid: 'u1' }, content: '报错 biz' },
  });
  assert.equal(bot.messages[2]?.payload.content, '业务提示');
  assert.equal(bot.errors.length, 0);

  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'm4', group_openid: 'g1', author: { member_openid: 'u1' }, content: '报错 tech' },
  });
  assert.equal(bot.messages[3]?.payload.content, '查询失败，请稍后重试。');
  assert.equal(bot.errors.length, 1);

  // @OnButton RegExp route + automatic passive reply with event_id.
  await bot.dispatch({
    op: 0,
    t: 'INTERACTION_CREATE',
    id: 'INTERACTION_CREATE:evt-42',
    d: {
      id: 'int-1',
      chat_type: 1,
      group_openid: 'g1',
      group_member_openid: 'u1',
      data: { resolved: { button_id: 'dps-3', button_data: 'set=1' } },
    },
  });
  assert.equal(bot.messages[4]?.payload.event_id, 'INTERACTION_CREATE:evt-42');
  assert.equal(bot.messages[4]?.payload.msg_type, 2);
  assert.equal(bot.messages[4]?.payload.markdown?.content, '点击:dps-3:set=1');
  assert.equal(bot.errors.length, 1);

  // PARAMETER_PARSE under invalidInput='report' stays silent instead of entering onHandlerError.
  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm5',
      group_openid: 'g1',
      author: { member_openid: 'u1' },
      content: '',
      attachments: [
        { url: 'https://example.invalid/a.txt', filename: 'a.txt' },
        { url: 'https://example.invalid/b.txt', filename: 'b.txt' },
      ],
    },
  });
  assert.equal(bot.messages.length, 5);
  assert.equal(bot.errors.length, 2);
});

await test('regression: facade instanceof, reply/button validation, and onHandlerError context/reply/contract handling', async (t) => {
  const FAIL_KEY = createContextKey<string>('fail-key');

  @Injectable()
  class FailingLoader implements ContextMiddleware {
    prepare(ctx: MiddlewareContext): void {
      ctx.state.provide(FAIL_KEY, () => Promise.reject(new BusinessError('角色未绑定')));
    }
  }

  @Controller()
  class CheckController {
    @Command('ctx-fail')
    ctxFail(@ContextValue(FAIL_KEY) value: string): string {
      return value;
    }

    @Command('reply-fail')
    async replyFail(@Ctx() ctx: MessageContext): Promise<void> {
      assert.equal(ctx.client instanceof QQClient, true);
      assert.equal(ctx.client.api instanceof QQApi, true);
      await ctx.reply(image(new Uint8Array(0)));
    }
  }

  @Module({ controllers: [CheckController], providers: [FailingLoader] })
  class CheckModule {}

  let badDecision = false;
  const bot = await createTestApplication(CheckModule, {
    middlewares: [FailingLoader],
    onHandlerError: (error, ctx) => {
      if (badDecision) return { message: 'wrong-key', report: false } as never;
      if (error instanceof BusinessError) return { reply: error.message, report: false };
      return { reply: `兜底:${ctx.replied}`, report: true };
    },
  });
  t.after(() => bot.app.close());
  await bot.app.start();
  assert.equal(bot.app.client instanceof QQClient, true);
  assert.equal(bot.app.client.api instanceof QQApi, true);

  // Misspelled button permission key is rejected before HTTP instead of downgrading to everyone.
  await assert.rejects(
    bot.app.client.sendMessage(
      { scene: 'group', groupId: 'g1' },
      markdown('hi', {
        keyboard: keyboard([
          [
            button.callback('ban', '封禁', '', {
              permision: { type: 'managers' },
            } as unknown as CallbackButtonOptions),
          ],
        ]),
      }),
    ),
    { code: 'HANDLER_CONTRACT' },
  );

  // Invalid SendOptions.reply is rejected synchronously at client boundary.
  await assert.rejects(
    bot.app.client.sendMessage({ scene: 'private', userId: 'u1' }, 'hi', {
      reply: { messageId: 'm1', sequence: 0 },
    }),
    { code: 'HANDLER_CONTRACT' },
  );
  await assert.rejects(
    bot.app.client.sendMessage({ scene: 'private', userId: 'u1' }, 'hi', {
      reply: { messageId: 'm1', sequence: 1, eventId: 'e1' } as unknown as NonNullable<
        SendOptions['reply']
      >,
    }),
    { code: 'HANDLER_CONTRACT' },
  );
  assert.equal(bot.errors.length, 3);

  // @ContextValue rejection suppressed via { report: false } does not enter onError.
  await bot.dispatch({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'cf-1', author: { user_openid: 'u1' }, content: '/ctx-fail' },
  });
  assert.equal(bot.messages[0]?.payload.content, '角色未绑定');
  assert.equal(bot.errors.length, 3);

  // Failed ctx.reply() rolls back manualReplies so onHandlerError sees replied=false and sends fallback.
  await bot.dispatch({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'rf-1', author: { user_openid: 'u1' }, content: '/reply-fail' },
  });
  assert.equal(bot.messages[1]?.payload.content, '兜底:false');
  const afterReplyFail = bot.errors.length;
  assert.ok(afterReplyFail >= 4);

  // Malformed onHandlerError return object reports HANDLER_CONTRACT and preserves original error report.
  badDecision = true;
  await bot.dispatch({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'cf-2', author: { user_openid: 'u1' }, content: '/ctx-fail' },
  });
  assert.equal(bot.errors.length, afterReplyFail + 2);
});

await test('invalid local ACK can be corrected and errors on buttons without event IDs use the hint delivery policy', async (t) => {
  @Controller()
  class Buttons {
    @OnButton('check') async check(@Ctx() ctx: GroupButtonContext) {
      await assert.rejects(ctx.ack(99 as never), { code: 'HANDLER_CONTRACT' });
      await ctx.ack(0);
      await ctx.ack(0);
      throw new BusinessError('business failure');
    }
  }
  @Module({ controllers: [Buttons] })
  class Root {}
  const h = await createTestApplication(Root, {
    interactions: { acknowledge: 'manual' },
    onHandlerError: () => ({ report: false, reply: 'try again' }),
  });
  t.after(() => h.app.close());
  await h.app.start();
  await h.dispatch({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'interaction',
      chat_type: 1,
      group_openid: 'g',
      group_member_openid: 'u',
      data: { resolved: { button_id: 'check' } },
    },
  });
  assert.deepEqual(h.acknowledgments, [{ interactionId: 'interaction', code: 0 }]);
  assert.equal(h.messages[0]?.payload.content, 'try again');
  assert.equal(h.messages[0]?.payload.event_id, undefined);
  assert.deepEqual(
    h.errors.map((e) => e.context.phase),
    ['interaction-ack'],
  );
});

await test('a stalled handler error hook expires independently of shutdown and preserves the original error', async (t) => {
  @Controller()
  class Errors {
    @Command('fail') fail() {
      throw new BusinessError('original');
    }
  }
  @Module({ controllers: [Errors] })
  class Root {}
  const h = await createTestApplication(Root, {
    execution: { errorHandlerTimeoutMs: 15 },
    onHandlerError: () => new Promise<never>(() => {}),
  });
  t.after(() => h.app.close());
  await h.app.start();
  await h.dispatch({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'timeout', content: '/fail', author: { id: 'u' } },
  });
  assert.deepEqual(h.errors.map((e) => e.error.message).sort(), [
    'onHandlerError timed out',
    'original',
  ]);
  assert.equal(h.messages.length, 0);
});
