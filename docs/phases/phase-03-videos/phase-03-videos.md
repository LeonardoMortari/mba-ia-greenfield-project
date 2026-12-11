---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-10T00:15:00.787Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-10T23:37:23.298Z"
  docs/phases/phase-03-videos/context.md: "2026-12-10T23:38:29.423Z"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-10T23:38:29.541Z"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend video upload, asynchronous processing, and delivery pipeline for StreamTube: S3/MinIO object storage, Redis + BullMQ job queue, a dedicated FFmpeg video worker container, multipart presigned upload supporting files up to 10GB without blocking the NestJS API, automatic draft pre-registration, automatic metadata extraction and thumbnail generation, conflict-free unique short URLs, HTTP Byte-Range (`206 Partial Content`) streaming, and video download.

---

## Step Implementations

### SI-03.1 — Dependencies, Config Namespaces, Docker Compose Infrastructure & Channel Lookup

**Description:** Install Phase 03 production dependencies (`@nestjs/bullmq`, `bullmq`, `ioredis`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`), create `storage` and `queue` config namespaces following the `registerAs` pattern, extend Joi env validation, add MinIO, Redis, and the dedicated FFmpeg video worker to Docker Compose, and add `ChannelsService.findByUserId` for SRP channel lookup.

**Technical actions:**

- Install production dependencies in `nestjs-project/` (inside container): `@nestjs/bullmq`, `bullmq`, `ioredis`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` *(per `phase-03-videos/TD-01`, `TD-02`)*
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_ENDPOINT` (default `'http://minio:9000'`), `STORAGE_PUBLIC_ENDPOINT` (default `STORAGE_ENDPOINT`), `STORAGE_REGION` (default `'us-east-1'`), `STORAGE_ACCESS_KEY` (required), `STORAGE_SECRET_KEY` (required), `STORAGE_BUCKET` (default `'streamtube-media'`), `STORAGE_FORCE_PATH_STYLE` (boolean, default `true`), `STORAGE_PRESIGNED_URL_EXPIRES_IN` (number seconds, default `3600`) *(per `TD-02`)*
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (default `'redis'`), `REDIS_PORT` (number, default `6379`) *(per `TD-01`)*
- Update `src/config/env.validation.ts` — add Joi validation for all new storage and Redis env vars; update `nestjs-project/.env.example` and `nestjs-project/.env` with Docker Compose service-name defaults (`minio`, `redis`)
- Register `storageConfig` and `queueConfig` in `AppModule`'s `ConfigModule.forRoot({ load: [...] })`
- Update `nestjs-project/Dockerfile.dev` to include `ffmpeg` (so integration/E2E tests inside `nestjs-api` can generate synthetic test videos and run FFmpeg checks) and create `nestjs-project/Dockerfile.worker` (Node + `ffmpeg` + `curl`, booting the standalone worker)
- Update `nestjs-project/compose.yaml` to add:
  - `minio` (`minio/minio:latest`, ports `9000:9000` and `9001:9001`, persistent volume, healthcheck on `/minio/health/live`)
  - `redis` (`redis:7-alpine`, `--maxmemory-policy noeviction`, port `6379:6379`, healthcheck `redis-cli ping`)
  - `video-worker` (built from `Dockerfile.worker`, depends on `db`, `redis`, `minio` all healthy, running the standalone NestJS worker)
  - Add `minio` and `redis` health dependencies to `nestjs-api`
- Add `findByUserId(userId: string): Promise<Channel | null>` to `src/channels/channels.service.ts` *(per `DG-1`)*

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Updated Joi validation accepts valid storage/queue env vars and rejects missing `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` |
| `src/channels/channels.service.integration-spec.ts` | Integration | `findByUserId` returns the user's channel when present and `null` when absent |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d --build` brings up `nestjs-api`, `db`, `mailpit`, `minio`, `redis`, and `video-worker` healthy
- `redis-cli ping` returns `PONG` and MinIO `/minio/health/live` responds `200`
- `ffmpeg -version` and `ffprobe -version` succeed inside `video-worker` and `nestjs-api`
- Existing tests remain green (`npm test -- --runInBand`, `npm run test:e2e`)

---

### SI-03.2 — Video Entity, VideoStatus Enum & `CreateVideos` Migration

**Description:** Create the `Video` TypeORM entity linked to `Channel`, define the 4-state `VideoStatus` enum (`DRAFT`, `PROCESSING`, `READY`, `FAILED`), create the versioned `CreateVideos` migration, and update the migration integration test.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` matching the **Data Model** below (`id`, `channel_id` FK → `channels.id` CASCADE, `title`, `short_code` UNIQUE, `status` PostgreSQL enum defaulting to `DRAFT`, `storage_key`, `thumbnail_key` nullable, `upload_id` nullable, `file_size` bigint, `mime_type`, `duration_seconds` double precision nullable, `metadata` jsonb nullable, `error_message` text nullable, `created_at`, `updated_at`) *(per `TD-04`, `TD-06`)*
- Create versioned migration `src/database/migrations/<timestamp>-CreateVideos.ts` creating `videos_status_enum`, `videos` table, FK to `channels(id)`, unique index on `short_code`, and indexes on `channel_id` and `status`, with clean `down()` removing table and enum type
- Update `src/database/migrations.integration-spec.ts` to include `Video`, `CreateVideos`, `'videos'` table, and clean up PostgreSQL enum types (`verification_tokens_type_enum`, `videos_status_enum`) in `beforeAll` so repeated runs pass reliably

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Default status `DRAFT`, unique `short_code` constraint, FK to `channels`, JSONB `metadata` persistence, nullable fields (`thumbnail_key`, `duration_seconds`, `error_message`, `upload_id`), timestamps |
| `src/database/migrations.integration-spec.ts` | Integration | Bidirectional apply (`runMigrations`) creates `videos` alongside existing tables; `undoLastMigration` removes `videos` cleanly |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with all columns, constraints, and indexes
- Inserting a duplicate `short_code` fails with PostgreSQL unique violation (`23505`)
- Inserting a video with a non-existent `channel_id` fails with FK violation (`23503`)
- Both entity and migration integration specs pass

---

### SI-03.3 — Object Storage Module (`StorageModule` & `StorageService`)

**Description:** Implement a dedicated, reusable S3-compatible `StorageModule` using AWS SDK v3 (`@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`) with internal and public presigning clients, bucket bootstrap, multipart upload primitives, object streaming, and thumbnail persistence.

**Technical actions:**

- Create `src/storage/storage.service.ts` injecting `storageConfig.KEY` (`ConfigType<typeof storageConfig>`) with two `S3Client` instances (`internalClient` using `endpoint` and `presignClient` using `publicEndpoint`, both with `forcePathStyle`) *(per `TD-02`)*
- Implement methods:
  - `ensureBucket(): Promise<void>` — checks `HeadBucketCommand`, creates bucket via `CreateBucketCommand` if missing (`onModuleInit`)
  - `createMultipartUpload(key: string, contentType: string): Promise<string>` — returns `UploadId`
  - `getPresignedPartUrl(key: string, uploadId: string, partNumber: number): Promise<string>` — uses `presignClient` + `UploadPartCommand`
  - `completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>` — sorts parts ascending by `partNumber`
  - `abortMultipartUpload(key: string, uploadId: string): Promise<void>`
  - `headObject(key: string): Promise<{ contentLength: number; contentType?: string }>`
  - `getObjectStream(key: string, range?: string): Promise<{ stream: Readable; contentLength: number; contentRange?: string; contentType?: string }>`
  - `getInternalPresignedGetUrl(key: string, expiresIn?: number): Promise<string>` — uses `internalClient` so `video-worker` can stream via `http://minio:9000`
  - `putObjectBuffer(key: string, body: Buffer, contentType: string): Promise<void>`
  - `deleteObject(key: string): Promise<void>`
- Implement `onModuleDestroy()` destroying both `S3Client` instances to avoid open HTTP sockets
- Create `src/storage/storage.module.ts` exporting `StorageService`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with `StorageService` wired via DI |
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO: `ensureBucket`, multipart create → HTTP `PUT` part to presigned URL → complete → `headObject` → ranged `getObjectStream` → `putObjectBuffer` → `deleteObject` → `abortMultipartUpload` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `StorageService` automatically ensures the configured MinIO bucket exists on startup
- Real multipart upload via presigned URL stores the assembled object in MinIO and `getObjectStream` retrieves exact byte ranges
- Integration test cleans up created objects and exits with zero open handles

---

### SI-03.4 — Video Domain Exceptions, Constants, Short Code & HTTP Range Utilities

**Description:** Define Phase 03 domain exceptions (aligned with `DomainExceptionFilter`), upload/queue constants, conflict-free 11-char URL-safe short code generator, and HTTP `Range` header parser/validator.

**Technical actions:**

- Create `src/videos/videos.constants.ts` defining `VIDEO_PROCESSING_QUEUE`, `PROCESS_VIDEO_JOB`, `MAX_VIDEO_FILE_SIZE_BYTES` (`10 * 1024 * 1024 * 1024`), `MIN_PART_SIZE_BYTES` (`5 * 1024 * 1024`), `MAX_PART_SIZE_BYTES` (`100 * 1024 * 1024`), `DEFAULT_PART_SIZE_BYTES` (`10 * 1024 * 1024`), `MAX_MULTIPART_PARTS` (`10000`), `ALLOWED_VIDEO_MIME_TYPES`, `MIME_TYPE_EXTENSIONS`, `DEFAULT_STREAM_CHUNK_BYTES` (`1 * 1024 * 1024`), and job retry options *(per `TD-08`)*
- Create `src/videos/exceptions/video.exceptions.ts` extending `DomainException` for every entry in the **Error Catalog** below
- Create `src/videos/utils/short-code.util.ts` generating 11-char URL-safe random codes (`[A-Za-z0-9_-]`) via `node:crypto.randomBytes` with uniform bitmask mapping *(per `TD-06`)*
- Create `src/videos/utils/range.util.ts` parsing `Range: bytes=start-end` headers against `totalSize`, handling open-ended ranges (`bytes=0-` clamped to chunk window), suffix ranges (`bytes=-N`), and returning an unsatisfiable error indicator for invalid/out-of-bounds ranges (`416`) *(per `TD-07`)*

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/utils/short-code.util.spec.ts` | Unit | Generates 11-char strings matching `^[A-Za-z0-9_-]{11}$`, unique across 1000 generations |
| `src/videos/utils/range.util.spec.ts` | Unit | Parses closed ranges, clamps open-ended ranges, parses suffix ranges, rejects invalid/out-of-bounds ranges |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- All video domain exceptions carry exact `errorCode` and `httpStatus` from the Error Catalog and are handled automatically by `DomainExceptionFilter`
- Unit tests pass with 100% branch coverage on both utilities

---

### SI-03.5 — FFmpeg Media Service & Dedicated Video Worker (`WorkerModule`, `VideoProcessingProcessor`, `src/worker.ts`)

**Description:** Build the FFmpeg/ffprobe media processing service using native `child_process.execFile`, implement the BullMQ `VideoProcessingProcessor` consumer, and wire the standalone worker application running in its own Docker Compose container.

**Technical actions:**

- Create `src/videos/ffmpeg.service.ts` *(per `TD-05`)*:
  - `probe(inputUrl: string): Promise<VideoProbeResult>` — executes `ffprobe -v quiet -print_format json -show_format -show_streams <inputUrl>` via `execFile`, validates at least one video stream exists, and extracts `durationSeconds`, `width`, `height`, `videoCodec`, `audioCodec`, `bitrate`, `formatName`, `frameRate`
  - `generateThumbnail(inputUrl: string, durationSeconds: number): Promise<Buffer>` — computes seek timestamp (`Math.min(Math.max(durationSeconds * 0.1, 0), Math.max(durationSeconds - 0.1, 0))`), runs `ffmpeg -ss <seek> -i <inputUrl> -frames:v 1 -q:v 2 -f image2pipe -vcodec mjpeg pipe:1`, falls back to `-ss 0` if frame buffer is empty, and returns the JPEG `Buffer`
- Create `src/videos/worker/video-processing.processor.ts` extending `WorkerHost` with `@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })` *(per `TD-01`, `TD-04`, `TD-05`)*:
  - `process(job: Job<ProcessVideoJobData>)`: loads `Video` by `videoId`; if missing, returns silently; if already `READY`, skips idempotently; gets internal presigned GET URL from `StorageService`; runs `probe()` and `generateThumbnail()`; uploads thumbnail to `thumbnails/{channelId}/{videoId}/thumb.jpg` via `StorageService.putObjectBuffer()`; updates `Video` with `duration_seconds`, `metadata`, `thumbnail_key`, `error_message = null`, `status = VideoStatus.READY`
  - `@OnWorkerEvent('failed')`: when `job.attemptsMade >= (job.opts.attempts ?? 1)`, updates `Video` to `status = VideoStatus.FAILED` and persists truncated `error_message`
- Create `src/worker.module.ts` importing `ConfigModule`, `TypeOrmModule` (with `Video`, `Channel`, `User`), `BullModule.forRootAsync`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, `StorageModule`, and registering `FfmpegService` + `VideoProcessingProcessor`
- Create `src/worker.ts` booting `NestFactory.createApplicationContext(WorkerModule)` with graceful `SIGINT`/`SIGTERM` shutdown; add `start:worker` and `start:worker:dev` scripts in `package.json`
- Ensure `video-worker` service in `compose.yaml` runs the worker continuously and logs readiness

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/ffmpeg.service.integration-spec.ts` | Integration | Real `ffmpeg`/`ffprobe`: generates a 2s synthetic MP4 (color test pattern + tone), verifies extracted duration (~2s), width/height (`320x240`), codec (`h264`), and valid JPEG thumbnail (`0xFF 0xD8` SOI magic bytes); rejects corrupt data |
| `src/videos/worker/video-processing.processor.spec.ts` | Unit | Idempotent skip for `READY` video, missing video no-op, success update payload, final-attempt `FAILED` transition vs intermediate retry no-op |
| `src/videos/worker/video-processing.processor.integration-spec.ts` | Integration | Real Postgres + real MinIO + real FFmpeg + real Redis/BullMQ: uploads real synthetic MP4 to MinIO, processes job, verifies DB transitions `PROCESSING → READY` with duration/metadata/thumbnail in MinIO; invalid payload transitions to `FAILED` with `error_message` |
| `src/worker.module.spec.ts` | Unit | `WorkerModule` compiles cleanly via Nest DI |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `video-worker` container boots cleanly and connects to PostgreSQL, Redis, and MinIO via Compose service names
- Real video uploaded to MinIO is processed into `READY` with non-null `duration_seconds`, structured `metadata`, and valid JPEG thumbnail stored in MinIO
- Corrupt file fails processing and persists `status = 'FAILED'` with `error_message`

