import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import { PrismaPg } from '@prisma/adapter-pg';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import pino from 'pino';
import { z } from 'zod';
import { Prisma, PrismaClient, type User } from './generated/prisma/client.js';
import { config } from './config.js';

export const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString: config.databaseUrl, max: config.poolSize }),
});
export const logger = pino({ name: 'HireWise.Api', level: process.env.LOG_LEVEL ?? 'info' });
export type Transaction = Prisma.TransactionClient;
export const live = { isDeleted: false } as const;
export const roles = ['ADMIN', 'RECRUITER', 'INTERVIEWER', 'CANDIDATE'] as const;
export type Role = (typeof roles)[number];
export const recruiters = ['ADMIN', 'RECRUITER'] as const;
export const staff = ['ADMIN', 'RECRUITER', 'INTERVIEWER'] as const;
export type Identity = {
  subject: string;
  claims: JWTPayload;
  user: User | null;
  role: string | null;
  companyId: string | null;
  orgId?: string;
  orgRole?: string;
};
export type Authenticate = (token?: string) => Promise<Identity | undefined>;

declare global {
  namespace Express {
    interface Request {
      identity?: Identity;
      correlationId: string;
    }
  }
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function required<T>(value: T | null | undefined, message = 'Resource not found', status = 404): T {
  if (value == null) throw new HttpError(status, message);
  return value;
}

export function enforce(condition: unknown, status: number, message: string): asserts condition {
  if (!condition) throw new HttpError(status, message);
}

export const uuid = z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, 'Invalid identifier');
export const routeId = (req: Request, key = 'id') => {
  const parsed = uuid.safeParse(req.params[key]);
  if (!parsed.success) throw new HttpError(404, 'Resource not found');
  return parsed.data;
};

export const read = <T>(schema: z.ZodType<T>, input: unknown) => schema.parse(input);
export const searchMatch = (term: string) => ({ contains: term, mode: 'insensitive' as const });
export const stamp = () => ({ createdAt: new Date(), updatedAt: new Date(), isDeleted: false });
export const softDelete = () => ({ isDeleted: true, deletedAt: new Date() });
export const fullName = (user: { firstName: string; lastName: string }) =>
  `${user.firstName} ${user.lastName}`.trim();

export const enumValue = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess((value) => {
    if (typeof value === 'number' && Number.isInteger(value)) return values[value];
    if (typeof value === 'string')
      return values.find((item) => item.toLowerCase() === value.toLowerCase()) ?? value;
    return value;
  }, z.enum(values));

const pageInput = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().optional(),
  sortBy: z.string().optional(),
  sortDescending: z.enum(['true', 'false']).optional(),
});
export function pagination(query: Request['query']) {
  const { page, pageSize, search, sortBy, sortDescending } = read(pageInput, query);
  return {
    page,
    pageSize,
    search,
    sortBy,
    direction: sortDescending === 'false' ? ('asc' as const) : ('desc' as const),
    skip: (page - 1) * pageSize,
    take: pageSize,
  };
}

export function paged<T>(
  items: T[],
  totalCount: number,
  { page, pageSize }: { page: number; pageSize: number },
) {
  const totalPages = Math.ceil(totalCount / pageSize);
  return {
    items,
    page,
    pageSize,
    totalCount,
    totalPages,
    hasPreviousPage: page > 1,
    hasNextPage: page < totalPages,
  };
}

export function ok(res: Response, data: unknown, message?: string, status = 200) {
  return res.status(status).json({ success: true, data, message, timestamp: new Date() });
}

export const correlate: RequestHandler = (req, res, next) => {
  const supplied = req.get('X-Correlation-ID');
  req.correlationId = supplied && /^[\w.-]{1,128}$/.test(supplied) ? supplied : randomUUID();
  res.set('X-Correlation-ID', req.correlationId);
  res.on('finish', () =>
    logger.info(
      { correlationId: req.correlationId, method: req.method, path: req.path, status: res.statusCode },
      'request',
    ),
  );
  next();
};

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof z.ZodError) {
    const errors: Record<string, string[]> = {};
    for (const issue of error.issues) (errors[issue.path.join('.') || '$'] ??= []).push(issue.message);
    res.status(400).type('application/problem+json').json({
      title: 'One or more validation errors occurred.',
      status: 400,
      errors,
      traceId: req.correlationId,
    });
    return;
  }
  let status = 500;
  let message = 'An unexpected error occurred. Please try again later.';
  if (error instanceof HttpError) ({ status, message } = error);
  else if (
    transactionConflict(error) ||
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
  ) {
    status = 409;
    message = 'Conflict detected';
  } else if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
    status = 404;
    message = 'Resource not found';
  } else if (error.code === 'LIMIT_FILE_SIZE') {
    status = 400;
    message = 'File size exceeds the 5 MB limit.';
  } else if (error.status === 400 || error.status === 413 || error.code === 'LIMIT_UNEXPECTED_FILE') {
    status = error.status ?? 400;
    message = 'Invalid request body.';
  } else
    logger.error(
      { type: error?.name, code: error?.code, correlationId: req.correlationId },
      'request failed',
    );
  res
    .status(status)
    .json({ success: false, error: message, timestamp: new Date(), correlationId: req.correlationId });
};

