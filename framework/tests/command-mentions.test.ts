import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Args,
  Command,
  Controller,
  Ctx,
  Module,
  Option,
  Rest,
  atUserTag,
  commandInputTag,
  commandText,
  encodeCommandArgument,
  resolveMentions,
  type MessageContext,
  type MessageMention,
} from '../src/index.js';
import { messageEvent, openTestApp } from './helpers.js';

await test('keyboard command arguments round-trip as literals while named options stay distinct', async (t) => {
  let values: unknown;
  @Controller()
  class Form {
    @Command('query')
    query(
      @Rest() rest: string[],
      @Option('page', { type: 'integer' }) page: number,
      @Option('tag') tag: string,
      @Option('detail', { type: 'boolean' }) detail: boolean,
    ) {
      values = { rest, page, tag, detail };
    }
  }
  @Module({ controllers: [Form] })
  class Root {}
  const h = await openTestApp(t, Root);
  const words = [
    '',
    '小 明',
    "O'Neil",
    'quoted"word',
    'a\\b',
    '--',
    '--tag=wrong',
    '-x',
    '-2',
    'a=b',
    '😀',
  ];
  const text = commandText(
    '/query',
    ...words,
    undefined,
    null,
    { option: 'page', value: 2 },
    { option: 'tag', value: '--quoted "tag"' },
    { option: 'detail', value: false },
    'a\r\nb',
    -12,
  );
  assert.doesNotMatch(text, /[\r\n]/u);
  await h.dispatch(messageEvent(text));
  assert.deepEqual(h.errors, []);
  assert.deepEqual(values, {
    rest: [...words, 'a b', '-12'],
    page: 2,
    tag: '--quoted "tag"',
    detail: false,
  });
  assert.equal(commandText('副本统计', 2, { option: '横版' }), '副本统计 2 --横版');
  assert.throws(() => commandText('bad name'));
  assert.throws(() => commandText('x', { option: 'y --z' }));
  assert.throws(() => encodeCommandArgument(Infinity));
});

await test('inline tags escape attributes once and never turn malformed IDs into mentions of other users', () => {
  assert.equal(atUserTag('user_1-a'), '<qqbot-at-user id="user_1-a" />');
  for (const id of ['', 'all', 'a" /><bad>', 'a b', '<@!alias>', 'u\n'])
    assert.equal(atUserTag(id), '');
  assert.equal(
    commandInputTag('选 "a&b" \\', "'label' <qqbot-at-user>\n新行"),
    '<qqbot-cmd-input text="选 &quot;a&amp;b&quot; &#92;" show="&#39;label&#39; &lt;qqbot-at-user&gt; 新行" reference="false" />',
  );
  assert.equal(
    commandInputTag('激活 ', '激活 卡密'),
    '<qqbot-cmd-input text="激活 " show="激活 卡密" reference="false" />',
  );
});

await test('structured and inline aliases share member IDs, member names, bot flags and token positions', async (t) => {
  const inputs: MessageContext[] = [];
  const argsList: string[][] = [];
  @Controller()
  class Send {
    @Command('send') read(@Ctx() ctx: MessageContext, @Args() args: string[]) {
      inputs.push(ctx);
      argsList.push(args);
    }
  }
  @Module({ controllers: [Send] })
  class Root {}
  const h = await openTestApp(t, Root);
  const mentions = [
    { id: 'bot', member_openid: 'bot-open', is_you: true, bot: true },
    { id: 'alias', member_openid: 'u', member_nickname: '小 明' },
    { member_openid: 'u', bot: false },
    { scope: 'all', is_you: true },
  ];
  await h.dispatch(
    messageEvent('<@bot-open> /send <@!bot> <@all> 20<@alias> ""', {
      scene: 'group',
      extra: { mentions },
    }),
  );
  assert.deepEqual(h.errors, []);
  const msg = inputs[0]!;
  assert.equal(msg.mentions[1]!.memberOpenId, 'u');
  assert.equal(msg.mentions[1]!.id, 'alias');
  const found = resolveMentions(msg.mentions, argsList[0]!);
  assert.equal(found.ambiguous, false);
  assert.deepEqual(found.candidates, [
    { id: 'bot-open', isYou: true, bot: true, argumentIndex: 0, offset: 0 },
    { id: 'u', isYou: false, username: '小 明', bot: false, argumentIndex: 2, offset: 2 },
  ]);
  assert.deepEqual(found.remainingArgs, ['<@all>', '20', '']);
  assert.ok(
    Object.isFrozen(found) &&
      Object.isFrozen(found.candidates) &&
      Object.isFrozen(found.candidates[0]),
  );
  assert.deepEqual(argsList[0], ['<@!bot>', '<@all>', '20<@alias>', '']);
  assert.deepEqual(resolveMentions(msg.mentions, ['20']).candidates, [
    { id: 'u', isYou: false, username: '小 明', bot: false },
  ]);
  assert.equal(resolveMentions(msg.mentions, ['<@unrelated>']).ambiguous, true);
  await h.dispatch(
    messageEvent('<@bot> /send 1', {
      scene: 'group',
      extra: {
        mentions: [...mentions, { id: 'bot', member_openid: 'someone-else' }],
      },
    }),
  );
  assert.equal(inputs.length, 1);
});

await test('colliding or contradictory aliases are flagged and stripping tokens cannot join numbers', () => {
  const first: MessageMention = { scope: 'single', id: 'a', memberOpenId: 'u', isYou: false };
  assert.ok(resolveMentions([first, { ...first, memberOpenId: 'v' }], ['<@a>']).ambiguous);
  assert.ok(resolveMentions([first, { ...first, isYou: true }], ['<@u>']).ambiguous);
  assert.ok(
    resolveMentions(
      [
        { ...first, bot: true },
        { ...first, bot: false },
      ],
      ['<@u>'],
    ).ambiguous,
  );
  assert.deepEqual(resolveMentions([first], ['1<@u>2']).remainingArgs, ['1 2']);
  assert.deepEqual(
    resolveMentions([], ['<@u><@!v>']).candidates.map((m) => [m.id, m.offset]),
    [
      ['u', 0],
      ['v', 4],
    ],
  );
});
