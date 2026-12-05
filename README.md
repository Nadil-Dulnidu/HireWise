# HireWise

**An end-to-end, AI-assisted technical recruiting and interview scheduling platform** built across four coordinated applications: an **Express 5 + TypeScript + Prisma** core API, a **Python FastAPI + LangGraph + OpenAI** multi-agent AI orchestrator, a **React + Vite** web portal, and a **Flutter** candidate mobile app.

HireWise streamlines the entire hiring pipeline—from job publishing and resume screening to human-in-the-loop candidate approvals, tailored interview question generation, availability matching, and real-time notifications—while keeping human recruiters firmly in control of every hiring decision.

---

## Why HireWise? (Engineering Highlights)

> Built to demonstrate production-oriented full-stack, distributed systems, and applied AI engineering practices:

- **Human-in-the-Loop AI Orchestration (LangGraph + OpenAI):** Designed a 6-agent `StateGraph` workflow in FastAPI that parses resumes (`PDF`/`DOCX`), evaluates job-to-candidate fit with structured Pydantic outputs, validates against schema and bias guardrails, and cleanly **pauses execution at two recruiter approval gates** before generating interview questions and scheduling slots.
- **Polyglot Microservices Sharing One Source of Truth:** Coordinated a **Node.js 24 / Express 5 / Prisma 7** business API with a **Python 3.11 / FastAPI** AI service over PostgreSQL 16, authenticated internal HTTP callbacks (`X-Api-Key` / `X-Internal-Key`), and retry/timeout policies.
- **Multi-Tenant Security & Auditability:** Implemented **Clerk RS256 JWKS** authentication (`jose`), role-based access control (`ADMIN`, `RECRUITER`, `INTERVIEWER`, `CANDIDATE`), company-level tenant scoping, Redis-backed API rate limiting, soft deletes, and transactional audit logging (`AuditLogs`).
- **Real-Time Cross-Client Updates:** Built a **Redis-backed SignalR-compatible WebSocket hub** (`/hubs/notifications`) delivering live status updates to both the React web portal and Flutter mobile app, with persistent notification fallback over REST.
- **Zero-Friction Local Dev & Cloud IaC:** Containerized the full stack with **Docker Compose** (including automated Prisma migrations and a deterministic `MockStructuredLLM` mode when no OpenAI key is set) alongside **Terraform** infrastructure for Google Cloud Run, Cloud SQL, Memorystore Redis, Cloud Storage, and Secret Manager.

---

## Tech Stack at a Glance

| Layer | Technologies | Location |
| --- | --- | --- |
| **Core Business API** | Node.js 24, Express 5, TypeScript, Prisma 7, Zod, Pino, Swagger | [`apps/api`](apps/api) |
| **AI Orchestrator** | Python 3.11, FastAPI, LangGraph, LangChain OpenAI (`ChatOpenAI`), `psycopg`, `pypdf`, `python-docx` | [`apps/ai-service`](apps/ai-service) |
| **Web Portal** | React, TypeScript, Vite, Tailwind CSS, TanStack Query, Clerk, SignalR client | [`apps/web`](apps/web) |
| **Candidate Mobile App** | Flutter 3, Dart, Riverpod, GoRouter, Dio, Clerk, SignalR client | [`apps/mobile`](apps/mobile) |
| **Data & Messaging** | PostgreSQL 16, Redis 7 (rate limiting, pub/sub, hub frame buffering) | [`docker-compose.yml`](docker-compose.yml) |
| **Auth, Storage & Email** | Clerk (JWKS + Svix webhooks), LocalStorage / Google Cloud Storage, Resend | [`apps/api/src`](apps/api/src) |
| **Cloud Infrastructure** | Terraform (GCP Cloud Run, Cloud SQL, Memorystore, Secret Manager, VPC, IAM) | [`infrastructure/terraform`](infrastructure/terraform) |

---

## Product Experience & User Roles

HireWise gives each participant in the hiring loop a dedicated workspace with strict data boundaries (for example, candidate endpoints automatically omit internal interviewer feedback and question rubrics):

