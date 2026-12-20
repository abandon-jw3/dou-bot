import { QQApi, QQClient } from '../contracts.js';
import type {
  ApiRequestOptions,
  ApiResponse,
  BotUser,
  GroupBasicInfo,
  GroupBotState,
  GroupMemberMuteChange,
  GroupMuteState,
  HttpMethod,
  InteractionAckCode,
  MessageInput,
  MessageTarget,
  MuteExpiration,
  MuteMemberOptions,
  QQFileResult,
  QQGroupBotState,
  QQGroupInfo,
  QQGroupMuteState,
  QQMessagePayload,
  QQSetGroupMemberMutesPayload,
  QQUploadImagePayload,
  RequestOptions,
  SendOptions,
  SendResult,
  UploadedImage,
} from '../contracts.js';

export type FacadeRunner = <T, Options extends RequestOptions = RequestOptions>(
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
  override readonly request = <T = unknown>(
    method: HttpMethod,
    path: string,
    options?: ApiRequestOptions,
  ): Promise<ApiResponse<T>> =>
    this.#run((current) => this.#resolve().request<T>(method, path, current), options);
  override readonly getSelf = (options?: RequestOptions): Promise<BotUser> =>
    this.#run((current) => this.#resolve().getSelf(current), options);
  override readonly getGateway = (options?: RequestOptions): Promise<{ url: string }> =>
    this.#run((current) => this.#resolve().getGateway(current), options);
  override readonly sendGroupMessage = (
    groupId: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult> =>
    this.#run((current) => this.#resolve().sendGroupMessage(groupId, payload, current), options);
  override readonly sendPrivateMessage = (
    userId: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult> =>
    this.#run((current) => this.#resolve().sendPrivateMessage(userId, payload, current), options);
  override readonly uploadGroupImage = (
    groupId: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult> =>
    this.#run((current) => this.#resolve().uploadGroupImage(groupId, payload, current), options);
  override readonly uploadPrivateImage = (
    userId: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult> =>
    this.#run((current) => this.#resolve().uploadPrivateImage(userId, payload, current), options);
  override readonly deleteGroupMessage = (
    groupId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run(
      (current) => this.#resolve().deleteGroupMessage(groupId, messageId, current),
      options,
    );
  override readonly deletePrivateMessage = (
    userId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run(
      (current) => this.#resolve().deletePrivateMessage(userId, messageId, current),
      options,
    );
  override readonly acknowledgeInteraction = (
    interactionId: string,
    code: InteractionAckCode = 0,
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run(
      (current) => this.#resolve().acknowledgeInteraction(interactionId, code, current),
      options,
    );
  override readonly getGroupInfo = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<QQGroupInfo> =>
    this.#run((current) => this.#resolve().getGroupInfo(groupId, current), options);
  override readonly getGroupBotState = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<QQGroupBotState> =>
    this.#run((current) => this.#resolve().getGroupBotState(groupId, current), options);
  override readonly getGroupMuteState = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<QQGroupMuteState> =>
    this.#run((current) => this.#resolve().getGroupMuteState(groupId, current), options);
  override readonly setGroupMemberMutes = (
    groupId: string,
    payload: QQSetGroupMemberMutesPayload,
    options?: RequestOptions,
  ): Promise<void> =>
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
  override readonly getSelf = (options?: RequestOptions): Promise<BotUser> =>
    this.#run((current) => this.#resolve().getSelf(current), options);
  override readonly sendMessage = (
    target: MessageTarget,
    input: MessageInput,
    options?: SendOptions,
  ): Promise<SendResult> =>
    this.#run((current) => this.#resolve().sendMessage(target, input, current), options);
  override readonly uploadImage = (
    target: MessageTarget,
    source: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage> =>
    this.#run((current) => this.#resolve().uploadImage(target, source, current), options);
  override readonly deleteMessage = (
    target: MessageTarget,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run((current) => this.#resolve().deleteMessage(target, messageId, current), options);
  override readonly getGroupInfo = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<GroupBasicInfo> =>
    this.#run((current) => this.#resolve().getGroupInfo(groupId, current), options);
  override readonly getGroupBotState = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<GroupBotState> =>
    this.#run((current) => this.#resolve().getGroupBotState(groupId, current), options);
  override readonly getGroupMuteState = (
    groupId: string,
    options?: RequestOptions,
  ): Promise<GroupMuteState> =>
    this.#run((current) => this.#resolve().getGroupMuteState(groupId, current), options);
  override readonly muteGroupMember = (
    groupId: string,
    userId: string,
    until: MuteExpiration,
    options?: MuteMemberOptions,
  ): Promise<void> =>
    this.#run(
      (current) => this.#resolve().muteGroupMember(groupId, userId, until, current),
      options,
    );
  override readonly unmuteGroupMember = (
    groupId: string,
    userId: string,
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run((current) => this.#resolve().unmuteGroupMember(groupId, userId, current), options);
  override readonly setGroupMemberMutes = (
    groupId: string,
    changes: readonly GroupMemberMuteChange[],
    options?: RequestOptions,
  ): Promise<void> =>
    this.#run((current) => this.#resolve().setGroupMemberMutes(groupId, changes, current), options);
}

export function createClientFacade(resolve: () => QQClient, run?: FacadeRunner): QQClient {
  return new FacadeQQClient(resolve, run);
}
