---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-10T00:15:00.787Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-10T23:37:23.298Z"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-10T00:15:00.770Z"
  docs/phases/phase-02-auth/context.md: "2026-12-10T00:15:00.782Z"
  .agents/plugins/streamtube-workflow/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-10T23:10:39.235Z"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição avançada de metadados/categorias/thumbnail customizada, fluxo de publicação público/unlisted, painel do canal (Fase 04), página de visualização/player frontend (Fase 05), likes/comentários/inscrições (Fase 06), busca/home (Fase 07), e interface frontend em `next-frontend/`.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — fora do escopo desta fase (entrega backend, worker, infraestrutura Docker e artefatos de processo).

**Sequencing notes:** Depends on Fase 01 — Configuração Base do Projeto and Fase 02 — Cadastro, Login e Gerenciamento de Conta.

**Neighbors (for boundary detection only):**

- **Phase 02:** Cadastro, Login e Gerenciamento de Conta — fluxo completo de auth JWT, users, channels (relação 1:1 com usuário), mail, DomainExceptionFilter, ValidationPipe, rate limiting e migrations.
- **Phase 04:** Gerenciamento de Vídeos e Canal — edição de título/descrição/categoria/thumbnail customizada, visibilidade pública/unlisted, fluxo de rascunho → publicação e painel do canal.

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | @nestjs/bullmq, bullmq, ioredis |
| phase-03-videos/TD-02 | phase | Backend | Object Storage SDK, Bucket Layout & Presigned Endpoint | decided | A (AWS SDK v3 + single bucket + dual endpoint) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-03 | phase | Cross-layer | Large Video Upload Strategy (up to 10GB) | decided | A (S3 Multipart Upload with Presigned Part URLs) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-04 | phase | Backend | Video Lifecycle State Machine & Failure Handling | decided | A (4-State Enum: DRAFT → PROCESSING → READY \| FAILED) | — |
| phase-03-videos/TD-05 | phase | Backend | Video Worker Runtime Architecture & FFmpeg Integration | decided | A (Dedicated NestJS Worker container + native execFile ffmpeg/ffprobe) | @nestjs/bullmq, bullmq |
| phase-03-videos/TD-06 | phase | Cross-layer | Unique Short Video URL Identifier Strategy | decided | A (11-char URL-safe node:crypto + UNIQUE index + retry) | — |
| phase-03-videos/TD-07 | phase | Cross-layer | Video Streaming & Download Delivery Strategy | decided | A (API Byte-Range 206 streaming + attachment download) | @aws-sdk/client-s3 |
| phase-03-videos/TD-08 | phase | Backend | Upload Limits, Allowed Video Formats & Access Policy | decided | A (Strict MIME allowlist + 10GB cap + owner-protected mutations) | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase)

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-03, phase-03-videos/TD-08 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-04, phase-03-videos/TD-08 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-05 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Matches the C4 architecture's dedicated queue container, ships an official NestJS 11 package (`@nestjs/bullmq`), provides built-in retries/backoff/idempotency/job states without custom AMQP DLX plumbing, and keeps local Docker Compose fast and testable with `redis:7-alpine`.
**Libraries:** @nestjs/bullmq, bullmq, ioredis

### phase-03-videos/TD-02

**Recommendation:** Guarantees S3/MinIO parity with zero vendor lock-in, keeps bucket initialization simple, and cleanly solves the Docker Compose SigV4 host-signing problem (when `STORAGE_PUBLIC_ENDPOINT` defaults to `STORAGE_ENDPOINT` in container tests, both internal E2E tests and external clients work reliably).
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-03

**Recommendation:** The only option that satisfies the 10GB requirement and connection resumability without introducing an extra `tusd` sidecar server, while keeping the NestJS API completely out of the binary data path.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-04

**Recommendation:** Directly models the required lifecycle, enforces valid state transitions cleanly, pairs with BullMQ retry policy (3 attempts with exponential backoff) and persistent `error_message` on final failure, and deletes the `DRAFT` record cleanly when the user aborts an incomplete upload.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Delivers true container separation in Compose, avoids deprecated wrappers (`fluent-ffmpeg`), prevents shell injection via `execFile`, reuses existing TypeORM/Storage/Config code, and safely handles 10GB videos without exhausting worker disk space.
**Libraries:** @nestjs/bullmq, bullmq

### phase-03-videos/TD-06

**Recommendation:** Zero dependency risk with CommonJS/Jest 30, cryptographically unguessable, compact URL-safe format, and hard uniqueness enforced by PostgreSQL.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** Delivers true progressive streaming with Range seeking, full download support, centralized access/status enforcement, zero memory buffering, and seamless testability against real MinIO in Docker Compose.
**Libraries:** @aws-sdk/client-s3

### phase-03-videos/TD-08

**Recommendation:** Fails fast before storage consumption, respects S3 multipart specs (5 MiB minimum part size), and matches StreamTube's core rule ("anonymous users can watch freely; authenticated users upload/manage").
**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Official `@nestjs/config` with `registerAs()` factories imported in `ConfigModule.forRoot({ isGlobal: true })` and reusable in `data-source.ts`.
**Libraries:** @nestjs/config

### phase-01-configuracao-base/TD-02

