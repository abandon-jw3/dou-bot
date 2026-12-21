import type {
  AppOptions,
  Application as ApplicationContract,
  QQDispatch,
  Type,
} from '../contracts.js';
import { Application } from '../core/application.js';
import { memoryPersistence } from './memory-persistence.js';
import {
  acceptDispatch,
  createFixtures,
  dispatchWith,
  noopTransport,
  OFFLINE_APP_ID,
  OFFLINE_DATABASE,
  OFFLINE_SECRET,
  offlineOutbound,
  recordOnError,
  silentLogger,
} from './fixtures.js';
import type {
  RecordedGroupMute,
  RecordedMessage,
  TestAdmission,
  TestHarness,
  TestRequest,
} from './index.js';
export interface RecordedBotMessage extends RecordedMessage {
  readonly appId: string;
}
export interface RecordedBotGroupMute extends RecordedGroupMute {
  readonly appId: string;
}
export interface MultiTestOptions extends Omit<AppOptions, 'database' | 'bots' | 'webhook'> {
  bots?: readonly {
    appId: string;
    identityDomain?: string;
    interactions?: { acknowledge?: 'auto' | 'manual' };
  }[];
  respond?: (request: TestRequest) => Response | Promise<Response> | undefined;
}
export interface MultiTestHarness {
  app: ApplicationContract;
  messages: readonly RecordedBotMessage[];
  mutes: readonly RecordedBotGroupMute[];
  acknowledgments: TestHarness['acknowledgments'];
  errors: TestHarness['errors'];
  enqueue(appId: string, payload: QQDispatch): TestAdmission;
  dispatch(appId: string, payload: QQDispatch): Promise<TestAdmission['status']>;
  flush(): Promise<void>;
}
export async function createMultiTestApplication(
  root: Type,
  options: MultiTestOptions = {},
): Promise<MultiTestHarness> {
  const fixture = createFixtures(options);
  const { bots, respond, ...shared } = options;
  void respond;
  const app = await Application.create(
    root,
    {
      ...shared,
      outbound: offlineOutbound(shared.outbound),
      database: OFFLINE_DATABASE,
      bots: (bots ?? [{ appId: OFFLINE_APP_ID }]).map((bot) => ({
        ...bot,
        secret: OFFLINE_SECRET,
      })),
      logger: options.logger ?? silentLogger,
      onError: recordOnError(fixture.errors, options.onError),
    },
    {
      persistence: memoryPersistence(options.identity?.enabled),
      fetch: fixture.fetcher,
      transport: noopTransport,
    },
  );
  const enqueue = (appId: string, payload: QQDispatch): TestAdmission =>
    acceptDispatch(app.runtime(appId).execution, payload);
  return {
    app,
    messages: fixture.botMessages,
    mutes: fixture.botMutes,
    acknowledgments: fixture.acknowledgments,
    errors: fixture.errors,
    enqueue,
    dispatch: async (appId, payload) => dispatchWith(enqueue(appId, payload)),
    flush: async () => {
      await Promise.all(app.bots.list().map((bot) => app.runtime(bot.appId).execution.idle()));
    },
  };
}
