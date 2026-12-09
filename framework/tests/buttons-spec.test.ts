import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Controller,
  Ctx,
  FrameworkError,
  Module,
  OnButton,
  button,
  keyboard,
  markdown,
} from '../src/index.js';
import type {
  ButtonOptions,
  CallbackButtonOptions,
  CommandButtonOptions,
  GroupButtonContext,
  InteractionAckCode,
  KeyboardOptions,
  QQMessagePayload,
} from '../src/index.js';
import { encodeKeyboard } from '../src/message/index.js';
import { createTestApplication } from '../src/testing/index.js';

@Module({})
class EmptyModule {}

await test('keyboard enforces 1..5 row limit, supports font_size=small, styles 0..4, group_id, unsupport_tips, command modal/reply/anchor, and custom link schemes', async (t) => {
  const bot = await createTestApplication(EmptyModule);
  t.after(() => bot.app.close());
  await bot.app.start();

  // 1. All 3 keyboard() call forms support style.fontSize = 'small'.
  const btnA = button.callback('choice_a', '选项 A', 'a', {
    groupId: 'daily_choice',
    visitedLabel: '已选择',
    style: 'danger',
    unsupportTips: '当前客户端版本不支持此按钮',
  });
  const btnB = button.callback('choice_b', '选项 B', 'b', {
    groupId: 'daily_choice',
    visitedLabel: '已选择',
    style: 'filled',
    unsupportTips: '当前客户端版本不支持此按钮',
  });
  const btnPurple = button.callback('choice_c', '图标', 'c', { style: 2 });
  const btnScheme = button.link('打开名片', 'mqqapi://card/show_pslcard?card_type=group&uin=10001');
  const btnCmd = button.command('确认提交', '/submit', {
    enter: true,
    reply: true,
    modal: {
      content: '确认要提交吗？',
      confirmText: '立即提交',
      cancelText: '再想想',
    },
  });
  const btnAnchor = button.command('上传截图', '/upload', {
    anchor: 'image-picker',
    unsupportTips: '请升级手机QQ',
  });

  assert.deepEqual(
    encodeKeyboard(keyboard([[btnA, btnB]], { style: { fontSize: 'small' } })),
    encodeKeyboard(keyboard([btnA, btnB], 2, { style: { fontSize: 'small' } })),
  );
  assert.equal(
    encodeKeyboard(keyboard([btnA, btnB], { style: { fontSize: 'small' } })).content.style
      ?.font_size,
    'small',
  );

  await bot.app.client.sendMessage(
    { scene: 'group', groupId: 'g-1' },
    markdown('**按钮全能力**', {
      keyboard: keyboard(
        [
          [btnA, btnB, btnPurple],
          [btnScheme, btnCmd, btnAnchor],
        ],
        {
          style: { fontSize: 'small' },
        },
      ),
    }),
  );

  const sent = bot.messages[0]?.payload;
  assert.equal(sent?.msg_type, 2);
  const content = sent?.keyboard?.content;
  assert.deepEqual(content?.style, { font_size: 'small' });

  const row1 = content?.rows[0]?.buttons;
  assert.equal(row1?.[0]?.group_id, 'daily_choice');
  assert.equal(row1?.[0]?.render_data.style, 3);
  assert.equal(row1?.[0]?.action.unsupport_tips, '当前客户端版本不支持此按钮');
  assert.equal(row1?.[1]?.group_id, 'daily_choice');
  assert.equal(row1?.[1]?.render_data.style, 4);
  assert.equal(row1?.[2]?.render_data.style, 2);
  assert.equal(row1?.[2]?.action.unsupport_tips, '');

  const row2 = content?.rows[1]?.buttons;
  assert.equal(row2?.[0]?.action.type, 0);
  assert.equal(row2?.[0]?.action.data, 'mqqapi://card/show_pslcard?card_type=group&uin=10001');
  assert.equal(row2?.[1]?.action.type, 2);
  assert.equal(row2?.[1]?.action.enter, true);
  assert.equal(row2?.[1]?.action.reply, true);
  assert.deepEqual(row2?.[1]?.action.modal, {
    content: '确认要提交吗？',
    confirm_text: '立即提交',
    cancel_text: '再想想',
  });
  assert.equal(row2?.[2]?.action.anchor, 1);
  assert.equal(row2?.[2]?.action.unsupport_tips, '请升级手机QQ');
});

