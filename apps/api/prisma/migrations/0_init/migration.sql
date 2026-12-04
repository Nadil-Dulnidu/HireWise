-- Baseline for the existing HireWise PostgreSQL schema.

CREATE TABLE "AiWorkflows" (
    "Id" UUID NOT NULL,
    "ApplicationId" UUID NOT NULL,
    "CompletedAt" TIMESTAMP WITH TIME ZONE,
    "CompletedStepsJson" JSONB,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "CurrentStep" TEXT NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "ErrorStateJson" JSONB,
    "FinalResultJson" JSONB,
    "IsDeleted" BOOLEAN NOT NULL,
    "Objective" TEXT NOT NULL,
    "PlanJson" JSONB,
    "StartedAt" TIMESTAMP WITH TIME ZONE,
    "Status" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_AiWorkflows" PRIMARY KEY ("Id")
);

CREATE TABLE "AiWorkflowSteps" (
    "Id" UUID NOT NULL,
    "AgentName" TEXT NOT NULL,
    "ApprovalNotes" TEXT,
    "ApprovalStatus" TEXT,
    "ApprovedAt" TIMESTAMP WITH TIME ZONE,
    "ApprovedByUserId" UUID,
    "CompletedAt" TIMESTAMP WITH TIME ZONE,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "InputJson" JSONB,
    "IsDeleted" BOOLEAN NOT NULL,
    "OutputJson" JSONB,
    "RetryCount" INTEGER NOT NULL,
    "StartedAt" TIMESTAMP WITH TIME ZONE,
    "Status" TEXT NOT NULL,
    "StepName" TEXT NOT NULL,
    "StepOrder" INTEGER NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "ValidationResultJson" JSONB,
    "WorkflowId" UUID NOT NULL,
    CONSTRAINT "PK_AiWorkflowSteps" PRIMARY KEY ("Id")
);

CREATE TABLE "Applications" (
    "Id" UUID NOT NULL,
    "AiWorkflowId" UUID,
    "AppliedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "CandidateId" UUID NOT NULL,
    "CoverLetter" TEXT,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "IsDeleted" BOOLEAN NOT NULL,
    "JobId" UUID NOT NULL,
    "ResumeSnapshotUrl" TEXT,
    "Status" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Applications" PRIMARY KEY ("Id")
);

CREATE TABLE "AuditLogs" (
    "Id" UUID NOT NULL,
    "Action" TEXT NOT NULL,
    "CorrelationId" TEXT,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "EntityId" UUID NOT NULL,
    "EntityType" TEXT NOT NULL,
    "IpAddress" TEXT,
    "NewValuesJson" JSONB,
    "OldValuesJson" JSONB,
    "Role" TEXT,
    "UserId" UUID,
    CONSTRAINT "PK_AuditLogs" PRIMARY KEY ("Id")
);

CREATE TABLE "AvailabilitySlots" (
    "Id" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DayOfWeek" INTEGER NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "EndTime" INTERVAL NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "IsRecurring" BOOLEAN NOT NULL,
    "SpecificDate" DATE,
    "StartTime" INTERVAL NOT NULL,
    "Timezone" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "UserId" UUID NOT NULL,
    CONSTRAINT "PK_AvailabilitySlots" PRIMARY KEY ("Id")
);

CREATE TABLE "Companies" (
    "Id" UUID NOT NULL,
    "ClerkOrganizationId" TEXT NOT NULL DEFAULT '',
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "CreatedByUserId" UUID,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "Description" TEXT,
    "Industry" TEXT,
    "IsDeleted" BOOLEAN NOT NULL,
    "Location" TEXT,
    "LogoUrl" TEXT,
    "Name" TEXT NOT NULL,
    "Size" TEXT,
    "Slug" TEXT,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "Website" TEXT,
    CONSTRAINT "PK_Companies" PRIMARY KEY ("Id")
);

CREATE TABLE "Departments" (
    "Id" UUID NOT NULL,
    "CompanyId" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "Description" TEXT,
    "IsDeleted" BOOLEAN NOT NULL,
    "Name" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Departments" PRIMARY KEY ("Id")
);

