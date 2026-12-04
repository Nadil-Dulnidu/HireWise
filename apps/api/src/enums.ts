export const UserRole = ['ADMIN', 'RECRUITER', 'INTERVIEWER', 'CANDIDATE'] as const;
export const UserStatus = ['ONBOARDING', 'ACTIVE', 'INACTIVE'] as const;
export const JobStatus = ['DRAFT', 'OPEN', 'PAUSED', 'CLOSED'] as const;
export const EmploymentType = ['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERNSHIP'] as const;
export const ExperienceLevel = ['ENTRY', 'MID', 'SENIOR', 'LEAD'] as const;
export const ApplicationStatus = [
  'APPLIED',
  'AI_REVIEW',
  'AI_RECOMMENDED',
  'RECRUITER_REVIEW',
  'INTERVIEW_APPROVED',
  'INTERVIEW_SCHEDULED',
  'INTERVIEW_COMPLETED',
  'EVALUATION_PENDING',
  'SELECTED',
  'REJECTED',
] as const;
export const InterviewStatus = ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW'] as const;
export const RecommendationType = ['STRONG_HIRE', 'HIRE', 'NO_HIRE', 'STRONG_NO_HIRE'] as const;
export const QuestionCategory = ['TECHNICAL', 'BEHAVIORAL', 'PROBLEM_SOLVING', 'PROJECT_BASED'] as const;
export const DifficultyLevel = ['EASY', 'MEDIUM', 'HARD'] as const;
export const NotificationType = [
  'APPLICATION_UPDATE',
  'INTERVIEW_SCHEDULED',
  'AI_EVALUATION_COMPLETE',
  'APPROVAL_REQUIRED',
  'FEEDBACK_SUBMITTED',
  'GENERAL',
] as const;
export const AiWorkflowStatus = [
  'PENDING',
  'IN_PROGRESS',
  'AWAITING_APPROVAL',
  'AWAITING_SCHEDULE_APPROVAL',
  'COMPLETED',
  'FAILED',
  'REJECTED',
] as const;
export const AiStepStatus = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'] as const;
export const StepApprovalStatus = ['PENDING', 'APPROVED', 'REJECTED'] as const;
