import * as runtime from '../src/index.js';

// Diagnostics: readonly batches/snapshots and closed stage vocabulary.
const diagnosticOptions: runtime.DiagnosticsOptions = {
  enabled: true,
  traceSampleRate: 0.01,
  onSpans(spans, signal) {
    signal.throwIfAborted();
    // @ts-expect-error Export batches are readonly.
    spans[0] = spans[0]!;
    if (spans[0]) {
      // @ts-expect-error Trace identifiers cannot be mutated.
      spans[0].traceId = 'modified';
    }
  },
};
void diagnosticOptions;
// @ts-expect-error Stage names are a fixed framework vocabulary.
const customStage: runtime.DiagnosticsStage = 'business.any-user-value';
void customStage;
function readDiagnostics(app: runtime.Application): number {
  const snapshot = app.diagnostics.snapshot();
  // @ts-expect-error Snapshot metrics are readonly.
  snapshot.metrics[0] = snapshot.metrics[0]!;
  return snapshot.activeSpans;
}
void readDiagnostics;

// Transport options: webhook fields cannot leak into WS options.
// @ts-expect-error Webhook verification deadlines are not WS options.
const wsVerificationOptions: runtime.WsTransportOptions = { type: 'ws', verifyTimeoutMs: 1000 };
void wsVerificationOptions;

// Context middleware & ContextKey invariance.
const contextText = runtime.createContextKey<string>('text');
const contextNumber = runtime.createContextKey<number>('number');
const contextMiddleware: runtime.ContextMiddleware = {
  prepare(ctx) {
    ctx.state.set(contextText, 'ready');
    ctx.state.provide(contextNumber, async (signal) => {
      signal.throwIfAborted();
      await Promise.resolve();
      return 1;
    });
    // @ts-expect-error Middleware does not send messages.
    void ctx.reply;
    // @ts-expect-error Keys retain invariant value types.
    ctx.state.set(contextText, 1);
    // @ts-expect-error Lazy values must agree with the key type.
    ctx.state.provide(contextNumber, () => 'wrong');
  },
};
void contextMiddleware;
// @ts-expect-error Tokens can only be created by the factory.
runtime.ContextValue({});
// @ts-expect-error Providers are selected by tokens, not instances.
runtime.UseMiddleware(contextMiddleware);
// @ts-expect-error Context Key values are invariant.
const wrongContextKey: runtime.ContextKey<string | number> = contextText;
void wrongContextKey;
function readContext(ctx: runtime.MessageContext, raw: runtime.QQEventContext): Promise<string> {
  // @ts-expect-error Only middleware can register values.
  void ctx.state.set;
  // @ts-expect-error Raw observers do not receive route context data.
  void raw.state;
  // @ts-expect-error The context data facade is readonly.
  ctx.state = { get: () => Promise.reject(new Error('readonly fixture')) };
  return ctx.state.get(contextText);
}
void readContext;

function checkGroupBotChanges(
  scope: runtime.QQEventContext<runtime.QQGroupBotRecvScopeChangeEvent>,
  proactive: runtime.QQEventContext<runtime.QQGroupBotProactiveMsgChangeEvent>,
  permissions: runtime.QQEventContext<runtime.QQGroupBotPermissionChangeEvent>,
  role: runtime.QQEventContext<runtime.QQGroupMemberRoleChangeEvent>,
): void {
  // @ts-expect-error Observers read the original QQ settings without modifying them.
  scope.raw.d.recv_msg_setting = 'all';
  // @ts-expect-error The previous state is readonly too.
  proactive.raw.d.previous_allow_proactive_msg = false;
  // @ts-expect-error Changes are readonly, including the individual flags.
  permissions.raw.d.changes[0]!.enabled = false;
  // @ts-expect-error Snapshot entries expose group_authorized, not the delta flag.
  void role.raw.d.admin_permissions?.[0]?.enabled;
}
void checkGroupBotChanges;

// Parameter schemas: type-aligned defaults, bounds, and synchronous Slot rules.
// @ts-expect-error Numeric arguments cannot use string defaults.
runtime.Arg(0, { type: 'integer', default: '1' });
// @ts-expect-error String arguments cannot declare numeric bounds.
runtime.Arg(0, { min: 1 });
// @ts-expect-error Boolean options require boolean defaults.
runtime.Option('flag', { type: 'boolean', default: 'false' });
// @ts-expect-error Slots require at least one matching rule.
runtime.Slot('city', {});
// @ts-expect-error Slot matching is synchronous.
runtime.Slot('city', { match: () => Promise.resolve(true) });
// @ts-expect-error Normalization does not replace a matching rule.
runtime.Slot('server', { normalize: (text: string) => text });
// @ts-expect-error Slot normalization is synchronous.
runtime.Slot('server', { choices: ['双梦'], normalize: () => Promise.resolve('梦江南') });
// @ts-expect-error Slot normalization returns a string, not an entity.
runtime.Slot('server', { choices: ['双梦'], normalize: () => ({ name: '梦江南' }) });
// @ts-expect-error Undefined is reserved for an absent optional Slot.
runtime.Slot('server', { choices: ['双梦'], normalize: () => undefined });
// @ts-expect-error Rest injects strings and does not perform scalar conversion.
runtime.Rest({ type: 'number' });

