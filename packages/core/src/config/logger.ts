import { Format, initLogger, LogLevel, useGlobalLogger } from '@guiiai/logg';
import type { Logger } from '@guiiai/logg';

export const setupLogger = () => {
  const isDev = process.env.NODE_ENV !== 'production';
  initLogger(
    isDev ? LogLevel.Debug : LogLevel.Log,
    isDev ? Format.Pretty : Format.JSON,
  );
};

export const useLogger = (context: string) => useGlobalLogger(context);

export const formatChatLabel = (chatId: string, title?: string): string =>
  title && title.trim().length > 0 ? `${title.trim()} (${chatId})` : chatId;

const wrapLogger = (
  base: Logger,
  getDynamicFields: () => Record<string, unknown>,
  pendingFields?: Record<string, unknown>,
): Logger => {
  const materialize = (): Logger => base.withFields({ ...getDynamicFields(), ...pendingFields });

  return {
    useGlobalConfig: () => wrapLogger(base.useGlobalConfig(), getDynamicFields, pendingFields),
    child: fields => wrapLogger(
      base,
      getDynamicFields,
      fields ? { ...pendingFields, ...fields } : pendingFields,
    ),
    withContext: ctx => wrapLogger(base.withContext(ctx), getDynamicFields, pendingFields),
    withLogLevel: lvl => wrapLogger(base.withLogLevel(lvl), getDynamicFields, pendingFields),
    withLogLevelString: lvl => wrapLogger(base.withLogLevelString(lvl), getDynamicFields, pendingFields),
    withFormat: fmt => wrapLogger(base.withFormat(fmt), getDynamicFields, pendingFields),
    withFields: fields => wrapLogger(base, getDynamicFields, { ...pendingFields, ...fields }),
    withField: (key, value) => wrapLogger(base, getDynamicFields, { ...pendingFields, [key]: value }),
    withError: err => wrapLogger(base.withError(err), getDynamicFields, pendingFields),
    withCallStack: err => wrapLogger(base.withCallStack(err), getDynamicFields, pendingFields),
    withTimeFormatter: fn => wrapLogger(base.withTimeFormatter(fn), getDynamicFields, pendingFields),
    withErrorProcessor: fn => wrapLogger(base.withErrorProcessor(fn), getDynamicFields, pendingFields),
    withAfterLog: fn => base.withAfterLog(fn),
    debug: (msg, ...rest) => materialize().debug(msg, ...rest),
    verbose: (msg, ...rest) => materialize().verbose(msg, ...rest),
    log: (msg, ...rest) => materialize().log(msg, ...rest),
    warn: (msg, ...rest) => materialize().warn(msg, ...rest),
    error: (msg, stack, ...rest) => materialize().error(msg, stack, ...rest),
    errorWithError: (msg, err, ...rest) => materialize().errorWithError(msg, err, ...rest),
  };
};

/**
 * Wraps a `@guiiai/logg` `Logger` using only its public API so dynamic fields
 * (such as live `chat: "<title> (<chatId>)"`) are evaluated on every emit and
 * automatically inherited across `withContext()` / `withFields()` calls.
 */
export const createScopedFieldLogger = (
  base: Logger,
  getDynamicFields: () => Record<string, unknown>,
): Logger => wrapLogger(base, getDynamicFields);
