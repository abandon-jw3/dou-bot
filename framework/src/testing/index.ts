import type { RequestListener } from 'node:http';
import type {
  AppOptions,
  BotOptions,
  BotSnapshot,
  BotStatus,
  ErrorContext,
  InjectionToken,
  MessageTarget,
  QQClient,
  QQDispatch,
  QQMessagePayload,
  QQSetMemberMuteItem,
  Type,
} from '../contracts.js';
import type { DiagnosticsReader } from '../diagnostics/contracts.js';
import { SingleTestApplication as Application } from './single-bot.js';
import {
  acceptDispatch,
  createFixtures,
  dispatchWith,
  noopTransport,
  OFFLINE_APP_ID,
  OFFLINE_SECRET,
  recordOnError,
  silentLogger,
} from './fixtures.js';
export { createMultiTestApplication } from './multi-bot.js';
export type {
  MultiTestOptions,
  MultiTestHarness,
  RecordedBotGroupMute,
  RecordedBotMessage,
} from './multi-bot.js';

export interface TestApplication {
  readonly diagnostics: DiagnosticsReader;
  readonly status: BotStatus;
  readonly client: QQClient;
  start(): Promise<void>;
  close(): Promise<void>;
  get<T>(token: InjectionToken<T>, options?: { module?: Type }): T;
  webhookHandler(): RequestListener;
  snapshot(): BotSnapshot;
}

export interface RecordedMessage {
  target: MessageTarget;
  payload: QQMessagePayload;
}
export interface RecordedGroupMute {
  groupId: string;
  members: readonly QQSetMemberMuteItem[];
}
export interface TestRequest {
  method: string;
  url: URL;
  body: unknown;
  headers: Headers;
}
export interface TestOptions
  extends
    Omit<AppOptions, 'database' | 'bots' | 'outbound' | 'webhook'>,
    Pick<BotOptions, 'identityDomain' | 'api' | 'interactions'> {
  appId?: string;
  respond?: (request: TestRequest) => Response | Promise<Response> | undefined;
}
/** Event admission is independent of business success; inspect errors after completion. */
export type TestAdmission =
  | { status: 'accepted' | 'duplicate'; done: Promise<void> }
  | { status: 'ignored' | 'overloaded' | 'stopping' | 'failed' };

export interface TestHarness {
  app: TestApplication;
  messages: readonly RecordedMessage[];
  mutes: readonly RecordedGroupMute[];
  acknowledgments: readonly { interactionId: string; code: number }[];
  errors: readonly { error: Error; context: ErrorContext }[];
  enqueue(payload: QQDispatch): TestAdmission;
  dispatch(payload: QQDispatch): Promise<TestAdmission['status']>;
  flush(): Promise<void>;
}

export async function createTestApplication(
  root: Type,
  options: TestOptions = {},
): Promise<TestHarness> {
  const { messages, mutes, acknowledgments, errors, fetcher } = createFixtures(options);
  const { respond, ...configuration } = options;
  void respond;
  const app = await Application.create(
    root,
    {
      ...configuration,
      appId: options.appId ?? OFFLINE_APP_ID,
      secret: OFFLINE_SECRET,
      transport: { type: 'ws' },
      logger: options.logger ?? silentLogger,
      onError: recordOnError(errors, options.onError),
    },
    { fetch: fetcher, transport: noopTransport },
  );
  const enqueue = (payload: QQDispatch): TestAdmission => acceptDispatch(app.execution, payload);
  return {
    app,
    messages,
    mutes,
    acknowledgments,
    errors,
    enqueue,
    dispatch: async (payload) => dispatchWith(enqueue(payload)),
    flush: () => app.execution.idle(),
  };
}
