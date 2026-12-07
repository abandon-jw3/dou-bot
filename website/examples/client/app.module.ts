import {
  Arg,
  BotManager,
  Command,
  Controller,
  Ctx,
  GroupManagersOnly,
  GroupOnly,
  Injectable,
  Module,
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
  @GroupOnly()
  @GroupManagersOnly()
  async mute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0) userId: string,
    @Arg(1) duration = '10m',
  ): Promise<string> {
    await ctx.client.muteGroupMember(ctx.groupId, userId, duration);
    const state = await ctx.client.getGroupMuteState(ctx.groupId);
    return `禁言生效人数：${state.members.length}`;
  }
}
@Module({ providers: [ProfileService], controllers: [ProfileController] })
export class AppModule {}