CREATE TABLE "Interviews" (
    "Id" UUID NOT NULL,
    "ApplicationId" UUID NOT NULL,
    "CandidateId" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "GoogleCalendarEventId" TEXT,
    "InterviewerId" UUID NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "JobId" UUID NOT NULL,
    "MeetingLink" TEXT,
    "Notes" TEXT,
    "ScheduledEndTime" TIMESTAMP WITH TIME ZONE NOT NULL,
    "ScheduledStartTime" TIMESTAMP WITH TIME ZONE NOT NULL,
    "Status" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Interviews" PRIMARY KEY ("Id")
);

CREATE TABLE "InterviewFeedbacks" (
    "Id" UUID NOT NULL,
    "CommunicationRating" INTEGER NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "CulturalFitRating" INTEGER NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "InterviewId" UUID NOT NULL,
    "InterviewerId" UUID NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "Notes" TEXT,
    "OverallRating" NUMERIC NOT NULL,
    "ProblemSolvingRating" INTEGER NOT NULL,
    "Recommendation" TEXT NOT NULL,
    "Strengths" TEXT,
    "SubmittedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "TechnicalSkillsRating" INTEGER NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "Weaknesses" TEXT,
    CONSTRAINT "PK_InterviewFeedbacks" PRIMARY KEY ("Id")
);

CREATE TABLE "InterviewQuestions" (
    "Id" UUID NOT NULL,
    "ApplicationId" UUID,
    "Category" TEXT NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "DifficultyLevel" TEXT NOT NULL,
    "ExpectedAnswer" TEXT,
    "InterviewId" UUID NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "OrderIndex" INTEGER NOT NULL,
    "Question" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_InterviewQuestions" PRIMARY KEY ("Id")
);

CREATE TABLE "Jobs" (
    "Id" UUID NOT NULL,
    "ApplicationDeadline" TIMESTAMP WITH TIME ZONE,
    "CompanyId" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "CreatedByUserId" UUID NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "DepartmentId" UUID,
    "Description" TEXT NOT NULL,
    "EmploymentType" TEXT NOT NULL,
    "ExperienceLevel" TEXT NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "Location" TEXT NOT NULL,
    "Requirements" TEXT NOT NULL,
    "SalaryCurrency" TEXT NOT NULL,
    "SalaryMax" NUMERIC,
    "SalaryMin" NUMERIC,
    "Status" TEXT NOT NULL,
    "Title" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Jobs" PRIMARY KEY ("Id")
);

CREATE TABLE "Notifications" (
    "Id" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "IsDeleted" BOOLEAN NOT NULL,
    "IsRead" BOOLEAN NOT NULL,
    "Message" TEXT NOT NULL,
    "ReadAt" TIMESTAMP WITH TIME ZONE,
    "ReferenceId" UUID,
    "ReferenceType" TEXT,
    "Title" TEXT NOT NULL,
    "Type" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "UserId" UUID NOT NULL,
    CONSTRAINT "PK_Notifications" PRIMARY KEY ("Id")
);

CREATE TABLE "PlatformSettings" (
    "Id" UUID NOT NULL,
    "Category" TEXT NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "Description" TEXT NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "Key" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "Value" TEXT NOT NULL,
    CONSTRAINT "PK_PlatformSettings" PRIMARY KEY ("Id")
);

CREATE TABLE "Resumes" (
    "Id" UUID NOT NULL,
    "CandidateId" UUID NOT NULL,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "FileName" TEXT NOT NULL,
    "FileSize" BIGINT NOT NULL,
    "FileType" TEXT NOT NULL,
    "FileUrl" TEXT NOT NULL,
    "IsActive" BOOLEAN NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "UploadedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Resumes" PRIMARY KEY ("Id")
);

CREATE TABLE "Users" (
    "Id" UUID NOT NULL,
    "ClerkUserId" TEXT NOT NULL,
    "CompanyId" UUID,
    "CreatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    "DeletedAt" TIMESTAMP WITH TIME ZONE,
    "Email" TEXT NOT NULL,
    "FirstName" TEXT NOT NULL,
    "IsDeleted" BOOLEAN NOT NULL,
    "LastName" TEXT NOT NULL,
    "Phone" TEXT,
    "ProfileImageUrl" TEXT,
    "Role" TEXT NOT NULL,
    "Status" TEXT NOT NULL,
    "UpdatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
    CONSTRAINT "PK_Users" PRIMARY KEY ("Id")
);

CREATE UNIQUE INDEX "IX_AiWorkflows_ApplicationId" ON "AiWorkflows" ("ApplicationId");
ALTER TABLE "AiWorkflows" ADD CONSTRAINT "FK_AiWorkflows_Applications_ApplicationId" FOREIGN KEY ("ApplicationId") REFERENCES "Applications" ("Id") ON DELETE CASCADE;

