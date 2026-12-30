import 'reflect-metadata/lite';
import type {
  ArgumentOptions,
  AttachmentOptions,
  AccessOptions,
  CommandOptions,
  CanActivate,
  ContextKey,
  ContextMiddleware,
  CooldownOptions,
  GroupRole,
  InjectionToken,
  ModuleMetadata,
  OptionOptions,
  OnAttachmentOptions,
  OnMessageOptions,
  Provider,
  RestOptions,
  SlotOptions,
  Type,
  UsersOnlyOptions,
} from '../contracts.js';
import { FrameworkError } from './errors.js';
import { boolean, everyDense, keys } from './config-validation.js';
import { cooldownOptions } from './cooldown.js';
import { isRecord, isType, tokenName } from './utils.js';
import { rolesGuard, sceneGuard, usersGuard, validateAccessRules } from './access.js';
import type { GuardDeclaration } from './access.js';
import type { IdentitySelection } from './identity.js';
import { assertContextKey } from './context-state.js';

const MODULE = Symbol('module');
const INJECTABLE = Symbol('injectable');
const CONTROLLER = Symbol('controller');
const INJECT = Symbol('inject');
const HANDLERS = Symbol('handlers');
const PARAMETERS = Symbol('parameters');
const GUARDS = Symbol('guards');
const MIDDLEWARES = Symbol('middlewares');
const COOLDOWN = Symbol('cooldown');

type ParameterDeclaration =
  | { kind: 'context' }
  | { kind: 'context-value'; key: ContextKey<unknown> }
  | { kind: 'identity'; selection: IdentitySelection }
  | { kind: 'route' }
  | { kind: 'args' }
  | { kind: 'arg'; argument: number; options?: ArgumentOptions }
  | { kind: 'option'; key: string; options: OptionOptions }
  | { kind: 'slot'; key: string; options: SlotOptions }
  | { kind: 'rest'; options: RestOptions }
  | { kind: 'attachments'; selection: 'all' | 'image'; options: AttachmentOptions };
export type ParameterBinding = ParameterDeclaration & { index: number };
export interface HandlerMetadata {
  method: string;
  kind: 'command' | 'event' | 'button' | 'attachment';
  name: string;
  names?: readonly string[];
  pattern?: RegExp;
  options: CommandOptions;
  attachment?: Readonly<OnAttachmentOptions>;
  message?: Readonly<OnMessageOptions>;
  parameters: readonly ParameterBinding[];
  guards: readonly GuardDeclaration[];
  middlewares: readonly InjectionToken<ContextMiddleware>[];
  cooldown?: Readonly<CooldownOptions>;
}
type HandlerDeclaration = Omit<
  HandlerMetadata,
  'parameters' | 'guards' | 'middlewares' | 'cooldown'
>;

function metadata<T>(key: symbol | string, target: object, method?: string): T | undefined {
  const value: unknown =
    method === undefined
      ? Reflect.getOwnMetadata(key, target)
      : Reflect.getOwnMetadata(key, target, method);
  return value as T | undefined;
}

function tokenSnapshot<T>(value: unknown, label: string): readonly InjectionToken<T>[] {
  const tokens = value === undefined ? [] : value;
  if (!Array.isArray(tokens) || !everyDense(tokens, isProviderToken))
    throw new FrameworkError('CONFIG', `Module ${label} must be an array of provider tokens`);
  return Object.freeze([...(tokens as InjectionToken<T>[])]);
}

function nonemptyNames(value: readonly unknown[], label: string): readonly string[] {
  if (!value.length || value.some((item: unknown) => typeof item !== 'string'))
    throw new FrameworkError('ROUTE_CONFLICT', `${label} must be a nonempty string array`);
  return Object.freeze([...(value as readonly string[])]);
}

