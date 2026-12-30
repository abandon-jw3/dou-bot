import {
  BotManager,
  type Logger,
  type QQEventContext,
  type QQGroupBotPermissionChangeEvent,
  type QQGroupBotRecvScopeChangeEvent,
  type QQGroupMemberRoleChangeEvent,
  type QQGroupAddRobotEvent,
  type QQGroupDelRobotEvent,
  type QQGroupBotProactiveMsgChangeEvent,
} from '../contracts.js';
import { isAddressId } from '../core/group-routes.js';
import { LOGGER } from '../core/logging.js';
import { Controller, Ctx, Module, On } from '../core/metadata.js';
import {
  adminFields,
  receiveOf,
  roleOf,
  roleSnapshot,
  type GroupPermissionPatch,
} from './permissions.js';
import { GroupSyncService } from './service.js';

function event(
  ctx: Pick<QQEventContext, 'appId' | 'receivedAt'>,
  data: { group_openid?: unknown; group_id?: unknown; timestamp?: unknown },
) {
  const { group_openid: primary, group_id: legacy, timestamp } = data;
  if ((primary != null && !isAddressId(primary)) || (legacy != null && !isAddressId(legacy)))
    return;
  const groupId =
    typeof primary === 'string' ? primary.trim() : typeof legacy === 'string' ? legacy.trim() : '';
  if (!groupId || (typeof legacy === 'string' && groupId !== legacy.trim())) return;
  const received = ctx.receivedAt;
  const second = Math.floor(received / 1000);
  if (
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    timestamp > second + 5
  )
    return;
  const target = { scene: 'group' as const, appId: ctx.appId, groupId };
  return { target, received, eventAt: Math.min(timestamp, second) * 1000 };
}

@Controller()
class GroupSyncController {
  constructor(private readonly sync: GroupSyncService) {}

  @On('GROUP_BOT_PROACTIVE_MSG_CHANGE')
  async proactive(@Ctx() ctx: QQEventContext<QQGroupBotProactiveMsgChangeEvent>) {
    const data = ctx.raw.d;
    if (typeof data?.allow_proactive_msg !== 'boolean') return;
    const update = event(ctx, data);
    if (update)
      await this.sync.recordProactive(
        update.target,
        data.allow_proactive_msg,
        update.received,
        update.eventAt,
      );
  }

  @On('GROUP_BOT_RECV_SCOPE_CHANGE')
  async receive(@Ctx() ctx: QQEventContext<QQGroupBotRecvScopeChangeEvent>) {
    const data = ctx.raw.d;
    const receive = receiveOf(data?.recv_msg_setting);
    if (receive) await this.change(ctx, data, { receive });
  }

  @On('GROUP_MEMBER_ROLE_CHANGE')
  async role(@Ctx() ctx: QQEventContext<QQGroupMemberRoleChangeEvent>) {
    const data = ctx.raw.d;
    const role = roleOf(data?.member_role);
    if (role)
      await this.change(
        ctx,
        data,
        roleSnapshot(
          role,
          Array.isArray(data.admin_permissions) ? data.admin_permissions : undefined,
        ),
      );
  }

  @On('GROUP_BOT_PERMISSION_CHANGE')
  async permissionsChanged(@Ctx() ctx: QQEventContext<QQGroupBotPermissionChangeEvent>) {
    const data = ctx.raw.d;
    if (!Array.isArray(data?.changes)) return;
    const patch: GroupPermissionPatch = {};
    const changes: QQGroupBotPermissionChangeEvent['changes'] = data.changes;
    for (const item of changes) {
      const field = adminFields.find((key) => key === item?.permission);
      if (field && typeof item.enabled === 'boolean') patch[field] = item.enabled;
    }
    if (Object.keys(patch).length) await this.change(ctx, data, patch);
  }

  @On('GROUP_DEL_ROBOT')
  async leave(@Ctx() ctx: QQEventContext<QQGroupDelRobotEvent>) {
    await this.membershipChanged(ctx);
  }

  @On('GROUP_ADD_ROBOT')
  async join(@Ctx() ctx: QQEventContext<QQGroupAddRobotEvent>) {
    await this.membershipChanged(ctx);
  }

  private async membershipChanged(ctx: QQEventContext) {
    const change = ctx.groupLifecycle;
    if (!change) return;
    await this.sync.recordChange(
      { scene: 'group', appId: ctx.appId, groupId: change.groupId },
      {
        lifecycle: change.kind,
        patch: { ...roleSnapshot(null, undefined), receive: null },
        received: ctx.receivedAt,
        eventAt: change.at,
      },
    );
  }

  private async change(
    ctx: Pick<QQEventContext, 'appId' | 'receivedAt'>,
    data: { group_openid?: unknown; group_id?: unknown; timestamp?: unknown },
    patch: GroupPermissionPatch,
  ) {
    const update = event(ctx, data);
    if (update)
      await this.sync.recordChange(update.target, {
        patch,
        received: update.received,
        eventAt: update.eventAt,
      });
  }
}

/** Import explicitly to observe QQ permission changes and group membership events. */
@Module({
  controllers: [GroupSyncController],
  providers: [
    {
      provide: GroupSyncService,
      inject: [BotManager, LOGGER],
      useFactory: (bots: BotManager, logger: Logger) => new GroupSyncService(bots, { logger }),
    },
  ],
  exports: [GroupSyncService],
})
export class GroupSyncModule {}