const jwks = config.clerkIssuer
  ? createRemoteJWKSet(new URL(`${config.clerkIssuer}/.well-known/jwks.json`))
  : undefined;
export const authenticate: Authenticate = async (token) => {
  if (!token || !jwks) return;
  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(token, jwks, {
      issuer: config.clerkIssuer,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp'],
    }));
  } catch {
    return;
  }
  if (!claims.sub) return;
  const org = claims.o as { id?: string; rol?: string } | undefined;
  const claimOrgId = claims.org_id ?? claims.organization_id ?? org?.id;
  const orgId = typeof claimOrgId === 'string' ? claimOrgId : undefined;
  const compactRole = org?.rol ? `org:${org.rol.replace(/^org:/, '')}` : undefined;
  const orgRole = typeof claims.org_role === 'string' ? claims.org_role : compactRole;
  const user = await db.user.findUnique({ where: { clerkUserId: claims.sub } });
  if (user?.isDeleted || user?.status === 'INACTIVE')
    return { subject: claims.sub, claims, user, role: null, companyId: null };
  const claimRole = roles.find((role) => role === claims.role);
  const company = orgId
    ? await db.company.findFirst({ where: { clerkOrganizationId: orgId, ...live }, select: { id: true } })
    : user?.companyId
      ? await db.company.findFirst({ where: { id: user.companyId, ...live }, select: { id: true } })
      : null;
  const organizationRole =
    orgRole === 'org:admin' ? 'RECRUITER' : orgRole === 'org:member' ? 'INTERVIEWER' : null;
  const role = user?.role === 'ADMIN' ? 'ADMIN' : (organizationRole ?? user?.role ?? claimRole ?? null);
  return { subject: claims.sub, claims, user, role, companyId: company?.id ?? null, orgId, orgRole };
};

export function authorize(...allowed: readonly Role[]): RequestHandler {
  return (req, _res, next) => {
    const identity = required(req.identity, 'Unauthorized', 401);
    if (identity.user?.isDeleted || identity.user?.status === 'INACTIVE')
      throw new HttpError(403, 'User account is inactive.');
    if (allowed.length && !allowed.some((role) => role === identity.role))
      throw new HttpError(403, 'Forbidden');
    next();
  };
}

export function currentUser(req: Request) {
  return required(req.identity?.user, 'User profile not found.', 401);
}

export function companyScope(req: Request) {
  return required(req.identity?.companyId, 'Company context is required.', 403);
}

export function enforceCompany(req: Request, companyId: string) {
  enforce(
    req.identity?.role === 'ADMIN' || req.identity?.companyId === companyId,
    403,
    'You do not have access to this company.',
  );
}

export async function atomic<T>(operation: (tx: Transaction) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(operation, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (!transactionConflict(error) || attempt >= 2) throw error;
    }
  }
}

function transactionConflict(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return true;
  if (!(error instanceof Error) || error.name !== 'DriverAdapterError') return false;
  const cause = error.cause as { kind?: string; originalCode?: string } | undefined;
  return (
    cause?.kind === 'TransactionWriteConflict' ||
    cause?.originalCode === '40001' ||
    cause?.originalCode === '40P01'
  );
}

function auditValues(values: object) {
  return Object.fromEntries(
    Object.entries(values).map(([field, value]) => [
      field[0].toUpperCase() + field.slice(1),
      typeof value === 'bigint' ? Number(value) : Prisma.Decimal.isDecimal(value) ? value.toNumber() : value,
    ]),
  );
}

export async function audit(
  tx: Transaction,
  req: Request,
  entityType: string,
  before: ({ id: string } & object) | null,
  after: { id: string; isDeleted?: boolean } & object,
) {
  const oldValues = before ? auditValues(before) : null;
  const newValues = auditValues(after);
  const changed = Object.keys(newValues).filter((key) =>
    oldValues ? JSON.stringify(oldValues[key]) !== JSON.stringify(newValues[key]) : newValues[key] != null,
  );
  if (!changed.length) return;
  const select = (values: Record<string, unknown>) =>
    JSON.parse(
      JSON.stringify(Object.fromEntries(changed.map((key) => [key, values[key]]))),
    ) as Prisma.InputJsonValue;
  await tx.auditLog.create({
    data: {
      entityId: after.id,
      entityType,
      action: before
        ? after.isDeleted && !('isDeleted' in before && before.isDeleted)
          ? 'SOFT_DELETE'
          : 'UPDATE'
        : 'CREATE',
      oldValuesJson: oldValues ? select(oldValues) : Prisma.DbNull,
      newValuesJson: select(newValues),
      userId: req.identity?.user?.id,
      role: req.identity?.role,
      ipAddress: req.ip,
      correlationId: req.correlationId,
      createdAt: new Date(),
    },
  });
}

export async function audited<T extends { id: string; isDeleted?: boolean }>(
  tx: Transaction,
  req: Request,
  entity: string,
  before: { id: string } | null,
  update: PromiseLike<T>,
) {
  const after = await update;
  await audit(tx, req, entity, before, after);
  return after;
}
