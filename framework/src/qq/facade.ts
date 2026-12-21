import { QQApi, QQClient } from '../contracts.js';
import type { ApiRequestOptions, HttpMethod, RequestOptions } from '../contracts.js';

type FacadeRunner = <T, Options extends RequestOptions = RequestOptions>(
  operation: (options?: Options) => Promise<T>,
  input?: Options,
) => Promise<T>;

const directRun: FacadeRunner = (operation, input) => operation(input);

/** Thin #private facade extending QQApi/QQClient so instanceof works and methods stay detachable. */
class FacadeQQApi extends QQApi {
  readonly #resolve: () => QQApi;
  readonly #run: FacadeRunner;
  constructor(resolve: () => QQApi, run: FacadeRunner) {
    super();
    this.#resolve = resolve;
    this.#run = run;
  }
  override readonly request: QQApi['request'] = <T = unknown>(
    method: HttpMethod,
    path: string,
    options?: ApiRequestOptions,
  ) => this.#run((current) => this.#resolve().request<T>(method, path, current), options);
  override readonly getSelf: QQApi['getSelf'] = (options) =>
    this.#run((current) => this.#resolve().getSelf(current), options);
  override readonly getGateway: QQApi['getGateway'] = (options) =>
    this.#run((current) => this.#resolve().getGateway(current), options);
  override readonly sendGroupMessage: QQApi['sendGroupMessage'] = (groupId, payload, options) =>
    this.#run((current) => this.#resolve().sendGroupMessage(groupId, payload, current), options);
  override readonly sendPrivateMessage: QQApi['sendPrivateMessage'] = (userId, payload, options) =>
    this.#run((current) => this.#resolve().sendPrivateMessage(userId, payload, current), options);
  override readonly uploadGroupImage: QQApi['uploadGroupImage'] = (groupId, payload, options) =>
    this.#run((current) => this.#resolve().uploadGroupImage(groupId, payload, current), options);
  override readonly uploadPrivateImage: QQApi['uploadPrivateImage'] = (userId, payload, options) =>
    this.#run((current) => this.#resolve().uploadPrivateImage(userId, payload, current), options);
  override readonly deleteGroupMessage: QQApi['deleteGroupMessage'] = (
    groupId,
    messageId,
    options,
  ) =>
    this.#run(
      (current) => this.#resolve().deleteGroupMessage(groupId, messageId, current),
      options,
    );
  override readonly deletePrivateMessage: QQApi['deletePrivateMessage'] = (
    userId,
    messageId,
    options,
  ) =>
    this.#run(
      (current) => this.#resolve().deletePrivateMessage(userId, messageId, current),
      options,
    );
  override readonly acknowledgeInteraction: QQApi['acknowledgeInteraction'] = (
    interactionId,
    code = 0,
    options,
  ) =>
    this.#run(
      (current) => this.#resolve().acknowledgeInteraction(interactionId, code, current),
      options,
    );
  override readonly getGroupInfo: QQApi['getGroupInfo'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupInfo(groupId, current), options);
  override readonly getGroupBotState: QQApi['getGroupBotState'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupBotState(groupId, current), options);
  override readonly getGroupMuteState: QQApi['getGroupMuteState'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupMuteState(groupId, current), options);
  override readonly setGroupMemberMutes: QQApi['setGroupMemberMutes'] = (
    groupId,
    payload,
    options,
  ) =>
    this.#run((current) => this.#resolve().setGroupMemberMutes(groupId, payload, current), options);
}

class FacadeQQClient extends QQClient {
  readonly #resolve: () => QQClient;
  readonly #run: FacadeRunner;
  #api: QQApi | undefined;
  constructor(resolve: () => QQClient, run: FacadeRunner = directRun) {
    super();
    this.#resolve = resolve;
    this.#run = run;
  }
  override get api(): QQApi {
    return (this.#api ??= new FacadeQQApi(() => this.#resolve().api, this.#run));
  }
  override readonly getSelf: QQClient['getSelf'] = (options) =>
    this.#run((current) => this.#resolve().getSelf(current), options);
  override readonly sendMessage: QQClient['sendMessage'] = (target, input, options) =>
    this.#run((current) => this.#resolve().sendMessage(target, input, current), options);
  override readonly uploadImage: QQClient['uploadImage'] = (target, source, options) =>
    this.#run((current) => this.#resolve().uploadImage(target, source, current), options);
  override readonly deleteMessage: QQClient['deleteMessage'] = (target, messageId, options) =>
    this.#run((current) => this.#resolve().deleteMessage(target, messageId, current), options);
  override readonly getGroupInfo: QQClient['getGroupInfo'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupInfo(groupId, current), options);
  override readonly getGroupBotState: QQClient['getGroupBotState'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupBotState(groupId, current), options);
  override readonly getGroupMuteState: QQClient['getGroupMuteState'] = (groupId, options) =>
    this.#run((current) => this.#resolve().getGroupMuteState(groupId, current), options);
  override readonly muteGroupMember: QQClient['muteGroupMember'] = (
    groupId,
    userId,
    until,
    options,
  ) =>
    this.#run(
      (current) => this.#resolve().muteGroupMember(groupId, userId, until, current),
      options,
    );
  override readonly unmuteGroupMember: QQClient['unmuteGroupMember'] = (groupId, userId, options) =>
    this.#run((current) => this.#resolve().unmuteGroupMember(groupId, userId, current), options);
  override readonly setGroupMemberMutes: QQClient['setGroupMemberMutes'] = (
    groupId,
    changes,
    options,
  ) =>
    this.#run((current) => this.#resolve().setGroupMemberMutes(groupId, changes, current), options);
}

export function createClientFacade(resolve: () => QQClient, run?: FacadeRunner): QQClient {
  return new FacadeQQClient(resolve, run);
}
