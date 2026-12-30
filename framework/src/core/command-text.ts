import { FrameworkError } from './errors.js';
import { optionLike } from './parser.js';

export interface CommandOptionInput {
  /** Long option name, without the leading "--". Omit the value for a flag. */
  readonly option: string;
  readonly value?: string | number | boolean;
}

/** Encode a single positional argument for the command parser. Keep QQ inputs on one line. */
export function encodeCommandArgument(value: string | number): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string')
    throw new FrameworkError('HANDLER_CONTRACT', 'Expected a string or finite number');
  const text = value.replace(/[\r\n]+/gu, ' ');
  if (text && !/[\s"'\\]/u.test(text) && !optionLike({ value: text, literal: false })) return text;
  return `"${text.replace(/["\\]/gu, '\\$&')}"`;
}

/** Build a command for keyboard actions and inline inputs. Include any command prefix in name. */
export function commandText(
  name: string,
  ...args: readonly (string | number | null | undefined | CommandOptionInput)[]
): string {
  if (typeof name !== 'string' || !name || /\s/u.test(name))
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid command name');
  const parts = [name];
  for (const arg of args) {
    if (arg == null) continue;
    if (typeof arg !== 'object') {
      parts.push(encodeCommandArgument(arg));
      continue;
    }
    const { option, value } = arg;
    if (typeof option !== 'string' || !/^\p{L}[\p{L}\p{N}_-]*$/u.test(option))
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid command option name');
    if (typeof value === 'boolean') parts.push(`--${option}=${value}`);
    else {
      parts.push(`--${option}`);
      if (value !== undefined) parts.push(encodeCommandArgument(value));
    }
  }
  return parts.join(' ');
}
