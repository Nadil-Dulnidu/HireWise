import express, { type Request, type Router } from 'express';
import { Webhook } from 'svix';
import { z } from 'zod';
import type { Prisma, User } from './generated/prisma/client.js';
import { config } from './config.js';
import {
  atomic,
  audited,
  authorize,
  currentUser,
  db,
  enforce,
  enforceCompany,
  enumValue,
  fullName,
  live,
  logger,
  ok,
  paged,
  pagination,
  read,
  recruiters,
  required,
  roles,
  routeId,
  searchMatch,
  softDelete,
  stamp,
  uuid,
  type Transaction,
} from './core.js';
import { UserStatus } from './enums.js';
import { interviewDto, interviewInclude, liveInterview } from './interviews.js';
import { notificationDto } from './notifications.js';

const profileRoles = ['RECRUITER', 'INTERVIEWER', 'CANDIDATE'] as const;
const roleInput = z.object({ role: enumValue(roles) });
const optionalString = z
  .string()
  .nullish()
  .transform((value) => value || undefined);

function userDto(user: User & { company?: { name: string; isDeleted: boolean } | null }) {
  const {
    id,
    clerkUserId,
    email,
    firstName,
    lastName,
    role,
    status,
    companyId,
    company,
    profileImageUrl,
    phone,
    createdAt,
  } = user;
  return {
    id,
    clerkUserId,
    email,
    firstName,
    lastName,
    fullName: fullName(user),
    role,
    status,
    companyId,
    companyName: company && !company.isDeleted ? company.name : null,
    profileImageUrl,
    phone,
    createdAt,
  };
}

async function loadUser(id: string) {
  return userDto(
    required(
      await db.user.findFirst({ where: { id, ...live }, include: { company: true } }),
      'User not found.',
    ),
  );
}

async function syncRole(user: User) {
  if (!config.clerkSecret) return;
  try {
    const response = await fetch(
      `https://api.clerk.com/v1/users/${encodeURIComponent(user.clerkUserId)}/metadata`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${config.clerkSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ public_metadata: { role: user.role } }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok) logger.warn({ status: response.status, userId: user.id }, 'Clerk role sync failed');
  } catch {
    logger.warn({ userId: user.id }, 'Clerk role sync failed');
  }
}

async function provision(req: Request) {
  const identity = required(req.identity, 'Authenticated user identifier not found in claims.', 401);
  const { claims, subject, orgRole, companyId } = identity;
  const email = typeof claims.email === 'string' ? claims.email : `${subject}@hirewise.dev`;
  return atomic(async (tx) => {
    const user = await tx.user.findUnique({ where: { clerkUserId: subject } });
    enforce(user?.status !== 'INACTIVE', 403, 'User account is inactive.');
    const role =
      user?.role === 'ADMIN'
        ? 'ADMIN'
        : orgRole === 'org:admin'
          ? 'RECRUITER'
          : orgRole === 'org:member'
            ? 'INTERVIEWER'
            : (user?.role ?? identity.role ?? 'CANDIDATE');
    const company = role === 'CANDIDATE' ? null : (companyId ?? user?.companyId ?? null);
    const status = role === 'ADMIN' || role === 'CANDIDATE' || company ? 'ACTIVE' : 'ONBOARDING';
    if (user && !user.isDeleted && user.role === role && user.status === status && user.companyId === company)
      return user.id;
    if (user)
      return (
        await audited(
          tx,
          req,
          'User',
          user,
          tx.user.update({
            where: { id: user.id },
            data: { ...live, deletedAt: null, role, status, companyId: company },
          }),
        )
      ).id;
    return (
      await audited(
        tx,
        req,
        'User',
        null,
        tx.user.create({
          data: {
            ...stamp(),
            clerkUserId: subject,
            email,
            role,
            status,
            companyId: company,
            firstName: typeof claims.first_name === 'string' ? claims.first_name : 'User',
            lastName: typeof claims.last_name === 'string' ? claims.last_name : '',
          },
        }),
      )
    ).id;
  });
}

