import { FrameworkError } from '../core/errors.js';

/** QQ sends seconds as JSON numbers or decimal strings, never coerced booleans/arrays. */
export function lifetimeSeconds(value: unknown): number {
  const seconds =
    typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value))
      ? Number(value)
      : NaN;
  const milliseconds = Math.round(seconds * 1000);
  if (seconds <= 0 || !Number.isSafeInteger(milliseconds) || milliseconds / 1000 !== seconds)
    throw new FrameworkError('PROTOCOL', 'Invalid QQ lifetime');
  return seconds;
}
