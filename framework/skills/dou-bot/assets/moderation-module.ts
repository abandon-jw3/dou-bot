import {
  Arg,
  Command,
  Controller,
  Ctx,
  GroupManagersOnly,
  Module,
  Rest,
  resolveMentions,
} from 'dou-bot';
import type { GroupMessageContext } from 'dou-bot';

// 本例只接受一个明确的群成员提及。信息不足时，先由业务服务核验身份。
function mentionedMember(ctx: GroupMessageContext, token: string): string | undefined {
  if (ctx.mentions.some((m) => m.scope === 'all')) return;
  const { candidates, remainingArgs, ambiguous } = resolveMentions(ctx.mentions, [token]);
  const member = candidates[0];
  if (
    ambiguous ||
    candidates.length !== 1 ||
    remainingArgs.length ||
    member?.argumentIndex !== 0 ||
    member.isYou ||
    member.id === ctx.userId ||
    member.bot !== false ||
    member.memberRole !== 'member'
  )
    return;
  return member.id;
}

const targetHint = '请仅 @ 一名可确认身份的普通群成员。';

@Controller()
export class ModerationController {
  @Command('禁言')
  @GroupManagersOnly()
  async mute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0, { name: '@成员', required: true }) token: string,
    @Arg(1, { name: '时长', choices: ['30s', '10m', '15m', '2h', '7d'], default: '10m' })
    duration: string,
    @Rest() extra: string[],
  ): Promise<string> {
    if (extra.length) return '用法：/禁言 @成员 [时长]';
    const userId = mentionedMember(ctx, token);
    if (!userId) return targetHint;
    await ctx.client.muteGroupMember(ctx.groupId, userId, duration);
    return '已禁言。';
  }

  @Command('解禁')
  @GroupManagersOnly()
  async unmute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0, { name: '@成员', required: true }) token: string,
    @Rest() extra: string[],
  ): Promise<string> {
    if (extra.length) return '用法：/解禁 @成员';
    const userId = mentionedMember(ctx, token);
    if (!userId) return targetHint;
    await ctx.client.unmuteGroupMember(ctx.groupId, userId);
    return '已解除禁言。';
  }
}

@Module({ controllers: [ModerationController] })
export class ModerationModule {}
