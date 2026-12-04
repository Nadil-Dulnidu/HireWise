import { randomUUID } from 'node:crypto';
import type { Request, Router } from 'express';
import { z } from 'zod';
import type { Prisma } from './generated/prisma/client.js';
import { ExperienceLevel, EmploymentType, JobStatus } from './enums.js';
import {
  atomic,
  audited,
  authorize,
  companyScope,
  currentUser,
  db,
  enforce,
  enforceCompany,
  enumValue,
  fullName,
  live,
  ok,
  paged,
  pagination,
  read,
  recruiters,
  required,
  routeId,
  searchMatch,
  softDelete,
  staff,
  stamp,
  uuid,
} from './core.js';

const companyInclude = {
  createdByUser: true,
  _count: {
    select: {
      employees: { where: live },
      departments: { where: live },
      jobs: { where: { ...live, status: 'OPEN' } },
    },
  },
} satisfies Prisma.CompanyInclude;
const departmentInclude = {
  company: true,
  _count: { select: { jobs: { where: { ...live, status: 'OPEN' } } } },
} satisfies Prisma.DepartmentInclude;
const jobInclude = {
  company: true,
  department: true,
  createdByUser: true,
  _count: { select: { applications: { where: { ...live, candidate: live } } } },
} satisfies Prisma.JobInclude;
type Company = Prisma.CompanyGetPayload<{ include: typeof companyInclude }>;
type Department = Prisma.DepartmentGetPayload<{ include: typeof departmentInclude }>;
type Job = Prisma.JobGetPayload<{ include: typeof jobInclude }>;

function companyDto({
  isDeleted: _deleted,
  deletedAt: _deletedAt,
  createdByUser,
  _count,
  ...fields
}: Company) {
  return {
    ...fields,
    createdByName: createdByUser && !createdByUser.isDeleted ? fullName(createdByUser) : null,
    employeeCount: _count.employees,
    departmentCount: _count.departments,
    activeJobCount: _count.jobs,
  };
}

function departmentDto({
  isDeleted: _deleted,
  deletedAt: _deletedAt,
  company,
  _count,
  ...fields
}: Department) {
  return { ...fields, companyName: company.name, activeJobCount: _count.jobs };
}

function jobDto(job: Job, summary = false) {
  const {
    id,
    title,
    location,
    employmentType,
    experienceLevel,
    salaryMin,
    salaryMax,
    salaryCurrency,
    status,
    companyId,
    company,
    department,
    applicationDeadline,
    createdAt,
  } = job;
  const values = {
    id,
    title,
    location,
    employmentType,
    experienceLevel,
    salaryMin: salaryMin?.toNumber(),
    salaryMax: salaryMax?.toNumber(),
    salaryCurrency,
    status,
    companyId,
    companyName: company.name,
    companyLogoUrl: company.logoUrl,
    departmentName: department && !department.isDeleted ? department.name : null,
    applicationDeadline,
    createdAt,
  };
  return summary
    ? values
    : {
        ...values,
        description: job.description,
        requirements: job.requirements,
        companyLocation: company.location,
        departmentId: job.departmentId,
        createdByUserId: job.createdByUserId,
        createdByName: job.createdByUser.isDeleted ? null : fullName(job.createdByUser),
        applicationCount: job._count.applications,
        updatedAt: job.updatedAt,
      };
}

const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((value) => value ?? undefined);
const optionalUrl = z
  .union([z.url({ protocol: /^https?$/ }), z.literal('')])
  .nullish()
  .transform((value) => value ?? undefined);
const companyInput = z.object({
  name: z.string().trim().min(1).max(200),
  description: optionalText(2000),
  website: optionalUrl,
  logoUrl: optionalUrl,
  industry: optionalText(200),
  size: optionalText(100),
  location: optionalText(200),
  slug: optionalText(200),
});
const departmentInput = z.object({
  name: z.string().trim().min(1).max(100),
  description: optionalText(1000),
});
const optionalDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .nullish();
const jobInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(20),
    requirements: z.string().trim().min(1),
    location: z.string().trim().min(1).max(150),
    employmentType: enumValue(EmploymentType).default('FULL_TIME'),
    experienceLevel: enumValue(ExperienceLevel).default('MID'),
    salaryMin: z.number().nonnegative().nullish(),
    salaryMax: z.number().nonnegative().nullish(),
    salaryCurrency: z.string().length(3).default('USD'),
    departmentId: uuid.nullish(),
    applicationDeadline: optionalDate,
  })
  .refine((data) => data.salaryMin == null || data.salaryMax == null || data.salaryMin <= data.salaryMax, {
    path: ['salaryMax'],
    message: 'Maximum salary must be at least the minimum salary.',
  });
