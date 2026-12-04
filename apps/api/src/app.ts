import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { accountRoutes, clerkWebhook } from './accounts.js';
import { adminRoutes } from './admin.js';
import { applicationRoutes } from './applications.js';
import { availabilityRoutes } from './availability.js';
import { catalogRoutes } from './catalog.js';
import { config } from './config.js';
import { authenticate, correlate, db, errorHandler, HttpError, logger, type Authenticate } from './core.js';
import { createHub } from './hub.js';
import { interviewRoutes } from './interviews.js';
import { notificationRoutes } from './notifications.js';
import { resumeRoutes } from './resumes.js';

export async function createApp(
  verify: Authenticate = authenticate,
  redisUrl = config.redisUrl ?? 'redis://127.0.0.1:6379',
) {
  const app = express();
  const server = createServer(app);
  const allowedOrigin = (origin?: string) =>
    !origin ||
    config.origins.includes(origin) ||
    (!config.production && /^https?:\/\/localhost:\d+$/.test(origin));
  const hub = await createHub(redisUrl, verify, allowedOrigin);
  app.set('trust proxy', config.trustProxy);
  app.set('json replacer', (_key: string, value: unknown) => (value === null ? undefined : value));
  app.use(
    helmet({
      crossOriginResourcePolicy: false,
      strictTransportSecurity: config.production ? undefined : false,
    }),
  );
  app.use(correlate);
  app.use(
    cors({
      origin: (origin, callback) => callback(null, allowedOrigin(origin)),
      credentials: true,
      exposedHeaders: ['X-Correlation-ID', 'Location', 'Content-Disposition'],
    }),
  );

  app.use('/api', async (req, res, next) => {
    if (req.path === '/health') return next();
    const path = req.path.toLowerCase();
    const rule =
      path === '/resumes/upload'
        ? ['upload', 10]
        : path.startsWith('/webhooks/')
          ? ['webhook', 60]
          : /^\/jobs\/[^/]+\/applications$/.test(path)
            ? ['application', 20]
            : ['global', 120];
    try {
      const minute = Math.floor(Date.now() / 60000);
      const pipeline = hub.redis.multi();
      for (const bucket of new Set(['global', rule[0]])) {
        const key = `hirewise:rate:${minute}:${req.ip}:${bucket}`;
        pipeline.incr(key).expire(key, 120);
      }
      const results = await pipeline.exec();
      if (Number(results[0]) > 120 || (rule[0] !== 'global' && Number(results[2]) > Number(rule[1]))) {
        res.set('Retry-After', String(60 - (Math.floor(Date.now() / 1000) % 60)));
        return res.status(429).send('API calls quota exceeded.');
      }
    } catch {
      logger.warn({ correlationId: req.correlationId }, 'rate limit store unavailable');
    }
    next();
  });

  if (!config.production) {
    const require = createRequire(import.meta.url);
    const swaggerUi = dirname(require.resolve('swagger-ui-dist/package.json'));
    app.get('/swagger/v1/swagger.json', (_req, res) =>
      res.sendFile(resolve('contracts/aspnet-openapi.json')),
    );
    app.get('/swagger/swagger-initializer.js', (_req, res) =>
      res
        .type('text/javascript')
        .send(
          "window.onload = () => SwaggerUIBundle({ url: '/swagger/v1/swagger.json', dom_id: '#swagger-ui', presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset], layout: 'StandaloneLayout' });",
        ),
    );
    app.use('/swagger', express.static(swaggerUi));
  }
  if (config.storage.toLowerCase() === 'localstorage') {
    app.use('/uploads', express.static(resolve(config.uploads), { index: false, dotfiles: 'deny' }));
  }

  app.use(hub.router);
  const api = express.Router();
  clerkWebhook(api);
  api.use(express.json({ limit: '1mb', strict: false }));
  api.get('/health', async (_req, res) => {
    const connected = await db.$queryRaw`SELECT 1`.then(
      () => true,
      () => false,
    );
    res.json({
      status: connected ? 'Healthy' : 'Degraded',
      database: connected ? 'Connected' : 'Disconnected',
      service: 'HireWise.Api',
      timestamp: new Date(),
    });
  });
  api.use(async (req, _res, next) => {
    req.identity = await verify(req.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]);
    next();
  });
  accountRoutes(api);
  catalogRoutes(api);
  resumeRoutes(api);
  availabilityRoutes(api);
  applicationRoutes(api, hub);
  interviewRoutes(api, hub);
  notificationRoutes(api);
  adminRoutes(api);
  app.use('/api', api);
  app.use((_req, _res, next) => next(new HttpError(404, 'Resource not found')));
  app.use(errorHandler);
  hub.attach(server);
  return { app, api, server, hub };
}
