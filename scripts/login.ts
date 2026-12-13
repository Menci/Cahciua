import { Format, initLogger, LogLevel, useGlobalLogger } from '@guiiai/logg';

import { loadConfig } from '@cahciua/core';
import { runTelegramLogin } from '@cahciua/platform-telegram';

initLogger(LogLevel.Log, Format.Pretty);
const logger = useGlobalLogger('login');
const config = loadConfig();

runTelegramLogin({
  apiId: config.telegram.apiId,
  apiHash: config.telegram.apiHash,
  sessionPaths: config.telegram,
  logger,
}).catch(error => {
  logger.withError(error).error('Login failed');
  process.exit(1);
});
