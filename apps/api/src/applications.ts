import { timingSafeEqual } from 'node:crypto';
import type { Request, Router } from 'express';
import { z } from 'zod';
import type { Prisma } from './generated/prisma/client.js';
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
import { readSlots } from './availability.js';
import { ApplicationStatus } from './enums.js';
import { aiRequest, sendEmail } from './integrations.js';
import { deliver, saveNotification, type NotificationBus } from './notifications.js';

export const liveApplication = {
  ...live,
  job: { ...live, company: live },
  candidate: live,
} satisfies Prisma.ApplicationWhereInput;
const applicationInclude = {
  job: { include: { company: true } },
  candidate: true,
  interview: true,
} satisfies Prisma.ApplicationInclude;
type Application = Prisma.ApplicationGetPayload<{ include: typeof applicationInclude }>;
const finalStatuses = ['SELECTED', 'REJECTED'];

function applicationDto(app: Application, detail = false) {
  const {
    id,
    jobId,
    candidateId,
    job,
    candidate,
    status,
    resumeSnapshotUrl,
    coverLetter,
    aiWorkflowId,
    appliedAt,
    createdAt,
  } = app;
  const fields = {
    id,
    jobId,
    jobTitle: job.title,
    jobLocation: job.location,
    jobEmploymentType: job.employmentType,
    companyId: job.companyId,
    companyName: job.company.name,
    companyLogoUrl: job.company.logoUrl,
    candidateId,
    candidateName: fullName(candidate),
    candidateEmail: candidate.email,
    status,
    resumeSnapshotUrl,
    coverLetter,
    aiWorkflowId,
    appliedAt,
    createdAt,
  };
  return detail
    ? {
        ...fields,
        jobDescription: job.description,
        jobRequirements: job.requirements,
        jobSalaryMin: job.salaryMin?.toNumber(),
        jobSalaryMax: job.salaryMax?.toNumber(),
        jobSalaryCurrency: job.salaryCurrency,
        candidatePhone: candidate.phone,
        candidateProfileImageUrl: candidate.profileImageUrl,
        hasInterviewScheduled: Boolean(app.interview && !app.interview.isDeleted),
        interviewId: app.interview?.isDeleted ? null : app.interview?.id,
      }
    : fields;
}

async function findApplication(id: string, tx: Transaction = db) {
  return required(
    await tx.application.findFirst({ where: { ...liveApplication, id }, include: applicationInclude }),
    'Application not found.',
  );
}

function scope(req: Request) {
  return req.identity?.role === 'ADMIN'
    ? undefined
    : required(req.identity?.companyId, 'Recruiter must be assigned to a company.', 400);
}

function canView(req: Request, app: Application) {
  const user = currentUser(req);
  if (req.identity?.role === 'ADMIN') return;
  if (req.identity?.role === 'RECRUITER') return enforceCompany(req, app.job.companyId);
  if (req.identity?.role === 'INTERVIEWER')
    return enforce(
      req.identity.companyId === app.job.companyId &&
        app.interview?.interviewerId === user.id &&
        !app.interview.isDeleted,
      403,
      'You do not have access to view this application.',
    );
  enforce(user.id === app.candidateId, 403, 'You do not have access to view this application.');
}