| Role | Client | Key Capabilities |
| --- | --- | --- |
| **Recruiter** | Web Portal | Publish jobs, review AI match evaluations, approve/reject candidates at Gate 1, confirm interview slots at Gate 2, manage hiring team |
| **Candidate** | Web Portal & Flutter App | Browse openings, upload PDF/DOCX resumes, apply, submit availability windows, track real-time application & interview updates |
| **Interviewer** | Web Portal | Set availability, review assigned interviews and tailored AI-generated questions, submit structured scorecards & feedback |
| **Administrator** | Web Portal | Manage companies, user roles, platform settings, audit logs, and aggregate analytics |

---

## System Architecture

HireWise separates transactional business logic from long-running AI orchestration while sharing PostgreSQL state and using Redis for real-time fan-out and rate limiting:

![High-Level System Architecture](docs/High-Level%20System%20Architecture.png)

| Component | Responsibility |
| --- | --- |
| **Express 5 API (`apps/api`)** | Owns domain rules, Clerk JWT verification, multi-tenant authorization, rate limiting, resume uploads, REST endpoints, and the SignalR notification hub. |
| **FastAPI AI Service (`apps/ai-service`)** | Executes the 6-agent LangGraph `StateGraph`, tracks step-by-step progress in PostgreSQL, and fires authenticated callbacks to Express at each milestone. |
| **PostgreSQL 16** | Authoritative store for companies, jobs, users, resumes, applications, interviews, audit logs, and AI workflow checkpoints (`AiWorkflows` / `AiWorkflowSteps`). |
| **Redis 7** | Powers per-IP sliding-minute rate limiting and SignalR pub/sub message distribution across API instances. |

---

## AI Multi-Agent Pipeline (LangGraph + OpenAI)

Rather than a single opaque LLM call, HireWise models recruitment screening as a **resumable state machine** with explicit validation and two human-in-the-loop pause gates:

![LangGraph Multi-Agent Pipeline & Human-in-the-Loop Gates](docs/LangGraph%20Multi-Agent%20Pipeline%20%26%20Human-in-the-Loop%20Gates.png)

1. **`JobDescriptionAnalysisAgent`** — Extracts structured required/preferred skills, experience thresholds, and technical domains from the job posting.
2. **`ResumeAnalysisAgent`** — Parses uploaded `PDF`, `DOCX`, or plain-text resumes into structured competencies and career highlights.
3. **`CandidateEvaluationAgent`** — Scores job-to-candidate alignment, identifies skill/experience gaps, and recommends a hiring tier (`STRONG_HIRE` to `STRONG_NO_HIRE`).
4. **`ValidationAgent`** — Enforces deterministic schema bounds and score-vs-recommendation consistency checks before any recruiter sees the result.
5. **Gate 1 (`AWAITING_APPROVAL`)** — The graph cleanly persists state to PostgreSQL and exits until a recruiter approves or rejects the candidate.
6. **`InterviewQuestionGeneratorAgent`** — Generates categorized questions (`TECHNICAL`, `BEHAVIORAL`, `PROBLEM_SOLVING`, `PROJECT_BASED`) with expected-answer rubrics tailored to the candidate's gaps.
7. **`InterviewSchedulingAgent` & Gate 2 (`AWAITING_SCHEDULE_APPROVAL`)** — Computes overlapping candidate and interviewer availability slots and pauses for final recruiter confirmation before creating the `Interview` record.

> **Local Demo Friendly:** If `OPENAI_API_KEY` is omitted or left as a placeholder, `ai-service` automatically falls back to `MockStructuredLLM` so the entire multi-agent pipeline and test suite run deterministically offline.

---

## End-to-End Request Flow & State Lifecycle

### Async Orchestration & Real-Time Notifications

When a candidate applies and a recruiter triggers AI evaluation, Express delegates the workflow asynchronously (`202 Accepted`), FastAPI executes Stage 1 with retry/timeout policies, and internal callbacks synchronize status updates straight to connected web and mobile clients via Redis pub/sub:

![End-to-End Recruitment & Real-Time Notification Sequence](docs/End-to-End%20Recruitment%20%26%20Real-Time%20Notification%20Sequence.png)

### Application Lifecycle State Machine

Business statuses in Express/Prisma stay strictly synchronized with LangGraph workflow checkpoints:

![Application Lifecycle State Machine](docs/Application%20Lifecycle%20State%20Machine.png)

---

## Data Model, Security & Multi-Tenancy

### PostgreSQL Schema (Prisma 7 + `psycopg`)

