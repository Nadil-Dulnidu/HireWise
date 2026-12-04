import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { HttpTransportType, HubConnectionBuilder, LogLevel } from '@microsoft/signalr';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Webhook } from 'svix';

type Routes = { paths: Record<string, Record<string, unknown>> };
const openApi = JSON.parse(
  await readFile(new URL('../contracts/aspnet-openapi.json', import.meta.url), 'utf8'),
) as Routes;
const methods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);

const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address !== 'string');
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });

async function closeServer(server: Server) {
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  server.closeAllConnections();
  await closed;
}

async function body(response: Response, status: number) {
  const output = await response.json();
  assert.equal(response.status, status, JSON.stringify(output));
  return output;
}

async function until<T>(check: () => Promise<T | undefined>, label: string, timeout = 15000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await pause(200);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function pdfFixture() {
  const text =
    'BT /F1 12 Tf 30 150 Td (Example Candidate has five years of experience with TypeScript) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test('ASP.NET baseline contains all controller operations', () => {
  const operations = Object.values(openApi.paths).flatMap((path) =>
    Object.keys(path).filter((method) => methods.has(method)),
  );
  assert.equal(operations.length, 78);
});

test(
  'Express API and legacy SignalR clients',
  { skip: !process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL, timeout: 90000 },
  async (t) => {
    const uploads = await mkdtemp(join(tmpdir(), 'hirewise-api-test-'));
    const keys = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
    const issuerServer = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    const issuer = await listen(issuerServer);
    const aiCalls: { url?: string; body: Record<string, unknown>; key?: string }[] = [];
    let onAiRequest: ((call: (typeof aiCalls)[number]) => Promise<object>) | undefined;
    const aiServer = createServer(async (req, res) => {
      try {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(Buffer.from(chunk));
        const call = {
          url: req.url,
          body: parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {},
          key: String(req.headers['x-api-key']),
        };
        aiCalls.push(call);
        const output = await onAiRequest?.(call);
        res.writeHead(output ? 202 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(output ?? {}));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (error as Error).message }));
      }
    });

    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
    process.env.CLERK_AUTHORITY = issuer;
    process.env.AI_SERVICE_BASE_URL = await listen(aiServer);
    process.env.AI_SERVICE_API_KEY = 'test-ai-key';
    process.env.AI_SERVICE_INTERNAL_KEY = 'test-callback-key';
    process.env.STORAGE_PROVIDER = 'LocalStorage';
    process.env.UPLOADS_DIR = uploads;
    process.env.RESEND_ENABLED = 'false';
    process.env.CLERK_SECRET_KEY = '';
    process.env.CLERK_WEBHOOK_SECRET = `whsec_${Buffer.alloc(32, 61).toString('base64')}`;
    process.env.LOG_LEVEL = 'warn';
    process.env.TRUST_PROXY_HOPS = '1';
    t.after(async () => {
      await Promise.all([closeServer(issuerServer), closeServer(aiServer)]);
      await rm(uploads, { recursive: true, force: true });
    });

    const { createApp } = await import('../src/app.js');
    const { db, stamp } = await import('../src/core.js');
    const first = await createApp();
    const main = await listen(first.server);
    const second = await createApp();
    const replica = await listen(second.server);
    t.after(async () => {
      await Promise.all([first.hub.close(), second.hub.close()]);
      await Promise.all([closeServer(first.server), closeServer(second.server)]);
      await db.$disconnect();
    });

    const identifier = randomUUID();
    const company = await db.company.create({
      data: { ...stamp(), name: `Migration ${identifier}`, clerkOrganizationId: `org_${identifier}` },
    });
    const foreign = await db.company.create({
      data: { ...stamp(), name: `Foreign ${identifier}`, clerkOrganizationId: `other_${identifier}` },
    });
    const createUser = (role: string, companyId?: string) =>
      db.user.create({
        data: {
          ...stamp(),
          clerkUserId: `${role}_${randomUUID()}`,
          email: `${role}_${randomUUID()}@example.test`,
          firstName: role,
          lastName: 'User',
          role,
          status: 'ACTIVE',
          companyId,
        },
      });
    const [candidate, recruiter, interviewer, other, admin] = await Promise.all([
      createUser('CANDIDATE'),
      createUser('RECRUITER', company.id),
      createUser('INTERVIEWER', company.id),
      createUser('RECRUITER', foreign.id),
      createUser('ADMIN'),
    ]);
    const tokenFor = (subject: string, expirationTime = '10m') =>
      new SignJWT({})
        .setIssuer(issuer)
        .setSubject(subject)
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuedAt()
        .setExpirationTime(expirationTime)
        .sign(keys.privateKey);
    const [candidateJwt, recruiterJwt, privateJwt, otherJwt, adminJwt] = await Promise.all(
      [candidate, recruiter, interviewer, other, admin].map((user) => tokenFor(user.clerkUserId)),
    );
    const token = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });
    function api(path: string, method = 'GET', jwt?: string, data?: unknown) {
      return fetch(`${main}/api${path}`, {
        method,
        headers: {
          ...(jwt ? token(jwt) : {}),
          ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    }

    await t.test('route inventory agrees with the legacy Swagger contract', () => {
      const normalize = (path: string) => path.toLowerCase().replace(/\{[^}]+\}|:[^/]+/g, ':param');
      const expected = Object.entries(openApi.paths).flatMap(([path, operations]) =>
        Object.keys(operations)
          .filter((method) => methods.has(method))
          .map((method) => `${method} ${normalize(path)}`),
      );
      const implemented = first.api.stack.flatMap((layer) => {
        const route = layer.route as { path: string; methods: Record<string, boolean> } | undefined;
        return route
          ? Object.keys(route.methods).map((method) => `${method} ${normalize(`/api${route.path}`)}`)
          : [];
      });
      assert.deepEqual(implemented.sort(), expected.sort());
    });

    await t.test('public, credentials, and old runtime response shapes', async () => {
      const health = await body(await api('/health'), 200);
      assert.equal(health.database, 'Connected');
      const publicSample = await body(await api(`/jobs?search=${identifier}`), 200);
      assert.deepEqual(publicSample.data, {
        items: [],
        page: 1,
        pageSize: 20,
        totalCount: 0,
        totalPages: 0,
        hasPreviousPage: false,
        hasNextPage: false,
      });
      assert.equal((await api('/users/me')).status, 401);
      assert.equal(
        (await api('/users/me', 'GET', await tokenFor(candidate.clerkUserId, '1 second ago'))).status,
        401,
      );
      assert.equal((await api('/users/me/role', 'PUT', candidateJwt, { role: 'ADMIN' })).status, 403);
      const current = await body(await api('/users/me', 'GET', candidateJwt), 200);
      assert.equal(current.data.id, candidate.id);
      assert.equal(current.data.companyId, undefined);
      const response = await fetch(`${main}/api/jobs?search=${identifier}`, {
        headers: { 'X-Correlation-ID': 'migration-test' },
      });
      assert.equal(response.headers.get('X-Correlation-ID'), 'migration-test');
      if (process.env.LEGACY_API_URL) {
        const legacy = await body(
          await fetch(`${process.env.LEGACY_API_URL}/api/jobs?search=${identifier}`),
          200,
        );
        assert.deepEqual(legacy.data, publicSample.data);
        const legacyHealth = await body(await fetch(`${process.env.LEGACY_API_URL}/api/health`), 200);
        const { timestamp: _legacyStamp, ...legacyState } = legacyHealth;
        const { timestamp: _newStamp, ...newState } = health;
        assert.deepEqual(newState, legacyState);
      }
    });

    await t.test('every route matches the legacy anonymous access status', async () => {
      const legacy = process.env.LEGACY_API_URL;
      const id = randomUUID();
      const publicStatuses = new Map([
        ['get /api/health', 200],
        ['get /api/jobs', 200],
        ['get /api/jobs/{id}', 404],
        ['post /api/webhooks/clerk', 400],
        ['post /api/internal/ai-callback', 403],
      ]);
      for (const [template, operations] of Object.entries(openApi.paths)) {
        for (const method of Object.keys(operations).filter((value) => methods.has(value))) {
          const route = template.replace(/\{[^}]+\}/g, id);
          const expected = publicStatuses.get(`${method} ${template.toLowerCase()}`) ?? 401;
          const upload = template.toLowerCase() === '/api/resumes/upload';
          const headers = new Headers({ 'X-Forwarded-For': '192.0.2.15' });
          if (!upload) headers.set('Content-Type', 'application/json');
          const options = {
            method: method.toUpperCase(),
            headers,
            body: upload ? new FormData() : method === 'get' ? undefined : '{}',
          };
          for (const base of legacy ? [main, legacy] : [main]) {
            const response = await fetch(`${base}${route}`, options);
            await response.arrayBuffer();
            assert.equal(response.status, expected, `${method} ${template} at ${base}`);
          }
        }
      }
    });

    await t.test('Clerk webhook validates the raw body and persists a candidate profile', async () => {
      const id = `user_${randomUUID()}`;
      const msgId = randomUUID();
      const timestamp = new Date();
      const payload = JSON.stringify({
        type: 'user.created',
        data: {
          id,
          first_name: 'Webhook',
          email_addresses: [{ id: 'email_1', email_address: `${id}@example.test` }],
          unsafe_metadata: { role: 'ADMIN' },
        },
      });
      const sign = new Webhook(process.env.CLERK_WEBHOOK_SECRET!).sign(msgId, timestamp, payload);
      const send = (signature: string) =>
        fetch(`${main}/api/webhooks/clerk`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'svix-id': msgId,
            'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
            'svix-signature': signature,
          },
          body: payload,
        });
      assert.equal((await send('v1,bad-signature')).status, 400);
      assert.equal((await body(await send(sign), 200)).received, true);
      assert.equal((await db.user.findUnique({ where: { clerkUserId: id } }))?.role, 'CANDIDATE');
    });

    let jobId: string;
    let applicationId: string;
    let workflowId: string;
    await t.test('jobs, uploads, availability, and AI callback lifecycle', async () => {
      const job = await body(
        await api('/jobs', 'POST', recruiterJwt, {
          title: `Test ${identifier}`,
          description: 'A sufficiently detailed job description.',
          requirements: 'TypeScript',
          location: 'Colombo',
          salaryMin: 10.5,
          status: 'OPEN',
        }),
        201,
      );
      jobId = job.data.id;
      assert.equal(job.data.salaryMin, 10.5);
      assert.equal((await api(`/jobs/${jobId}/status`, 'PUT', otherJwt, { status: 'CLOSED' })).status, 403);
      const invalid = new FormData();
      invalid.set('file', new Blob(['text'], { type: 'application/pdf' }), 'invalid.pdf');
      assert.equal(
        (
          await fetch(`${main}/api/resumes/upload`, {
            method: 'POST',
            headers: token(candidateJwt),
            body: invalid,
          })
        ).status,
        400,
      );
      const form = new FormData();
      form.set('file', new Blob(['%PDF-1.4 sample'], { type: 'application/pdf' }), 'sample.pdf');
      const uploaded = await body(
        await fetch(`${main}/api/resumes/upload`, {
          method: 'POST',
          headers: token(candidateJwt),
          body: form,
        }),
        200,
      );
      const download = await fetch(`${main}/api/resumes/${uploaded.data.id}/download`, {
        headers: token(candidateJwt),
      });
      assert.equal(download.status, 200);
      assert.equal(await download.text(), '%PDF-1.4 sample');
      const window = {
        dayOfWeek: 'Monday',
        startTime: '09:00:00',
        endTime: '11:00:00',
        timezone: 'Asia/Colombo',
        isRecurring: true,
      };
      const slot = await body(await api('/availability', 'POST', candidateJwt, window), 201);
      await body(await api('/availability', 'POST', privateJwt, window), 201);
      assert.equal(slot.data.startTime, '09:00:00');
      assert.equal(slot.data.dayOfWeek, 'Monday');
      assert.equal(
        (await api(`/availability/${slot.data.id}`, 'PUT', otherJwt, { endTime: '12:00:00' })).status,
        403,
      );
      assert.equal(
        (
          await body(
            await api(`/availability/${slot.data.id}`, 'PUT', candidateJwt, { endTime: '12:00:00' }),
            200,
          )
        ).data.endTime,
        '12:00:00',
      );

      onAiRequest = async (call) => {
        if (call.url !== '/api/v1/workflows/evaluate') return { workflow_id: workflowId };
        const id = String(call.body.application_id);
        const workflow = await db.aiWorkflow.create({
          data: {
            ...stamp(),
            applicationId: id,
            objective: 'Evaluation',
            currentStep: 'approval',
            status: 'AWAITING_APPROVAL',
          },
        });
        await db.application.update({ where: { id }, data: { aiWorkflowId: workflow.id } });
        workflowId = workflow.id;
        return { workflow_id: workflow.id, application_id: id, status: 'AWAITING_APPROVAL' };
      };
      const applied = await body(
        await api(`/jobs/${jobId}/applications`, 'POST', candidateJwt, { coverLetter: 'Hello' }),
        201,
      );
      applicationId = applied.data.id;
      assert.equal(applied.data.aiWorkflowId, workflowId);
      assert.equal(aiCalls.at(-1)?.key, 'test-ai-key');
      assert.equal((aiCalls.at(-1)?.body.candidate_slots as unknown[]).length, 1);
      assert.equal((await api(`/jobs/${jobId}/applications`, 'POST', candidateJwt, {})).status, 409);
      assert.equal((await api(`/applications/${applicationId}`, 'GET', otherJwt)).status, 403);
      const callback = (key: string, status: string) =>
        fetch(`${main}/api/internal/ai-callback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Internal-Key': key },
          body: JSON.stringify({ application_id: applicationId, workflow_id: workflowId, status }),
        });
      assert.equal((await callback('bad-key', 'AWAITING_APPROVAL')).status, 403);
      const callbacks = await Promise.all([
        callback('test-callback-key', 'AWAITING_APPROVAL'),
        callback('test-callback-key', 'AWAITING_APPROVAL'),
      ]);
      for (const response of callbacks) assert.equal((await body(response, 200)).status, 'AI_RECOMMENDED');
      assert.equal(
        await db.notification.count({
          where: { referenceId: applicationId, title: 'Application Under Review' },
        }),
        1,
      );
      assert.equal(
        (
          await body(
            await api(`/applications/${applicationId}/scheduling-readiness`, 'GET', recruiterJwt),
            200,
          )
        ).data.canApprove,
        true,
      );
      await body(await api(`/applications/${applicationId}/approve-interview`, 'PUT', recruiterJwt), 200);
      assert.equal(aiCalls.at(-1)?.url, `/api/v1/workflows/${workflowId}/approve-evaluation`);
      await db.aiWorkflow.update({
        where: { id: workflowId },
        data: { status: 'AWAITING_SCHEDULE_APPROVAL' },
      });
      await Promise.all(
        [
          callback('test-callback-key', 'AWAITING_SCHEDULE_APPROVAL'),
          callback('test-callback-key', 'AWAITING_SCHEDULE_APPROVAL'),
        ].map(async (promise) => body(await promise, 200)),
      );
      assert.equal(
        await db.notification.count({
          where: { referenceId: applicationId, title: 'Interview Slots Ready' },
        }),
        1,
      );
    });

    await t.test('interview scheduling, feedback, transactions, and admin reads', async () => {
      const nextMonday = new Date();
      nextMonday.setUTCDate(nextMonday.getUTCDate() + ((1 - nextMonday.getUTCDay() + 7) % 7 || 7));
      nextMonday.setUTCHours(9, 15, 0, 0);
      const end = new Date(nextMonday.getTime() + 45 * 60 * 1000);
      const scheduled = await body(
        await api('/interviews', 'POST', recruiterJwt, {
          applicationId,
          interviewerId: interviewer.id,
          scheduledStartTime: nextMonday,
          scheduledEndTime: end,
        }),
        201,
      );
      assert.equal(scheduled.data.applicationStatus, 'INTERVIEW_SCHEDULED');
      assert.equal(aiCalls.at(-1)?.url, `/api/v1/workflows/${workflowId}/confirm-schedule`);
      const id = scheduled.data.id;
      const score = {
        technicalSkillsRating: 5,
        problemSolvingRating: 4,
        communicationRating: 3,
        culturalFitRating: 2,
        recommendation: 'HIRE',
      };
      const feedback = await body(await api(`/interviews/${id}/feedback`, 'POST', privateJwt, score), 201);
      assert.equal(feedback.data.overallRating, 3.5);
      const edited = await body(
        await api(`/feedback/${feedback.data.id}`, 'PUT', privateJwt, { notes: 'Additional comment' }),
        200,
      );
      assert.equal(edited.data.recommendation, 'HIRE');
      assert.equal((await api(`/interviews/${id}/feedback`, 'GET', candidateJwt)).status, 403);
      assert.equal(
        (await body(await api(`/applications/${applicationId}`, 'GET', candidateJwt), 200)).data.status,
        'EVALUATION_PENDING',
      );
      assert.equal(
        (await body(await api('/analytics/platform-stats', 'GET', adminJwt), 200)).data.monthlyApplications
          .length,
        6,
      );
      assert((await body(await api('/platform-settings', 'GET', adminJwt), 200)).data.length >= 8);
      assert.equal(
        (await body(await api('/audit-logs/metadata', 'GET', adminJwt), 200)).data.entityTypes.includes(
          'InterviewFeedback',
        ),
        true,
      );
      assert(
        (await db.auditLog.count({ where: { entityId: id, entityType: 'Interview', action: 'UPDATE' } })) > 0,
      );
      await body(await api(`/jobs/${jobId}`, 'DELETE', recruiterJwt), 200);
      assert.equal((await api(`/applications/${applicationId}`, 'GET', candidateJwt)).status, 404);
    });

    for (const transport of [
      HttpTransportType.WebSockets,
      HttpTransportType.ServerSentEvents,
      HttpTransportType.LongPolling,
    ]) {
      await t.test(`SignalR ${HttpTransportType[transport]} delivers across replicas`, async () => {
        const connection = new HubConnectionBuilder()
          .withUrl(`${replica}/hubs/notifications`, {
            transport,
            accessTokenFactory: () => recruiterJwt,
            withCredentials: false,
          })
          .configureLogging(LogLevel.None)
          .build();
        try {
          await connection.start();
          await connection.invoke('JoinUserGroup', recruiter.clerkUserId);
          await assert.rejects(connection.invoke('JoinUserGroup', candidate.clerkUserId), /forbidden/i);
          await assert.rejects(connection.invoke('JoinCompanyGroup', foreign.id), /forbidden/i);
          await connection.invoke('JoinCompanyGroup', company.id);
          const message = new Promise((resolve) => connection.on('WorkflowStepUpdate', resolve));
          await first.hub.publish(`company_${company.id}`, 'WorkflowStepUpdate', {
            title: 'SignalR cross-instance delivery',
          });
          assert.deepEqual(
            await Promise.race([
              message,
              new Promise((resolve) => setTimeout(() => resolve(null), 4000).unref()),
            ]),
            { title: 'SignalR cross-instance delivery' },
          );
        } finally {
          await connection.stop();
        }
      });
    }

    await t.test(
      'Flutter’s SignalR client negotiates and receives a notification',
      { skip: !process.env.TEST_FLUTTER_CMD },
      async () => {
        const command = process.env.TEST_FLUTTER_CMD!;
        const args = [
          'test',
          '--no-pub',
          '--reporter',
          'expanded',
          'test/core/network/signalr_contract_test.dart',
        ];
        const options = {
          cwd: new URL('../../mobile/', import.meta.url),
          env: {
            ...process.env,
            TEST_HUB_URL: `${replica}/hubs/notifications`,
            TEST_HUB_TOKEN: candidateJwt,
            TEST_HUB_SUBJECT: candidate.clerkUserId,
          },
        };
        const child =
          process.platform === 'win32'
            ? spawn('cmd.exe', ['/d', '/c', command, ...args], options)
            : spawn(command, args, options);
        let output = '';
        child.stdout.on('data', (value) => {
          output += String(value);
        });
        child.stderr.on('data', (value) => {
          output += String(value);
        });
        const closed = new Promise<number | null>((resolve, reject) => {
          child.once('close', resolve);
          child.once('error', reject);
        });
        try {
          await Promise.race([
            until(
              async () => (output.includes('HIREWISE_SIGNALR_READY') ? true : undefined),
              'Flutter connection',
              30000,
            ),
            closed.then((code) => {
              assert.fail(`Flutter exited with ${code}: ${output}`);
            }),
          ]);
          await first.hub.publish(`user_${candidate.clerkUserId}`, 'ReceiveNotification', {
            title: 'Flutter compatibility',
          });
          assert.equal(await closed, 0, output);
        } finally {
          if (child.exitCode === null) child.kill();
        }
      },
    );

    await t.test(
      'real FastAPI evaluates, approves, schedules, and calls Express back',
      { skip: !process.env.TEST_AI_PYTHON },
      async () => {
        const reservation = createServer();
        const aiUrl = await listen(reservation);
        await closeServer(reservation);
        const boot =
          "import asyncio, sys, uvicorn; asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy()) if sys.platform == 'win32' else None; server = uvicorn.Server(uvicorn.Config('ai_service.main:app', host='127.0.0.1', port=int(sys.argv[1]))); asyncio.run(server.serve())";
        const python = spawn(process.env.TEST_AI_PYTHON!, ['-c', boot, new URL(aiUrl).port], {
          cwd: new URL('../../ai-service/', import.meta.url),
          env: {
            ...process.env,
            DATABASE_URL: process.env.TEST_DATABASE_URL,
            OPENAI_API_KEY: 'placeholder_test',
            DOTNET_API_BASE_URL: main,
            DOTNET_API_INTERNAL_KEY: 'test-callback-key',
          },
        });
        let pythonLogs = '';
        for (const stream of [python.stdout, python.stderr])
          stream.on('data', (value) => {
            pythonLogs = (pythonLogs + String(value)).slice(-9000);
          });
        const exited = new Promise<number | null>((resolve, reject) => {
          python.once('close', resolve);
          python.once('error', reject);
        });
        try {
          await Promise.race([
            until(async () => {
              const response = await fetch(`${aiUrl}/api/v1/health`).catch(() => null);
              return response?.ok ? true : undefined;
            }, 'FastAPI health'),
            exited.then((code) => {
              assert.fail(`FastAPI exited with ${code}: ${pythonLogs}`);
            }),
          ]);
          onAiRequest = async (call) => {
            const incoming = await fetch(`${aiUrl}${call.url}`, {
              method: call.url?.endsWith('/details') || call.url?.endsWith('/steps') ? 'GET' : 'POST',
              headers: { 'X-Api-Key': call.key ?? '', 'Content-Type': 'application/json' },
              body:
                call.url?.endsWith('/details') || call.url?.endsWith('/steps')
                  ? undefined
                  : JSON.stringify(call.body),
            });
            const output = await incoming.json();
            assert(incoming.ok, JSON.stringify(output));
            return output;
          };

          const day = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10);
          const form = new FormData();
          form.set('file', new Blob([pdfFixture()], { type: 'application/pdf' }), 'test-candidate.pdf');
          await body(
            await fetch(`${main}/api/resumes/upload`, {
              method: 'POST',
              headers: token(candidateJwt),
              body: form,
            }),
            200,
          );
          for (const jwt of [candidateJwt, privateJwt]) {
            await body(
              await api('/availability', 'POST', jwt, {
                startTime: '13:00:00',
                endTime: '15:00:00',
                timezone: 'UTC',
                isRecurring: false,
                specificDate: day,
              }),
              201,
            );
          }
          const job = await body(
            await api('/jobs', 'POST', recruiterJwt, {
              title: 'TypeScript Engineer',
              description: 'Build and maintain production TypeScript services.',
              requirements: 'TypeScript, PostgreSQL, and REST APIs',
              location: 'Colombo',
              status: 'OPEN',
            }),
            201,
          );
          const submitted = await body(
            await api(`/jobs/${job.data.id}/applications`, 'POST', candidateJwt, {}),
            201,
          );
          const id = submitted.data.id;
          const currentWorkflow = () => db.aiWorkflow.findUnique({ where: { applicationId: id } });
          const review = await until(async () => {
            const [application, workflow] = await Promise.all([
              db.application.findUnique({ where: { id } }),
              currentWorkflow(),
            ]);
            return application?.status === 'AI_RECOMMENDED' && workflow?.status === 'AWAITING_APPROVAL'
              ? workflow
              : undefined;
          }, 'FastAPI evaluation callback');
          const details = await body(await api(`/ai/workflows/${review.id}`, 'GET', recruiterJwt), 200);
          assert.equal(details.data.status, 'AWAITING_APPROVAL');
          await body(await api(`/applications/${id}/approve-interview`, 'PUT', recruiterJwt), 200);
          await until(
            async () =>
              (await db.notification.count({ where: { referenceId: id, title: 'Interview Slots Ready' } })) ||
              undefined,
            'FastAPI scheduling callback',
          );
          await body(
            await api('/interviews', 'POST', recruiterJwt, {
              applicationId: id,
              interviewerId: interviewer.id,
              scheduledStartTime: `${day}T13:30:00Z`,
              scheduledEndTime: `${day}T14:15:00Z`,
            }),
            201,
          );
          await until(
            async () =>
              (await db.notification.count({ where: { referenceId: id, title: 'Interview Confirmed' } })) ||
              undefined,
            'FastAPI completion callback',
          );
          assert.equal((await currentWorkflow())?.status, 'COMPLETED');
        } catch (error) {
          throw new Error(`FastAPI integration failed.\n${pythonLogs}`, { cause: error });
        } finally {
          python.kill();
          await exited.catch(() => {});
        }
      },
    );
  },
);