export function accountRoutes(api: Router) {
  api.get('/users/me', authorize(), async (req, res) => ok(res, await loadUser(await provision(req))));

  api.put('/users/me', authorize(), async (req, res) => {
    const { id } = currentUser(req);
    const data = read(
      z.object({
        firstName: z.string().trim().min(1).max(100),
        lastName: z.string().trim().min(1).max(100),
        phone: z.string().max(20).nullish(),
        profileImageUrl: optionalString,
      }),
      req.body,
    );
    await atomic(async (tx) => {
      const before = required(await tx.user.findFirst({ where: { id, ...live } }), 'User not found.');
      await audited(
        tx,
        req,
        'User',
        before,
        tx.user.update({ where: { id }, data: { ...data, phone: data.phone ?? null } }),
      );
    });
    ok(res, await loadUser(id), 'Profile updated successfully');
  });

  api.put('/users/me/role', authorize(), async (req, res) => {
    const { id } = currentUser(req);
    const { role } = read(roleInput, req.body);
    enforce(role !== 'ADMIN' || req.identity?.role === 'ADMIN', 403, 'Forbidden');
    enforce(
      role !== 'INTERVIEWER' ||
        req.identity?.orgRole === 'org:member' ||
        req.identity?.user?.role === 'INTERVIEWER',
      403,
      'An organization membership is required.',
    );
    const user = await atomic(async (tx) => {
      const before = required(await tx.user.findFirst({ where: { id, ...live } }), 'User not found.');
      enforce(
        role !== 'RECRUITER' ||
          !before.companyId ||
          before.role === 'RECRUITER' ||
          req.identity?.orgRole === 'org:admin',
        403,
        'Forbidden',
      );
      return audited(
        tx,
        req,
        'User',
        before,
        tx.user.update({
          where: { id },
          data: {
            role,
            status: role === 'RECRUITER' && !before.companyId ? 'ONBOARDING' : 'ACTIVE',
            companyId: role === 'CANDIDATE' ? null : undefined,
          },
        }),
      );
    });
    await syncRole(user);
    ok(res, await loadUser(id), 'User role updated successfully');
  });

  api.get('/users/me/dashboard', authorize(), async (req, res) => {
    const { id } = currentUser(req);
    const [activeApplicationsCount, interviews, notifications, openJobsCount] = await db.$transaction([
      db.application.count({
        where: {
          ...live,
          candidateId: id,
          job: { ...live, company: live },
          status: { notIn: ['REJECTED', 'SELECTED'] },
        },
      }),
      db.interview.findMany({
        where: {
          ...liveInterview,
          candidateId: id,
          scheduledStartTime: { gte: new Date() },
          status: 'SCHEDULED',
        },
        include: interviewInclude,
        orderBy: { scheduledStartTime: 'asc' },
        take: 5,
      }),
      db.notification.findMany({ where: { ...live, userId: id }, orderBy: { createdAt: 'desc' }, take: 5 }),
      db.job.count({ where: { ...live, status: 'OPEN', company: live } }),
    ]);
    ok(res, {
      activeApplicationsCount,
      upcomingInterviews: interviews.map((row) =>
        interviewDto(row, false, req.identity?.role === 'CANDIDATE'),
      ),
      recentNotifications: notifications.map(notificationDto),
      openJobsCount,
    });
  });

  api.get('/users', authorize(...recruiters), async (req, res) => {
    const page = pagination(req.query);
    const filters = read(
      z.object({
        companyId: uuid.optional(),
        role: enumValue(roles).optional(),
        status: enumValue(UserStatus).optional(),
      }),
      req.query,
    );
    if (req.identity?.role !== 'ADMIN' && !req.identity?.companyId) return ok(res, paged([], 0, page));
    const where: Prisma.UserWhereInput = {
      ...live,
      ...filters,
      companyId: req.identity?.role === 'ADMIN' ? filters.companyId : (req.identity?.companyId ?? undefined),
    };
    if (page.search)
      where.OR = ['firstName', 'lastName', 'email'].map((field) => ({ [field]: searchMatch(page.search!) }));
    const sort =
      ['email', 'firstName', 'lastName', 'role', 'status'].find(
        (field) => field.toLowerCase() === page.sortBy?.toLowerCase(),
      ) ?? 'createdAt';
    const [rows, count] = await db.$transaction([
      db.user.findMany({
        where,
        include: { company: true },
        skip: page.skip,
        take: page.take,
        orderBy: { [sort]: page.direction },
      }),
      db.user.count({ where }),
    ]);
    ok(res, paged(rows.map(userDto), count, page));
  });

  api.get('/users/interviewers', authorize(...recruiters), async (req, res) => {
    const requestedCompany = read(uuid.optional(), req.query.companyId);
    const companyId = required(
      req.identity?.role === 'ADMIN' ? (requestedCompany ?? req.identity.companyId) : req.identity?.companyId,
      'Company ID is required to fetch interviewers.',
      400,
    );
    const users = await db.user.findMany({
      where: { ...live, companyId, company: live, role: 'INTERVIEWER', status: 'ACTIVE' },
      include: { company: true },
    });
    ok(res, users.map(userDto));
  });

  api.get('/users/team', authorize(...recruiters), async (req, res) => {
    const requestedCompany = read(uuid.optional(), req.query.companyId);
    const companyId = required(
      req.identity?.role === 'ADMIN' ? (requestedCompany ?? req.identity.companyId) : req.identity?.companyId,
      'Company / Organization context is required to fetch team members.',
      400,
    );
    const users = await db.user.findMany({
      where: { ...live, companyId, company: live },
      include: {
        _count: { select: { assignedInterviews: { where: live }, submittedFeedbacks: { where: live } } },
      },
      orderBy: { firstName: 'asc' },
    });
    users.sort((a, b) => Number(b.role === 'RECRUITER') - Number(a.role === 'RECRUITER'));
    ok(
      res,
      users.map((user) => {
        const { phone: _phone, companyId: _company, companyName: _name, ...base } = userDto(user);
        return {
          ...base,
          assignedInterviewsCount: user._count.assignedInterviews,
          completedFeedbacksCount: user._count.submittedFeedbacks,
        };
      }),
    );
  });

  api.get('/users/:id', authorize(...recruiters), async (req, res) => {
    const user = await loadUser(routeId(req));
    if (req.identity?.role !== 'ADMIN') enforceCompany(req, required(user.companyId, 'Forbidden', 403));
    ok(res, user);
  });

  async function updateUser(req: Request, data: Prisma.UserUpdateInput) {
    const id = routeId(req);
    return atomic(async (tx) => {
      const previous = required(await tx.user.findFirst({ where: { id, ...live } }), 'User not found.');
      return audited(tx, req, 'User', previous, tx.user.update({ where: { id }, data }));
    });
  }

  api.put('/users/:id/role', authorize('ADMIN'), async (req, res) => {
    const user = await updateUser(req, read(roleInput, req.body));
    await syncRole(user);
    ok(res, await loadUser(user.id), 'User role updated successfully');
  });
  api.put('/users/:id/deactivate', authorize('ADMIN'), async (req, res) => {
    await updateUser(req, { status: 'INACTIVE' });
    ok(res, true, 'User deactivated successfully');
  });
  api.put('/users/:id/ban', authorize('ADMIN'), async (req, res) => {
    await updateUser(req, { ...softDelete(), status: 'INACTIVE' });
    ok(res, true, 'User banned successfully');
  });
}