---

### SI-03.6 — Multipart Upload Orchestration (`VideosService` — Initiate, Part URLs, Complete, Abort)

**Description:** Implement the upload orchestration service methods in `VideosService`: validating 10GB limits and MIME types, pre-registering videos as `DRAFT` with conflict-free `short_code`, issuing presigned part URLs, completing multipart uploads and enqueueing BullMQ processing jobs, and aborting draft uploads cleanly.

**Technical actions:**

- Create `src/videos/videos.service.ts` injecting `Repository<Video>`, `ChannelsService`, `StorageService`, and `@InjectQueue(VIDEO_PROCESSING_QUEUE) Queue<ProcessVideoJobData>`
- Implement:
  - `initiateUpload(userId: string, input: InitiateUploadInput)`: resolves user's channel via `ChannelsService.findByUserId(userId)`; validates `fileSize` (`1 .. 10 GiB`), `contentType` allowlist, and `partSize` (`5 MiB .. 100 MiB`, default `10 MiB`, ensuring `totalParts = Math.ceil(fileSize / partSize) <= 10000`); generates unique 11-char `short_code` with pre-check + `23505` retry (up to 5 attempts); allocates `videoId` (UUID) and `storageKey = videos/${channel.id}/${videoId}/original.${ext}`; initializes S3 multipart upload via `StorageService.createMultipartUpload()`; persists `Video` with `status: DRAFT`, `upload_id`, `storage_key`, `short_code`, `title`, `file_size`, `mime_type` (aborts S3 multipart upload if DB save fails); returns `{ videoId, shortCode, status, uploadId, partSize, totalParts, maxFileSizeBytes }`
  - `getUploadPartUrls(userId: string, videoId: string, partNumbers: number[])`: loads video, checks channel ownership and `status === DRAFT` + non-null `upload_id`, validates each `partNumber` is within `1 .. totalParts` (computed from stored `file_size` or S3 max 10000), returns presigned URLs for each part + `expiresIn`
  - `completeUpload(userId: string, videoId: string, parts: { partNumber: number; etag: string }[])`: loads video, checks channel ownership and `status === DRAFT` + non-null `upload_id`, calls `StorageService.completeMultipartUpload()`, verifies assembled object via `StorageService.headObject()` (if actual size > 10GB, deletes object and throws `FileSizeLimitExceededException`), updates `Video` (`status = PROCESSING`, `upload_id = null`, `file_size = actualSize`), and enqueues BullMQ job `{ videoId, storageKey }` with `{ jobId: 'process-video-' + video.id }`
  - `abortUpload(userId: string, videoId: string)`: loads video, checks channel ownership and `status === DRAFT` + non-null `upload_id`, calls `StorageService.abortMultipartUpload()`, deletes the `DRAFT` row from `videos`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | 10GB limit rejection, invalid MIME rejection, partSize bounds, ownership denial (`403`), invalid status transition (`409`), short_code collision retry, rollback of S3 multipart upload on DB failure |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real Postgres + real MinIO + real BullMQ queue: initiate creates `DRAFT` row + S3 uploadId → presigned part URL accepts HTTP `PUT` → complete assembles object in MinIO, transitions DB to `PROCESSING`, and enqueues job in Redis; abort removes `DRAFT` row |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4, SI-03.5