export function Module(data: ModuleMetadata): ClassDecorator {
  const input: unknown = data;
  keys(
    input,
    ['imports', 'providers', 'controllers', 'exports', 'global', 'guards', 'middlewares'],
    '@Module',
  );
  const global = boolean(data.global, false, 'Module global');
  for (const key of ['imports', 'providers', 'controllers', 'exports'] as const)
    if (input[key] !== undefined && !Array.isArray(input[key]))
      throw new FrameworkError('CONFIG', `Module ${key} must be an array`);
  const declaration = Object.freeze({
    imports: Object.freeze([...(data.imports ?? [])]),
    providers: Object.freeze((data.providers ?? []).map(snapshotProvider)),
    controllers: Object.freeze([...(data.controllers ?? [])]),
    exports: Object.freeze([...(data.exports ?? [])]),
    global,
    guards: tokenSnapshot<CanActivate>(data.guards, 'guards'),
    middlewares: tokenSnapshot<ContextMiddleware>(data.middlewares, 'middlewares'),
  });
  return (target) => {
    if (metadata(MODULE, target)) throw new FrameworkError('CONFIG', 'Duplicate @Module');
    Reflect.defineMetadata(MODULE, declaration, target);
  };
}
function snapshotProvider(provider: Provider): Provider {
  if (!isRecord(provider)) return provider;
  // Freeze the recipe, not the business value or the provider's singleton instance.
  return Object.freeze({
    ...provider,
    ...(Array.isArray(provider.inject)
      ? { inject: Object.freeze([...(provider.inject as readonly unknown[])]) }
      : {}),
  }) as Provider;
}
export function Injectable(): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(INJECTABLE, true, target);
  };
}
export function Controller(): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(CONTROLLER, true, target);
  };
}
export function Inject(token: InjectionToken): ParameterDecorator {
  return (target, key, index) => {
    if (key !== undefined || typeof target !== 'function') {
      throw new FrameworkError('CONFIG', '@Inject only supports constructor parameters');
    }
    const bindings = new Map(metadata<Map<number, InjectionToken>>(INJECT, target));
    if (bindings.has(index)) throw new FrameworkError('CONFIG', 'Duplicate @Inject parameter');
    bindings.set(index, token);
    Reflect.defineMetadata(INJECT, bindings, target);
  };
}

function handler(
  kind: HandlerMetadata['kind'],
  name: string,
  options: CommandOptions = {},
  attachment?: Readonly<OnAttachmentOptions>,
  extra?: { names?: readonly string[]; pattern?: RegExp; message?: Readonly<OnMessageOptions> },
): MethodDecorator {
  keys(options, ['aliases', 'description'], 'handler');
  if (
    (options.aliases !== undefined && !Array.isArray(options.aliases)) ||
    (options.description !== undefined && typeof options.description !== 'string')
  )
    throw new FrameworkError('CONFIG', 'Invalid handler options');
  const declarationOptions: CommandOptions = Object.freeze({
    ...options,
    aliases: Object.freeze([...((options.aliases as readonly string[] | undefined) ?? [])]),
  });
  return (target, key, descriptor) => {
    if (
      typeof target === 'function' ||
      typeof key !== 'string' ||
      typeof descriptor.value !== 'function'
    ) {
      throw new FrameworkError('CONFIG', 'Handlers must be named instance methods');
    }
    const entries = [...(metadata<HandlerDeclaration[]>(HANDLERS, target) ?? [])];
    if (entries.some((item) => item.method === key))
      throw new FrameworkError('ROUTE_CONFLICT', `Multiple routes on ${key}`);
    entries.push({
      method: key,
      kind,
      name,
      ...(extra?.names === undefined ? {} : { names: extra.names }),
      ...(extra?.pattern === undefined ? {} : { pattern: extra.pattern }),
      ...(extra?.message === undefined ? {} : { message: extra.message }),
      options: declarationOptions,
      ...(attachment === undefined ? {} : { attachment }),
    });
    Reflect.defineMetadata(HANDLERS, entries, target);
  };
}
export function Command(
  name: string | readonly string[],
  options?: CommandOptions,
): MethodDecorator {
  if (Array.isArray(name)) {
    const names = nonemptyNames(name, 'Command names');
    return handler('command', names[0]!, options, undefined, { names });
  }
  return handler('command', name as string, options);
}
/** Observe an exact QQ event name, or '*' for all dispatched events after exact observers. */
export const On = (eventName: string): MethodDecorator => handler('event', eventName);
/**
 * Observe normalized messages after exact and wildcard raw handlers. Like @On, observers
 * have no middleware, guards, cooldown or automatic reply. Prompt claims take precedence.
 */