const jobFilter = z.object({
  companyId: uuid.optional(),
  departmentId: uuid.optional(),
  status: enumValue(JobStatus).optional(),
  employmentType: enumValue(EmploymentType).optional(),
  experienceLevel: enumValue(ExperienceLevel).optional(),
  minSalary: z.coerce.number().optional(),
  maxSalary: z.coerce.number().optional(),
});

export function catalogRoutes(api: Router) {
  api.get('/companies', authorize(...recruiters), async (req, res) => {
    const page = pagination(req.query);
    const { industry } = read(z.object({ industry: z.string().optional() }), req.query);
    if (req.identity?.role !== 'ADMIN' && !req.identity?.companyId) return ok(res, paged([], 0, page));
    const where: Prisma.CompanyWhereInput = {
      ...live,
      id: req.identity?.role === 'ADMIN' ? undefined : companyScope(req),
      industry: industry?.trim() ? { equals: industry.trim(), mode: 'insensitive' } : undefined,
    };
    if (page.search) {
      const search = searchMatch(page.search);
      where.OR = [{ name: search }, { description: search }, { industry: search }, { location: search }];
    }
    const [rows, count] = await db.$transaction([
      db.company.findMany({
        where,
        include: companyInclude,
        skip: page.skip,
        take: page.take,
        orderBy: { name: 'asc' },
      }),
      db.company.count({ where }),
    ]);
    ok(res, paged(rows.map(companyDto), count, page));
  });

  api.get('/companies/my-company', authorize(...staff), async (req, res) => {
    const id = required(req.identity?.companyId, 'No company linked to your profile.');
    ok(
      res,
      companyDto(required(await db.company.findFirst({ where: { id, ...live }, include: companyInclude }))),
    );
  });

  api.get('/companies/by-org/:orgId', authorize(...staff), async (req, res) => {
    const clerkOrganizationId = read(z.string().min(1), req.params.orgId);
    const company = required(
      await db.company.findFirst({ where: { clerkOrganizationId, ...live }, include: companyInclude }),
    );
    enforceCompany(req, company.id);
    ok(res, companyDto(company));
  });

  api.get('/companies/:id', authorize(...recruiters), async (req, res) => {
    const id = routeId(req);
    enforceCompany(req, id);
    ok(
      res,
      companyDto(required(await db.company.findFirst({ where: { id, ...live }, include: companyInclude }))),
    );
  });

  api.post('/companies', authorize(...recruiters), async (req, res) => {
    const input = read(companyInput.extend({ clerkOrganizationId: optionalText(200) }), req.body);
    const user = currentUser(req);
    const clerkOrganizationId =
      input.clerkOrganizationId || req.identity?.orgId || `org_${randomUUID().replaceAll('-', '')}`;
    enforce(
      req.identity?.role === 'ADMIN' ||
        !input.clerkOrganizationId ||
        req.identity?.orgId === input.clerkOrganizationId,
      403,
      'You do not have access to this organization.',
    );
    const id = await atomic(async (tx) => {
      enforce(
        !(await tx.company.count({ where: { ...live, name: { equals: input.name, mode: 'insensitive' } } })),
        409,
        `A company with the name '${input.name}' already exists.`,
      );
      const company = await audited(
        tx,
        req,
        'Company',
        null,
        tx.company.create({
          data: {
            ...stamp(),
            ...input,
            clerkOrganizationId,
            slug: input.slug || input.name.toLowerCase().replaceAll(' ', '-'),
            createdByUserId: user.id,
          },
        }),
      );
      const account = required(await tx.user.findFirst({ where: { id: user.id, ...live } }));
      if (!account.companyId)
        await audited(
          tx,
          req,
          'User',
          account,
          tx.user.update({ where: { id: account.id }, data: { companyId: company.id } }),
        );
      return company.id;
    });
    res.location(`/api/companies/${id}`);
    ok(
      res,
      companyDto(required(await db.company.findUnique({ where: { id }, include: companyInclude }))),
      'Company created successfully',
      201,
    );
  });

  api.put('/companies/:id', authorize(...recruiters), async (req, res) => {
    const id = routeId(req);
    enforceCompany(req, id);
    const input = read(companyInput, req.body);
    await atomic(async (tx) => {
      const previous = required(await tx.company.findFirst({ where: { id, ...live } }));
      enforce(
        !(await tx.company.count({
          where: { ...live, id: { not: id }, name: { equals: input.name, mode: 'insensitive' } },
        })),
        409,
        `A company with the name '${input.name}' already exists.`,
      );
      await audited(tx, req, 'Company', previous, tx.company.update({ where: { id }, data: input }));
    });
    ok(
      res,
      companyDto(required(await db.company.findUnique({ where: { id }, include: companyInclude }))),
      'Company updated successfully',
    );
  });

  api.delete('/companies/:id', authorize('ADMIN'), async (req, res) => {
    const id = routeId(req);
    await atomic(async (tx) => {
      const previous = required(await tx.company.findFirst({ where: { id, ...live } }));
      await audited(tx, req, 'Company', previous, tx.company.update({ where: { id }, data: softDelete() }));
    });
    ok(res, { deleted: true }, 'Company deleted successfully');
  });

  api.get('/companies/:companyId/departments', authorize(...staff), async (req, res) => {
    const companyId = routeId(req, 'companyId');
    enforceCompany(req, companyId);
    required(await db.company.findFirst({ where: { id: companyId, ...live } }));
    const rows = await db.department.findMany({
      where: { companyId, ...live },
      include: departmentInclude,
      orderBy: { name: 'asc' },
    });
    ok(res, rows.map(departmentDto));
  });

  api.post('/companies/:companyId/departments', authorize(...recruiters), async (req, res) => {
    const companyId = routeId(req, 'companyId');
    enforceCompany(req, companyId);
    const input = read(departmentInput, req.body);
    const id = await atomic(async (tx) => {
      required(await tx.company.findFirst({ where: { id: companyId, ...live } }));
      enforce(
        !(await tx.department.count({
          where: { ...live, companyId, name: { equals: input.name, mode: 'insensitive' } },
        })),
        409,
        'A department with this name already exists.',
      );
      return (
        await audited(
          tx,
          req,
          'Department',
          null,
          tx.department.create({ data: { ...stamp(), ...input, companyId } }),
        )
      ).id;
    });
    ok(
      res,
      departmentDto(required(await db.department.findUnique({ where: { id }, include: departmentInclude }))),
      'Department created successfully',
      201,
    );
  });

  api.get('/departments/:id', authorize(...staff), async (req, res) => {
    const row = required(
      await db.department.findFirst({
        where: { id: routeId(req), ...live, company: live },
        include: departmentInclude,
      }),
    );
    enforceCompany(req, row.companyId);
    ok(res, departmentDto(row));
  });

  async function editDepartment(req: Request, input: Prisma.DepartmentUpdateInput) {
    const id = routeId(req);
    await atomic(async (tx) => {
      const previous = required(await tx.department.findFirst({ where: { id, ...live, company: live } }));
      enforceCompany(req, previous.companyId);
      if (typeof input.name === 'string')
        enforce(
          !(await tx.department.count({
            where: {
              ...live,
              id: { not: id },
              companyId: previous.companyId,
              name: { equals: input.name, mode: 'insensitive' },
            },
          })),
          409,
          'A department with this name already exists.',
        );
      await audited(tx, req, 'Department', previous, tx.department.update({ where: { id }, data: input }));
    });
    return id;
  }

  api.put('/departments/:id', authorize(...recruiters), async (req, res) => {
    const id = await editDepartment(req, read(departmentInput, req.body));
    ok(
      res,
      departmentDto(required(await db.department.findUnique({ where: { id }, include: departmentInclude }))),
      'Department updated successfully',
    );
  });

  api.delete('/departments/:id', authorize(...recruiters), async (req, res) => {
    await editDepartment(req, softDelete());
    ok(res, { deleted: true }, 'Department deleted successfully');
  });

  api.get('/jobs', async (req, res) => {
    const page = pagination(req.query);
    const input = read(jobFilter, req.query);
    const isAdmin = req.identity?.role === 'ADMIN';
    const internal =
      req.query.publicOnly !== 'true' &&
      req.identity?.user?.status !== 'INACTIVE' &&
      (isAdmin || req.identity?.role === 'RECRUITER' || req.identity?.role === 'INTERVIEWER');
    if (internal && !isAdmin && !req.identity?.companyId) return ok(res, paged([], 0, page));
    const where: Prisma.JobWhereInput = {
      ...live,
      company: live,
      status: internal ? input.status : 'OPEN',
      companyId: internal ? (isAdmin ? input.companyId : (req.identity?.companyId ?? undefined)) : undefined,
      departmentId: input.departmentId,
      employmentType: input.employmentType,
      experienceLevel: input.experienceLevel,
    };
    const filters: Prisma.JobWhereInput[] = [];
    if (page.search) {
      const search = searchMatch(page.search);
      filters.push({
        OR: [
          { title: search },
          { description: search },
          { requirements: search },
          { location: search },
          { company: { name: search } },
        ],
      });
    }
    if (input.minSalary !== undefined)
      filters.push({ OR: [{ salaryMax: null }, { salaryMax: { gte: input.minSalary } }] });
    if (input.maxSalary !== undefined)
      filters.push({ OR: [{ salaryMin: null }, { salaryMin: { lte: input.maxSalary } }] });
    where.AND = filters;
    const [rows, total] = await db.$transaction([
      db.job.findMany({
        where,
        include: jobInclude,
        skip: page.skip,
        take: page.take,
        orderBy: { createdAt: 'desc' },
      }),
      db.job.count({ where }),
    ]);
    ok(
      res,
      paged(
        rows.map((job) => jobDto(job, !internal)),
        total,
        page,
      ),
    );
  });

  api.get('/jobs/:id', async (req, res) => {
    const id = routeId(req);
    const job = required(
      await db.job.findFirst({ where: { id, ...live, company: live }, include: jobInclude }),
      `Job with ID ${id} not found.`,
    );
    if (job.status !== 'OPEN') {
      enforce(
        staff.some((role) => role === req.identity?.role),
        404,
        `Job with ID ${id} not found.`,
      );
      enforceCompany(req, job.companyId);
    }
    ok(res, jobDto(job));
  });

  api.post('/jobs', authorize(...recruiters), async (req, res) => {
    const {
      companyId: requestedCompany,
      status,
      ...input
    } = read(
      jobInput.extend({ companyId: uuid.nullish(), status: enumValue(JobStatus).default('DRAFT') }),
      req.body,
    );
    const companyId = required(
      requestedCompany ?? req.identity?.companyId,
      'You must be assigned to a company or specify a valid CompanyId to post jobs.',
      400,
    );
    enforceCompany(req, companyId);
    const creator = currentUser(req);
    enforce(
      !input.applicationDeadline || input.applicationDeadline > new Date(),
      400,
      'Application deadline must be in the future.',
    );
    const id = await atomic(async (tx) => {
      required(await tx.company.findFirst({ where: { id: companyId, ...live } }), 'Company not found.');
      if (input.departmentId)
        required(
          await tx.department.findFirst({ where: { id: input.departmentId, companyId, ...live } }),
          'Department not found.',
          400,
        );
      return (
        await audited(
          tx,
          req,
          'Job',
          null,
          tx.job.create({ data: { ...stamp(), ...input, status, companyId, createdByUserId: creator.id } }),
        )
      ).id;
    });
    res.location(`/api/jobs/${id}`);
    ok(
      res,
      jobDto(required(await db.job.findUnique({ where: { id }, include: jobInclude }))),
      'Job posting created successfully',
      201,
    );
  });

  async function editJob(req: Request, data: Prisma.JobUncheckedUpdateInput) {
    const id = routeId(req);
    await atomic(async (tx) => {
      const prior = required(await tx.job.findFirst({ where: { id, ...live, company: live } }));
      enforceCompany(req, prior.companyId);
      if (typeof data.departmentId === 'string')
        required(
          await tx.department.findFirst({
            where: { id: data.departmentId, companyId: prior.companyId, ...live },
          }),
          'Department not found.',
          400,
        );
      await audited(tx, req, 'Job', prior, tx.job.update({ where: { id }, data }));
    });
    return id;
  }

  api.put('/jobs/:id', authorize(...recruiters), async (req, res) => {
    const id = await editJob(req, read(jobInput, req.body));
    ok(
      res,
      jobDto(required(await db.job.findUnique({ where: { id }, include: jobInclude }))),
      'Job posting updated successfully',
    );
  });

  api.put('/jobs/:id/status', authorize(...recruiters), async (req, res) => {
    const data = read(z.object({ status: enumValue(JobStatus) }), req.body);
    const id = await editJob(req, data);
    ok(
      res,
      jobDto(required(await db.job.findUnique({ where: { id }, include: jobInclude }))),
      `Job status updated to ${data.status} successfully`,
    );
  });

  api.delete('/jobs/:id', authorize(...recruiters), async (req, res) => {
    await editJob(req, softDelete());
    ok(res, { deleted: true }, 'Job posting deleted successfully');
  });
}