**Acceptance criteria:**

- Initiating an upload up to 10GB (`10737418240` bytes) succeeds without uploading any binary data to the API and persists a `DRAFT` video with a unique 11-char `short_code`
- Requesting >10GB or disallowed MIME type fails fast with `400`/`422` domain exception
- Completing an upload transitions status to `PROCESSING` and enqueues the BullMQ job with deterministic `jobId`

---

### SI-03.7 — Video Playback (Streaming, Download, Thumbnail, Metadata), Controller, DTOs & E2E Suite

**Description:** Add public/owner video retrieval, HTTP Byte-Range (`206 Partial Content`) streaming, `Content-Disposition: attachment` download, and thumbnail streaming to `VideosService`, build the thin REST `VideosController` with validated DTOs and Swagger docs, register `VideosModule` in `AppModule`, and write the comprehensive E2E test suite.

**Technical actions:**

- Add methods to `src/videos/videos.service.ts`:
  - `getOwnerVideoById(userId: string, videoId: string)` — verifies channel ownership, returns full status/metadata/URLs/error details for any status
  - `getPublicVideoByShortCode(shortCode: string)` — loads video + channel relation; throws `VideoNotFoundException` if missing or `VideoNotReadyException` (`409`) if not `READY`; returns public metadata + `watchUrl`, `streamUrl`, `downloadUrl`, `thumbnailUrl`
  - `getVideoStream(shortCode: string, rangeHeader?: string)` — validates `READY`, uses `parseByteRange(rangeHeader, fileSize)` (throws `InvalidRangeException` `416` on unsatisfiable range), calls `StorageService.getObjectStream()`, returns `{ stream, statusCode: 200 | 206, headers }`
  - `getVideoDownload(shortCode: string)` — validates `READY`, calls `StorageService.getObjectStream()`, returns `{ stream, headers }` with `Content-Disposition: attachment; filename="<sanitized-title>.<ext>"`
  - `getVideoThumbnail(shortCode: string)` — validates `READY` + non-null `thumbnail_key`, calls `StorageService.getObjectStream()`, returns `{ stream, headers }` with `Content-Type: image/jpeg`
