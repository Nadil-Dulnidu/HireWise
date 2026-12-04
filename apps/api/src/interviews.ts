import type { Request, Router } from 'express';
import { z } from 'zod';
import type { Prisma } from './generated/prisma/client.js';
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
  staff,
  stamp,
  uuid,
  type Transaction,
} from './core.js';
import { liveApplication } from './applications.js';
import { readSlots } from './availability.js';
import { InterviewStatus, RecommendationType } from './enums.js';
import { aiRequest, sendEmail } from './integrations.js';
import { deliver, saveNotification, type NotificationBus } from './notifications.js';

export const liveInterview = {
  ...live,
  application: live,
  job: { ...live, company: live },
  candidate: live,
  interviewer: live,
} satisfies Prisma.InterviewWhereInput;
export const interviewInclude = {
  job: { include: { company: true, createdByUser: true } },
  candidate: true,
  interviewer: true,
  application: true,
  feedback: { include: { interviewer: true } },
  questions: { where: live, orderBy: { orderIndex: 'asc' } },
} satisfies Prisma.InterviewInclude;
type Interview = Prisma.InterviewGetPayload<{ include: typeof interviewInclude }>;

function feedbackDto(feedback: NonNullable<Interview['feedback']>) {
  const {
    isDeleted: _deleted,
    deletedAt: _at,
    updatedAt: _updated,
    interviewer,
    overallRating,
    ...fields
  } = feedback;
  return { ...fields, interviewerName: fullName(interviewer), overallRating: overallRating.toNumber() };
}

export function interviewDto(row: Interview, detail = false, candidateView = false) {
  const {
    id,
    applicationId,
    jobId,
    job,
    candidateId,
    candidate,
    interviewerId,
    interviewer,
    scheduledStartTime,
    scheduledEndTime,
    meetingLink,
    status,
    notes,
    createdAt,
  } = row;
  const feedback = row.feedback && !row.feedback.isDeleted ? row.feedback : null;
  const fields = {
    id,
    applicationId,
    jobId,
    jobTitle: job.title,
    companyId: job.companyId,
    companyName: job.company.name,
    candidateId,
    candidateName: fullName(candidate),
    candidateEmail: candidate.email,
    candidateProfileImageUrl: candidate.profileImageUrl,
    interviewerId,
    interviewerName: fullName(interviewer),
    interviewerEmail: interviewer.email,
    scheduledStartTime,
    scheduledEndTime,
    meetingLink,
    status,
    applicationStatus: row.application.status,
    notes,
    hasFeedback: Boolean(feedback),
    overallRating: feedback?.overallRating.toNumber(),
    recommendation: feedback?.recommendation,
    createdAt,
  };
  if (candidateView) {
    const visible = { ...fields, overallRating: undefined, recommendation: undefined };
    return detail
      ? {
          ...visible,
          jobDescription: job.description,
          candidatePhone: candidate.phone,
          resumeSnapshotUrl: row.application.resumeSnapshotUrl,
          questions: [],
        }
      : visible;
  }
  return detail
    ? {
        ...fields,
        jobDescription: job.description,
        candidatePhone: candidate.phone,
        resumeSnapshotUrl: row.application.resumeSnapshotUrl,
        feedback: feedback ? feedbackDto(feedback) : undefined,
        questions: row.questions.map(
          ({ id, category, question, expectedAnswer, difficultyLevel, orderIndex }) => ({
            id,
            category,
            question,
            expectedAnswer,
            difficultyLevel,
            orderIndex,
          }),
        ),
      }
    : fields;
}