export function OnMessage(options: OnMessageOptions = {}): MethodDecorator {
  keys(options, ['scene', 'includeCommands', 'includeAttachments'], 'message observer');
  const scene = options.scene;
  if (scene !== undefined && scene !== 'group' && scene !== 'private')
    throw new FrameworkError('CONFIG', 'Invalid message observer scene');
  const message: OnMessageOptions = Object.freeze({
    ...(scene === undefined ? {} : { scene }),
    includeCommands: boolean(options.includeCommands, false, 'includeCommands'),
    includeAttachments: boolean(options.includeAttachments, false, 'includeAttachments'),
  });
  return handler('event', 'message', {}, undefined, { message });
}
export function OnAttachment(options: OnAttachmentOptions = {}): MethodDecorator {
  if (!isRecord(options)) throw new FrameworkError('CONFIG', 'Invalid attachment route options');
  const filename = options.filename;
  const frozen = Object.freeze({
    ...options,
    ...(filename instanceof RegExp
      ? { filename: new RegExp(filename.source, filename.flags) }
      : {}),
  });
  return handler('attachment', 'attachment', {}, frozen);
}
export function OnButton(matcher: string | RegExp | readonly string[]): MethodDecorator {
  if (matcher instanceof RegExp) {
    const pattern = new RegExp(matcher.source, matcher.flags.replace(/[gy]/gu, ''));
    return handler('button', pattern.toString(), {}, undefined, { pattern });
  }
  if (Array.isArray(matcher)) {
    const names = nonemptyNames(matcher, 'Button IDs');
    return handler('button', names[0]!, {}, undefined, { names });
  }
  return handler('button', matcher as string);
}

function isProviderToken(token: unknown): boolean {
  return (
    typeof token === 'symbol' || (typeof token === 'string' && token.length > 0) || isType(token)
  );
}

export function UseGuards(
  ...guards: readonly InjectionToken<CanActivate>[]
): ClassDecorator & MethodDecorator {
  if (!guards.length || !guards.every(isProviderToken))
    throw new FrameworkError('CONFIG', '@UseGuards requires provider tokens');
  return controlDecorator(GUARDS, guards);
}

export function UseMiddleware(
  ...middlewares: readonly InjectionToken<ContextMiddleware>[]
): ClassDecorator & MethodDecorator {
  if (!middlewares.length || !middlewares.every(isProviderToken))
    throw new FrameworkError('CONFIG', '@UseMiddleware requires provider tokens');
  return controlDecorator(MIDDLEWARES, middlewares);
}

function controlDecorator(
  kind: typeof GUARDS | typeof MIDDLEWARES,
  declarations: readonly (GuardDeclaration | InjectionToken<ContextMiddleware>)[],
): ClassDecorator & MethodDecorator {
  return (target: object, key?: string | symbol, descriptor?: PropertyDescriptor) => {
    const classLevel = key === undefined && typeof target === 'function';
    if (
      !classLevel &&
      (typeof target === 'function' ||
        typeof key !== 'string' ||
        typeof descriptor?.value !== 'function')
    ) {
      const label = kind === GUARDS ? 'Guard' : 'Middleware';
      throw new FrameworkError(
        'CONFIG',
        `${label} decorators require a class or named instance method`,
      );
    }
    const previous = metadata<readonly unknown[]>(kind, target, key) ?? [];
    const value = Object.freeze([...declarations, ...previous]);
    if (classLevel) Reflect.defineMetadata(kind, value, target);
    else Reflect.defineMetadata(kind, value, target, key!);
  };
}

function inheritedControls<T>(type: Type, kind: symbol): readonly T[] {
  const result: T[] = [];
  let current: unknown = type;
  while (isType(current)) {
    result.unshift(...(metadata<readonly T[]>(kind, current) ?? []));
    current = Object.getPrototypeOf(current);
  }
  return result;
}

