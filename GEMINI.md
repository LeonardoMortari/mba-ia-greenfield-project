# GEMINI.md

> Antigravity workspace instructions ported from `CLAUDE.md` for StreamTube.
> Companion Antigravity plugin (skills, rules, read-only pipeline subagents, and MCP servers `postgres` + `context7`): `.agents/plugins/streamtube-workflow/`.

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with three main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express). Contains modules for users, channels, auth, mail, videos, etc.
- `docs/` — Project documentation, architecture diagrams, technical decisions, and phase planning artifacts.
- `next-frontend/` — Frontend application (Next.js). Out of scope for Phase 03 backend delivery.
- `.agents/plugins/streamtube-workflow/` — Antigravity workspace plugin porting `.claude/` skills, rules, subagents, and MCP configuration (`postgres`, `context7`).

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams videos from API/Object Storage
- **API** (Nest.js) → business rules, JWT auth, reads/writes DB, orchestrates S3/MinIO multipart uploads via presigned URLs, serves HTTP Range streaming/download/thumbnails, publishes BullMQ jobs to Redis, sends emails
- **Video Worker** (NestJS standalone `WorkerModule` + FFmpeg/ffprobe in dedicated container `video-worker`) → consumes `video-processing` jobs from Redis/BullMQ, extracts duration/metadata via `ffprobe`, generates JPEG thumbnails via `ffmpeg`, saves thumbnails to MinIO, and updates video status in PostgreSQL
- **Database** (PostgreSQL 17) → `users`, `channels`, `refresh_tokens`, `verification_tokens`, `videos`
- **Object Storage** (S3-compatible / MinIO in Docker) → video files (`videos/{channelId}/{videoId}/original.{ext}`) and thumbnails (`thumbnails/{channelId}/{videoId}/thumb.jpg`) in bucket `streamtube-media`
- **Message Queue** (BullMQ + Redis 7) → `video-processing` job queue (3 retry attempts with exponential backoff)
- **Email Service** (SMTP / Mailpit in Docker) → account confirmation and password recovery

## Videos Module (Phase 03)

- **Upload up to 10GB (Direct-to-Storage Multipart):** `POST /videos/uploads` validates MIME allowlist (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`) and max size (`10 GiB`), pre-registers the video as `DRAFT` with a conflict-free 11-char URL-safe `short_code`, and creates an S3/MinIO multipart upload. Clients request presigned part URLs via `POST /videos/:id/uploads/parts/urls`, upload chunks directly to MinIO via `PUT`, and finalize via `POST /videos/:id/uploads/complete` (or cancel via `DELETE /videos/:id/uploads`).
- **Asynchronous Processing & Status Lifecycle:** Completing an upload transitions the video from `DRAFT` → `PROCESSING` and enqueues a `process-video` BullMQ job on `video-processing`. The `video-worker` container (`src/worker.ts` / `src/worker.module.ts`) inspects the video via `ffprobe`, generates a JPEG thumbnail via `ffmpeg`, uploads it to MinIO, and marks the video `READY` (or `FAILED` with `error_message` after retries are exhausted).
- **Playback, Streaming & Download:** Owner inspection via `GET /videos/mine/:id` (JWT, any status). Public `@Public()` endpoints for `READY` videos: `GET /videos/:shortCode` (metadata + URLs), `GET /videos/:shortCode/stream` (HTTP Byte-Range `206 Partial Content` / `416` streamed from MinIO), `GET /videos/:shortCode/download` (`Content-Disposition: attachment`), and `GET /videos/:shortCode/thumbnail` (`image/jpeg`).

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, storage, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `nestjs-api`, `mailpit`, `minio`, `redis`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.

## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, reviewing, etc.), decompose the request into its underlying subtasks and concerns, then identify which available skills in `.agents/plugins/streamtube-workflow/skills/` match any of them and activate those skills.

Workflow pipeline order:
`research` → `plan-context` → `plan-validate` ↔ `plan-resolve` (until `status: clean`) → `plan-build` → `plan-test-specs` (optional) → `implement`.

## Library Documentation Lookup

Before implementing any feature, you MUST look up the relevant library APIs and official documentation using the **context7** MCP server (configured in `.agents/plugins/streamtube-workflow/mcp_config.json`) or official documentation when MCP is unavailable.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.
