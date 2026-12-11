# phase-03-videos — Progress

**Status:** completed
**SIs:** 8/8 completed

### SI-03.1 — Dependencies, Config Namespaces, Docker Compose Infrastructure & Channel Lookup
- **Status:** completed
- **Tests:** 11/11 passing (`env.validation.integration-spec.ts`, `channels.service.integration-spec.ts`)
- **Observations:**
  - Switched MinIO Compose image from `minio/minio:latest` (removed from Docker Hub in 2026) to `pgsty/minio:latest` with `/minio/health/live` healthcheck.
  - Pinned `@nestjs/bullmq@^11.0.5` and `bullmq@^5.81.6` to align with NestJS 11 CommonJS runtime and `ts-jest` (v12/v6 switched to ESM-only).
  - Installed `ffmpeg` (`ffprobe` included) in both `Dockerfile.worker` and `Dockerfile.dev` so integration and E2E tests exercise real media binaries inside Docker.
  - Added `ChannelsService.findByUserId()` to preserve Single Responsibility across modules.

### SI-03.2 — Video Entity, VideoStatus Enum & CreateVideos Migration
- **Status:** completed
- **Tests:** 6/6 passing (`video.entity.integration-spec.ts`: 4 integration, `migrations.integration-spec.ts`: 2 integration)
- **Observations:**
  - Created `1796946000000-CreateVideos.ts` migration for `videos_status_enum`, `videos` table, FK to `channels`, `UNIQUE` index on `short_code`, and indexes on `channel_id` and `status`.
  - Updated `migrations.integration-spec.ts` to drop PostgreSQL enum types (`verification_tokens_type_enum`, `videos_status_enum`) in `beforeAll` so repeated migration runs succeed reliably.
  - Updated `cleanAllTables()` in `create-test-data-source.ts` to clear `videos` before `channels` when present.

### SI-03.3 — Object Storage Module (StorageModule & StorageService)
- **Status:** completed
- **Tests:** 4/4 passing (`storage.module.spec.ts`: 1 unit, `storage.service.integration-spec.ts`: 3 integration against real MinIO)
- **Observations:**
  - Implemented dual `S3Client` instances (`internalClient` using `STORAGE_ENDPOINT` and `presignClient` using `STORAGE_PUBLIC_ENDPOINT`, both with `forcePathStyle: true`) and clean client destruction in `onModuleDestroy()`.

### SI-03.4 — Video Domain Exceptions, Constants, Short Code & HTTP Range Utilities
- **Status:** completed
- **Tests:** 8/8 passing (`short-code.util.spec.ts`: 3 unit, `range.util.spec.ts`: 5 unit)
- **Observations:**
  - Extended `DomainExceptionFilter` to emit `Content-Range: bytes */<totalSize>` on HTTP `416 Range Not Satisfiable` responses.

### SI-03.5 — FFmpeg Media Service & Dedicated Video Worker (WorkerModule, VideoProcessingProcessor, src/worker.ts)
- **Status:** completed
- **Tests:** 11/11 passing (`ffmpeg.service.integration-spec.ts`: 3 integration, `video-processing.processor.spec.ts`: 5 unit, `video-processing.processor.integration-spec.ts`: 2 integration, `worker.module.spec.ts`: 1 unit)
- **Observations:**
  - Used native `node:child_process.execFile` (array args, no shell) instead of the archived/deprecated `fluent-ffmpeg` package.
  - Worker runs in dedicated `video-worker` container (`NestFactory.createApplicationContext(WorkerModule)`) and streams directly from internal MinIO presigned GET URLs so 10GB videos never require full disk downloads.

### SI-03.6 — Multipart Upload Orchestration (VideosService — Initiate, Part URLs, Complete, Abort)
- **Status:** completed
- **Tests:** 18/18 passing (`videos.service.spec.ts`: 16 unit, `videos.service.integration-spec.ts`: 2 integration against real Postgres, MinIO, and Redis/BullMQ)
- **Observations:**
  - Enforces 10 GiB cap, MIME allowlist, 5 MiB minimum non-final part size, single-part small-file support, conflict-free 11-char `short_code` retry, and S3 multipart abort rollback if DB persistence fails.

### SI-03.7 — Video Playback (Streaming, Download, Thumbnail, Metadata), Controller, DTOs & E2E Suite
- **Status:** completed
- **Tests:** 6/6 passing (`videos.module.spec.ts`: 1 unit, `test/videos.e2e-spec.ts`: 5 E2E against real Postgres, MinIO, Redis, and live `video-worker` container)
- **Observations:**
  - Added `@SkipThrottle()` on `VideosController` (matching `AppController`) so multipart part signing, status polling, and byte-range seeking are not blocked by the 10 req/min auth throttler.
  - Added `--runInBand` to `test:e2e` script and `testTimeout: 30000` in Jest configs for deterministic execution sharing the Postgres instance.

### SI-03.8 — OpenAPI Export, Architecture Diagram, AI Docs Update & Full Definition of Done
- **Status:** completed
- **Tests:** Full suite green — 35/35 unit+integration suites (194/194 tests), 4/4 E2E suites (57/57 tests), `npx tsc --noEmit` exit 0, `npm run lint` 0 errors, `npm run build` exit 0
- **Observations:**
  - Regenerated `nestjs-project/openapi.json` via `npm run openapi:export`.
  - Updated `docs/diagrams/software-arch.mermaid` (`TBD` → `BullMQ / Redis`), `CLAUDE.md`, `nestjs-project/CLAUDE.md`, `GEMINI.md`, and `nestjs-project/GEMINI.md`.
