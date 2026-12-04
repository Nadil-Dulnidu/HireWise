import { createApp } from './app.js';
import { config } from './config.js';
import { db, logger } from './core.js';

async function start() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is required.');
  if (config.production) {
    const required = {
      REDIS_URL: config.redisUrl,
      CLERK_AUTHORITY: config.clerkIssuer,
      CLERK_WEBHOOK_SECRET: config.clerkWebhookSecret,
      AI_SERVICE_API_KEY: config.aiKey,
      AI_SERVICE_INTERNAL_KEY: config.callbackKey,
    };
    const missing = Object.entries(required)
      .filter(([, value]) => !value || value === 'placeholder_not_set')
      .map(([name]) => name);
    if (missing.length) throw new Error(`Missing production configuration: ${missing.join(', ')}`);
  }
  const { server, hub } = await createApp();
  server.listen(config.port, '0.0.0.0', () => logger.info({ port: config.port }, 'HireWise API listening'));
  const stop = async () => {
    const deadline = setTimeout(() => process.exit(1), 9000).unref();
    server.close();
    await hub.close();
    await db.$disconnect();
    clearTimeout(deadline);
  };
  process.once('SIGTERM', () => {
    void stop();
  });
  process.once('SIGINT', () => {
    void stop();
  });
}

start().catch((error: Error) => {
  logger.fatal({ error: error.message }, 'API startup failed');
  process.exitCode = 1;
});
