import { isTransientError } from '@cahciua/contracts';
import {
  BadRequestError,
  ChannelInvalidError,
  ChannelMonoforumUnsupportedError,
  ChannelPrivateError,
  ChatAdminRequiredError,
  ChatIdInvalidError,
  FileReferenceExpiredError,
  FloodWaitError,
  ForbiddenError,
  NotFoundError,
  ParticipantIdInvalidError,
  PeerIdInvalidError,
  RPCError,
  ServerError,
  TimedOutError,
  UnauthorizedError,
  UserIdInvalidError,
  UserNotParticipantError,
} from 'teleproto/errors';

const PERMANENT_TELEGRAM_RPC_CODES = new Set(['MESSAGE_NOT_FOUND']);

export const isInaccessibleChatError = (error: unknown): boolean =>
  error instanceof ChatAdminRequiredError
  || error instanceof ChannelPrivateError
  || error instanceof ChannelInvalidError
  || error instanceof ChatIdInvalidError
  || error instanceof PeerIdInvalidError
  || error instanceof ChannelMonoforumUnsupportedError;

export const isParticipantLookupError = (error: unknown): boolean =>
  error instanceof UserNotParticipantError
  || error instanceof ParticipantIdInvalidError
  || error instanceof UserIdInvalidError
  || error instanceof ChatAdminRequiredError
  || error instanceof ChannelInvalidError
  || error instanceof ChannelPrivateError;

const isFileReferenceExpired = (error: unknown): boolean =>
  error instanceof FileReferenceExpiredError
  || (error instanceof RPCError && error.errorMessage === 'FILE_REFERENCE_EXPIRED');

export const isPermanentTelegramError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (isFileReferenceExpired(current)) return false;
    if (
      isInaccessibleChatError(current)
      || current instanceof BadRequestError
      || current instanceof ForbiddenError
      || current instanceof UnauthorizedError
      || current instanceof NotFoundError
      || (current instanceof RPCError && PERMANENT_TELEGRAM_RPC_CODES.has(current.errorMessage))
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};

export const isTransientTelegramError = (error: unknown): boolean => {
  if (isPermanentTelegramError(error)) return false;
  if (isTransientError(error)) return true;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (
      current instanceof ServerError
      || current instanceof TimedOutError
      || current instanceof FloodWaitError
      || isFileReferenceExpired(current)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};

export const getTelegramRetryAfterMs = (error: unknown): number | undefined => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (current instanceof FloodWaitError && typeof current.seconds === 'number' && Number.isFinite(current.seconds))
      return Math.max(0, current.seconds) * 1_000;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
};