export function readModuleMiddlewares(type: Type): readonly InjectionToken<ContextMiddleware>[] {
  return Object.freeze([
    ...(readModule(type).middlewares ?? []),
    ...inheritedControls<InjectionToken<ContextMiddleware>>(type, MIDDLEWARES),
  ]);
}

export function GroupOnly(options: AccessOptions = {}): ClassDecorator & MethodDecorator {
  return controlDecorator(GUARDS, [sceneGuard('group', options)]);
}
export function PrivateOnly(options: AccessOptions = {}): ClassDecorator & MethodDecorator {
  return controlDecorator(GUARDS, [sceneGuard('private', options)]);
}
export function UsersOnly(
  userIds: readonly string[],
  options: UsersOnlyOptions = {},
): ClassDecorator & MethodDecorator {
  return controlDecorator(GUARDS, [usersGuard(userIds, options)]);
}
export function GroupRoles(...roles: readonly GroupRole[]): ClassDecorator & MethodDecorator {
  return controlDecorator(GUARDS, [rolesGuard(roles)]);
}
export function GroupManagersOnly(options: AccessOptions = {}): ClassDecorator & MethodDecorator {
  return controlDecorator(GUARDS, [
    rolesGuard(['owner', 'admin'], options, '此操作仅限群主或管理员。'),
  ]);
}

export function Cooldown(options: CooldownOptions): MethodDecorator {
  const value = cooldownOptions(options);
  return (target, key, descriptor) => {
    if (
      typeof target === 'function' ||
      typeof key !== 'string' ||
      typeof descriptor.value !== 'function'
    )
      throw new FrameworkError('CONFIG', '@Cooldown requires a named instance method');
    if (metadata(COOLDOWN, target, key)) throw new FrameworkError('CONFIG', 'Duplicate @Cooldown');
    Reflect.defineMetadata(COOLDOWN, value, target, key);
  };
}

/** Module configuration precedes decorators on the module class; neither propagates through imports. */
export function readModuleGuards(type: Type): readonly GuardDeclaration[] {
  const guards = Object.freeze([
    ...(readModule(type).guards ?? []),
    ...inheritedControls<GuardDeclaration>(type, GUARDS),
  ]);
  validateAccessRules(guards);
  return guards;
}

function snapshot<T extends object>(options: T): T {
  if (!isRecord(options)) throw new FrameworkError('CONFIG', 'Parameter options must be an object');
  return Object.freeze({
    ...options,
    ...(Array.isArray(options.choices)
      ? { choices: Object.freeze([...(options.choices as unknown[])]) }
      : {}),
  });
}

function parameter(declaration: ParameterDeclaration): ParameterDecorator {
  return (target, key, index) => {
    if (typeof target === 'function' || typeof key !== 'string')
      throw new FrameworkError('CONFIG', 'Handler parameters require an instance method');
    if (
      declaration.kind === 'arg' &&
      (!Number.isSafeInteger(declaration.argument) || declaration.argument < 0)
    )
      throw new FrameworkError('CONFIG', '@Arg index must be a non-negative integer');
    const entries = [...(metadata<ParameterBinding[]>(PARAMETERS, target, key) ?? [])];
    if (entries.some((item) => item.index === index))
      throw new FrameworkError('CONFIG', `Duplicate parameter binding on ${key}`);
    entries.push(Object.freeze({ index, ...declaration }));
    Reflect.defineMetadata(PARAMETERS, entries, target, key);
  };
}
export const Ctx = (): ParameterDecorator => parameter({ kind: 'context' });
export function ContextValue<T>(key: ContextKey<T>): ParameterDecorator {
  assertContextKey(key, 'CONFIG');
  return parameter({ kind: 'context-value', key: key as unknown as ContextKey<unknown> });
}
export const User = (): ParameterDecorator => parameter({ kind: 'identity', selection: 'user' });
export const UserId = (): ParameterDecorator =>
  parameter({ kind: 'identity', selection: 'userId' });