- Create DTOs in `src/videos/dto/`: `initiate-upload.dto.ts`, `presign-parts.dto.ts`, `complete-upload.dto.ts`, `video-response.dto.ts` — decorated with `class-validator`, `class-transformer`, and `@nestjs/swagger`
- Create `src/videos/videos.controller.ts` matching **API Contracts** and **Authorization Matrix** (protected routes use `@CurrentUser()` + `@ApiBearerAuth()`; public watch/stream/download/thumbnail routes use `@Public()`), delegating 100% of logic to `VideosService`
- Create `src/videos/videos.module.ts` importing `TypeOrmModule.forFeature([Video])`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, `ChannelsModule`, `StorageModule`, registering `VideosController` + `VideosService`, and wire `BullModule.forRootAsync(...)` + `VideosModule` in `AppModule`
- Create `test/videos.e2e-spec.ts` exercising the full end-to-end flow against real Postgres, real MinIO, real Redis/BullMQ, and real FFmpeg worker processing

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.module.spec.ts` | Unit | `VideosModule` compiles with DI wiring |
| `test/videos.e2e-spec.ts` | E2E | Auth protection (401 without JWT), DTO validation (400), 10GB limit & MIME rejection, full upload lifecycle (`initiate` → `DRAFT` → `part URLs` → real HTTP `PUT` to MinIO → `complete` → `PROCESSING` → worker processes synthetic MP4 → `READY` with duration/metadata/thumbnail), public `GET /videos/:shortCode`, streaming with `Range: bytes=0-1023` (`206 Partial Content` + `Content-Range` + `Accept-Ranges: bytes`), invalid Range (`416`), download (`Content-Disposition: attachment`), thumbnail (`image/jpeg`), abort upload cleanup, cross-user ownership denial (`403`), corrupt upload → `FAILED` |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- All endpoints conform to the API Contracts, Authorization Matrix, and Error Catalog
- Streaming returns `206 Partial Content` with exact requested byte slice without transferring the entire object
- Download returns `200 OK` with `Content-Disposition: attachment`
- Full E2E flow passes against real Docker Compose services (`db`, `minio`, `redis`, `video-worker`)

---

### SI-03.8 — OpenAPI Export, Architecture Diagram, AI Docs Update & Full Definition of Done

**Description:** Synchronize the OpenAPI specification (`openapi.json`), update `docs/diagrams/software-arch.mermaid` to replace `TBD` with `BullMQ / Redis`, update `CLAUDE.md` and `GEMINI.md` (root and `nestjs-project/`) to reflect the exact implemented Phase 03 state, and run the complete Definition of Done.

**Technical actions:**

- Run `npm run openapi:export` inside `nestjs-project` container to regenerate `nestjs-project/openapi.json`
- Update `docs/diagrams/software-arch.mermaid` changing `ContainerQueue(queue, "Message Queue", "TBD", ...)` to `"BullMQ / Redis"`
- Update `CLAUDE.md`, `nestjs-project/CLAUDE.md`, `GEMINI.md`, and `nestjs-project/GEMINI.md` documenting the real `videos/` and `storage/` modules, endpoints, BullMQ/Redis queue, MinIO object storage, and `video-worker` container
- Verify full DoD from a clean Compose stack (`migration:run`, `npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint`, `npm run build`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/openapi-export.integration-spec.ts` | Integration | OpenAPI export includes all Phase 03 endpoints without errors |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- `CLAUDE.md` and `GEMINI.md` accurately describe every created file, route, service, queue, and storage config
- Full test suite (unit + integration + E2E) green, `npx tsc --noEmit` exits 0, `npm run lint` passes, `npm run build` succeeds