**Recommendation:** Joi schema validation (`src/config/env.validation.ts`) with fail-fast startup validation.
**Libraries:** joi

### phase-01-configuracao-base/TD-03

**Recommendation:** Namespaced config files under `src/config/*.config.ts` using `registerAs()` and typed `ConfigType<typeof ...>` injection.
**Libraries:** —

### phase-02-auth/TD-02

**Recommendation:** Custom global `JwtAuthGuard` registered as `APP_GUARD`; routes are protected by default and public routes opt out with `@Public()`. Authenticated user identity is extracted via `@CurrentUser()` (`{ sub, email }`).
**Libraries:** @nestjs/jwt@^11.0.0

### phase-02-auth/TD-06

**Recommendation:** Request DTO validation via `class-validator` + `class-transformer` with global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.
**Libraries:** class-validator@^0.14.x, class-transformer@^0.5.x

### phase-02-auth/TD-07

**Recommendation:** Standardized error envelope `{ statusCode, error, message }` powered by `DomainException` subclasses and `DomainExceptionFilter` + `ValidationExceptionFilter`.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** `@nestjs/swagger` with CLI plugin + explicit operation/response/error decorators (`@ApiTags`, `@ApiOperation`, `@ApiResponse`, `@ApiBearerAuth`) and `openapi.json` static export.
**Libraries:** @nestjs/swagger

## Inherited Conventions

- All `npm`, `npx`, `node`, `tsc`, and Jest commands execute inside the Docker container (`docker compose exec nestjs-api ...`), never on the host. _(from phase 01)_
- All Docker service hosts use Compose service names (`db`, `mailpit`, `minio`, `redis`), never `localhost`. _(from phase 01)_
- Namespaced configs live in `src/config/<domain>.config.ts` via `registerAs()`, validated in `src/config/env.validation.ts` via Joi, and documented in `.env.example`. _(from phase 01)_
- Entities use explicit `@Entity('<table_name>')`, UUID primary keys, `TypeOrmModule.forFeature([...])` in their owning module, and versioned TypeORM migrations (`synchronize: false`). _(from phase 02)_
- Services throw `DomainException` subclasses (never NestJS HTTP exceptions); controllers stay thin and delegate all logic to services. _(from phase 02)_
- Global `JwtAuthGuard` protects all endpoints by default; public endpoints explicitly use `@Public()`. _(from phase 02)_
- Integration/E2E suites run with `--runInBand`; unit specs use `*.spec.ts`, integration specs use `*.integration-spec.ts`, E2E specs live in `test/*.e2e-spec.ts`. _(from phase 02)_
- Single Responsibility: cross-domain reads go through the owning module's service (e.g., `ChannelsService.findByUserId`), never reaching into another module's repository directly. _(from phase 02)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

Per `testing-guide-nestjs-project` (`SKILL.md` §3) and Phase 03 real-infrastructure acceptance criteria:

| Artifact created | Required test layer(s) | Strategy |
|---|---|---|
| Entity (`video.entity.ts`) | Integration (`*.integration-spec.ts`) | Real PostgreSQL (`db`): FK to `channels`, `short_code` UNIQUE constraint, status enum default `DRAFT`, JSONB metadata, nullable fields |
| Utility (`short-code.util.ts`, `range.util.ts`) | Unit (`*.spec.ts`) | Pure logic: length/alphabet/uniqueness distribution, Range header parsing/clamping/416 edge cases |
| Storage Service (`storage.service.ts`) | Unit + Integration (`*.integration-spec.ts`) | Real MinIO (`minio`) via Docker Compose: bucket ensure, multipart init/part-upload/complete/abort, presigned URL generation, ranged `GetObject`, `PutObject` thumbnail, `DeleteObject` |
| Queue / Processor (`video-processing.processor.ts`, `ffmpeg.service.ts`) | Unit + Integration (`*.integration-spec.ts`) | Real Redis/BullMQ (`redis`) + real FFmpeg/ffprobe + real MinIO + real Postgres: synthetic MP4 fixture processed end-to-end → `READY` with duration/metadata/thumbnail; corrupt input → `FAILED` with `error_message` |
| Videos Service (`videos.service.ts`) | Unit (`*.spec.ts`) + Integration (`*.integration-spec.ts`) | Unit: branching, state machine transitions, ownership checks, 10GB/MIME limits; Integration: real DB + real MinIO + real BullMQ queue |
| Modules (`storage.module.ts`, `videos.module.ts`, `worker.module.ts`) | Unit (`*.spec.ts`) | Compilation test verifying DI wiring |
| Controllers & DTOs (`videos.controller.ts`, `dto/*.dto.ts`) | E2E (`test/videos.e2e-spec.ts`) | Full HTTP cycle via `supertest` against real Postgres, real MinIO, real Redis, and real FFmpeg processing: auth enforcement, validation wiring, initiate → multipart PUT to MinIO → complete → processed `READY` → `206 Partial Content` streaming → download (`Content-Disposition: attachment`) → thumbnail |
| Migrations (`<ts>-CreateVideos.ts`) | Integration (`migrations.integration-spec.ts`) | Bidirectional apply (`runMigrations`) and revert (`undoLastMigration`) verifying `videos` table and enum lifecycle |