const userData = z.object({
  id: z.string().min(1),
  first_name: optionalString,
  last_name: optionalString,
  image_url: optionalString,
  profile_image_url: optionalString,
  primary_email_address_id: optionalString,
  public_metadata: z.object({ role: optionalString }).nullish(),
  unsafe_metadata: z.object({ role: optionalString }).nullish(),
  email_addresses: z.array(z.object({ id: z.string(), email_address: z.string() })).optional(),
});
const orgData = z.object({
  id: z.string().min(1),
  name: optionalString,
  slug: optionalString,
  image_url: optionalString,
  logo_url: optionalString,
  created_by: optionalString,
});
const memberData = z.object({
  organization: orgData,
  role: z.string(),
  public_user_data: z.object({
    user_id: z.string(),
    identifier: optionalString,
    first_name: optionalString,
    last_name: optionalString,
    image_url: optionalString,
    profile_image_url: optionalString,
  }),
});

async function storeClerkUser(
  tx: Transaction,
  req: Request,
  clerkUserId: string,
  updates: Pick<Prisma.UserUncheckedCreateInput, 'role' | 'status'> &
    Partial<Prisma.UserUncheckedCreateInput>,
) {
  const previous = await tx.user.findUnique({ where: { clerkUserId } });
  if (previous?.status === 'INACTIVE') return previous;
  const patch = { ...updates, role: previous?.role === 'ADMIN' ? 'ADMIN' : updates.role };
  if (previous) {
    return audited(tx, req, 'User', previous, tx.user.update({ where: { id: previous.id }, data: patch }));
  }
  return audited(
    tx,
    req,
    'User',
    null,
    tx.user.create({
      data: {
        ...stamp(),
        clerkUserId,
        ...patch,
        email: patch.email ?? `${clerkUserId}@hirewise.dev`,
        firstName: patch.firstName ?? '',
        lastName: patch.lastName ?? '',
      },
    }),
  );
}

async function storeOrganization(
  tx: Transaction,
  req: Request,
  data: z.infer<typeof orgData>,
  creator?: string,
) {
  const previous = await tx.company.findUnique({ where: { clerkOrganizationId: data.id } });
  const name = data.name ?? previous?.name ?? 'Company Workspace';
  const patch = {
    name,
    slug: data.slug ?? previous?.slug ?? name.toLowerCase().replaceAll(' ', '-'),
    logoUrl: data.logo_url ?? data.image_url,
    createdByUserId: creator,
  };
  if (previous)
    return audited(
      tx,
      req,
      'Company',
      previous,
      tx.company.update({ where: { id: previous.id }, data: patch }),
    );
  return audited(
    tx,
    req,
    'Company',
    null,
    tx.company.create({ data: { ...stamp(), clerkOrganizationId: data.id, ...patch } }),
  );
}

