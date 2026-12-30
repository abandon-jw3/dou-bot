import type { Awaitable, InjectionToken } from '../contracts.js';
import { FrameworkError } from './errors.js';

interface Binding {
  readonly token: InjectionToken;
  readonly attach: (service: unknown, instance: object) => () => Awaitable<void>;
}

// Only decorator declarations live on the class. Instances and cleanup belong to the container.
const declarations = new WeakMap<object, Binding[]>();

/**
 * Bind an external listener from a decorator. After all managed instances initialize,
 * resolve the service in its own module and return a detach function. Detach may be async.
 */
export function bindOnInit<T>(
  prototype: object,
  token: InjectionToken<T>,
  attach: (service: T, instance: object) => () => Awaitable<void>,
): void {
  if (!prototype || typeof prototype !== 'object' || typeof attach !== 'function')
    throw new FrameworkError('CONFIG', 'Expected a prototype and a listener binding');
  const bindings = declarations.get(prototype) ?? [];
  bindings.push({ token, attach: (service, instance) => attach(service as T, instance) });
  declarations.set(prototype, bindings);
}

export function* initBindings(instance: object): Iterable<Binding> {
  let prototype: object | null = Reflect.getPrototypeOf(instance);
  while (prototype && prototype !== Object.prototype) {
    const bindings = declarations.get(prototype);
    if (bindings) yield* bindings;
    prototype = Reflect.getPrototypeOf(prototype);
  }
}