export const Group = (): ParameterDecorator => parameter({ kind: 'identity', selection: 'group' });
export const GroupId = (): ParameterDecorator =>
  parameter({ kind: 'identity', selection: 'groupId' });
export const Role = (): ParameterDecorator => parameter({ kind: 'identity', selection: 'role' });
export const Route = (): ParameterDecorator => parameter({ kind: 'route' });
export const Args = (): ParameterDecorator => parameter({ kind: 'args' });
export const Arg = (index: number, options?: ArgumentOptions): ParameterDecorator =>
  parameter({
    kind: 'arg',
    argument: index,
    ...(options === undefined ? {} : { options: snapshot(options) }),
  });
export const Option = (name: string, options: OptionOptions = {}): ParameterDecorator =>
  parameter({ kind: 'option', key: name, options: snapshot(options) });
export const Slot = (name: string, options: SlotOptions): ParameterDecorator =>
  parameter({ kind: 'slot', key: name, options: snapshot(options) });
export const Rest = (options: RestOptions = {}): ParameterDecorator =>
  parameter({ kind: 'rest', options: snapshot(options) });

const attachments = (selection: 'all' | 'image', options: AttachmentOptions): ParameterDecorator =>
  parameter({ kind: 'attachments', selection, options: snapshot(options) });
export const Attachments = (options: AttachmentOptions = {}): ParameterDecorator =>
  attachments('all', options);
export const Images = (options: AttachmentOptions = {}): ParameterDecorator =>
  attachments('image', options);

export function readModule(type: Type): ModuleMetadata {
  const result = metadata<ModuleMetadata>(MODULE, type);
  if (!result) throw new FrameworkError('DEPENDENCY', `${type.name} is missing @Module`);
  return result;
}
export const isController = (type: Type): boolean => metadata(CONTROLLER, type) === true;

export function constructorTokens(type: Type, controller = false): InjectionToken[] {
  if (!(controller ? isController(type) : metadata(INJECTABLE, type) === true)) {
    throw new FrameworkError(
      'DEPENDENCY',
      `${type.name} requires ${controller ? '@Controller' : '@Injectable'}`,
    );
  }
  const types = metadata<unknown[]>('design:paramtypes', type);
  const overrides =
    metadata<Map<number, InjectionToken>>(INJECT, type) ?? new Map<number, InjectionToken>();
  if (types === undefined && type.length === 0 && !overrides.size) {
    let parent: unknown = Object.getPrototypeOf(type);
    while (isType(parent)) {
      const inherited = metadata<unknown[]>('design:paramtypes', parent);
      if (
        parent.length ||
        inherited?.length ||
        metadata<Map<number, InjectionToken>>(INJECT, parent)?.size
      )
        throw new FrameworkError(
          'DEPENDENCY',
          `${type.name} must explicitly declare its inherited constructor dependencies`,
        );
      if (inherited) break;
      parent = Object.getPrototypeOf(parent);
    }
  }
  const length = Math.max(
    type.length,
    types?.length ?? 0,
    ...[...overrides.keys()].map((i) => i + 1),
  );
  const forbidden = new Set<unknown>([Object, Function, String, Number, Boolean, Array, Promise]);
  return Array.from({ length }, (_, index) => {
    const token: unknown = overrides.has(index) ? overrides.get(index) : types?.[index];
    if (
      (!overrides.has(index) && forbidden.has(token)) ||
      !(typeof token === 'string' || typeof token === 'symbol' || isType(token))
    ) {
      throw new FrameworkError(
        'DEPENDENCY',
        `Cannot infer ${type.name} constructor parameter ${index}; use a value import or @Inject(token)`,
      );
    }
    return token;
  });
}