async function slotsFor(app: Application, assignedOnly = false) {
  const interviewers = await db.user.findMany({
    where: { ...live, role: 'INTERVIEWER', companyId: app.job.companyId },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  const [candidateSlots, ...interviewerSlots] = await Promise.all([
    readSlots(app.candidateId),
    ...interviewers.map((user) => readSlots(user.id)),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const eligible = (slot: (typeof candidateSlots)[number]) =>
    !slot.specificDate || slot.specificDate >= today;
  const firstWithSlots = interviewers.findIndex((_user, index) => interviewerSlots[index].some(eligible));
  const chosen = firstWithSlots === -1 ? 0 : firstWithSlots;
  const toAiSlot = (slot: (typeof candidateSlots)[number], role: string) => {
    const midnight = new Date(`${today}T00:00:00Z`);
    midnight.setUTCDate(midnight.getUTCDate() + ((slot.dayOfWeek - midnight.getUTCDay() + 7) % 7));
    const date = slot.specificDate ?? midnight.toISOString().slice(0, 10);
    const timestamp = (time: string) =>
      time === '24:00:00'
        ? new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString()
        : `${date}T${time}Z`;
    return {
      id: slot.id,
      user_id: slot.userId,
      role,
      start_time: timestamp(slot.startTime),
      end_time: timestamp(slot.endTime),
      timezone: slot.timezone,
    };
  };
  const candidate = candidateSlots.filter(eligible);
  const availableInterviewers = interviewerSlots.flat().filter(eligible);
  const interviewerSlotCount = availableInterviewers.length;
  const message = !interviewers.length
    ? 'No interviewers found in your organization. Please add interviewers in Team & Interviewers.'
    : !interviewerSlotCount
      ? 'Interviewers have not published any availability slots yet.'
      : !candidate.length
        ? 'Candidate has not provided availability slots yet. Approving will notify them via email.'
        : undefined;
  return {
    readiness: {
      hasInterviewers: Boolean(interviewers.length),
      interviewerCount: interviewers.length,
      hasInterviewerSlots: Boolean(interviewerSlotCount),
      interviewerSlotCount,
      hasCandidateSlots: Boolean(candidate.length),
      candidateSlotCount: candidate.length,
      canApprove: Boolean(interviewerSlotCount && candidate.length),
      message,
    },
    payload: {
      candidate_id: app.candidateId,
      interviewer_id: interviewers[chosen]?.id,
      candidate_slots: candidate.map((slot) => toAiSlot(slot, 'CANDIDATE')),
      interviewer_slots: (assignedOnly
        ? (interviewerSlots[chosen]?.filter(eligible) ?? [])
        : availableInterviewers
      ).map((slot) => toAiSlot(slot, 'INTERVIEWER')),
    },
  };
}

async function startEvaluation(app: Application) {
  const { payload } = await slotsFor(app);
  return aiRequest('/evaluate', {
    ...payload,
    application_id: app.id,
    job_title: app.job.title,
    job_description: app.job.description,
    job_requirements: app.job.requirements,
    candidate_resume_url: app.resumeSnapshotUrl,
  });
}

const label = (status: string) => status.replaceAll('_', ' ');
function statusText(title: string, status: string) {
  switch (status) {
    case 'APPLIED':
      return `Your application for '${title}' has been received and is waiting for initial review.`;
    case 'AI_REVIEW':
    case 'RECRUITER_REVIEW':
      return `Your application for '${title}' is currently under review by our hiring team.`;
    case 'AI_RECOMMENDED':
      return `Your application for '${title}' has advanced to the next review stage.`;
    case 'INTERVIEW_APPROVED':
      return `Great news! You have been shortlisted for an interview for '${title}'.`;
    case 'INTERVIEW_SCHEDULED':
      return `Your interview for '${title}' has been scheduled.`;
    case 'INTERVIEW_COMPLETED':
      return `Your interview for '${title}' has concluded. Feedback is being finalized.`;
    case 'EVALUATION_PENDING':
      return `Your interview results for '${title}' are being evaluated.`;
    case 'SELECTED':
      return `Congratulations! You have been selected for the position of '${title}'.`;
    case 'REJECTED':
      return `Thank you for your interest in '${title}'. The hiring team has chosen to proceed with other candidates at this time.`;
    default:
      return `Your application for '${title}' has been updated.`;
  }
}

type Notice = { title: string; message: string; type?: string; recipient?: string };
function notifyApplication(tx: Transaction, req: Request, app: Application, notice: Notice) {
  return saveNotification(tx, req, {
    userId: notice.recipient ?? app.candidateId,
    title: notice.title,
    message: notice.message,
    type: notice.type ?? 'APPLICATION_UPDATE',
    referenceType: 'Application',
    referenceId: app.id,
  });
}

export function applicationRoutes(api: Router, bus: NotificationBus) {
  api.post('/jobs/:jobId/applications', authorize('CANDIDATE'), async (req, res) => {
    const candidate = currentUser(req);
    const jobId = routeId(req, 'jobId');
    const { coverLetter } = read(z.object({ coverLetter: z.string().max(3000).nullish() }), req.body ?? {});
    const { app, notices } = await atomic(async (tx) => {
      const job = required(
        await tx.job.findFirst({ where: { id: jobId, ...live, company: live } }),
        'Job not found.',
      );
      enforce(job.status === 'OPEN', 400, 'This job is currently not accepting applications.');
      enforce(
        !job.applicationDeadline || job.applicationDeadline > new Date(),
        400,
        'The application deadline for this position has passed.',
      );
      enforce(
        !(await tx.application.count({ where: { jobId, candidateId: candidate.id } })),
        409,
        'You have already submitted an application for this job posting.',
      );
      const resume = required(
        await tx.resume.findFirst({
          where: { ...live, candidateId: candidate.id, isActive: true },
          orderBy: { uploadedAt: 'desc' },
        }),
        'Please upload your resume before submitting your application.',
        400,
      );
      const row = await audited(
        tx,
        req,
        'Application',
        null,
        tx.application.create({
          data: {
            ...stamp(),
            jobId,
            candidateId: candidate.id,
            status: 'APPLIED',
            appliedAt: new Date(),
            coverLetter,
            resumeSnapshotUrl: resume.fileUrl,
          },
        }),
      );
      const app = await findApplication(row.id, tx);
      const notices = await Promise.all([
        notifyApplication(tx, req, app, {
          title: 'Application Submitted',
          message: `Your application for '${job.title}' has been submitted successfully.`,
        }),
        notifyApplication(tx, req, app, {
          recipient: job.createdByUserId,
          title: 'New Application Received',
          message: `${fullName(candidate)} has applied for '${job.title}'.`,
        }),
      ]);
      const updated = await audited(
        tx,
        req,
        'Application',
        row,
        tx.application.update({ where: { id: row.id }, data: { status: 'AI_REVIEW' } }),
      );
      return { app: { ...app, status: updated.status }, notices };
    });
    await Promise.all([
      ...notices.map((notice) => deliver(bus, notice)),
      startEvaluation(app),
      sendEmail(
        candidate.email,
        fullName(candidate),
        `Application Received — ${app.job.title} at ${app.job.company.name}`,
        statusText(app.job.title, 'APPLIED'),
      ),
    ]);
    ok(res, applicationDto(await findApplication(app.id)), 'Application submitted successfully', 201);
  });

  async function list(req: Request, options: { onlyMine?: boolean; jobId?: string } = {}) {
    const page = pagination(req.query);
    const filters = read(
      z.object({
        jobId: uuid.optional(),
        candidateId: uuid.optional(),
        companyId: uuid.optional(),
        status: enumValue(ApplicationStatus).optional(),
      }),
      req.query,
    );
    const companyId = options.onlyMine ? undefined : (scope(req) ?? filters.companyId);
    const where: Prisma.ApplicationWhereInput = {
      ...liveApplication,
      job: { ...liveApplication.job, companyId },
      jobId: options.jobId ?? filters.jobId,
      candidateId: options.onlyMine ? currentUser(req).id : filters.candidateId,
      status: filters.status,
    };
    if (page.search) {
      const search = searchMatch(page.search);
      where.OR = [
        { job: { title: search } },
        { job: { company: { name: search } } },
        { candidate: { firstName: search } },
        { candidate: { lastName: search } },
        { candidate: { email: search } },
      ];
    }
    const [items, count] = await db.$transaction([
      db.application.findMany({
        where,
        include: applicationInclude,
        skip: page.skip,
        take: page.take,
        orderBy: { appliedAt: 'desc' },
      }),
      db.application.count({ where }),
    ]);
    return paged(
      items.map((row) => applicationDto(row)),
      count,
      page,
    );
  }

  api.get('/applications/me', authorize(), async (req, res) => ok(res, await list(req, { onlyMine: true })));
  api.get('/jobs/:jobId/applications', authorize(...recruiters), async (req, res) =>
    ok(res, await list(req, { jobId: routeId(req, 'jobId') })),
  );
  api.get('/applications', authorize(...recruiters), async (req, res) => ok(res, await list(req)));
  api.get('/applications/:id', authorize(), async (req, res) => {
    const app = await findApplication(routeId(req));
    canView(req, app);
    ok(res, applicationDto(app, true));
  });

  async function change(
    req: Request,
    id: string,
    status: string,
    options: { approving?: boolean; notes?: string | null } = {},
  ) {
    scope(req);
    const result = await atomic(async (tx) => {
      const app = await findApplication(id, tx);
      enforceCompany(req, app.job.companyId);
      if (options.approving)
        enforce(
          !['INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED', 'SELECTED', 'REJECTED'].includes(app.status),
          409,
          'Cannot approve: an interview is already scheduled or completed for this applicant.',
        );
      if (app.status === status) return { app };
      // Keep the audit payload limited to the columns written in this transaction.
      const old = required(await tx.application.findUnique({ where: { id } }));
      await audited(tx, req, 'Application', old, tx.application.update({ where: { id }, data: { status } }));
      if (
        app.interview &&
        !app.interview.isDeleted &&
        finalStatuses.includes(status) &&
        !['COMPLETED', 'CANCELLED'].includes(app.interview.status)
      ) {
        await audited(
          tx,
          req,
          'Interview',
          app.interview,
          tx.interview.update({ where: { id: app.interview.id }, data: { status: 'COMPLETED' } }),
        );
      }
      const title =
        status === 'SELECTED'
          ? '🎉 Job Offer Extended!'
          : status === 'REJECTED'
            ? 'Application Decision'
            : 'Application Status Update';
      const message = statusText(app.job.title, status);
      const notice = await notifyApplication(tx, req, app, { title, message });
      return { app: { ...app, status }, notice, title, message };
    });
    await deliver(bus, result.notice);
    if (result.title && result.message)
      await sendEmail(
        result.app.candidate.email,
        fullName(result.app.candidate),
        result.title,
        [result.message, options.notes].filter(Boolean).join('\n\n'),
        undefined,
        finalStatuses.includes(status) ? req.identity?.user?.email : undefined,
      );
    return result.app;
  }

  api.put('/applications/:id/status', authorize(...recruiters), async (req, res) => {
    const { status, notes } = read(
      z.object({ status: enumValue(ApplicationStatus), notes: z.string().max(1000).nullish() }),
      req.body,
    );
    ok(
      res,
      applicationDto(await change(req, routeId(req), status, { notes })),
      'Application status updated successfully',
    );
  });

  api.get('/applications/:id/scheduling-readiness', authorize(...recruiters), async (req, res) => {
    scope(req);
    const app = await findApplication(routeId(req));
    enforceCompany(req, app.job.companyId);
    ok(res, (await slotsFor(app, true)).readiness);
  });

  api.put('/applications/:id/approve-interview', authorize(...recruiters), async (req, res) => {
    scope(req);
    const app = await findApplication(routeId(req));
    enforceCompany(req, app.job.companyId);
    enforce(
      !['INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED', ...finalStatuses].includes(app.status),
      409,
      'Cannot approve: an interview is already scheduled or completed for this applicant.',
    );
    const { readiness, payload } = await slotsFor(app, true);
    enforce(
      readiness.hasInterviewers,
      400,
      'Your organization does not have any interviewers assigned. Please add interviewers in Team & Interviewers before approving candidates for interviews.',
    );
    enforce(
      readiness.hasInterviewerSlots,
      400,
      "Your organization's interviewers have not added any availability slots yet. Please ensure your interviewers publish their available time slots before approving candidates.",
    );
    if (!readiness.hasCandidateSlots) {
      const message = `You have been shortlisted for ${app.job.title} at ${app.job.company.name}! Please share your available times so our team can schedule your interview.`;
      const notice = await atomic((tx) =>
        notifyApplication(tx, req, app, { title: 'Interview Availability Needed', message }),
      );
      await Promise.all([
        deliver(bus, notice),
        sendEmail(app.candidate.email, fullName(app.candidate), 'Interview Availability Needed', message),
      ]);
      enforce(
        false,
        400,
        'The candidate has not provided any availability slots yet. An email notification has been sent requesting them to add their available time slots before interview approval can proceed.',
      );
    }
    const updated = await change(req, app.id, 'INTERVIEW_APPROVED', { approving: true });
    if (updated.aiWorkflowId) {
      const workflow = await db.aiWorkflow.findFirst({ where: { id: updated.aiWorkflowId, ...live } });
      if (workflow?.status === 'AWAITING_APPROVAL')
        await aiRequest(`/${workflow.id}/approve-evaluation`, {
          ...payload,
          decision: 'APPROVED',
          approved_by_user_id: req.identity?.user?.id,
          notes: 'Candidate approved for technical interview scheduling',
        });
    }
    ok(res, applicationDto(updated), 'Application approved for interview scheduling');
  });

  api.put('/applications/:id/reject', authorize(...recruiters), async (req, res) => {
    const app = await change(req, routeId(req), 'REJECTED');
    if (app.aiWorkflowId) {
      const workflow = await db.aiWorkflow.findFirst({
        where: { id: app.aiWorkflowId, ...live, status: 'AWAITING_APPROVAL' },
      });
      if (workflow)
        await aiRequest(`/${workflow.id}/approve-evaluation`, {
          decision: 'REJECTED',
          approved_by_user_id: req.identity?.user?.id,
          notes: 'Application rejected by recruiter',
        });
    }
    ok(res, applicationDto(app), 'Application marked as rejected');
  });

  api.get('/ai/evaluations', authorize(...recruiters), async (req, res) => {
    const jobId = read(uuid.optional(), req.query.jobId);
    const parsedStatus = enumValue(ApplicationStatus).safeParse(req.query.statusFilter);
    const rows = await db.application.findMany({
      where: {
        ...liveApplication,
        job: { ...liveApplication.job, companyId: scope(req) },
        jobId,
        status: parsedStatus.success ? parsedStatus.data : undefined,
      },
      include: applicationInclude,
      orderBy: { appliedAt: 'desc' },
    });
    ok(
      res,
      rows.map((app) => ({
        id: app.id,
        jobId: app.jobId,
        jobTitle: app.job.title,
        companyName: app.job.company.name,
        candidateId: app.candidateId,
        candidateName: fullName(app.candidate),
        candidateEmail: app.candidate.email,
        resumeUrl: app.resumeSnapshotUrl,
        status: app.status,
        aiWorkflowId: app.aiWorkflowId,
        appliedAt: app.appliedAt,
      })),
    );
  });

  api.get('/ai/applications/:applicationId/workflow', authorize(...staff), async (req, res) => {
    const app = await findApplication(routeId(req, 'applicationId'));
    canView(req, app);
    const id = required(app.aiWorkflowId, 'No AI workflow has been initiated for this application yet.');
    const workflow = required(
      await aiRequest(`/${id}/details`),
      'AI workflow details could not be retrieved from the AI service.',
    );
    ok(res, {
      applicationId: app.id,
      jobTitle: app.job.title,
      candidateName: fullName(app.candidate),
      workflow,
    });
  });

  async function readWorkflow(req: Request, part: 'details' | 'steps') {
    const id = routeId(req);
    const record = required(
      await db.aiWorkflow.findFirst({ where: { id, ...live, application: liveApplication } }),
      `Workflow with ID ${id} not found in AI service.`,
    );
    canView(req, await findApplication(record.applicationId));
    return required(await aiRequest(`/${id}/${part}`), `Workflow with ID ${id} not found in AI service.`);
  }
  api.get('/ai/workflows/:id', authorize(...staff), async (req, res) =>
    ok(res, await readWorkflow(req, 'details')),
  );
  api.get('/ai/workflows/:id/steps', authorize(...staff), async (req, res) =>
    ok(res, await readWorkflow(req, 'steps')),
  );

  api.post('/ai/applications/:applicationId/evaluate', authorize(...recruiters), async (req, res) => {
    const id = routeId(req, 'applicationId');
    const app = await atomic(async (tx) => {
      const application = await findApplication(id, tx);
      enforceCompany(req, application.job.companyId);
      enforce(application.resumeSnapshotUrl, 400, 'Application does not have an attached resume snapshot.');
      enforce(
        !['INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED', 'EVALUATION_PENDING', ...finalStatuses].includes(
          application.status,
        ),
        409,
        'Application is past AI review.',
      );
      if (application.aiWorkflowId) {
        const current = await tx.aiWorkflow.findFirst({ where: { id: application.aiWorkflowId, ...live } });
        enforce(
          !current || !['PENDING', 'IN_PROGRESS'].includes(current.status),
          409,
          'An AI evaluation is already running.',
        );
      }
      const before = required(await tx.application.findUnique({ where: { id } }));
      await audited(
        tx,
        req,
        'Application',
        before,
        tx.application.update({ where: { id }, data: { status: 'AI_REVIEW' } }),
      );
      return application;
    });
    enforce(
      await startEvaluation(app),
      500,
      'Failed to trigger evaluation workflow in AI service. Ensure AI service is running.',
    );
    ok(res, {
      applicationId: id,
      status: 'AI_REVIEW',
      message: 'AI evaluation workflow successfully triggered.',
    });
  });

  api.post('/internal/ai-callback', async (req, res) => {
    const raw = req.get('X-Internal-Key');
    const expected = config.callbackKey && Buffer.from(config.callbackKey);
    const received = raw && Buffer.from(raw);
    if (!expected || !received || received.length !== expected.length || !timingSafeEqual(expected, received))
      return res.status(403).json({ message: 'Invalid or missing internal service key.' });
    const {
      application_id: id,
      workflow_id: workflowId,
      status,
    } = read(z.object({ application_id: uuid, workflow_id: uuid, status: z.string().min(1) }), req.body);
    const result = await atomic(async (tx) => {
      const original = await tx.application.findFirst({
        where: { id, ...liveApplication },
        include: applicationInclude,
      });
      if (!original) return null;
      const workflow = await tx.aiWorkflow.findFirst({
        where: { id: workflowId, applicationId: id, ...live },
      });
      const unchanged = { status: original.status, notices: [] };
      if (
        !workflow ||
        workflow.status !== status ||
        original.aiWorkflowId !== workflowId ||
        finalStatuses.includes(original.status)
      )
        return unchanged;
      const notices: Notice[] = [];
      let nextStatus: string | undefined;
      if (status === 'AWAITING_APPROVAL' && ['APPLIED', 'AI_REVIEW'].includes(original.status)) {
        nextStatus = 'AI_RECOMMENDED';
        notices.push(
          {
            title: 'Application Under Review',
            message: `Your application for '${original.job.title}' has progressed and is now being reviewed by the hiring team.`,
            type: 'AI_EVALUATION_COMPLETE',
          },
          {
            recipient: original.job.createdByUserId,
            title: 'Candidate Ready for Review',
            message: `The profile evaluation for ${fullName(original.candidate)} (${original.job.title}) is ready for your review.`,
            type: 'APPROVAL_REQUIRED',
          },
        );
      } else if (
        status === 'AWAITING_SCHEDULE_APPROVAL' &&
        ['AI_RECOMMENDED', 'RECRUITER_REVIEW', 'INTERVIEW_APPROVED'].includes(original.status)
      ) {
        nextStatus = 'INTERVIEW_APPROVED';
        notices.push({
          recipient: original.job.createdByUserId,
          title: 'Interview Slots Ready',
          message: `Suggested interview time slots are ready for ${fullName(original.candidate)} (${original.job.title}). Please select your preferred time slot.`,
          type: 'APPROVAL_REQUIRED',
        });
      } else if (
        status === 'COMPLETED' &&
        original.interview?.status === 'SCHEDULED' &&
        !original.interview.isDeleted &&
        ['INTERVIEW_APPROVED', 'INTERVIEW_SCHEDULED'].includes(original.status)
      ) {
        nextStatus = 'INTERVIEW_SCHEDULED';
        notices.push(
          {
            title: 'Interview Scheduled',
            message: `Your interview for '${original.job.title}' has been scheduled. Check your dashboard for details.`,
            type: 'AI_EVALUATION_COMPLETE',
          },
          {
            recipient: original.job.createdByUserId,
            title: 'Interview Confirmed',
            message: `Interview for ${fullName(original.candidate)} (${original.job.title}) has been successfully scheduled.`,
            type: 'APPROVAL_REQUIRED',
          },
        );
      }
      if (!nextStatus) return unchanged;
      if (
        original.status === nextStatus &&
        (await tx.notification.count({
          where: {
            referenceType: 'Application',
            referenceId: id,
            title: notices[0].title,
            createdAt: { gte: workflow.createdAt },
          },
        }))
      )
        return unchanged;
      const before = required(await tx.application.findUnique({ where: { id } }));
      if (before.status !== nextStatus)
        await audited(
          tx,
          req,
          'Application',
          before,
          tx.application.update({ where: { id }, data: { status: nextStatus } }),
        );
      const saved = [];
      for (const notice of notices) saved.push(await notifyApplication(tx, req, original, notice));
      return { status: nextStatus, notices: saved };
    });
    if (!result) return res.status(404).json({ message: `Application ${id} not found.` });
    await Promise.all(result.notices.map((notice) => deliver(bus, notice)));
    return res.json({
      success: true,
      message: 'AI workflow completion callback processed successfully.',
      applicationId: id,
      status: result.status,
    });
  });
}
