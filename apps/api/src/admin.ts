import type { Request, Router } from 'express';
import { z } from 'zod';
import type { AuditLog, Prisma } from './generated/prisma/client.js';
import {
  atomic,
  audited,
  authorize,
  db,
  enforce,
  fullName,
  live,
  ok,
  paged,
  pagination,
  read,
  required,
  routeId,
  searchMatch,
  stamp,
  uuid,
  type Transaction,
} from './core.js';

const defaults = [
  [
    'PlatformName',
    'HireWise Recruitment Platform',
    'Public platform brand name displayed in headers and emails.',
    'General',
  ],
  [
    'SupportEmail',
    'support@hirewise.dev',
    'Primary support email address for candidates and recruiters.',
    'General',
  ],
  ['PlatformLogoUrl', '', 'Custom platform logo image URL.', 'General'],
  ['DefaultTimezone', 'UTC', 'Default timezone for interview scheduling slots and timestamps.', 'General'],
  [
    'CandidateSelfRegistration',
    'true',
    'Allow external candidates to self-register and submit applications.',
    'General',
  ],
  [
    'MaxApplicationsPerCandidate',
    '10',
    'Maximum active applications allowed concurrently per candidate.',
    'Recruitment',
  ],
  [
    'AutoArchiveClosedJobsDays',
    '30',
    'Days after which closed job requisitions are archived.',
    'Recruitment',
  ],
  [
    'EnableAiValidationGuardrails',
    'true',
    'Enforce AI schema validation and anti-hallucination checks across workflows.',
    'AI',
  ],
] as const;

const settingsView = {
  id: true,
  key: true,
  value: true,
  description: true,
  category: true,
  updatedAt: true,
} as const;
const settingsOrder = [
  { category: 'asc' },
  { key: 'asc' },
] satisfies Prisma.PlatformSettingOrderByWithRelationInput[];

async function seedSettings(tx: Transaction, req: Request) {
  if (await tx.platformSetting.count({ where: live })) return;
  for (const [key, value, description, category] of defaults) {
    const prior = await tx.platformSetting.findUnique({ where: { key } });
    if (prior)
      await audited(
        tx,
        req,
        'PlatformSetting',
        prior,
        tx.platformSetting.update({
          where: { key },
          data: { ...live, deletedAt: null, value, description, category },
        }),
      );
    else
      await audited(
        tx,
        req,
        'PlatformSetting',
        null,
        tx.platformSetting.create({ data: { ...stamp(), key, value, description, category } }),
      );
  }
}

async function auditDtos(rows: AuditLog[]) {
  const ids = [...new Set(rows.flatMap((row) => (row.userId ? [row.userId] : [])))];
  const users = await db.user.findMany({ where: { ...live, id: { in: ids } } });
  const byId = new Map(users.map((user) => [user.id, user]));
  return rows.map((row) => {
    const user = row.userId ? byId.get(row.userId) : undefined;
    const json = (value: Prisma.JsonValue) => (value == null ? undefined : JSON.stringify(value));
    return {
      ...row,
      userEmail: user?.email,
      userName: user ? fullName(user) : undefined,
      oldValuesJson: json(row.oldValuesJson),
      newValuesJson: json(row.newValuesJson),
    };
  });
}

const date = z
  .union([z.iso.date(), z.iso.datetime({ offset: true, local: true })])
  .transform((value) => new Date(value));