CREATE INDEX "IX_AiWorkflowSteps_ApprovedByUserId" ON "AiWorkflowSteps" ("ApprovedByUserId");
CREATE INDEX "IX_AiWorkflowSteps_WorkflowId" ON "AiWorkflowSteps" ("WorkflowId");
ALTER TABLE "AiWorkflowSteps" ADD CONSTRAINT "FK_AiWorkflowSteps_Users_ApprovedByUserId" FOREIGN KEY ("ApprovedByUserId") REFERENCES "Users" ("Id") ON DELETE SET NULL;
ALTER TABLE "AiWorkflowSteps" ADD CONSTRAINT "FK_AiWorkflowSteps_AiWorkflows_WorkflowId" FOREIGN KEY ("WorkflowId") REFERENCES "AiWorkflows" ("Id") ON DELETE CASCADE;

CREATE INDEX "IX_Applications_CandidateId" ON "Applications" ("CandidateId");
CREATE UNIQUE INDEX "IX_Applications_JobId_CandidateId" ON "Applications" ("JobId", "CandidateId");
ALTER TABLE "Applications" ADD CONSTRAINT "FK_Applications_Users_CandidateId" FOREIGN KEY ("CandidateId") REFERENCES "Users" ("Id") ON DELETE CASCADE;
ALTER TABLE "Applications" ADD CONSTRAINT "FK_Applications_Jobs_JobId" FOREIGN KEY ("JobId") REFERENCES "Jobs" ("Id") ON DELETE CASCADE;

CREATE INDEX "IX_AuditLogs_CreatedAt" ON "AuditLogs" ("CreatedAt");
CREATE INDEX "IX_AuditLogs_EntityType" ON "AuditLogs" ("EntityType");
CREATE INDEX "IX_AuditLogs_UserId" ON "AuditLogs" ("UserId");

CREATE INDEX "IX_AvailabilitySlots_UserId" ON "AvailabilitySlots" ("UserId");
ALTER TABLE "AvailabilitySlots" ADD CONSTRAINT "FK_AvailabilitySlots_Users_UserId" FOREIGN KEY ("UserId") REFERENCES "Users" ("Id") ON DELETE CASCADE;

CREATE UNIQUE INDEX "IX_Companies_ClerkOrganizationId" ON "Companies" ("ClerkOrganizationId");
CREATE INDEX "IX_Companies_CreatedByUserId" ON "Companies" ("CreatedByUserId");
CREATE INDEX "IX_Companies_Name" ON "Companies" ("Name");
CREATE INDEX "IX_Companies_Slug" ON "Companies" ("Slug");
ALTER TABLE "Companies" ADD CONSTRAINT "FK_Companies_Users_CreatedByUserId" FOREIGN KEY ("CreatedByUserId") REFERENCES "Users" ("Id") ON DELETE SET NULL;

CREATE INDEX "IX_Departments_CompanyId" ON "Departments" ("CompanyId");
ALTER TABLE "Departments" ADD CONSTRAINT "FK_Departments_Companies_CompanyId" FOREIGN KEY ("CompanyId") REFERENCES "Companies" ("Id") ON DELETE CASCADE;

CREATE UNIQUE INDEX "IX_Interviews_ApplicationId" ON "Interviews" ("ApplicationId");
CREATE INDEX "IX_Interviews_CandidateId" ON "Interviews" ("CandidateId");
CREATE INDEX "IX_Interviews_InterviewerId" ON "Interviews" ("InterviewerId");
CREATE INDEX "IX_Interviews_JobId" ON "Interviews" ("JobId");
ALTER TABLE "Interviews" ADD CONSTRAINT "FK_Interviews_Applications_ApplicationId" FOREIGN KEY ("ApplicationId") REFERENCES "Applications" ("Id") ON DELETE CASCADE;
ALTER TABLE "Interviews" ADD CONSTRAINT "FK_Interviews_Users_CandidateId" FOREIGN KEY ("CandidateId") REFERENCES "Users" ("Id") ON DELETE RESTRICT;
ALTER TABLE "Interviews" ADD CONSTRAINT "FK_Interviews_Users_InterviewerId" FOREIGN KEY ("InterviewerId") REFERENCES "Users" ("Id") ON DELETE RESTRICT;
ALTER TABLE "Interviews" ADD CONSTRAINT "FK_Interviews_Jobs_JobId" FOREIGN KEY ("JobId") REFERENCES "Jobs" ("Id") ON DELETE RESTRICT;

