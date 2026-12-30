import 'reflect-metadata/lite';

export * from './contracts.js';
export * from './background.js';
export type * from './diagnostics/contracts.js';
export {
  FrameworkError,
  QQApiError,
  GroupIdentityError,
  IdentityChangedError,
} from './core/errors.js';
export {
  createReadonlyQQClient,
  createReadonlyQQClients,
  type ReadonlyQQClient,
  type ReadonlyQQClients,
  type ReadonlyQQClientOptions,
} from './qq/readonly-client.js';
export { verifyGroupIdentity, isQQUnionOpenId } from './qq/group-identity.js';
export {
  classifyQQError,
  classifyQQResponse,
  isRemovedFromGroupError,
} from './qq/error-classification.js';
export {
  Module,
  Injectable,
  Inject,
  Controller,
  Command,
  On,
  OnMessage,
  OnButton,
  OnAttachment,
  Ctx,
  ContextValue,
  User,
  UserId,
  Group,
  GroupId,
  Role,
  Route,
  Arg,
  Args,
  Option,
  Slot,
  Rest,
  Attachments,
  Images,
  UseGuards,
  UseMiddleware,
  GroupOnly,
  PrivateOnly,
  UsersOnly,
  GroupRoles,
  GroupManagersOnly,
  Cooldown,
} from './core/metadata.js';
export {
  resolveMentions,
  atUserTag,
  commandInputTag,
  type MentionCandidate,
  type MentionResolution,
} from './qq/mentions.js';
export {
  commandText,
  encodeCommandArgument,
  type CommandOptionInput,
} from './core/command-text.js';
export { getEventInfo } from './qq/event-info.js';
export { selectAttachments } from './core/attachments.js';
export { createContextKey } from './core/context-state.js';
export { bindOnInit } from './core/init-bindings.js';
export { HelpModule } from './core/help.js';
export { GroupSyncModule } from './group-sync/module.js';
export { GroupSyncService, type GroupSyncOptions } from './group-sync/service.js';
export type {
  GroupDetails,
  GroupDetailsSource,
  GroupDetailsRequest,
  GroupDetailsResult,
} from './group-sync/details.js';
export type { GroupSyncObservation, GroupSyncStore } from './group-sync/store.js';
export type {
  GroupStateRead,
  GroupSyncOutcome,
  GroupSyncSchedule,
  GroupStateTiming,
} from './group-sync/state-queue.js';
export {
  mergeGroupPermissions,
  groupPermissionView,
  needsGroupPermissionSnapshot,
  type GroupPermissionPatch,
  type GroupPermissionState,
  type GroupPermissionView,
  type GroupPermissionChange,
  type GroupPermissionObservation,
} from './group-sync/permissions.js';
export { AppFactory } from './core/factory.js';
export { LOGGER } from './core/logging.js';
export { text, image, markdown, keyboard, button } from './message/index.js';
export { migrateDatabase } from './database/index.js';
export {
  confirmPostgresGroup,
  recordPostgresGroupDeparture,
  recordPostgresGroupPresence,
} from './database/group-lifecycle.js';

export { inspectFrameworkSchema, postgresGroupMemberProfiles } from './database/identity-schema.js';
export { memberDisplayName } from './core/identity.js';
export { importPostgresIdentities } from './database/identity-import.js';
export {
  postgresIdentitySources,
  postgresIdentityDomainSources,
  postgresIdentityAuditSources,
} from './database/identity-query.js';
export {
  lockPostgresIdentities,
  lockPostgresIdentitySnapshot,
  verifySqliteIdentities,
} from './database/identity-lock.js';
