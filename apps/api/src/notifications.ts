import type { Request, Router } from 'express';
import { z } from 'zod';
import type { Notification } from './generated/prisma/client.js';
import {
  atomic,
  audited,
  authorize,
  db,
  live,
  ok,
  read,
  required,
  routeId,
  stamp,
  type Transaction,
} from './core.js';

export type NotificationBus = { publish(group: string, target: string, payload: unknown): Promise<unknown> };
const events: Record<string, string> = {
  APPLICATION_UPDATE: 'ApplicationUpdate',
  INTERVIEW_SCHEDULED: 'InterviewScheduled',
  AI_EVALUATION_COMPLETE: 'AiEvaluationComplete',
  APPROVAL_REQUIRED: 'ApprovalRequired',
  FEEDBACK_SUBMITTED: 'FeedbackSubmitted',
};

export function notificationDto({
  id,
  userId,
  title,
  message,
  type,
  referenceType,
  referenceId,
  isRead,
  readAt,
  createdAt,
}: Notification) {
  return { id, userId, title, message, type, referenceType, referenceId, isRead, readAt, createdAt };
}

export async function saveNotification(
  tx: Transaction,
  req: Request,
  data: Pick<Notification, 'userId' | 'title' | 'message' | 'type' | 'referenceType' | 'referenceId'>,
) {
  const user = await tx.user.findFirst({
    where: { id: data.userId, ...live },
    select: { clerkUserId: true },
  });
  if (!user) return;
  const row = await audited(
    tx,
    req,
    'Notification',
    null,
    tx.notification.create({ data: { ...stamp(), ...data, isRead: false } }),
  );
  return { subject: user.clerkUserId, row };
}

export async function deliver(bus: NotificationBus, saved: Awaited<ReturnType<typeof saveNotification>>) {
  if (!saved) return;
  const {
    subject,
    row: { id, title, message, type, referenceType, referenceId, createdAt },
  } = saved;
  const payload = { id, title, message, referenceType, referenceId, createdAt };
  await bus.publish(`user_${subject}`, 'ReceiveNotification', { ...payload, type });
  if (events[type]) await bus.publish(`user_${subject}`, events[type], payload);
}

export function notificationRoutes(api: Router) {
  api.get('/notifications', authorize(), async (req, res) => {
    const user = req.identity?.user;
    if (!user) return ok(res, []);
    const limit = read(z.coerce.number().int().min(0).max(200).default(20), req.query.limit);
    const rows = await db.notification.findMany({
      where: { ...live, userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    ok(res, rows.map(notificationDto));
  });
  api.get('/notifications/unread-count', authorize(), async (req, res) => {
    const user = req.identity?.user;
    ok(res, user ? await db.notification.count({ where: { ...live, userId: user.id, isRead: false } }) : 0);
  });
  api.put('/notifications/read-all', authorize(), async (req, res) => {
    const user = required(req.identity?.user, 'User identity not found', 401);
    await atomic(async (tx) => {
      const rows = await tx.notification.findMany({ where: { ...live, userId: user.id, isRead: false } });
      const readAt = new Date();
      for (const row of rows)
        await audited(
          tx,
          req,
          'Notification',
          row,
          tx.notification.update({ where: { id: row.id }, data: { isRead: true, readAt } }),
        );
    });
    ok(res, true);
  });
  api.put('/notifications/:id/read', authorize(), async (req, res) => {
    const user = required(req.identity?.user, 'User identity not found', 401);
    const id = routeId(req);
    const result = await atomic(async (tx) => {
      const row = await tx.notification.findFirst({ where: { ...live, userId: user.id, id } });
      if (!row) return false;
      if (!row.isRead)
        await audited(
          tx,
          req,
          'Notification',
          row,
          tx.notification.update({ where: { id }, data: { isRead: true, readAt: new Date() } }),
        );
      return true;
    });
    if (!result) required(null, 'Notification not found.');
    ok(res, result);
  });
}
