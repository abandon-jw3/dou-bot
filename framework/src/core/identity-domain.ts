import { FrameworkError } from './errors.js';
import type { UserAddress } from '../contracts.js';
import { addressId } from './group-routes.js';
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

export function assertUserAddress(address: UserAddress) {
  addressId(address?.appId);
  addressId(address.openid);
  if (address.scene !== 'group' && address.scene !== 'private')
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid user address scene');
}

export function assertIdentityList(value: unknown): asserts value is readonly unknown[] {
  if (!Array.isArray(value))
    throw new FrameworkError(
      'HANDLER_CONTRACT',
      'Expected an array for a batch identity operation',
    );
}