// Attachments & identity snapshots: discriminated results and readonly fields.
const selection: runtime.AttachmentSelectionResult = runtime.selectAttachments([], {
  kind: 'video',
  minCount: 1,
});
if (selection.status === 'valid') {
  // @ts-expect-error Selection arrays are readonly.
  selection.attachments[0] = { url: 'unused', raw: {} };
} else {
  // @ts-expect-error Invalid results do not expose a partial selection.
  void selection.attachments;
  // @ts-expect-error Result fields are readonly.
  selection.count = 0;
}
function inspectIdentity(user: runtime.UserInfo, group: runtime.GroupInfo | undefined): void {
  // @ts-expect-error Identity snapshots are readonly.
  user.id = 'changed';
  // @ts-expect-error Avatar field is readonly.
  user.avatar = 'changed';
  // @ts-expect-error Union OpenID is readonly.
  user.unionOpenId = 'changed';
  // @ts-expect-error An unavailable role cannot be assumed to be a known role.
  const requiredRole: runtime.GroupRole = user.memberRole;
  void requiredRole;
  if (group) {
    // @ts-expect-error Group snapshots are readonly.
    group.id = 'changed';
    // @ts-expect-error Group unionOpenId is readonly.
    group.unionOpenId = 'changed';
  }
}
void inspectIdentity;

// Guards & access control: narrow GuardContext, explicit scopes, scene narrowing.
const guard: runtime.CanActivate = {
  canActivate: (ctx) => ctx.scene === 'group' || { allow: false, message: '仅限群聊' },
};
// @ts-expect-error A guard result uses true to allow, not a permissive object shape.
const invalidGuard: runtime.GuardResult = { allow: true };
void invalidGuard;
// @ts-expect-error Register a provider token rather than a guard instance.
runtime.UseGuards(guard);
// @ts-expect-error Module guards accept provider tokens, not guard instances.
runtime.Module({ guards: [guard] });
function inspectGuardContext(ctx: runtime.GuardContext): void {
  // @ts-expect-error Guards decide admission; they have no reply method.
  void ctx.reply;
  // @ts-expect-error Guards do not acknowledge interactions directly.
  void ctx.ack;
  if (ctx.kind === 'attachment') {
    // @ts-expect-error Attachment guards are message guards.
    void ctx.buttonId;
  }
}
void inspectGuardContext;
function inspectGroupRole(ctx: runtime.MessageContext): void {
  const mentioned: boolean = ctx.mentionedBot;
  const rawContent: string = ctx.rawContent;
  const firstMention: runtime.MessageMention | undefined = ctx.mentions[0];
  const firstFace: runtime.MessageFace | undefined = ctx.faces[0];
  const ref: runtime.MessageReference | undefined = ctx.reference;
  void [mentioned, rawContent, firstMention, firstFace, ref];
  // @ts-expect-error Mentions array is readonly.
  ctx.mentions[0] = { scope: 'single', isYou: false };
  // @ts-expect-error Faces array is readonly.
  ctx.faces[0] = { type: 1, id: '1', raw: '' };
  if (ctx.reference) {
    // @ts-expect-error Reference attachments are readonly.
    ctx.reference.attachments[0] = { url: 'unused', raw: {} };
  }
  if (ctx.scene === 'private') {
    // @ts-expect-error Private messages have no group role.
    void ctx.memberRole;
  }
}
void inspectGroupRole;

// Prompts: discriminated result and message-only prompt method.
function inspectPrompt(button: runtime.ButtonContext, result: runtime.PromptResult): void {
  if (result.status !== 'received') {
    // @ts-expect-error Timeout/cancellation does not provide a fabricated input message.
    void result.message;
  }
  // @ts-expect-error Initial prompt support is limited to message handlers.
  void button.prompt;
}
void inspectPrompt;