export function readHandlers(
  type: Type,
  moduleGuards: readonly GuardDeclaration[] = [],
  moduleMiddlewares: readonly InjectionToken<ContextMiddleware>[] = [],
): HandlerMetadata[] {
  const result: HandlerMetadata[] = [];
  const seen = new Set<string>();
  const controllerGuards = [...moduleGuards, ...inheritedControls<GuardDeclaration>(type, GUARDS)];
  const controllerMiddlewares = [
    ...moduleMiddlewares,
    ...inheritedControls<InjectionToken<ContextMiddleware>>(type, MIDDLEWARES),
  ];
  validateAccessRules(controllerGuards);
  let prototype: object | null = type.prototype as object;
  while (prototype && prototype !== Object.prototype) {
    const declarations = metadata<HandlerDeclaration[]>(HANDLERS, prototype) ?? [];
    for (const key of Object.getOwnPropertyNames(prototype)) {
      if (seen.has(key)) continue;
      const entry = declarations.find((item) => item.method === key);
      const controllable = entry !== undefined && entry.kind !== 'event';
      if (metadata(MIDDLEWARES, prototype, key) && !controllable)
        throw new FrameworkError(
          'CONFIG',
          'Method middleware requires @Command, @OnButton or @OnAttachment',
        );
      if ((metadata(GUARDS, prototype, key) || metadata(COOLDOWN, prototype, key)) && !controllable)
        throw new FrameworkError(
          'CONFIG',
          'Method guards and cooldowns require @Command, @OnButton or @OnAttachment',
        );
      const params = metadata<ParameterBinding[]>(PARAMETERS, prototype, key);
      if (
        params?.some((p) => p.kind === 'attachments') &&
        !(entry && (entry.kind === 'command' || entry.kind === 'attachment'))
      )
        throw new FrameworkError(
          'CONFIG',
          'Attachment parameters require @Command or @OnAttachment',
        );
      if (
        params?.some(
          (p) => p.kind === 'identity' || p.kind === 'context-value' || p.kind === 'route',
        ) &&
        !controllable
      )
        throw new FrameworkError(
          'CONFIG',
          'Identity, route and context value parameters require @Command, @OnButton or @OnAttachment',
        );
    }
    for (const entry of declarations) {
      if (seen.has(entry.method)) continue;
      const parameters = metadata<ParameterBinding[]>(PARAMETERS, prototype, entry.method) ?? [];
      const parameterTypes =
        metadata<unknown[]>('design:paramtypes', prototype, entry.method) ?? [];
      const method: unknown = Object.getOwnPropertyDescriptor(prototype, entry.method)?.value;
      const count = Math.max(
        typeof method === 'function' ? method.length : 0,
        parameterTypes.length,
      );
      if (
        parameters.length !== count ||
        parameters.some(
          (p) =>
            p.index >= count ||
            (entry.kind !== 'command' &&
              p.kind !== 'context' &&
              !(
                entry.kind !== 'event' &&
                (p.kind === 'context-value' || p.kind === 'route' || p.kind === 'identity')
              ) &&
              !(entry.kind === 'attachment' && p.kind === 'attachments')),
        )
      ) {
        throw new FrameworkError(
          'CONFIG',
          `Invalid parameter decorators on ${tokenName(type)}.${entry.method}`,
        );
      }
      const cooldown = metadata<Readonly<CooldownOptions>>(COOLDOWN, prototype, entry.method);
      const guards =
        entry.kind === 'event'
          ? []
          : [
              ...controllerGuards,
              ...(metadata<readonly GuardDeclaration[]>(GUARDS, prototype, entry.method) ?? []),
            ];
      if (entry.kind !== 'event') validateAccessRules(guards, entry.kind);
      result.push({
        ...entry,
        parameters: [...parameters].sort((a, b) => a.index - b.index),
        guards,
        middlewares:
          entry.kind === 'event'
            ? []
            : [
                ...controllerMiddlewares,
                ...(metadata<readonly InjectionToken<ContextMiddleware>[]>(
                  MIDDLEWARES,
                  prototype,
                  entry.method,
                ) ?? []),
              ],
        ...(cooldown === undefined ? {} : { cooldown }),
      });
    }
    for (const key of Object.getOwnPropertyNames(prototype)) seen.add(key);
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
  return result.sort((a, b) => (a.method < b.method ? -1 : a.method > b.method ? 1 : 0));
}