---

## Technical Specifications

### Data Model

#### Video (`videos`)

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | `uuid` | PK, generated | Internal identifier |
| `channel_id` | `uuid` | FK → `channels.id` (`ON DELETE CASCADE`), not null | Owning channel |
| `title` | `varchar(150)` | not null | Video title (set at upload initiation) |
| `short_code` | `varchar(16)` | unique, not null | 11-char URL-safe unique public ID (`TD-06`) |
| `status` | `enum` (`videos_status_enum`) | not null, default `'DRAFT'` | Values: `'DRAFT'`, `'PROCESSING'`, `'READY'`, `'FAILED'` (`TD-04`) |
| `storage_key` | `varchar(512)` | not null | Object key: `videos/{channelId}/{videoId}/original.{ext}` (`TD-02`) |
| `thumbnail_key` | `varchar(512)` | nullable | Object key: `thumbnails/{channelId}/{videoId}/thumb.jpg` (`TD-02`, `TD-05`) |
| `upload_id` | `varchar(512)` | nullable | Active S3/MinIO multipart upload ID (cleared on complete) (`TD-03`) |
| `file_size` | `bigint` | not null | Declared/verified byte size (`<= 10737418240`); returned as number/string safely |
| `mime_type` | `varchar(100)` | not null | Allowlisted video MIME type (`TD-08`) |
| `duration_seconds` | `double precision` | nullable | Populated by worker via `ffprobe` (`TD-05`) |
| `metadata` | `jsonb` | nullable | `{ width, height, videoCodec, audioCodec, bitrate, formatName, frameRate }` (`TD-05`) |
| `error_message` | `text` | nullable | Populated when `status = 'FAILED'` (`TD-04`) |
| `created_at` | `timestamp` | not null, auto-generated | |
| `updated_at` | `timestamp` | not null, auto-generated | |