// Application & multi-bot options: explicit database, explicit private appId, app-level listener.
function inspectApplication(app: runtime.Application): void {
  // @ts-expect-error There is no implicit first-account client in a shared application.
  void app.client;
  const sender = app.get(runtime.MessageSender);
  // @ts-expect-error Private proactive sending must select an account.
  sender.sendMessage({ scene: 'private', userId: 'u' }, 'x').catch(() => {});
  const members = app.get(runtime.GroupMembers);
  // @ts-expect-error GroupMembers is strictly read-only on the public API.
  void members.remove;
  // @ts-expect-error GroupMembers queries require a group target.
  members.list({ scene: 'private', appId: 'a', userId: 'u' }).catch(() => {});
  members
    .get({ scene: 'group', appId: 'a', groupId: 'g' }, 'u')
    .then((member) => {
      if (member) {
        // @ts-expect-error GroupMember records are readonly.
        member.username = 'changed';
      }
    })
    .catch(() => {});
  // @ts-expect-error Context addresses cannot lose the owning account.
  const incomplete: runtime.BotTarget = { scene: 'group', groupId: 'g' };
  void incomplete;
  // Broadcast API: static message, per-recipient builder, and readonly snapshot/results.
  sender
    .broadcast(
      [{ target: { scene: 'group', appId: 'a', groupId: 'g' }, users: ['u1'] }],
      (item) => `hello ${item.users.join(',')}`,
      {
        priority: 'high',
        passive: 'prefer',
        ttlMs: 60_000,
        onItemResult(result) {
          if (result.status === 'sent') {
            const delivery: runtime.BroadcastDelivery = result.delivery;
            void delivery;
            // @ts-expect-error Broadcast item results are readonly.
            result.delivery = 'active';
          }
        },
      },
    )
    .then((summary) => {
      // @ts-expect-error BroadcastResult fields are readonly.
      summary.sent = 0;
    })
    .catch(() => {});
  const client = app.bots.get('a').client;
  const details: Promise<runtime.GroupBasicInfo> = client.getGroupInfo('g', { timeoutMs: 1000 });
  const raw: Promise<runtime.QQGroupInfo> = client.api.getGroupInfo('g');
  details
    .then((info) => {
      const name: string = info.groupName;
      const members: number = info.memberCount;
      const union: string | undefined = info.unionGroupOpenId;
      void [name, members, union];
      // @ts-expect-error The returned group is a read-only snapshot.
      info.groupName = 'changed';
      if (info.tags) {
        // @ts-expect-error Tags are read-only, too.
        info.tags[0] = 'new';
      }
    })
    .catch(() => {});
  raw
    .then((info) => {
      // @ts-expect-error Raw QQ fields are read-only.
      info.group_member_num = 0;
    })
    .catch(() => {});
  const activeSnapshot = app.snapshot().activeOutbound;
  // @ts-expect-error ActiveOutboundSnapshot fields are readonly.
  activeSnapshot.sentActive = 0;
  app.bots
    .get('a')
    .client.getGroupBotState('g')
    .then((state) => {
      const allowed: boolean = state.allowProactiveMsg;
      void allowed;
      // @ts-expect-error GroupBotState fields are readonly.
      state.allowProactiveMsg = false;
    })
    .catch(() => {});
  app.bots
    .get('a')
    .client.api.getGroupBotState('g')
    .then((rawState) => {
      // @ts-expect-error QQGroupBotState fields are readonly.
      rawState.allow_proactive_msg = false;
    })
    .catch(() => {});
}
void inspectApplication;
// @ts-expect-error Production applications require explicit database configuration.
const noDatabase: runtime.AppOptions = { bots: [{ appId: 'a', secret: 's' }] };
void noDatabase;
const sqliteApp: runtime.AppOptions = {
  database: { type: 'sqlite', path: ':memory:' },
  bots: [{ appId: 'a', secret: 's' }],
  commands: { ignoreBots: false },
};
void sqliteApp;
const pgApp: runtime.AppOptions = {
  database: { host: '127.0.0.1', user: 'u', password: '', database: 'd' },
  bots: [{ appId: 'a', secret: 's' }],
};
void pgApp;
const mixedDatabase: runtime.DatabaseOptions = {
  type: 'sqlite',
  path: ':memory:',
  // @ts-expect-error PostgreSQL fields cannot be mixed into SQLite options.
  host: '127.0.0.1',
};
void mixedDatabase;
const misplacedListener: runtime.BotOptions = {
  appId: 'a',
  secret: 'fixture',
  // @ts-expect-error A listener belongs to the application, not an individual account.
  transport: { type: 'webhook', listen: false },
};
void misplacedListener;

function readonlyClientSurface(qq: runtime.ReadonlyQQClient, clients: runtime.ReadonlyQQClients) {
  const self: Promise<runtime.BotUser> = qq.getSelf();
  const info: Promise<runtime.GroupBasicInfo> = qq.getGroupInfo('group');
  const state: Promise<runtime.GroupBotState> = qq.getGroupBotState('group');
  const proof = runtime.verifyGroupIdentity(
    { scene: 'group', appId: qq.appId, groupId: 'group' },
    null,
    clients.clientFor,
  );
  // @ts-expect-error Read-only clients cannot send messages.
  void qq.sendMessage;
  // @ts-expect-error No raw API is exposed.
  void qq.api;
  // @ts-expect-error The group read surface does not accept arbitrary payloads.
  const invalid: Parameters<typeof qq.getGroupInfo>[1] = { body: {} };
  void invalid;
  return { info, state, proof, self };
}
void readonlyClientSurface;

function observeMessage(ctx: runtime.MessageObservation) {
  if (ctx.scene === 'group') {
    const group: runtime.GroupMessageObservation = ctx;
    void group.groupId;
  }
  // @ts-expect-error Message observers cannot send automatic or manual replies.
  void ctx.reply;
  // @ts-expect-error Message observers cannot start prompts.
  void ctx.prompt;
  // @ts-expect-error The message observer is not a raw event observer.
  void ctx.raw;
  // @ts-expect-error No direct client on a read-only observer.
  void ctx.client;
  // @ts-expect-error Attachments exclude the wire body.
  void ctx.attachments[0]!.raw;
  // @ts-expect-error Metadata shared by observers must stay immutable.
  ctx.event.userId = 'new';
}
void observeMessage;