CREATE UNIQUE INDEX "IX_InterviewFeedbacks_InterviewId" ON "InterviewFeedbacks" ("InterviewId");
CREATE INDEX "IX_InterviewFeedbacks_InterviewerId" ON "InterviewFeedbacks" ("InterviewerId");
ALTER TABLE "InterviewFeedbacks" ADD CONSTRAINT "FK_InterviewFeedbacks_Interviews_InterviewId" FOREIGN KEY ("InterviewId") REFERENCES "Interviews" ("Id") ON DELETE CASCADE;
ALTER TABLE "InterviewFeedbacks" ADD CONSTRAINT "FK_InterviewFeedbacks_Users_InterviewerId" FOREIGN KEY ("InterviewerId") REFERENCES "Users" ("Id") ON DELETE RESTRICT;

CREATE INDEX "IX_InterviewQuestions_InterviewId" ON "InterviewQuestions" ("InterviewId");
ALTER TABLE "InterviewQuestions" ADD CONSTRAINT "FK_InterviewQuestions_Interviews_InterviewId" FOREIGN KEY ("InterviewId") REFERENCES "Interviews" ("Id") ON DELETE CASCADE;

CREATE INDEX "IX_Jobs_CompanyId" ON "Jobs" ("CompanyId");
CREATE INDEX "IX_Jobs_CreatedByUserId" ON "Jobs" ("CreatedByUserId");
CREATE INDEX "IX_Jobs_DepartmentId" ON "Jobs" ("DepartmentId");
ALTER TABLE "Jobs" ADD CONSTRAINT "FK_Jobs_Companies_CompanyId" FOREIGN KEY ("CompanyId") REFERENCES "Companies" ("Id") ON DELETE CASCADE;
ALTER TABLE "Jobs" ADD CONSTRAINT "FK_Jobs_Users_CreatedByUserId" FOREIGN KEY ("CreatedByUserId") REFERENCES "Users" ("Id") ON DELETE RESTRICT;
ALTER TABLE "Jobs" ADD CONSTRAINT "FK_Jobs_Departments_DepartmentId" FOREIGN KEY ("DepartmentId") REFERENCES "Departments" ("Id") ON DELETE SET NULL;

CREATE INDEX "IX_Notifications_UserId" ON "Notifications" ("UserId");
ALTER TABLE "Notifications" ADD CONSTRAINT "FK_Notifications_Users_UserId" FOREIGN KEY ("UserId") REFERENCES "Users" ("Id") ON DELETE CASCADE;

CREATE UNIQUE INDEX "IX_PlatformSettings_Key" ON "PlatformSettings" ("Key");

CREATE INDEX "IX_Resumes_CandidateId" ON "Resumes" ("CandidateId");
ALTER TABLE "Resumes" ADD CONSTRAINT "FK_Resumes_Users_CandidateId" FOREIGN KEY ("CandidateId") REFERENCES "Users" ("Id") ON DELETE CASCADE;

CREATE UNIQUE INDEX "IX_Users_ClerkUserId" ON "Users" ("ClerkUserId");
CREATE INDEX "IX_Users_CompanyId" ON "Users" ("CompanyId");
CREATE UNIQUE INDEX "IX_Users_Email" ON "Users" ("Email");
ALTER TABLE "Users" ADD CONSTRAINT "FK_Users_Companies_CompanyId" FOREIGN KEY ("CompanyId") REFERENCES "Companies" ("Id") ON DELETE SET NULL;

CREATE TABLE "__EFMigrationsHistory" (
    "MigrationId" VARCHAR(150) NOT NULL,
    "ProductVersion" VARCHAR(32) NOT NULL,
    CONSTRAINT "PK___EFMigrationsHistory" PRIMARY KEY ("MigrationId")
);

INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion") VALUES
    ('20260816174753_InitialCreate', '8.0.11'),
    ('20260818095133_AddClerkOrganizationsSupport', '8.0.11'),
    ('20260910005847_AddAgentConfigsAndPlatformSettings', '8.0.11'),
    ('20260928072912_RemoveAgentConfigs', '8.0.11');
