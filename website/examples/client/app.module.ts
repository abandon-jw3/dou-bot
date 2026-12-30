import {
  Arg,
  BotManager,
  Command,
  Controller,
  Ctx,
  GroupManagersOnly,
  Injectable,
  Module,
  Rest,
  resolveMentions,
} from 'dou-bot';
import type { GroupMessageContext, MessageContext } from 'dou-bot';

@Injectable()
export class ProfileService {
  constructor(private readonly bots: BotManager) {}

  async describe(appId: string, signal: AbortSignal): Promise<string> {
    const client = this.bots.get(appId).client;
    const highLevel = await client.getSelf({ signal });
    const lowLevel = await client.api.getSelf({ signal });
    return `高层客户端：${highLevel.id}；底层 API：${lowLevel.id}`;
  }
}
@Controller()
class ProfileController {
  constructor(private readonly profiles: ProfileService) {}
  @Command('bot-info')
  async info(@Ctx() ctx: MessageContext): Promise<string> {
    return this.profiles.describe(ctx.appId, ctx.signal);
  }

  @Command('mute')
  @GroupManagersOnly()
  async mute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0, { name: '@成员', required: true }) token: string,
    @Arg(1, { name: '时长', choices: ['30s', '10m', '15m', '2h', '7d'], default: '10m' })
    duration: string,
    @Rest() extra: string[],
  ): Promise<string> {
    if (extra.length || ctx.mentions.some((m) => m.scope === 'all'))
      return '用法：/mute @成员 [时长]';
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
      return '请仅 @ 一名可确认身份的普通群成员。';
    await ctx.client.muteGroupMember(ctx.groupId, member.id, duration);
    return '已禁言。';
  }
}
@Module({ providers: [ProfileService], controllers: [ProfileController] })
export class AppModule {}