const timestamp = z.iso
  .datetime({ offset: true, local: true })
  .transform((value) => new Date(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`));
const interviewInput = z.object({
  scheduledStartTime: timestamp,
  scheduledEndTime: timestamp,
  meetingLink: z.union([z.url({ protocol: /^https?$/ }), z.literal('')]).nullish(),
  notes: z.string().max(2000).nullish(),
});
const rating = z.number().int().min(1).max(5);
const feedbackInput = z.object({
  technicalSkillsRating: rating,
  problemSolvingRating: rating,
  communicationRating: rating,
  culturalFitRating: rating,
  recommendation: enumValue(RecommendationType),
  notes: z.string().trim().max(4000).nullish(),
  strengths: z.string().trim().max(2000).nullish(),
  weaknesses: z.string().trim().max(2000).nullish(),
});
const ratings = [
  'technicalSkillsRating',
  'problemSolvingRating',
  'communicationRating',
  'culturalFitRating',
] as const;
const average = (data: Pick<z.output<typeof feedbackInput>, (typeof ratings)[number]>) =>
  ratings.reduce((sum, key) => sum + data[key], 0) / ratings.length;

async function findInterview(id: string, tx: Transaction = db) {
  return required(
    await tx.interview.findFirst({ where: { ...liveInterview, id }, include: interviewInclude }),
    'Interview not found.',
  );
}

function viewInterview(req: Request, interview: Interview) {
  const user = currentUser(req);
  if (req.identity?.role === 'ADMIN') return;
  if (req.identity?.role === 'RECRUITER') return enforceCompany(req, interview.job.companyId);
  if (req.identity?.role === 'INTERVIEWER')
    return enforce(interview.interviewerId === user.id, 403, 'You can only view interviews assigned to you.');
  enforce(interview.candidateId === user.id, 403, 'You can only view your own interviews.');
}

async function validateWindow(
  tx: Transaction,
  interviewerId: string,
  candidateId: string,
  start: Date,
  end: Date,
  id?: string,
) {
  enforce(end > start, 400, 'Interview end time must be after the start time.');
  const conflicts = await tx.interview.findMany({
    where: {
      ...live,
      id: id ? { not: id } : undefined,
      status: { not: 'CANCELLED' },
      scheduledStartTime: { lt: end },
      scheduledEndTime: { gt: start },
      OR: [{ interviewerId }, { candidateId }],
    },
    select: { interviewerId: true, candidateId: true },
  });
  enforce(
    !conflicts.some((row) => row.interviewerId === interviewerId),
    400,
    'The interviewer already has another interview session scheduled during this time window.',
  );
  enforce(
    !conflicts.some((row) => row.candidateId === candidateId),
    400,
    'The candidate already has another interview scheduled during this time window.',
  );
  const slots = await readSlots(interviewerId, tx);
  if (!slots.length) return;
  const [startDate, startTime] = start.toISOString().split('T');
  const [endDate, endTime] = end.toISOString().split('T');
  enforce(startDate === endDate, 400, 'Interviews cannot span across multiple calendar days in UTC.');
  const seconds = (value: string) =>
    value
      .replace(/Z$/, '')
      .split(':')
      .reduce((acc, part) => acc * 60 + Number(part), 0);
  const available = slots.some(
    (slot) =>
      (slot.specificDate
        ? slot.specificDate === startDate
        : slot.isRecurring && slot.dayOfWeek === start.getUTCDay()) &&
      seconds(slot.startTime) <= seconds(startTime) &&
      seconds(slot.endTime) >= seconds(endTime),
  );
  enforce(
    available,
    400,
    "The requested interview time is outside the interviewer's configured availability hours.",
  );
}

function meetingNotices(tx: Transaction, req: Request, row: Interview, title: string, message: string) {
  return Promise.all(
    [row.candidateId, row.interviewerId].map((userId) =>
      saveNotification(tx, req, {
        userId,
        title,
        message,
        type: 'INTERVIEW_SCHEDULED',
        referenceType: 'Interview',
        referenceId: row.id,
      }),
    ),
  );
}

export function interviewRoutes(api: Router, bus: NotificationBus) {
  async function list(req: Request, onlyMine = false) {
    const user = currentUser(req);
    const page = pagination(req.query);
    const filter = read(
      z.object({
        status: enumValue(InterviewStatus).optional(),
        candidateId: uuid.optional(),
        interviewerId: uuid.optional(),
        jobId: uuid.optional(),
        dateFrom: timestamp.optional(),
        dateTo: timestamp.optional(),
      }),
      req.query,
    );
    const role = req.identity?.role;
    const where: Prisma.InterviewWhereInput = {
      ...liveInterview,
      status: filter.status,
      jobId: filter.jobId,
      scheduledStartTime: { gte: filter.dateFrom, lte: filter.dateTo },
    };
    where.interviewerId = role === 'INTERVIEWER' ? user.id : filter.interviewerId;
    where.candidateId = role === 'CANDIDATE' ? user.id : filter.candidateId;
    if (role === 'RECRUITER') where.job = { ...liveInterview.job, companyId: companyScope(req) };
    if (onlyMine && role === 'ADMIN') where.OR = [{ interviewerId: user.id }, { candidateId: user.id }];
    if (page.search) {
      const match = searchMatch(page.search);
      where.AND = [
        {
          OR: [
            { job: { title: match } },
            { candidate: { firstName: match } },
            { candidate: { lastName: match } },
            { interviewer: { firstName: match } },
            { interviewer: { lastName: match } },
          ],
        },
      ];
    }
    const [rows, count] = await db.$transaction([
      db.interview.findMany({
        where,
        include: interviewInclude,
        skip: page.skip,
        take: page.take,
        orderBy: { scheduledStartTime: 'desc' },
      }),
      db.interview.count({ where }),
    ]);
    return paged(
      rows.map((row) => interviewDto(row, false, role === 'CANDIDATE')),
      count,
      page,
    );
  }

  api.get('/interviews', authorize(...staff), async (req, res) => ok(res, await list(req)));
  api.get('/interviews/me', authorize(), async (req, res) => ok(res, await list(req, true)));
  api.get('/interviews/:id', authorize(), async (req, res) => {
    const interview = await findInterview(routeId(req));
    viewInterview(req, interview);
    ok(res, interviewDto(interview, true, req.identity?.role === 'CANDIDATE'));
  });

  async function publishMeeting(result: {
    row: Interview;
    title: string;
    message: string;
    notices: Awaited<ReturnType<typeof meetingNotices>>;
  }) {
    const { row, title, message, notices } = result;
    const meeting =
      row.status === 'CANCELLED'
        ? undefined
        : { start: row.scheduledStartTime, end: row.scheduledEndTime, link: row.meetingLink };
    await Promise.all([
      ...notices.map((notice) => deliver(bus, notice)),
      ...[row.candidate, row.interviewer].map((user) =>
        sendEmail(user.email, fullName(user), title, message, meeting),
      ),
    ]);
  }

  api.post('/interviews', authorize(...recruiters), async (req, res) => {
    const recruiter = currentUser(req);
    const input = read(interviewInput.extend({ applicationId: uuid, interviewerId: uuid }), req.body);
    enforce(input.scheduledStartTime > new Date(), 400, 'Interview start time must be in the future.');
    const result = await atomic(async (tx) => {
      const app = required(
        await tx.application.findFirst({ where: { ...liveApplication, id: input.applicationId } }),
        'Application not found.',
      );
      const job = required(await tx.job.findFirst({ where: { id: app.jobId, ...live } }), 'Job not found.');
      enforceCompany(req, job.companyId);
      enforce(
        !['INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED', 'SELECTED', 'REJECTED'].includes(app.status),
        409,
        `This applicant is currently in '${app.status.replaceAll('_', ' ')}' status and is no longer eligible for interview scheduling.`,
      );
      const previous = await tx.interview.findUnique({ where: { applicationId: app.id } });
      enforce(
        !previous || previous.isDeleted || previous.status === 'CANCELLED',
        409,
        'An active interview is already scheduled for this application.',
      );
      required(
        await tx.user.findFirst({
          where: {
            id: input.interviewerId,
            ...live,
            companyId: job.companyId,
            role: 'INTERVIEWER',
            status: 'ACTIVE',
          },
        }),
        'Selected interviewer not found or does not belong to your company.',
        400,
      );
      await validateWindow(
        tx,
        input.interviewerId,
        app.candidateId,
        input.scheduledStartTime,
        input.scheduledEndTime,
        previous?.id,
      );
      const data = { ...input, candidateId: app.candidateId, jobId: job.id, status: 'SCHEDULED' };
      const saved = previous
        ? await audited(
            tx,
            req,
            'Interview',
            previous,
            tx.interview.update({
              where: { id: previous.id },
              data: { ...data, ...live, deletedAt: null, googleCalendarEventId: null },
            }),
          )
        : await audited(tx, req, 'Interview', null, tx.interview.create({ data: { ...stamp(), ...data } }));
      await audited(
        tx,
        req,
        'Application',
        app,
        tx.application.update({ where: { id: app.id }, data: { status: 'INTERVIEW_SCHEDULED' } }),
      );
      const row = await findInterview(saved.id, tx);
      const title = 'Interview Scheduled';
      const message = `An interview for '${job.title}' has been scheduled for ${input.scheduledStartTime.toISOString()}.`;
      return { row, title, message, notices: await meetingNotices(tx, req, row, title, message) };
    });
    await publishMeeting(result);
    const { row } = result;
    if (row.application.aiWorkflowId) {
      await aiRequest(`/${row.application.aiWorkflowId}/confirm-schedule`, {
        selected_slot: {
          start_time: row.scheduledStartTime,
          end_time: row.scheduledEndTime,
          candidate_id: row.candidateId,
          interviewer_id: row.interviewerId,
          conflict_detected: false,
          score: 1,
        },
        approved_by_user_id: recruiter.id,
        interview_id: row.id,
        notes: row.notes,
      });
    }
    ok(res, interviewDto(row), 'Interview scheduled successfully', 201);
  });

  api.put('/interviews/:id', authorize(...recruiters), async (req, res) => {
    const id = routeId(req);
    const input = read(interviewInput.partial(), req.body);
    const result = await atomic(async (tx) => {
      const prior = await findInterview(id, tx);
      enforceCompany(req, prior.job.companyId);
      enforce(
        !['COMPLETED', 'CANCELLED'].includes(prior.status),
        400,
        `Cannot update an interview that is already ${prior.status}.`,
      );
      if (input.scheduledStartTime || input.scheduledEndTime)
        await validateWindow(
          tx,
          prior.interviewerId,
          prior.candidateId,
          input.scheduledStartTime ?? prior.scheduledStartTime,
          input.scheduledEndTime ?? prior.scheduledEndTime,
          id,
        );
      const old = required(await tx.interview.findUnique({ where: { id } }));
      await audited(
        tx,
        req,
        'Interview',
        old,
        tx.interview.update({
          where: { id },
          data: { ...input, meetingLink: input.meetingLink ?? undefined, notes: input.notes ?? undefined },
        }),
      );
      const row = await findInterview(id, tx);
      const title = 'Interview Rescheduled';
      const message = `The interview for '${row.job.title}' has been updated. It is scheduled for ${row.scheduledStartTime.toISOString()}.`;
      return { row, title, message, notices: await meetingNotices(tx, req, row, title, message) };
    });
    await publishMeeting(result);
    ok(res, interviewDto(result.row), 'Interview updated successfully');
  });

  api.put('/interviews/:id/cancel', authorize(...recruiters), async (req, res) => {
    const id = routeId(req);
    const reason = read(z.string().max(2000).nullish(), req.body);
    const result = await atomic(async (tx) => {
      const prior = await findInterview(id, tx);
      enforceCompany(req, prior.job.companyId);
      enforce(
        prior.status !== 'COMPLETED',
        400,
        'Cannot cancel an interview that has already been completed.',
      );
      if (prior.status === 'CANCELLED') return { row: prior, title: '', message: '', notices: [] };
      const old = required(await tx.interview.findUnique({ where: { id } }));
      const notes = reason
        ? [prior.notes, `Cancellation reason: ${reason}`].filter(Boolean).join('\n')
        : undefined;
      await audited(
        tx,
        req,
        'Interview',
        old,
        tx.interview.update({ where: { id }, data: { status: 'CANCELLED', notes } }),
      );
      if (prior.application.status === 'INTERVIEW_SCHEDULED')
        await audited(
          tx,
          req,
          'Application',
          prior.application,
          tx.application.update({
            where: { id: prior.applicationId },
            data: { status: 'INTERVIEW_APPROVED' },
          }),
        );
      const row = await findInterview(id, tx);
      const title = 'Interview Cancelled';
      const message = `Your interview for '${row.job.title}' has been cancelled.${reason ? ` Reason: ${reason}` : ''}`;
      return { row, title, message, notices: await meetingNotices(tx, req, row, title, message) };
    });
    if (result.title) await publishMeeting(result);
    ok(res, interviewDto(result.row), 'Interview cancelled successfully');
  });

  api.put('/interviews/:id/complete', authorize('ADMIN', 'INTERVIEWER'), async (req, res) => {
    const id = routeId(req);
    const user = currentUser(req);
    const { row, notices } = await atomic(async (tx) => {
      const prior = await findInterview(id, tx);
      enforce(
        prior.interviewerId === user.id,
        403,
        'Only the assigned interviewer can mark this interview as completed.',
      );
      enforce(prior.status !== 'CANCELLED', 400, 'Cannot complete a cancelled interview.');
      if (prior.status === 'COMPLETED') return { row: prior, notices: [] };
      const old = required(await tx.interview.findUnique({ where: { id } }));
      await audited(
        tx,
        req,
        'Interview',
        old,
        tx.interview.update({ where: { id }, data: { status: 'COMPLETED' } }),
      );
      if (prior.application.status === 'INTERVIEW_SCHEDULED')
        await audited(
          tx,
          req,
          'Application',
          prior.application,
          tx.application.update({
            where: { id: prior.applicationId },
            data: { status: 'INTERVIEW_COMPLETED' },
          }),
        );
      const row = await findInterview(id, tx);
      const notices = await Promise.all(
        [row.candidateId, row.job.createdByUserId].map((userId) =>
          saveNotification(tx, req, {
            userId,
            title: 'Interview Completed',
            message: `The interview for '${row.job.title}' has been completed.`,
            type: 'APPLICATION_UPDATE',
            referenceType: 'Interview',
            referenceId: id,
          }),
        ),
      );
      return { row, notices };
    });
    await Promise.all(notices.map((notice) => deliver(bus, notice)));
    ok(res, interviewDto(row), 'Interview marked as completed');
  });

  api.get('/interviews/:id/feedback', authorize(...staff), async (req, res) => {
    const row = await findInterview(routeId(req));
    viewInterview(req, row);
    const feedback = required(
      row.feedback && !row.feedback.isDeleted ? row.feedback : null,
      'No feedback found for this interview.',
    );
    ok(res, feedbackDto(feedback));
  });

  api.post('/interviews/:id/feedback', authorize('ADMIN', 'INTERVIEWER'), async (req, res) => {
    const id = routeId(req);
    const user = currentUser(req);
    const input = read(
      feedbackInput.extend({ recommendation: feedbackInput.shape.recommendation.default('STRONG_HIRE') }),
      req.body,
    );
    const { row, feedback, notices } = await atomic(async (tx) => {
      const row = await findInterview(id, tx);
      enforce(
        row.interviewerId === user.id,
        403,
        'Only the assigned interviewer can submit feedback for this interview.',
      );
      enforce(row.status !== 'CANCELLED', 400, 'Cannot submit feedback for a cancelled interview.');
      enforce(
        !row.feedback,
        409,
        'Feedback has already been submitted for this interview. Use update if revisions are needed.',
      );
      const feedback = await audited(
        tx,
        req,
        'InterviewFeedback',
        null,
        tx.interviewFeedback.create({
          data: {
            ...stamp(),
            ...input,
            interviewId: id,
            interviewerId: user.id,
            overallRating: average(input),
            submittedAt: new Date(),
          },
        }),
      );
      const old = required(await tx.interview.findUnique({ where: { id } }));
      await audited(
        tx,
        req,
        'Interview',
        old,
        tx.interview.update({ where: { id }, data: { status: 'COMPLETED' } }),
      );
      if (!['SELECTED', 'REJECTED'].includes(row.application.status))
        await audited(
          tx,
          req,
          'Application',
          row.application,
          tx.application.update({ where: { id: row.applicationId }, data: { status: 'EVALUATION_PENDING' } }),
        );
      const notices = await Promise.all([
        saveNotification(tx, req, {
          userId: row.job.createdByUserId,
          title: 'Interview Feedback Submitted',
          message: `${fullName(user)} submitted feedback for ${fullName(row.candidate)} (${row.job.title}).`,
          type: 'FEEDBACK_SUBMITTED',
          referenceType: 'Interview',
          referenceId: id,
        }),
        saveNotification(tx, req, {
          userId: row.candidateId,
          title: 'Interview Feedback Received',
          message: `Your interview for '${row.job.title}' has concluded and the hiring team is reviewing feedback.`,
          type: 'APPLICATION_UPDATE',
          referenceType: 'Application',
          referenceId: row.applicationId,
        }),
      ]);
      return { row, feedback, notices };
    });
    await Promise.all([
      ...notices.map((notice) => deliver(bus, notice)),
      sendEmail(
        row.job.createdByUser.email,
        fullName(row.job.createdByUser),
        'Interview Feedback Submitted',
        `${fullName(user)} submitted feedback for ${fullName(row.candidate)} (${row.job.title}).`,
      ),
    ]);
    ok(
      res,
      feedbackDto({ ...feedback, interviewer: user }),
      'Interview feedback submitted successfully',
      201,
    );
  });

  api.put('/feedback/:id', authorize('ADMIN', 'INTERVIEWER'), async (req, res) => {
    const id = routeId(req);
    const user = currentUser(req);
    const input = read(feedbackInput.partial(), req.body);
    const feedback = await atomic(async (tx) => {
      const prior = required(
        await tx.interviewFeedback.findFirst({ where: { ...live, id, interview: liveInterview } }),
        'Feedback not found.',
      );
      enforce(prior.interviewerId === user.id, 403, 'Only the original evaluator can update this feedback.');
      const data = Object.fromEntries(
        Object.entries(input).filter(([, value]) => value != null),
      ) as typeof input;
      return audited(
        tx,
        req,
        'InterviewFeedback',
        prior,
        tx.interviewFeedback.update({
          where: { id },
          data: { ...data, overallRating: average({ ...prior, ...data }) },
        }),
      );
    });
    ok(res, feedbackDto({ ...feedback, interviewer: user }), 'Feedback updated successfully');
  });
}
