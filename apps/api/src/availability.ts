import { randomUUID } from 'node:crypto';
import type { Request, Router } from 'express';
import { z } from 'zod';
import { Prisma } from './generated/prisma/client.js';
import {
  atomic,
  audit,
  authorize,
  companyScope,
  currentUser,
  db,
  enforce,
  enumValue,
  fullName,
  live,
  ok,
  read,
  recruiters,
  required,
  routeId,
  staff,
  type Transaction,
} from './core.js';

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const time = z
  .string()
  .regex(
    /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$|^24:00(?::00)?$/,
    'Enter a time as HH:mm:ss.',
  )
  .transform((value) => {
    const [hour, minute, second = '00'] = value.split(':');
    return `${hour.padStart(2, '0')}:${minute}:${second.replace(/\.(\d*?)0+$/, (_, significant: string) => (significant ? `.${significant}` : ''))}`;
  });
const fields = z.object({
  dayOfWeek: enumValue(days),
  startTime: time,
  endTime: time,
  timezone: z.string().min(1).max(100),
  isRecurring: z.boolean(),
  specificDate: z.iso.date().nullable(),
});
const newSlot = fields.extend({
  dayOfWeek: fields.shape.dayOfWeek.default('Sunday'),
  timezone: fields.shape.timezone.nullish().transform((value) => value ?? 'UTC'),
  isRecurring: fields.shape.isRecurring.default(true),
  specificDate: fields.shape.specificDate.optional().transform((value) => value ?? null),
});
type SlotInput = z.output<typeof newSlot>;
type Slot = Omit<SlotInput, 'dayOfWeek'> & {
  id: string;
  userId: string;
  dayOfWeek: number;
  createdAt: Date;
  updatedAt: Date;
  isDeleted: boolean;
  deletedAt: Date | null;
};

const slotSelect = Prisma.sql`"Id" AS "id", "UserId" AS "userId", "DayOfWeek" AS "dayOfWeek",
  "StartTime"::text AS "startTime", "EndTime"::text AS "endTime", "Timezone" AS "timezone", "IsRecurring" AS "isRecurring",
  "SpecificDate"::text AS "specificDate", "CreatedAt" AS "createdAt", "UpdatedAt" AS "updatedAt", "IsDeleted" AS "isDeleted", "DeletedAt" AS "deletedAt"`;

export async function readSlots(userId: string, tx: Transaction = db) {
  return tx.$queryRaw<
    Slot[]
  >`SELECT ${slotSelect} FROM "AvailabilitySlots" WHERE "UserId" = ${userId}::uuid AND NOT "IsDeleted" ORDER BY "DayOfWeek", "StartTime"`;
}

function slotDto(slot: Slot, userName: string) {
  const { id, userId, dayOfWeek, startTime, endTime, timezone, isRecurring, specificDate, createdAt } = slot;
  return {
    id,
    userId,
    userName,
    dayOfWeek: days[dayOfWeek],
    startTime,
    endTime,
    timezone,
    isRecurring,
    specificDate,
    createdAt,
  };
}

async function insertSlot(tx: Transaction, req: Request, userId: string, input: SlotInput) {
  const { dayOfWeek, startTime, endTime, timezone, isRecurring, specificDate } = input;
  enforce(endTime > startTime, 400, 'End time must be after start time.');
  const [slot] = await tx.$queryRaw<
    Slot[]
  >`INSERT INTO "AvailabilitySlots" ("Id", "UserId", "DayOfWeek", "StartTime", "EndTime", "Timezone", "IsRecurring", "SpecificDate", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${days.indexOf(dayOfWeek)}, ${startTime}::interval, ${endTime}::interval, ${timezone}, ${isRecurring}, ${specificDate}::date, NOW(), NOW(), FALSE) RETURNING ${slotSelect}`;
  await audit(tx, req, 'AvailabilitySlot', null, slot);
  return slot;
}

async function ownSlot(tx: Transaction, id: string, userId: string) {
  const [slot] = await tx.$queryRaw<
    Slot[]
  >`SELECT ${slotSelect} FROM "AvailabilitySlots" WHERE "Id" = ${id}::uuid AND NOT "IsDeleted"`;
  required(slot, 'Availability slot not found.');
  enforce(slot.userId === userId, 403, 'You can only modify your own availability slots.');
  return slot;
}

