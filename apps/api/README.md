# HireWise API

The business API runs on Node.js 24, Express 5, TypeScript, and Prisma 7. React, Flutter, and FastAPI use the existing `/api` routes. The Node service also hosts the SignalR JSON hub at `/hubs/notifications`. Redis shares the hub's HTTP transport state and events across instances.

## Run locally

From the repository root, copy `.env.example` to `.env` and set the Clerk values for the development instance. With Docker Compose, the `api-migrate` service prepares the database before the API starts.

```sh
docker compose up -d --build
```

For development without an API container, start PostgreSQL and Redis with `docker compose up -d postgres redis` from the repository root. In `apps/api`, copy [`.env.example`](.env.example) to `.env`, set the Clerk values, and match the FastAPI keys if you changed them. Then run the following commands from `apps/api`.

```sh
npm ci
npm run db:baseline
npm run dev
```

The API listens at `http://localhost:5101`. Use `/api/health` to check PostgreSQL connectivity and `/swagger` to browse the exported v1 contract in development. Set `UPLOADS_DIR` to the local upload directory when moving an existing installation. Compose mounts the existing `api_uploads` volume at `/app/uploads`.

## Database ownership

Use `npm run db:baseline` once for a database managed by EF Core. The command checks the final EF migration and compares the live schema to Prisma before recording the baseline. It applies the baseline SQL on an empty database. Availability times use PostgreSQL `interval` and are written through parameterized Prisma SQL. FastAPI continues to use the existing physical names and data types.

Run `npm run db:deploy` to apply subsequent reviewed migrations, using `DATABASE_DIRECT_URL` if the runtime connection is pooled. Keep the API schema compatible with ASP.NET during the rollback window. See the [deployment guide](../../README.md#testing-and-deployment) for the production procedure.

## Verification

```sh
npm run build
npm test
```

Set `TEST_DATABASE_URL` and `TEST_REDIS_URL` to isolated services to run the full integration suite. `LEGACY_API_URL` enables HTTP comparison against a running ASP.NET instance. `TEST_AI_PYTHON` enables the FastAPI workflow test using deterministic model responses. `TEST_FLUTTER_CMD` enables the Flutter SignalR test after `flutter pub get` in `apps/mobile`. GitHub Actions runs the PostgreSQL, Redis, FastAPI, and Flutter checks.
