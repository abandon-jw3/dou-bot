import { FrameworkError } from './errors.js';
import { hasControlCharacters } from './utils.js';

export function validateDomain(value: unknown): asserts value is string | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'string' ||
      !value.trim() ||
      value.trim() !== value ||
      value.length > 1024 ||
      hasControlCharacters(value, true))
  )
    throw new FrameworkError('CONFIG', 'Invalid identity domain');
}

export function identityDomain(appId: string, value?: string): string {
  validateDomain(value);
  return value === undefined ? 'app:' + appId : 'domain:' + value;
}
