# HireWise — Architecture & Flow Diagrams for Medium Story

This file contains publication-ready Mermaid diagrams accurately reflecting the current **HireWise** codebase (`apps/web`, `apps/mobile`, `apps/api`, `apps/ai-service`, `docker-compose.yml`, and `infrastructure/terraform`).

> [!TIP]
> **Publishing on Medium:** Medium does not natively render Mermaid code blocks. Paste any Mermaid block below into [mermaid.live](https://mermaid.live/) (or export via Mermaid CLI) to download high-resolution PNG/SVG images with a transparent or light background for your Medium article.

---

## 1. High-Level System Architecture

*Suggested story placement: **Section 2 — "Inside the Polyglot Architecture"** (introducing the 4 applications, shared PostgreSQL state, Redis hub/rate-limiter, and OpenAI LangGraph orchestrator).*

```mermaid
flowchart TB
    subgraph Clients["Client Layer"]
        Web["Web Portal (React 18 + Vite + TypeScript) - Recruiters, Interviewers, Admins"]
        Mobile["Mobile App (Flutter 3 + Riverpod + GoRouter) - Candidates Only"]
    end

    subgraph Auth["Identity & Email"]
        Clerk["Clerk Auth (RS256 JWKS + Svix Webhooks)"]
        Resend["Resend Email API"]
    end

    subgraph Core["Backend Core"]
        API["Express 5 API (Node.js 24 + TypeScript + Prisma 7)"]
        Hub["SignalR-Compatible WebSocket Hub (/hubs/notifications)"]
        AIService["AI Orchestrator (Python 3.11 + FastAPI + LangGraph)"]
    end

    subgraph LLM["LLM Provider"]
        OpenAI["OpenAI API via LangChain (ChatOpenAI - gpt-4o-mini / gpt-4o)"]
    end

    subgraph Data["Data, Cache & Storage"]
        PG[("PostgreSQL 16 (Shared Business + Workflow State)")]
        Redis[("Redis 7 (Rate Limiting + Pub/Sub + Hub Frames)")]
        Storage[("Resume Storage (LocalStorage or Google Cloud Storage)")]
    end

    Web -->|"REST + Bearer JWT"| API
    Mobile -->|"REST + Bearer JWT"| API
    Web <-->|"WebSocket (SignalR JSON v1)"| Hub
    Mobile <-->|"WebSocket (SignalR JSON v1)"| Hub

    Clerk -->|"JWKS Key Verification & User/Org Webhooks"| API
    API --- Hub
    API -->|"Prisma ORM (@prisma/adapter-pg)"| PG
    API -->|"Rate Limit Counters & Pub/Sub"| Redis
    API -->|"Resume Uploads"| Storage
    API -->|"Interview & Status Emails"| Resend

    API -->|"POST /api/v1/workflows/* (X-Api-Key)"| AIService
    AIService -->|"POST /api/internal/ai-callback (X-Internal-Key)"| API
    AIService -->|"psycopg AsyncConnectionPool (AiWorkflows & Steps)"| PG
    AIService -->|"Fetch Candidate Resumes"| Storage
    AIService -->|"Structured Pydantic Outputs"| OpenAI
```

---

## 2. LangGraph Multi-Agent Pipeline & Human-in-the-Loop Gates

*Suggested story placement: **Section 3 — "Designing a Resumable Multi-Agent Pipeline with Human-in-the-Loop Gates"** (showing the 6 specialized agents, dynamic `START` router, retry/validation boundaries, and two pause gates).*

```mermaid
flowchart TD
    Start(("START")) -->|"route_from_start(current_step)"| Router{"Resume Point"}

    Router -->|"JOB_ANALYSIS"| Job["1. JobDescriptionAnalysisAgent (OpenAI Structured Output)"]
    Router -->|"EVALUATION_APPROVAL_GATE"| Gate1
    Router -->|"QUESTION_GENERATION"| Questions
    Router -->|"SCHEDULING"| Schedule
    Router -->|"SCHEDULE_APPROVAL_GATE"| Gate2
    Router -->|"INTERVIEW_CREATION"| CreateInt

    subgraph Stage1["Stage 1: Automated Candidate Screening"]
        Job -->|"OK"| Resume["2. ResumeAnalysisAgent (PDF / DOCX / Text + OpenAI)"]
        Resume -->|"OK"| Eval["3. CandidateEvaluationAgent (Weighted Fit & Gap Analysis)"]
        Eval -->|"OK"| Val["4. ValidationAgent (Deterministic Schema & Bias Guardrails)"]
    end

    Val -->|"is_valid == true"| Gate1{"Gate 1: Recruiter Evaluation Approval"}

    Gate1 -->|"status == AWAITING_APPROVAL (Pause)"| Pause1(("END (Paused)"))
    Gate1 -->|"evaluation_approved == false"| Reject["rejection_node (Status: REJECTED)"]
    Gate1 -->|"evaluation_approved == true"| Questions

    subgraph Stage2["Stage 2: Interview Prep & Scheduling"]
        Questions["5. InterviewQuestionGeneratorAgent (Technical, Behavioral, Problem-Solving, Project)"] -->|"OK"| Schedule["6. InterviewSchedulingAgent (Slot Overlap Constraint Solver)"]
    end

    Schedule -->|"OK"| Gate2{"Gate 2: Schedule Confirmation"}

    Gate2 -->|"status == AWAITING_SCHEDULE_APPROVAL (Pause)"| Pause2(("END (Paused)"))
    Gate2 -->|"schedule_approved == true or selected_slot"| CreateInt["interview_creation (Persist Interview & Questions)"]

    Job -->|"error"| Err["error_node (Status: FAILED)"]
    Resume -->|"error"| Err
    Eval -->|"error"| Err
    Val -->|"invalid or error"| Err
    Gate1 -->|"error"| Err
    Questions -->|"error"| Err
    Schedule -->|"error"| Err
    Gate2 -->|"error"| Err

    CreateInt --> Done(("END (COMPLETED)"))
    Reject --> Done2(("END (REJECTED)"))
    Err --> Done3(("END (FAILED)"))
```

---

## 3. End-to-End Recruitment & Real-Time Notification Sequence

*Suggested story placement: **Section 4 — "Walkthrough: From Application Submission to Scheduled Interview"** (demonstrating async service-to-service orchestration, internal callbacks, and live SignalR delivery).*

```mermaid
sequenceDiagram
    autonumber
    actor Candidate as Candidate (Flutter / Web)
    actor Recruiter as Recruiter (Web Portal)
    participant API as Express API + Hub
    participant PG as PostgreSQL 16
    participant Redis as Redis 7
    participant AI as FastAPI + LangGraph
    participant LLM as OpenAI (ChatOpenAI)

    Candidate->>API: POST /api/jobs/:id/applications
    API->>PG: Save Application (APPLIED) & Snapshot Resume
    Candidate-->>API: 201 Created

    Recruiter->>API: POST /api/ai/applications/:id/evaluate
    API->>PG: Update Application -> AI_REVIEW
    API->>AI: POST /api/v1/workflows/evaluate (X-Api-Key)
    AI->>PG: Create AiWorkflow & 9 AiWorkflowSteps
    AI-->>API: 202 Accepted (workflow_id)

    Note over AI,LLM: Stage 1 Runs Asynchronously with Retry & Timeout Policy
    AI->>LLM: Job Analysis -> Resume Analysis -> Candidate Evaluation
    LLM-->>AI: Structured Pydantic Responses
    AI->>AI: Deterministic ValidationAgent Check
    AI->>PG: Save Outputs & Pause at AWAITING_APPROVAL
    AI->>API: POST /api/internal/ai-callback (X-Internal-Key)
    API->>PG: Update Application -> AI_RECOMMENDED & Save Notifications
    API->>Redis: Publish Notification Event
    Redis-->>API: Broadcast to Connected Sessions
    API-->>Recruiter: WebSocket Push ("Candidate Ready for Review")
    API-->>Candidate: WebSocket Push ("Application Under Review")

    Recruiter->>API: Approve Candidate Evaluation
    API->>AI: POST /api/v1/workflows/:id/approve-evaluation
    AI->>LLM: Generate Tailored Interview Questions
    AI->>AI: Solve Candidate & Interviewer Availability Overlap
    AI->>PG: Pause at AWAITING_SCHEDULE_APPROVAL
    AI->>API: POST /api/internal/ai-callback
    API-->>Recruiter: WebSocket Push ("Interview Slots Ready")

    Recruiter->>API: Confirm Selected Time Slot
    API->>AI: POST /api/v1/workflows/:id/confirm-schedule
    AI->>PG: Create Interview & InterviewQuestions (COMPLETED)
    AI->>API: POST /api/internal/ai-callback
    API->>PG: Update Application -> INTERVIEW_SCHEDULED
    API-->>Candidate: WebSocket Push + Email ("Interview Scheduled")
    API-->>Recruiter: WebSocket Push ("Interview Confirmed")
```

---

## 4. Application Lifecycle State Machine

*Suggested story placement: **Section 4 or 5 — "Deterministic Workflow State Transitions"** (explaining how business statuses in Express/Prisma stay synchronized with LangGraph workflow gates).*

```mermaid
stateDiagram-v2
    [*] --> APPLIED: Candidate submits application
    APPLIED --> AI_REVIEW: Recruiter triggers AI workflow
    AI_REVIEW --> AI_RECOMMENDED: Stage 1 complete (AWAITING_APPROVAL)
    AI_RECOMMENDED --> RECRUITER_REVIEW: Recruiter inspects evaluation
    AI_RECOMMENDED --> INTERVIEW_APPROVED: Recruiter approves -> Stage 2 complete (AWAITING_SCHEDULE_APPROVAL)
    RECRUITER_REVIEW --> INTERVIEW_APPROVED: Recruiter approves -> Stage 2 complete
    AI_RECOMMENDED --> REJECTED: Recruiter rejects at Gate 1
    RECRUITER_REVIEW --> REJECTED: Recruiter rejects
    INTERVIEW_APPROVED --> INTERVIEW_SCHEDULED: Slot confirmed (Workflow COMPLETED)
    INTERVIEW_SCHEDULED --> INTERVIEW_COMPLETED: Interview finished
    INTERVIEW_COMPLETED --> EVALUATION_PENDING: Feedback submitted
    EVALUATION_PENDING --> SELECTED: Candidate hired
    EVALUATION_PENDING --> REJECTED: Candidate declined
    SELECTED --> [*]
    REJECTED --> [*]
```

---

## 5. Core Domain Entity-Relationship Diagram (PostgreSQL + Prisma)

*Suggested story placement: **Section 5 — "Data Modeling: Sharing PostgreSQL Cleanly Across Express and FastAPI"** (highlighting how Prisma models map to the exact tables read and updated by FastAPI's `psycopg` pool).*

```mermaid
erDiagram
    Company ||--o{ Department : "has"
    Company ||--o{ User : "employs"
    Company ||--o{ Job : "publishes"
    Department ||--o{ Job : "organizes"

    User ||--o{ Resume : "uploads"
    User ||--o{ AvailabilitySlot : "defines"
    User ||--o{ Application : "submits"
    User ||--o{ Notification : "receives"

    Job ||--o{ Application : "receives"
    Application ||--o| AiWorkflow : "orchestrated_by"
    AiWorkflow ||--o{ AiWorkflowStep : "tracks"

    Application ||--o| Interview : "leads_to"
    User ||--o{ Interview : "interviews_as_staff"
    Interview ||--o{ InterviewQuestion : "contains"
    Interview ||--o| InterviewFeedback : "evaluated_via"
```

---

## 6. Security, Multi-Tenancy & Real-Time SignalR Layer

*Suggested story placement: **Section 6 — "Enterprise Guardrails: Multi-Tenant Isolation, Rate Limiting, and Custom SignalR Hub"**.*

```mermaid
flowchart LR
    Req["Incoming Request / WebSocket"] --> Rate["Redis Rate Limiter (120/min global, 10/min upload, 20/min apply)"]
    Rate --> Auth["Clerk RS256 JWT Verification (jose RemoteJWKS)"]
    Auth --> Context["Identity & Tenant Context (role + companyId)"]

    Context --> RBAC{"Role Policy Guard"}
    RBAC -->|"ADMIN"| AdminScope["Platform-Wide Access + PlatformSettings"]
    RBAC -->|"RECRUITER"| RecruiterScope["Scoped to companyId (Jobs, Applications, Approvals)"]
    RBAC -->|"INTERVIEWER"| InterviewerScope["Scoped to Assigned Interviews & Feedback"]
    RBAC -->|"CANDIDATE"| CandidateScope["Own Profile, Resumes, Applications, Interviews Only"]

    RecruiterScope --> Audit["Immutable AuditLogs + Soft Delete (isDeleted = false)"]
    InterviewerScope --> Audit
    CandidateScope --> Audit

    Context -->|"WebSocket + JSON v1 Handshake"| Hub["SignalR-Compatible Hub (/hubs/notifications)"]
    Hub <-->|"hirewise:notifications:events + Session Frame Buffers"| RedisBus[("Redis Pub/Sub")]
```

---

## 7. Local Docker Compose vs. GCP Terraform Deployment

*Suggested story placement: **Section 7 — "Zero-Friction Local Runs with Docker Compose & Cloud Deployment with Terraform"**.*

```mermaid
flowchart TB
    subgraph Local["Local Development (docker compose up)"]
        direction LR
        WebL["hirewise-web (Nginx :3000 -> :8080)"] --> ApiL["hirewise-api (Express :5101 -> :8080)"]
        ApiL --> MigrateL["api-migrate (Prisma Migrate Deploy)"]
        ApiL --> AiL["hirewise-ai-service (FastAPI :8000)"]
        ApiL --> PgL[("postgres:16-alpine (:5432)")]
        ApiL --> RedisL[("redis:7-alpine (:6379)")]
        AiL --> PgL
        AiL --> OpenAIL["OpenAI API / MockStructuredLLM"]
    end

    subgraph Cloud["Production GCP Topology (Terraform IaC)"]
        direction LR
        WebC["Cloud Run: Web"] --> ApiC["Cloud Run: API"]
        ApiC --> AiC["Cloud Run: AI Service"]
        ApiC --> CloudSQL[("Cloud SQL PostgreSQL 16 (Private VPC)")]
        ApiC --> MemStore[("Memorystore Redis 7 (Private VPC)")]
        AiC --> CloudSQL
        ApiC --> GCS[("Cloud Storage (Resumes Bucket)")]
        Secrets["GCP Secret Manager & IAM Workload Identity"] -.-> ApiC
        Secrets -.-> AiC
    end
```