async function handleClerkEvent(req: Request, type: string, body: unknown) {
  await atomic(async (tx) => {
    switch (type) {
      case 'user.created':
      case 'user.updated': {
        const data = read(userData, body);
        const email =
          data.email_addresses?.find((item) => item.id === data.primary_email_address_id)?.email_address ??
          data.email_addresses?.[0]?.email_address;
        const previous = await tx.user.findUnique({ where: { clerkUserId: data.id } });
        const publicRole = data.public_metadata?.role?.toUpperCase();
        const requestedRole = data.unsafe_metadata?.role?.toUpperCase();
        const role =
          roles.find((value) => value === publicRole) ??
          previous?.role ??
          profileRoles.find((value) => value !== 'INTERVIEWER' && value === requestedRole) ??
          'CANDIDATE';
        const status =
          role === 'ADMIN' || role === 'CANDIDATE' || previous?.companyId ? 'ACTIVE' : 'ONBOARDING';
        await storeClerkUser(tx, req, data.id, {
          email,
          firstName: data.first_name,
          lastName: data.last_name,
          profileImageUrl: data.profile_image_url ?? data.image_url,
          role,
          status,
        });
        break;
      }
      case 'user.deleted': {
        const { id } = read(userData, body);
        const user = await tx.user.findFirst({ where: { clerkUserId: id, ...live } });
        if (user)
          await audited(
            tx,
            req,
            'User',
            user,
            tx.user.update({ where: { id: user.id }, data: { ...softDelete(), status: 'INACTIVE' } }),
          );
        break;
      }
      case 'organization.created':
      case 'organization.updated': {
        const data = read(orgData, body);
        const creator =
          type === 'organization.created' && data.created_by
            ? await storeClerkUser(tx, req, data.created_by, { role: 'RECRUITER', status: 'ACTIVE' })
            : null;
        const company = await storeOrganization(tx, req, data, creator?.id);
        if (creator && creator.status !== 'INACTIVE' && creator.companyId !== company.id)
          await audited(
            tx,
            req,
            'User',
            creator,
            tx.user.update({ where: { id: creator.id }, data: { companyId: company.id } }),
          );
        break;
      }
      case 'organization.deleted': {
        const { id } = read(orgData, body);
        const company = await tx.company.findFirst({ where: { clerkOrganizationId: id, ...live } });
        if (!company) break;
        await audited(
          tx,
          req,
          'Company',
          company,
          tx.company.update({ where: { id: company.id }, data: softDelete() }),
        );
        for (const user of await tx.user.findMany({ where: { ...live, companyId: company.id } })) {
          await audited(
            tx,
            req,
            'User',
            user,
            tx.user.update({ where: { id: user.id }, data: { companyId: null } }),
          );
        }
        break;
      }
      case 'organizationMembership.created':
      case 'organizationMembership.updated':
      case 'organizationMembership.deleted': {
        const event = read(memberData, body);
        const person = event.public_user_data;
        if (type.endsWith('.deleted')) {
          const user = await tx.user.findFirst({
            where: {
              ...live,
              clerkUserId: person.user_id,
              company: { clerkOrganizationId: event.organization.id },
            },
          });
          if (user)
            await audited(
              tx,
              req,
              'User',
              user,
              tx.user.update({ where: { id: user.id }, data: { companyId: null } }),
            );
          break;
        }
        const company = await storeOrganization(tx, req, event.organization);
        if (company.isDeleted) break;
        const role = event.role === 'org:admin' ? 'RECRUITER' : 'INTERVIEWER';
        const user = await storeClerkUser(tx, req, person.user_id, {
          companyId: company.id,
          role,
          status: 'ACTIVE',
          email: person.identifier,
          firstName: person.first_name,
          lastName: person.last_name,
          profileImageUrl: person.profile_image_url ?? person.image_url,
        });
        if (role === 'RECRUITER' && !company.createdByUserId && user.status !== 'INACTIVE')
          await audited(
            tx,
            req,
            'Company',
            company,
            tx.company.update({ where: { id: company.id }, data: { createdByUserId: user.id } }),
          );
        break;
      }
    }
  });
}

export function clerkWebhook(api: Router) {
  api.post('/webhooks/clerk', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    enforce(config.clerkWebhookSecret && Buffer.isBuffer(req.body), 400, 'Failed to process webhook event');
    let event: unknown;
    try {
      event = new Webhook(config.clerkWebhookSecret).verify(req.body.toString('utf8'), {
        'svix-id': req.get('svix-id') ?? '',
        'svix-timestamp': req.get('svix-timestamp') ?? '',
        'svix-signature': req.get('svix-signature') ?? '',
      });
    } catch {
      enforce(false, 400, 'Failed to process webhook event');
    }
    const { type, data } = read(z.object({ type: z.string(), data: z.unknown() }), event);
    await handleClerkEvent(req, type, data);
    res.json({ received: true });
  });
}