export function availabilityRoutes(api: Router) {
  api.get('/availability/me', authorize(), async (req, res) => {
    const user = currentUser(req);
    ok(
      res,
      (await readSlots(user.id)).map((slot) => slotDto(slot, fullName(user))),
    );
  });

  api.post('/availability', authorize(), async (req, res) => {
    const user = currentUser(req);
    const input = read(newSlot, req.body);
    const slot = await atomic((tx) => insertSlot(tx, req, user.id, input));
    ok(res, slotDto(slot, fullName(user)), 'Availability slot created successfully', 201);
  });

  api.post('/availability/bulk', authorize(), async (req, res) => {
    const user = currentUser(req);
    const { slots } = read(z.object({ slots: z.array(newSlot).min(1).max(100) }), req.body);
    const rows = await atomic(async (tx) => {
      const created: Slot[] = [];
      for (const slot of slots) created.push(await insertSlot(tx, req, user.id, slot));
      return created.sort(
        (left, right) => left.dayOfWeek - right.dayOfWeek || left.startTime.localeCompare(right.startTime),
      );
    });
    ok(
      res,
      rows.map((slot) => slotDto(slot, fullName(user))),
      `${rows.length} availability slots saved successfully`,
      201,
    );
  });

  api.put('/availability/:id', authorize(), async (req, res) => {
    const user = currentUser(req);
    const id = routeId(req);
    const input = read(fields.partial(), req.body);
    const row = await atomic(async (tx) => {
      const before = await ownSlot(tx, id, user.id);
      const started = input.startTime ?? before.startTime;
      const ended = input.endTime ?? before.endTime;
      const dayOfWeek = input.dayOfWeek === undefined ? before.dayOfWeek : days.indexOf(input.dayOfWeek);
      enforce(ended > started, 400, 'End time must be after start time.');
      const [after] = await tx.$queryRaw<
        Slot[]
      >`UPDATE "AvailabilitySlots" SET "DayOfWeek" = ${dayOfWeek}, "StartTime" = ${started}::interval, "EndTime" = ${ended}::interval,
        "Timezone" = ${input.timezone ?? before.timezone}, "IsRecurring" = ${input.isRecurring ?? before.isRecurring}, "SpecificDate" = ${input.specificDate ?? before.specificDate}::date,
        "UpdatedAt" = NOW() WHERE "Id" = ${id}::uuid RETURNING ${slotSelect}`;
      await audit(tx, req, 'AvailabilitySlot', before, after);
      return after;
    });
    ok(res, slotDto(row, fullName(user)), 'Availability slot updated successfully');
  });

  api.delete('/availability/:id', authorize(), async (req, res) => {
    const id = routeId(req);
    const user = currentUser(req);
    await atomic(async (tx) => {
      const before = await ownSlot(tx, id, user.id);
      const [after] = await tx.$queryRaw<
        Slot[]
      >`UPDATE "AvailabilitySlots" SET "IsDeleted" = TRUE, "DeletedAt" = NOW(), "UpdatedAt" = NOW() WHERE "Id" = ${id}::uuid RETURNING ${slotSelect}`;
      await audit(tx, req, 'AvailabilitySlot', before, after);
    });
    ok(res, {}, 'Availability slot deleted successfully');
  });

  api.get('/availability/interviewer/:id', authorize(...recruiters), async (req, res) => {
    const interviewer = required(
      await db.user.findFirst({
        where: {
          id: routeId(req),
          ...live,
          role: 'INTERVIEWER',
          companyId: req.identity?.role === 'ADMIN' ? undefined : companyScope(req),
        },
      }),
      'Interviewer not found or does not belong to your company.',
    );
    ok(
      res,
      (await readSlots(interviewer.id)).map((slot) => slotDto(slot, fullName(interviewer))),
    );
  });

  api.get('/availability/candidate/:id', authorize(...staff), async (req, res) => {
    const candidate = required(
      await db.user.findFirst({ where: { id: routeId(req), ...live, role: 'CANDIDATE' } }),
      'Candidate user profile not found.',
    );
    if (req.identity?.role !== 'ADMIN') {
      enforce(
        await db.application.count({
          where: { ...live, candidateId: candidate.id, job: { ...live, companyId: companyScope(req) } },
        }),
        403,
        'You can only view availability for candidates who applied to your company.',
      );
    }
    ok(
      res,
      (await readSlots(candidate.id)).map((slot) => slotDto(slot, fullName(candidate))),
    );
  });
}
