import { startApp } from './app';
import { setupLogger, useLogger } from './config/logger';

setupLogger();
const logger = useLogger('cahciua');

startApp().catch(err => {
  logger.withError(err).error('Fatal error');
  process.exit(1);
});