await test('keyboard and raw QQApi reject >5 rows, invalid schemes, non-callback group_id, >4-char modal buttons, and command fields on non-command actions', async (t) => {
  let requests = 0;
  const bot = await createTestApplication(EmptyModule, {
    respond() {
      requests++;
      return undefined;
    },
  });
  t.after(() => bot.app.close());
  await bot.app.start();
  requests = 0;

  const contractError = (error: unknown) =>
    error instanceof FrameworkError && error.code === 'HANDLER_CONTRACT';

  // >5 rows rejected in both flat default (6 buttons -> 6 rows) and explicit 6 rows.
  const sixButtons = Array.from({ length: 6 }, (_, i) => button.callback(`b-${i}`, `B${i}`));
  await assert.rejects(
    bot.app.client.sendMessage(
      { scene: 'group', groupId: 'g-1' },
      markdown('too-tall', { keyboard: keyboard(sixButtons) }),
    ),
    contractError,
  );
  // Same 6 buttons laid out 2 per row -> 3 rows succeeds!
  assert.equal(encodeKeyboard(keyboard(sixButtons, 2)).content.rows.length, 3);

  // Invalid keyboard fontSize, invalid button style, groupId on non-callback, modal >4 chars, dangerous schemes.
  assert.throws(
    () =>
      keyboard([sixButtons[0]!], { style: { fontSize: 'large' } } as unknown as KeyboardOptions),
    contractError,
  );
  assert.throws(
    () =>
      encodeKeyboard(
        keyboard([
          [button.callback('s', 'S', '', { style: 5 } as unknown as CallbackButtonOptions)],
        ]),
      ),
    contractError,
  );
  assert.throws(
    () =>
      encodeKeyboard(
        keyboard([
          [button.link('L', 'https://example.com', { groupId: 'g' } as unknown as ButtonOptions)],
        ]),
      ),
    contractError,
  );
  assert.throws(
    () =>
      button.command('C', '/cmd', {
        modal: { content: '提示', confirmText: '五个中文字' },
      }),
    contractError,
  );
  assert.throws(
    () => button.command('C', '/cmd', { anchor: 2 } as unknown as CommandButtonOptions),
    contractError,
  );
  for (const unsafeUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>',
    'vbscript:msgbox',
    'file:///etc/passwd',
    'https://user:pass@example.com/secret',
  ]) {
    assert.throws(() => encodeKeyboard(keyboard([[button.link('Bad', unsafeUrl)]])), contractError);
  }

  // Raw QQApi validation checks (>5 rows, group_id on type=2, modal on type=1, style=5).
  const baseBtn = {
    id: 'b1',
    render_data: { label: 'OK' },
    action: { type: 1, data: '', permission: { type: 2 } },
  };
  for (const invalidRaw of [
    {
      msg_type: 2,
      markdown: { content: 'hi' },
      keyboard: {
        content: {
          rows: Array.from({ length: 6 }, (_, i) => ({
            buttons: [{ ...baseBtn, id: `id-${i}` }],
          })),
        },
      },
    },
    {
      msg_type: 2,
      markdown: { content: 'hi' },
      keyboard: {
        content: {
          rows: [
            {
              buttons: [
                {
                  group_id: 'grp',
                  render_data: { label: 'Cmd' },
                  action: { type: 2, data: '/run', permission: { type: 2 } },
                },
              ],
            },
          ],
        },
      },
    },
    {
      msg_type: 2,
      markdown: { content: 'hi' },
      keyboard: {
        content: {
          rows: [
            {
              buttons: [
                {
                  id: 'b1',
                  render_data: { label: 'Cb' },
                  action: {
                    type: 1,
                    data: '',
                    modal: { content: 'wrong-type' },
                    permission: { type: 2 },
                  },
                },
              ],
            },
          ],
        },
      },
    },
    {
      msg_type: 2,
      markdown: { content: 'hi' },
      keyboard: {
        content: {
          rows: [{ buttons: [{ ...baseBtn, render_data: { label: 'S', style: 5 } }] }],
        },
      },
    },
  ]) {
    await assert.rejects(
      bot.app.client.api.sendGroupMessage('g-1', invalidRaw as unknown as QQMessagePayload),
      contractError,
    );
  }
  assert.equal(requests, 0);
});

await test('GroupButtonContext exposes groupId & timestamp and ack validates InteractionAckCode 0..5', async (t) => {
  const captured: { groupId: string; timestamp: number | undefined }[] = [];

  @Controller()
  class AckController {
    @OnButton(/^ack-/)
    async onAck(@Ctx() ctx: GroupButtonContext): Promise<void> {
      captured.push({ groupId: ctx.groupId, timestamp: ctx.timestamp });
      const code = Number(ctx.data) as InteractionAckCode;
      await ctx.ack(code);
    }
  }
  @Module({ controllers: [AckController] })
  class AckModule {}

  const bot = await createTestApplication(AckModule, {
    interactions: { acknowledge: 'manual' },
  });
  t.after(() => bot.app.close());
  await bot.app.start();

  for (const code of [0, 1, 2, 3, 4, 5] as const) {
    await bot.dispatch({
      op: 0,
      t: 'INTERACTION_CREATE',
      id: `INTERACTION_CREATE:e-${code}`,
      d: {
        id: `int-${code}`,
        type: 11,
        chat_type: 1,
        timestamp: '2026-11-14T22:38:45+08:00',
        group_openid: 'group-btn-1',
        group_member_openid: 'member-btn-1',
        data: { resolved: { button_id: `ack-${code}`, button_data: String(code) } },
      },
    });
  }

  assert.equal(captured.length, 6);
  assert.equal(captured[0]?.groupId, 'group-btn-1');
  assert.equal(captured[0]?.timestamp, Date.parse('2026-11-14T22:38:45+08:00'));
  assert.deepEqual(
    bot.acknowledgments.map((item) => item.code),
    [0, 1, 2, 3, 4, 5],
  );
  assert.equal(bot.errors.length, 0);

  // Code 6 is rejected with HANDLER_CONTRACT.
  await bot.dispatch({
    op: 0,
    t: 'INTERACTION_CREATE',
    id: 'INTERACTION_CREATE:e-6',
    d: {
      id: 'int-6',
      type: 11,
      chat_type: 1,
      group_openid: 'group-btn-1',
      group_member_openid: 'member-btn-1',
      data: { resolved: { button_id: 'ack-6', button_data: '6' } },
    },
  });
  assert.equal(bot.errors.length, 1);
  assert.equal((bot.errors[0]?.error as FrameworkError).code, 'HANDLER_CONTRACT');
  await assert.rejects(
    bot.app.client.api.acknowledgeInteraction('int-bad', 6 as InteractionAckCode),
    { code: 'HANDLER_CONTRACT' },
  );
});