**Relations:** `Video` → `Channel` (`@ManyToOne`, `@JoinColumn({ name: 'channel_id' })`)
**Indexes:** `UQ_videos_short_code` (`short_code` UNIQUE), `IDX_videos_channel_id` (`channel_id`), `IDX_videos_status` (`status`)

---

### API Contracts

#### POST /videos/uploads (SI-03.6, SI-03.7)

Initiates a multipart upload and pre-registers the video as `DRAFT`.

**Request headers:** `Authorization: Bearer <access_token>`, `Content-Type: application/json`

**Request body:**
- `title`: `string`, required (1..150 chars)
- `filename`: `string`, required (1..255 chars)
- `contentType`: `string`, required (one of `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`)
- `fileSize`: `number`, required (integer, `1 .. 10737418240` bytes = 10 GiB)
- `partSize`: `number`, optional (integer, default `10485760` = 10 MiB; when `fileSize > partSize`, must be `5242880 .. 104857600`)

**Response `201 Created`:**
```json
{
  "videoId": "uuid",
  "shortCode": "aB3_xY9-kL2",
  "status": "DRAFT",
  "uploadId": "minio-multipart-upload-id",
  "partSize": 10485760,
  "totalParts": 1,
  "maxFileSizeBytes": 10737418240
}
```

#### POST /videos/:id/uploads/parts/urls (SI-03.6, SI-03.7)

Generates presigned `PUT` URLs for one or more multipart chunk numbers (supports resumable upload).

**Request headers:** `Authorization: Bearer <access_token>`, `Content-Type: application/json`

**Request body:**
- `partNumbers`: `number[]`, required (non-empty array of integers `1..10000`, max 100 per call)

**Response `200 OK`:**
```json
{
  "uploadId": "minio-multipart-upload-id",
  "expiresIn": 3600,
  "parts": [
    { "partNumber": 1, "url": "http://minio:9000/streamtube-media/..." }
  ]
}
```

#### POST /videos/:id/uploads/complete (SI-03.6, SI-03.7)

Finalizes the S3/MinIO multipart upload, transitions the video to `PROCESSING`, and enqueues the background worker job.

**Request headers:** `Authorization: Bearer <access_token>`, `Content-Type: application/json`

**Request body:**
- `parts`: `Array<{ partNumber: number; etag: string }>`, required (non-empty)

**Response `202 Accepted`:**
```json
{
  "videoId": "uuid",
  "shortCode": "aB3_xY9-kL2",
  "status": "PROCESSING"
}
```

#### DELETE /videos/:id/uploads (SI-03.6, SI-03.7)

Aborts an in-progress `DRAFT` multipart upload in storage and removes the draft video record.

**Request headers:** `Authorization: Bearer <access_token>`

**Response `204 No Content`**

#### GET /videos/mine/:id (SI-03.7)

Returns owner details for a video in any lifecycle state (`DRAFT`, `PROCESSING`, `READY`, `FAILED`), including `errorMessage` and `metadata`.