The core domain models span multi-tenant organizations, job pipelines, availability windows, AI workflow audit trails, interviews, and notifications in [`apps/api/prisma/schema.prisma`](apps/api/prisma/schema.prisma):

![Core Domain Entity-Relationship Diagram (PostgreSQL + Prisma)](docs/Core%20Domain%20Entity-Relationship%20Diagram%20%28PostgreSQL%20%2B%20Prisma%29.png)

### Security & Real-Time Infrastructure

Every API request and WebSocket connection passes through Redis rate limiting, Clerk RS256 JWKS verification, company-scoped RBAC guards, and transactional audit logging:

![Security, Multi-Tenancy & Real-Time SignalR Layer](docs/Security%2C%20Multi-Tenancy%20%26%20Real-Time%20SignalR%20Layer.png)

---

## Local Setup & Cloud Deployment

HireWise runs locally in one command via **Docker Compose** (no local Node, .NET, Python, PostgreSQL, or Redis installation needed) and maps cleanly to a serverless **GCP Terraform** topology in production:

![Local Docker Compose vs. GCP Terraform Deployment](docs/Local%20Docker%20Compose%20vs.%20GCP%20Terraform%20Deployment.png)

### Quick Start with Docker Compose

1. Copy `.env.example` to `.env` at the repository root and configure your Clerk development keys (and optionally `OPENAI_API_KEY` for live OpenAI calls; leave blank/placeholder to use built-in mock responses):

```sh
cp .env.example .env
```

2. Build and start PostgreSQL, Redis, database migrations (`api-migrate`), Express API, FastAPI AI Service, and the React web portal:

```sh
docker compose up -d --build
docker compose ps -a
```

| Service | Local URL / Port |
| --- | --- |
| **Web Portal** | `http://localhost:3000` |
| **Express API Health** | `http://localhost:5101/api/health` |
| **Express Swagger UI** | `http://localhost:5101/swagger` |
| **FastAPI AI Docs & Health** | `http://localhost:8000/docs` and `http://localhost:8000/api/v1/health` |
| **PostgreSQL & Redis** | `localhost:5432` and `localhost:6379` |

<details>
<summary><strong>Running Individual Apps Without Docker (Optional)</strong></summary>

1. Start backing databases:
   ```sh
   docker compose up -d postgres redis
   ```
2. **Express API (`apps/api`):** Copy `apps/api/.env.example` to `apps/api/.env`, then run:
   ```sh
   cd apps/api
   npm ci
   npm run db:baseline
   npm run dev
   ```
3. **AI Service (`apps/ai-service`):** Copy `apps/ai-service/.env.example` to `apps/ai-service/.env`, then run:
   ```sh
   cd apps/ai-service
   uv sync
   uv run uvicorn ai_service.main:app --reload --port 8000
   ```
4. **Web Portal (`apps/web`):** Copy `apps/web/.env.example` to `apps/web/.env`, then run:
   ```sh
   cd apps/web
   npm ci
   npm run dev
   ```
   Serves on `http://localhost:5173`.
5. **Flutter Mobile App (`apps/mobile`):** Copy `apps/mobile/env.json.example` to `apps/mobile/env.development.json`, set `API_BASE_URL` (`http://10.0.2.2:5101` for Android emulator, `http://localhost:5101` for iOS simulator), then run:
   ```sh
   cd apps/mobile
   flutter pub get
   flutter run --dart-define-from-file=env.development.json
   ```

</details>

---

## API & Testing

- **Interactive API Docs:** Open `http://localhost:5101/swagger` (Express) and `http://localhost:8000/docs` (FastAPI) while running locally, or import [`docs/postman_collection.json`](docs/postman_collection.json).
- **Automated Test Suites:**
  - **AI Service (`apps/ai-service`):** `uv run --extra dev pytest tests/ -v` (42 unit, schema, sanitizer, agent, graph, and API tests)
  - **Express API (`apps/api`):** `npm --prefix apps/api run build` and `npm --prefix apps/api test` (requires `TEST_DATABASE_URL` and `TEST_REDIS_URL`; supports `TEST_AI_PYTHON` and `TEST_FLUTTER_CMD` for cross-service integration tests)
  - **Web Portal (`apps/web`):** `npm --prefix apps/web run build`
  - **Mobile App (`apps/mobile`):** `flutter analyze` and `flutter test`

---

## License

See [LICENSE](LICENSE).
