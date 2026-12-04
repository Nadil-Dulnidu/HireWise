import { config as loadEnv } from 'dotenv';

loadEnv({ quiet: true });
loadEnv({ path: '../../.env', quiet: true });

const env = process.env;
export const config = {
  production: env.NODE_ENV === 'production',
  port: Number(env.PORT ?? 5101),
  databaseUrl: env.DATABASE_URL,
  poolSize: Number(env.DATABASE_POOL_SIZE ?? 5),
  redisUrl: env.REDIS_URL,
  clerkIssuer: (env.CLERK_AUTHORITY ?? env.Clerk__Authority ?? '').replace(/\/$/, ''),
  clerkSecret: env.CLERK_SECRET_KEY,
  clerkWebhookSecret: env.CLERK_WEBHOOK_SECRET ?? env.Clerk__WebhookSecret,
  aiUrl: (env.AI_SERVICE_BASE_URL ?? env.AiService__BaseUrl ?? 'http://localhost:8000').replace(/\/$/, ''),
  aiKey: env.AI_SERVICE_API_KEY ?? env.AiService__ApiKey,
  callbackKey: env.AI_SERVICE_INTERNAL_KEY ?? env.DOTNET_API_INTERNAL_KEY,
  origins: (env.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173,http://localhost:3000,http://localhost:4173')
    .split(',')
    .map((origin) => origin.trim()),
  trustProxy: Number(env.TRUST_PROXY_HOPS ?? 0),
  storage: env.STORAGE_PROVIDER ?? env.Storage__Provider ?? 'LocalStorage',
  uploads: env.UPLOADS_DIR ?? 'uploads',
  bucket: env.GCP_STORAGE_BUCKET ?? env.Storage__Gcp__BucketName,
  emailEnabled: (env.RESEND_ENABLED ?? env.Resend__Enabled) === 'true',
  emailKey: env.RESEND_API_KEY,
  emailFrom:
    env.RESEND_FROM_EMAIL ??
    env.RESEND_FROM_ADDRESS ??
    env.Resend__FromAddress ??
    'HireWise <onboarding@resend.dev>',
};