**Request headers:** `Authorization: Bearer <access_token>`

**Response `200 OK`:** Full video payload (`id`, `shortCode`, `channelId`, `title`, `status`, `fileSize`, `mimeType`, `durationSeconds`, `metadata`, `errorMessage`, `watchUrl`, `streamUrl`, `downloadUrl`, `thumbnailUrl`, `createdAt`, `updatedAt`).

#### GET /videos/:shortCode (SI-03.7)

Public video lookup by unique `shortCode` (only for `READY` videos).

**Response `200 OK`:**
```json
{
  "id": "uuid",
  "shortCode": "aB3_xY9-kL2",
  "channelId": "uuid",
  "title": "My Video",
  "status": "READY",
  "fileSize": 123456,
  "mimeType": "video/mp4",
  "durationSeconds": 2.0,
  "metadata": { "width": 320, "height": 240, "videoCodec": "h264", "audioCodec": "aac", "bitrate": 120000, "formatName": "mov,mp4,m4a,3gp,3g2,mj2", "frameRate": "25/1" },
  "streamUrl": "/videos/aB3_xY9-kL2/stream",
  "downloadUrl": "/videos/aB3_xY9-kL2/download",
  "thumbnailUrl": "/videos/aB3_xY9-kL2/thumbnail",
  "createdAt": "2026-12-10T00:00:00.000Z"
}
```

#### GET /videos/:shortCode/stream (SI-03.7)

Progressive byte-range streaming without requiring full download.

- **Request headers:** optional `Range: bytes=<start>-<end>`
- **Response `206 Partial Content`** (when `Range` provided): `Accept-Ranges: bytes`, `Content-Range: bytes <start>-<end>/<total>`, `Content-Length`, `Content-Type: <mimeType>` + binary video chunk stream
- **Response `200 OK`** (when no `Range` header): `Accept-Ranges: bytes`, `Content-Length`, `Content-Type: <mimeType>` + binary stream
- **Response `416 Range Not Satisfiable`** (invalid/out-of-bounds range): `Content-Range: bytes */<total>`

#### GET /videos/:shortCode/download (SI-03.7)

Downloads the full video file.

- **Response `200 OK`:** `Content-Disposition: attachment; filename="<sanitized-title>.<ext>"`, `Content-Type: <mimeType>`, `Content-Length` + binary stream

#### GET /videos/:shortCode/thumbnail (SI-03.7)

Returns the automatically generated JPEG thumbnail.

- **Response `200 OK`:** `Content-Type: image/jpeg`, `Cache-Control: public, max-age=86400` + binary JPEG stream

---

### Authorization Matrix

| Endpoint | Public (`@Public`) | Authenticated (JWT) | Ownership Check | Notes |
|----------|--------------------|---------------------|-----------------|-------|
| `POST /videos/uploads` | | ✓ | Resolves user's own channel | Creates `DRAFT` video on user's channel |
| `POST /videos/:id/uploads/parts/urls` | | ✓ | `video.channel_id === userChannel.id` | Only while `status === DRAFT` |
| `POST /videos/:id/uploads/complete` | | ✓ | `video.channel_id === userChannel.id` | Only while `status === DRAFT` |
| `DELETE /videos/:id/uploads` | | ✓ | `video.channel_id === userChannel.id` | Only while `status === DRAFT` |
| `GET /videos/mine/:id` | | ✓ | `video.channel_id === userChannel.id` | Any status (`DRAFT`/`PROCESSING`/`READY`/`FAILED`) |
| `GET /videos/:shortCode` | ✓ | | — | Only `READY` videos |
| `GET /videos/:shortCode/stream` | ✓ | | — | Only `READY` videos |
| `GET /videos/:shortCode/download` | ✓ | | — | Only `READY` videos |
| `GET /videos/:shortCode/thumbnail` | ✓ | | — | Only `READY` videos with thumbnail |

---

### Error Catalog

