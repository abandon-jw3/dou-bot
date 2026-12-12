import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestApplication } from 'dou-bot/testing';
import { ModerationModule } from './moderation-module.js';

await test('禁言使用结构化成员 ID，拒绝缺参、歧义和越权，不依赖写后查询', async (t) => {
  let queries = 0;
  const h = await createTestApplication(ModerationModule, {
    commands: { invalidInput: 'reply' },
    respond({ method, url }) {
      if (method === 'GET' && url.pathname.endsWith('/restrict_chat_setting')) {
        queries++;
        return new Response(null, { status: 503 });
      }
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const member = { member_openid: 'target', member_role: 'member', bot: false };
  let id = 0;
  const send = (content: string, mentions: unknown[], role = 'admin') =>
    h.dispatch({
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: String(++id),
        group_openid: 'group',
        author: { member_openid: 'actor', member_role: role },
        content,
        mentions,
      },
    });
  await send('/禁言', []);
  assert.match(h.messages.at(-1)!.payload.content!, /缺少必填参数/);
  await send('/禁言 <@target>', []);
  await send('/禁言 <@target> 31d', [member]);
  assert.match(h.messages.at(-1)!.payload.content!, /时长/);
  await send('/禁言 <@target> 10m <@other>', [member]);
  await send('/解禁 <@target> 多余', [member]);
  await send('/禁言 <@other>', [member]);
  await send('/禁言 <@target>', [member], 'member');
  await send('/禁言 <@target>', [{ ...member, bot: true }]);
  await send('/禁言 <@target>', [{ ...member, member_role: 'owner' }]);
  await send('/禁言 <@target> <@all>', [member, { scope: 'all', is_you: true }]);
  await send('/禁言 <@target> <@other>', [member, { ...member, member_openid: 'other' }]);
  assert.equal(h.mutes.length, 0);
  await send('<@bot> /禁言 <@target>', [{ member_openid: 'bot', is_you: true }, member]);
  assert.equal(h.messages.at(-1)?.payload.content, '已禁言。');
  await send('/解禁 <@target>', [member], 'owner');
  assert.equal(h.messages.at(-1)?.payload.content, '已解除禁言。');
  assert.deepEqual(
    h.mutes.map(({ members }) => [members[0]?.op, members[0]?.member_openid]),
    [
      ['add', 'target'],
      ['del', 'target'],
    ],
  );
  assert.equal(queries, 0);
});
