import { AppError } from './AppError.js';

/**
 * Platform account suspension. `status` is the only source of truth; legacy rows without the
 * field are active (the schema default), so nobody is locked out by the migration itself.
 */
export const isSuspended = (user) => user?.status === 'suspended';

export const assertNotSuspended = (user) => {
  if (isSuspended(user)) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account has been suspended. Contact support for help.');
  }
};