Inherits `{ statusCode, error, message }` envelope from `phase-02-auth/TD-07` (`DomainExceptionFilter`).

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| `CHANNEL_NOT_FOUND` | 404 | Channel not found for authenticated user | Authenticated user has no channel record |
| `VIDEO_NOT_FOUND` | 404 | Video not found | Unknown `videoId` or `shortCode` |
| `VIDEO_ACCESS_DENIED` | 403 | You do not have permission to access this video | Authenticated user accesses/mutates another channel's video |
| `INVALID_VIDEO_FORMAT` | 400 | Unsupported video MIME type | `contentType` not in allowlist (`TD-08`) |
| `FILE_SIZE_LIMIT_EXCEEDED` | 400 | File size exceeds the maximum limit of 10GB | `fileSize > 10737418240` at initiate or complete (`TD-08`) |
| `INVALID_PART_SIZE` | 400 | Invalid multipart part size or part count | `partSize` out of `[5 MiB, 100 MiB]` (for multi-part) or `totalParts > 10000` |
| `INVALID_VIDEO_STATUS_TRANSITION` | 409 | Video is not in a valid status for this operation | Calling part URLs/complete/abort on non-`DRAFT` video |
| `VIDEO_NOT_READY` | 409 | Video is not ready for playback | Public metadata/stream/download/thumbnail requested while `DRAFT`/`PROCESSING`/`FAILED` |
| `THUMBNAIL_NOT_FOUND` | 404 | Thumbnail not available for this video | Thumbnail requested when `thumbnail_key` is null |
| `UPLOAD_COMPLETION_FAILED` | 400 | Failed to complete multipart upload in storage | Invalid ETags/part numbers rejected by S3/MinIO |
| `RANGE_NOT_SATISFIABLE` | 416 | Requested byte range is not satisfiable | Malformed or out-of-bounds `Range` header on `/stream` |

---

### Events / Messages (BullMQ Queue Contract)

**Broker:** Redis 7 (`redis:7-alpine`, `maxmemory-policy noeviction`) *(per `phase-03-videos/TD-01`)*
**Queue Name:** `video-processing`
**Job Name:** `process-video`
**Producer:** `VideosService.completeUpload()` inside `nestjs-api`
**Consumer:** `VideoProcessingProcessor` inside standalone `video-worker` container (`src/worker.ts`)

**Job Payload (`ProcessVideoJobData`):**
```json
{
  "videoId": "550e8400-e29b-41d4-a716-446655440000",
  "storageKey": "videos/<channelId>/<videoId>/original.mp4"
}
```

**Delivery & Reliability Policies:**
- **Idempotency Key:** `jobId: "process-video-${videoId}"` (prevents duplicate concurrent jobs for the same video); worker also checks `video.status === VideoStatus.READY` before processing.
- **Retries & Backoff:** `attempts: 3`, `backoff: { type: 'exponential', delay: 2000 }` (2s → 4s → 8s).
- **Concurrency:** `2` concurrent FFmpeg jobs per worker container.
- **Final Failure Handling:** When `attemptsMade >= attempts`, `@OnWorkerEvent('failed')` persists `status = 'FAILED'` and `error_message` on the `videos` row and retains failed job in BullMQ (`removeOnFail: false`) for inspection.

---

## Dependency Map

```
SI-03.1 (deps, configs, Compose infra, ChannelsService.findByUserId)
├── SI-03.2 (Video entity + CreateVideos migration)
├── SI-03.3 (StorageModule + StorageService / MinIO)
└── SI-03.4 (Constants, VideoExceptions, short-code & range utils)

SI-03.2 + SI-03.3 + SI-03.4
└── SI-03.5 (FfmpegService + VideoProcessingProcessor + WorkerModule + src/worker.ts)
    └── SI-03.6 (VideosService multipart upload orchestration + BullMQ enqueue)
        └── SI-03.7 (VideosService streaming/download/thumbnail + VideosController + DTOs + E2E)
            └── SI-03.8 (OpenAPI export + software-arch.mermaid + CLAUDE.md/GEMINI.md + full DoD)
```

Linearized implementation order: `SI-03.1` → `SI-03.2` → `SI-03.3` → `SI-03.4` → `SI-03.5` → `SI-03.6` → `SI-03.7` → `SI-03.8`.

---

## Deliverables

- [x] Object storage (MinIO S3-compatible), message queue (Redis/BullMQ), and dedicated FFmpeg video worker running together in `nestjs-project/compose.yaml`
- [x] `Video` entity linked to `Channel` and versioned `CreateVideos` migration applied cleanly
- [x] Multipart presigned upload supporting videos up to 10GB without passing file bytes through the API
- [x] Automatic pre-registration of video as `DRAFT` on upload initiation
- [x] Automatic asynchronous worker processing: real FFprobe duration/metadata extraction and real FFmpeg thumbnail frame generation
- [x] Conflict-free 11-char URL-safe unique `short_code` per video backed by PostgreSQL `UNIQUE` index
- [x] Video streaming via HTTP Byte-Range (`206 Partial Content`, no full download required) and video download (`Content-Disposition: attachment`)
- [x] Video status lifecycle (`DRAFT` → `PROCESSING` → `READY` | `FAILED`) persisted in PostgreSQL
- [x] Unit, real-infrastructure integration, and E2E test suites all passing (`npm test -- --runInBand`, `npm run test:e2e`)
- [x] Zero TypeScript errors (`npx tsc --noEmit`), clean lint (`npm run lint`), and clean build (`npm run build`)
- [x] `CLAUDE.md` and `GEMINI.md` (root and `nestjs-project/`) updated to reflect the implemented Phase 03 code
- [x] `docs/phases/phase-03-videos/progress.md` updated through `8/8 completed`