export function adminRoutes(api: Router) {
  api.get('/platform-settings', authorize('ADMIN'), async (req, res) => {
    const rows = await atomic(async (tx) => {
      await seedSettings(tx, req);
      return tx.platformSetting.findMany({ where: live, select: settingsView, orderBy: settingsOrder });
    });
    ok(res, rows);
  });
  api.put('/platform-settings', authorize('ADMIN'), async (req, res) => {
    const settings = read(z.record(z.string().min(1), z.string().nullable()), req.body ?? {});
    enforce(Object.keys(settings).length, 400, 'No settings provided for update.');
    const rows = await atomic(async (tx) => {
      await seedSettings(tx, req);
      for (const [key, value] of Object.entries(settings)) {
        const prior = await tx.platformSetting.findFirst({
          where: { key: { equals: key, mode: 'insensitive' } },
        });
        if (prior)
          await audited(
            tx,
            req,
            'PlatformSetting',
            prior,
            tx.platformSetting.update({
              where: { id: prior.id },
              data: { ...live, deletedAt: null, value: value ?? '' },
            }),
          );
        else
          await audited(
            tx,
            req,
            'PlatformSetting',
            null,
            tx.platformSetting.create({
              data: {
                ...stamp(),
                key,
                value: value ?? '',
                description: `Custom setting: ${key}`,
                category: 'General',
              },
            }),
          );
      }
      return tx.platformSetting.findMany({ where: live, select: settingsView, orderBy: settingsOrder });
    });
    ok(res, rows, 'Platform settings updated successfully');
  });

  api.get('/audit-logs', authorize('ADMIN'), async (req, res) => {
    const page = pagination(req.query);
    const filter = read(
      z.object({
        action: z.string().optional(),
        entityType: z.string().optional(),
        userId: uuid.optional(),
        fromDate: date.optional(),
        toDate: date.optional(),
      }),
      req.query,
    );
    const where: Prisma.AuditLogWhereInput = {
      action: filter.action ? { equals: filter.action, mode: 'insensitive' } : undefined,
      entityType: filter.entityType ? { equals: filter.entityType, mode: 'insensitive' } : undefined,
      userId: filter.userId,
      createdAt: { gte: filter.fromDate, lte: filter.toDate },
    };
    if (page.search) {
      const search = searchMatch(page.search);
      where.OR = [
        { action: search },
        { entityType: search },
        { role: search },
        { correlationId: search },
        { ipAddress: search },
      ];
    }
    const [rows, count] = await db.$transaction([
      db.auditLog.findMany({
        where,
        orderBy: { createdAt: page.direction },
        skip: page.skip,
        take: page.take,
      }),
      db.auditLog.count({ where }),
    ]);
    ok(res, paged(await auditDtos(rows), count, page));
  });
  api.get('/audit-logs/metadata', authorize('ADMIN'), async (_req, res) => {
    const [entities, actions] = await db.$transaction([
      db.auditLog.findMany({
        distinct: ['entityType'],
        select: { entityType: true },
        orderBy: { entityType: 'asc' },
      }),
      db.auditLog.findMany({ distinct: ['action'], select: { action: true }, orderBy: { action: 'asc' } }),
    ]);
    ok(res, {
      entityTypes: entities.map((row) => row.entityType),
      actions: actions.map((row) => row.action),
    });
  });
  api.get('/audit-logs/:id', authorize('ADMIN'), async (req, res) => {
    const row = required(
      await db.auditLog.findUnique({ where: { id: routeId(req) } }),
      'Audit log not found.',
    );
    ok(res, (await auditDtos([row]))[0]);
  });

  api.get('/analytics/platform-stats', authorize('ADMIN'), async (_req, res) => {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5));
    const byRole = db.user.groupBy({ where: live, by: ['role'], _count: { _all: true } });
    const userCounts = db.user.groupBy({ where: live, by: ['status'], _count: { _all: true } });
    const jobCounts = db.job.groupBy({ where: live, by: ['status'], _count: { _all: true } });
    const appCounts = db.application.groupBy({ where: live, by: ['status'], _count: { _all: true } });
    const interviewCounts = db.interview.groupBy({ where: live, by: ['status'], _count: { _all: true } });
    const workflowCounts = db.aiWorkflow.groupBy({ where: live, by: ['status'], _count: { _all: true } });
    const industryCounts = db.company.groupBy({
      where: { ...live, AND: [{ industry: { not: null } }, { industry: { not: '' } }] },
      by: ['industry'],
      _count: { industry: true },
      orderBy: { _count: { industry: 'desc' } },
      take: 6,
    });
    const [
      roles,
      userStatuses,
      jobs,
      applications,
      interviews,
      workflows,
      totalCompanies,
      industries,
      recentActivities,
      monthly,
    ] = await db.$transaction([
      byRole,
      userCounts,
      jobCounts,
      appCounts,
      interviewCounts,
      workflowCounts,
      db.company.count({ where: live }),
      industryCounts,
      db.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: { id: true, action: true, entityType: true, role: true, createdAt: true },
      }),
      db.$queryRaw<
        { month: string; kind: string; count: number }[]
      >`SELECT to_char("CreatedAt" AT TIME ZONE 'UTC', 'YYYY-MM') AS month, 'users' AS kind, COUNT(*)::integer AS count
        FROM "Users" WHERE NOT "IsDeleted" AND "CreatedAt" >= ${start} GROUP BY 1
        UNION ALL
        SELECT to_char("CreatedAt" AT TIME ZONE 'UTC', 'YYYY-MM') AS month, 'applications' AS kind, COUNT(*)::integer AS count
        FROM "Applications" WHERE NOT "IsDeleted" AND "CreatedAt" >= ${start} GROUP BY 1`,
    ]);
    const counts = (rows: { status: string; _count: { _all: number } }[]) =>
      Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
    const total = (rows: { _count: { _all: number } }[]) =>
      rows.reduce((sum, row) => sum + row._count._all, 0);
    const months = (kind: string) =>
      Array.from({ length: 6 }, (_, index) => {
        const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index));
        return {
          month: new Intl.DateTimeFormat('en-US', {
            month: 'short',
            year: 'numeric',
            timeZone: 'UTC',
          }).format(date),
          count:
            monthly.find((row) => row.kind === kind && row.month === date.toISOString().slice(0, 7))?.count ??
            0,
        };
      });
    ok(res, {
      totalUsers: total(roles),
      totalCompanies,
      totalJobs: total(jobs),
      activeJobs: counts(jobs).OPEN ?? 0,
      totalApplications: total(applications),
      totalInterviews: total(interviews),
      totalAiWorkflows: total(workflows),
      usersByRole: Object.fromEntries(roles.map((row) => [row.role, row._count._all])),
      usersByStatus: counts(userStatuses),
      jobsByStatus: counts(jobs),
      applicationsByStatus: counts(applications),
      interviewsByStatus: counts(interviews),
      aiWorkflowsByStatus: counts(workflows),
      monthlySignups: months('users'),
      monthlyApplications: months('applications'),
      industryDistribution: industries.map((row) => ({ industry: row.industry, count: row._count.industry })),
      recentActivities,
    });
  });
}
