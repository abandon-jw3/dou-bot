import {
  Command,
  Controller,
  Ctx,
  Inject,
  Injectable,
  LOGGER,
  Module,
  On,
  OnMessage,
  type MessageObservation,
  type Logger,
  type QQEventContext,
  type QQGroupBotPermissionChangeEvent,
  type QQGroupBotProactiveMsgChangeEvent,
  type QQGroupBotRecvScopeChangeEvent,
  type QQGroupMemberRoleChangeEvent,
} from 'dou-bot';

@Injectable()
export class EventCounter {
  count = 0;
}
@Controller()
class EventsController {
  constructor(
    private readonly counter: EventCounter,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @On('GROUP_BOT_RECV_SCOPE_CHANGE')
  scopeChanged(
    @Ctx()
    ctx: QQEventContext<QQGroupBotRecvScopeChangeEvent>,
  ): void {
    const data = ctx.raw.d;
    this.logger.info('群消息接收范围变更', {
      previous: data.previous_recv_msg_setting,
      current: data.recv_msg_setting,
    });
  }

  @On('GROUP_BOT_PROACTIVE_MSG_CHANGE')
  proactiveChanged(
    @Ctx()
    ctx: QQEventContext<QQGroupBotProactiveMsgChangeEvent>,
  ): void {
    const data = ctx.raw.d;
    this.logger.info('群主动消息开关变更', {
      previous: data.previous_allow_proactive_msg,
      current: data.allow_proactive_msg,
    });
  }

  @On('GROUP_BOT_PERMISSION_CHANGE')
  permissionsChanged(
    @Ctx()
    ctx: QQEventContext<QQGroupBotPermissionChangeEvent>,
  ): void {
    for (const { permission, enabled } of ctx.raw.d.changes) {
      this.logger.info('机器人管理员权限变更', { permission, enabled });
    }
  }

  @On('GROUP_MEMBER_ROLE_CHANGE')
  roleChanged(
    @Ctx()
    ctx: QQEventContext<QQGroupMemberRoleChangeEvent>,
  ): void {
    const data = ctx.raw.d;
    this.logger.info('机器人群角色变更', {
      previous: data.previous_member_role,
      current: data.member_role,
    });
    if (data.member_role !== 'admin') return;
    for (const item of data.admin_permissions ?? []) {
      this.logger.info('管理员权限快照', {
        permission: item.permission,
        authorized: item.group_authorized,
      });
    }
  }

  @On('*')
  observe(@Ctx() ctx: QQEventContext): void {
    this.logger.debug('收到事件', { eventName: ctx.eventName });
  }

  @OnMessage({ includeCommands: true, includeAttachments: true })
  countMessage(@Ctx() ctx: MessageObservation): void {
    if (!ctx.event.ambiguous) this.counter.count++;
  }

  @Command('events') count(): string {
    return `观察到 ${this.counter.count} 条消息事件。`;
  }
}
@Module({ providers: [EventCounter], controllers: [EventsController] })
export class AppModule {}
