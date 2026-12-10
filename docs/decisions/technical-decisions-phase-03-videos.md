---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-10
scope_description: "Backend video upload and processing foundation: message queue technology, S3/MinIO object storage layout, 10GB multipart presigned upload protocol, video lifecycle state machine, dedicated FFmpeg worker runtime, unique short URL generation, HTTP Range streaming and download delivery, and upload validation policies."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend API, storage integration, message queue, dedicated FFmpeg video worker container, `videos` module, database migration, and Docker Compose infrastructure.
- `next-frontend/` — Out of scope for Phase 03 delivery (backend-only phase per project challenge scope; video UI will be built in subsequent phases). No open decision in this document.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram (`docs/diagrams/software-arch.mermaid`) and `CLAUDE.md`/`GEMINI.md` explicitly leave the Message Queue as `TBD`. Video processing (FFprobe metadata extraction and FFmpeg thumbnail generation) is CPU- and I/O-intensive and must run asynchronously in a background worker without blocking HTTP requests.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`, `bullmq`, `ioredis`)
- Redis-backed Node.js job queue with an official NestJS 11 integration package (`@nestjs/bullmq@^11`). Producers enqueue typed jobs via `@InjectQueue()`; separate worker processes consume them by extending `WorkerHost` with built-in retries, exponential backoff, concurrency control, and job state tracking.
- **Pros:** Official `@nestjs/bullmq` v11 package aligns with `@nestjs/core ^11.0.1`; rich job semantics out of the box (retries, backoff, stalled-job recovery, dead-letter/failed state, job IDs for idempotency); lightweight single-container `redis:7-alpine` in Docker Compose; native TypeScript generics; easy real-broker integration testing.
- **Cons:** Adds Redis as a new infrastructure service in Docker Compose; requires `maxmemory-policy noeviction` in production so jobs are not evicted; Redis-bound ecosystem (primarily Node.js/Python).

### Option B: RabbitMQ (`amqplib` / `@nestjs/microservices`)
- Standalone AMQP message broker with exchanges, bindings, durable queues, and dead-letter exchanges (DLX). Language-agnostic and suitable for polyglot microservices.
- **Pros:** Battle-tested enterprise broker; polyglot consumers (Node, Go, Python, Rust); flexible routing topologies and built-in management UI.
- **Cons:** Message broker rather than a job queue — exponential backoff retries, delayed retries, and job inspection require manual DLX/TTL topology plumbing; heavier container footprint (~150–250MB RAM); NestJS RMQ microservice transport adds boilerplate compared to BullMQ for single-stack NestJS workers.

### Option C: pg-boss (PostgreSQL-backed queue)
- Node.js job queue using PostgreSQL tables and `FOR UPDATE SKIP LOCKED` inside the existing `db` instance.
- **Pros:** Zero new Docker infrastructure services; supports transactional enqueueing alongside business tables in the same PostgreSQL database.
- **Cons:** Does not introduce a dedicated Message Queue container as depicted in `software-arch.mermaid` (`ContainerQueue(queue, "Message Queue", ...)`); poll-based latency; couples heavy job queue churn to the primary relational database.

**Recommendation:** **Option A (BullMQ + Redis)** — Matches the C4 architecture's dedicated queue container, ships an official NestJS 11 package (`@nestjs/bullmq`), provides built-in retries/backoff/idempotency/job states without custom AMQP DLX plumbing, and keeps local Docker Compose fast and testable with `redis:7-alpine`.

**Decision:** A (BullMQ + Redis)
**Libraries:** @nestjs/bullmq, bullmq, ioredis

---

## TD-02: Object Storage SDK, Bucket Layout & Presigned Endpoint Strategy

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Object storage technology is already fixed by project architecture (S3-compatible API — MinIO in local Docker Compose, AWS S3 in production). The open decision is which client SDK to adopt, how to organize buckets and object keys for videos and thumbnails, and how to handle Docker internal DNS (`minio:9000`) versus external client reachability for presigned URLs.

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) with single bucket + prefixes + dual endpoint config
- Uses the official AWS SDK v3 with `forcePathStyle: true` (mandatory for MinIO). Stores assets in one bucket (`streamtube-media`) using structured prefixes: `videos/{channelId}/{videoId}/original.{ext}` and `thumbnails/{channelId}/{videoId}/thumb.jpg`. Separates `STORAGE_ENDPOINT` (internal container-to-container, e.g. `http://minio:9000`) from `STORAGE_PUBLIC_ENDPOINT` (used exclusively by a dedicated presigner `S3Client` so generated URLs carry a valid SigV4 signature for the client-facing host).
- **Pros:** 100% S3-standard SDK — swapping MinIO for AWS S3/R2 in production is purely environment variables; single bucket simplifies local bootstrap (`minio-init` / startup `CreateBucket`) and IAM policies; dual-endpoint presigning prevents SigV4 signature mismatch between Docker internal networking and host/browser clients.
- **Cons:** Maintaining two `S3Client` instances (internal operations vs public presigning) adds minor configuration boilerplate (`STORAGE_ENDPOINT` + `STORAGE_PUBLIC_ENDPOINT`).

### Option B: Official `minio` npm client with separate buckets (`videos`, `thumbnails`)
- Uses MinIO's vendor SDK (`minio`) with two distinct buckets.
- **Pros:** Ergonomic MinIO-specific helpers (`bucketExists`, `makeBucket`, `presignedUrl`).
- **Cons:** Vendor-specific SDK rather than AWS SDK v3 standard; less seamless parity with AWS S3 multipart/advanced features; two buckets require double provisioning and policy configuration.

### Option C: AWS SDK v3 with single endpoint (`http://minio:9000`) only
- Uses one `S3Client` configured with `STORAGE_ENDPOINT=http://minio:9000` for both internal calls and presigned URLs.
- **Pros:** Minimal configuration (one endpoint env var).
- **Cons:** Presigned URLs signed for `http://minio:9000` fail DNS resolution from host browsers/clients outside the Docker network; rewriting the host string after signing breaks AWS Signature v4 (`Host` header is part of the signature).

**Recommendation:** **Option A (AWS SDK v3 + single bucket with prefixes + dual endpoint config)** — Guarantees S3/MinIO parity with zero vendor lock-in, keeps bucket initialization simple, and cleanly solves the Docker Compose SigV4 host-signing problem (when `STORAGE_PUBLIC_ENDPOINT` defaults to `STORAGE_ENDPOINT` in container tests, both internal E2E tests and external clients work reliably).

**Decision:** A (AWS SDK v3 + single bucket with prefixes + dual endpoint config)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-03: Large Video Upload Strategy (up to 10GB)

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Supporting uploads up to 10GB without blocking the NestJS API or exhausting memory requires transferring binary payloads directly from the client to Object Storage rather than buffering or proxying multi-gigabyte multipart bodies through Express. Resumability after network interruption is also highlighted in `docs/project-plan.md` §4. Depends on TD-02 (S3/MinIO SDK).

**Options:**

### Option A: S3 Multipart Upload with Presigned Part URLs
- Flow: (1) Client calls `POST /videos/uploads` with metadata (`title`, `filename`, `contentType`, `fileSize`, optional `partSize`) → API validates limits, pre-creates the video in DB as `DRAFT`, calls `CreateMultipartUploadCommand`, and returns `videoId`, `shortCode`, `uploadId`, `partSize`, and `totalParts`; (2) Client requests presigned URLs for part numbers (`POST /videos/:id/uploads/parts/urls`) and `PUT`s each chunk (5MB–5GB per part, up to 10,000 parts) directly to MinIO/S3, collecting `ETag`s; (3) Client calls `POST /videos/:id/uploads/complete` with `{ parts: [{ partNumber, etag }] }` → API verifies parts via `CompleteMultipartUploadCommand`, updates status to `PROCESSING`, and enqueues the worker job; (4) `DELETE /videos/:id/uploads` aborts cleanly via `AbortMultipartUploadCommand`.
- **Pros:** Zero binary bytes pass through NestJS API (no event-loop blocking or memory pressure); supports up to 5TB (well past 10GB); natively resumable — clients query uploaded parts or re-request presigned URLs for failed chunks using `uploadId`; no extra upload server container required.
- **Cons:** Client must split files into chunks ≥5MB (except the last part), collect `ETag` response headers (requires MinIO CORS exposing `ETag`), and send them on completion.

### Option B: Resumable Upload Protocol via `tusd` Server (tus)
- Deploys a standalone `tusd` container implementing the tus 1.0 resumable protocol, configured with an S3 backend and HTTP webhooks back to NestJS.
- **Pros:** Standardized resumable protocol with official client SDKs (`tus-js-client`); automatic offset tracking on the server side.
- **Cons:** Adds yet another container (`tusd`), webhook authentication surface, and operational complexity in Docker Compose; duplicates state synchronization between `tusd` hooks and NestJS `videos` table.

### Option C: Single Presigned `PUT` URL
- API generates a single `PutObjectCommand` presigned URL; client uploads the entire file in one HTTP `PUT`.
- **Pros:** Simplest handshake (one URL, one request).
- **Cons:** **Hard S3/MinIO limit of 5GB per single `PUT` object** — cannot satisfy the mandatory 10GB requirement, and a dropped connection at 90% forces restarting from byte 0.

**Recommendation:** **Option A (S3 Multipart Upload with Presigned Part URLs)** — The only option that satisfies the 10GB requirement and connection resumability without introducing an extra `tusd` sidecar server, while keeping the NestJS API completely out of the binary data path.

**Decision:** A (S3 Multipart Upload with Presigned Part URLs)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-04: Video Lifecycle State Machine & Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Starting an upload must immediately pre-register the video as a draft in PostgreSQL, transition through asynchronous processing once the upload finishes, and clearly surface completion or failure. The state model must prevent illegal transitions and handle transient worker failures gracefully. Depends on TD-01 and TD-03.

**Options:**

### Option A: Explicit 4-State PostgreSQL Enum (`DRAFT` → `PROCESSING` → `READY` | `FAILED`)
- `VideoStatus` enum persisted in column `status`:
  - `DRAFT`: created automatically when `POST /videos/uploads` initializes the multipart upload (stores `upload_id`, `storage_key`, `title`, `file_size`, `mime_type`, `short_code`).
  - `PROCESSING`: set when `POST /videos/:id/uploads/complete` succeeds and the BullMQ processing job is enqueued (`upload_id` cleared).
  - `READY`: set by the video worker after FFprobe metadata extraction and FFmpeg thumbnail upload succeed.
  - `FAILED`: set by the video worker when processing fails permanently (invalid/corrupt video or retries exhausted), storing `error_message` for diagnostics.
- **Pros:** Matches `project-plan.md` and acceptance criteria (`rascunho → processando → pronto/erro`); single source of truth without conflicting boolean flags; deterministic state transitions easy to enforce and unit test; worker checks current status for idempotency (skips already-`READY` videos).
- **Cons:** Aborted drafts remain `DRAFT` (or are deleted on explicit abort) until cleaned up.

### Option B: 5-State Enum (`UPLOADING` → `DRAFT` → `PROCESSING` → `READY` | `FAILED`)
- Separates upload-in-progress (`UPLOADING`) from post-upload draft (`DRAFT`).
- **Pros:** Distinguishes active multipart uploads from completed-but-unprocessed videos.
- **Cons:** Diverges from the requirement that the video is pre-registered *as a draft when starting the upload*; adds a redundant intermediate state before `PROCESSING` (since processing starts automatically right after upload completes).

### Option C: Boolean Status Flags (`is_uploaded`, `is_processed`, `has_error`)
- Multiple boolean columns on the `videos` table.
- **Pros:** No PostgreSQL enum migration needed.
- **Cons:** Allows invalid states (e.g., `is_processed = true` and `has_error = true`); harder to query, index, and validate transitions.

**Recommendation:** **Option A (4-State Enum: `DRAFT` → `PROCESSING` → `READY` | `FAILED`)** — Directly models the required lifecycle, enforces valid state transitions cleanly, pairs with BullMQ retry policy (3 attempts with exponential backoff) and persistent `error_message` on final failure, and deletes the `DRAFT` record cleanly when the user aborts an incomplete upload.

**Decision:** A (4-State Enum: DRAFT → PROCESSING → READY | FAILED)
**Libraries:** —

---

## TD-05: Video Worker Runtime Architecture & FFmpeg Integration

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** After upload completion, a background worker must inspect the uploaded video to extract duration and technical metadata (width, height, codec, bitrate, format) and generate a thumbnail image from a video frame. The worker must run as a separate service in Docker Compose (`software-arch.mermaid`) and handle files up to 10GB safely. Depends on TD-01 and TD-02.

**Options:**

### Option A: Separate Docker Container running Standalone NestJS Worker + Native `child_process.execFile` (`ffmpeg`/`ffprobe`)
- A dedicated `video-worker` service in `nestjs-project/compose.yaml` built from a Dockerfile installing `ffmpeg` (which bundles `ffprobe`), booting a standalone NestJS application context (`NestFactory.createApplicationContext(WorkerModule)`) that runs the BullMQ `@Processor('video-processing')` consumer.
- Invokes `ffprobe` (`-v quiet -print_format json -show_format -show_streams <presignedGetUrl>`) and `ffmpeg` (`-ss <seekSeconds> -i <presignedGetUrl> -frames:v 1 -q:v 2 -f image2pipe -vcodec mjpeg pipe:1`) via `node:child_process.execFile` (array arguments, no shell, timeout-bounded).
- **Pros:** True process/container isolation matching `software-arch.mermaid`; reuses TypeORM entities, config namespaces, and `StorageService` from `nestjs-project/` without duplicating models; avoids `fluent-ffmpeg` (officially archived/deprecated on GitHub/npm); reading from an internal MinIO presigned GET URL uses HTTP Range requests so FFprobe/FFmpeg can inspect a 10GB MP4 and grab a single frame **without downloading 10GB to container disk**; thumbnail output piped in memory and uploaded directly to MinIO.
- **Cons:** Requires a dedicated `Dockerfile.worker` (installing `ffmpeg` via `apt`) and a separate entrypoint (`src/worker.ts`); non-faststart MP4s with `moov` atom at the end may trigger extra range seeks over HTTP (still far faster and safer than downloading 10GB locally).

### Option B: In-Process BullMQ Consumer inside `nestjs-api` with `fluent-ffmpeg`
- Runs the queue consumer inside the main HTTP API process using the `fluent-ffmpeg` npm wrapper.
- **Pros:** Fewer containers and entrypoints.
- **Cons:** Violates architecture isolation (FFmpeg CPU spikes degrade API latency); `fluent-ffmpeg` is officially archived and deprecated; fails the requirement for a separate worker service in Docker Compose.

### Option C: Separate Standalone Worker Microservice (Go or Python)
- Builds a second repository/subproject in another language just for FFmpeg execution.
- **Pros:** Independent runtime and scaling profile.
- **Cons:** Duplicates database schema, environment config, and storage integration across two languages; unnecessary operational overhead for Phase 03.

**Recommendation:** **Option A (Dedicated Docker container with standalone NestJS `WorkerModule` + native `child_process.execFile` calling `ffprobe`/`ffmpeg` via presigned GET URL)** — Delivers true container separation in Compose, avoids deprecated wrappers (`fluent-ffmpeg`), prevents shell injection via `execFile`, reuses existing TypeORM/Storage/Config code, and safely handles 10GB videos without exhausting worker disk space.

**Decision:** A (Dedicated NestJS Worker container + native `execFile` ffmpeg/ffprobe)
**Libraries:** @nestjs/bullmq, bullmq

---

## TD-06: Unique Short Video URL Identifier Strategy

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a short, unique, URL-safe public identifier (analogous to YouTube's 11-character video ID) that never conflicts with other videos and avoids exposing internal sequential counts or verbose UUIDs in watch URLs.

**Options:**

### Option A: 11-Character URL-Safe Random Short Code via `node:crypto` + `UNIQUE` DB Constraint + Retry
- Generates an 11-character string from a 64-character URL-safe alphabet (`A-Za-z0-9_-`, 64^11 ≈ 7.38 × 10^19 combinations) using `node:crypto.randomBytes` (uniform bitmask mapping, zero modulo bias). Backed by a PostgreSQL `UNIQUE` index on `videos.short_code`, with collision retry (up to 5 attempts) using the pre-check pattern established in Phase 02 (`SI-02.15`).
- **Pros:** Zero external dependencies (avoids `nanoid` v4+ ESM-only incompatibility with CommonJS NestJS); cryptographically secure and non-enumerable; compact YouTube-style URLs (`/videos/:shortCode`); mathematically negligible collision rate backed by hard PostgreSQL `UNIQUE` guarantee.
- **Cons:** ~15 lines of custom utility code (trivially unit-tested).

### Option B: `nanoid` v3 (`nanoid@^3.3.7`) + `UNIQUE` DB Constraint
- Uses the pinned CommonJS-compatible v3 release of `nanoid` with `customAlphabet` (length 11).
- **Pros:** Well-known library API.
- **Cons:** Must stay pinned to legacy v3 (v4+ is ESM-only and breaks CJS NestJS/ts-jest); adds an external package for functionality trivially provided by built-in `node:crypto`.

### Option C: Base62 Encoding of a PostgreSQL `BIGSERIAL` Sequence
- Encodes an auto-increment integer into Base62.
- **Pros:** Deterministic uniqueness without retries.
- **Cons:** Predictable/enumerable URLs revealing total video count and upload velocity; requires extra sequence management alongside UUID primary keys.

**Recommendation:** **Option A (11-char URL-safe `short_code` via `node:crypto` + `UNIQUE` index + collision retry)** — Zero dependency risk with CommonJS/Jest 30, cryptographically unguessable, compact URL-safe format, and hard uniqueness enforced by PostgreSQL.

**Decision:** A (11-char URL-safe `short_code` via `node:crypto` + UNIQUE index + retry)
**Libraries:** —

---

## TD-07: Video Streaming & Download Delivery Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Users must be able to watch videos via streaming without downloading the full file first (seeking/progressive playback via HTTP Byte Ranges) and also download the video file on demand. The solution must work cleanly both for real HTTP clients/players and inside Docker Compose E2E tests. Depends on TD-02.

**Options:**

### Option A: API Byte-Range Streaming (`206 Partial Content`) + Streamed Download (`Content-Disposition: attachment`) backed by S3/MinIO
- **Streaming (`GET /videos/:shortCode/stream`):** Reads the video's `storage_key` and `file_size`/`mime_type`, parses the HTTP `Range` header (e.g., `bytes=0-1048575`, capped to a sensible default chunk window such as 1MB–5MB when open-ended like `bytes=0-`), issues `GetObjectCommand({ Bucket, Key, Range })` to MinIO/S3, and pipes the returned readable stream directly to the HTTP response with status `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, and `Content-Type`. Requests without a `Range` header return `200 OK` streaming the object with `Accept-Ranges: bytes`. Invalid ranges return `416 Range Not Satisfiable`.
- **Download (`GET /videos/:shortCode/download`):** Streams the video from MinIO/S3 with `Content-Disposition: attachment; filename="<sanitized-title>.<ext>"`, `Content-Type`, and `Content-Length`.
- **Thumbnail (`GET /videos/:shortCode/thumbnail`):** Streams the generated JPEG thumbnail from MinIO/S3 with `Content-Type: image/jpeg` and `Cache-Control`.
- **Pros:** Works out of the box with HTML5 `<video>` seeking, `curl`, and `supertest` E2E tests without exposing internal MinIO hostnames or credentials; enforces video status (`READY`) and future visibility/auth checks centrally; constant low memory footprint via Node.js stream backpressure.
- **Cons:** Egress traffic flows through the NestJS API process (acceptable for Phase 03/local and easily fronted by CDN/presigned redirect in production).

### Option B: `302` Redirect to Short-Lived Presigned S3/MinIO URLs
- API validates access and responds with `302 Found` pointing to a presigned `GetObjectCommand` URL (with `ResponseContentDisposition: attachment` for download).
- **Pros:** Offloads streaming/download bandwidth directly to S3/MinIO/CDN.
- **Cons:** Clients must follow redirects directly to the storage host, complicating Docker container-to-host URL consistency in automated tests and CORS/auth header handling in some video players.

### Option C: Full Adaptive Bitrate Transcoding (HLS / DASH)
- Worker transcodes every uploaded video into multiple resolutions and `.m3u8`/`.ts` segments.
- **Pros:** Adaptive bitrate switching for variable bandwidth.
- **Cons:** Massive CPU/time overhead per upload; explicitly outside `docs/project-plan.md` Phase 03 capabilities (which specify metadata extraction, thumbnail generation, and streaming without full download).

**Recommendation:** **Option A (API HTTP Byte-Range `206 Partial Content` streaming + `Content-Disposition: attachment` download + thumbnail streaming from S3/MinIO)** — Delivers true progressive streaming with Range seeking, full download support, centralized access/status enforcement, zero memory buffering, and seamless testability against real MinIO in Docker Compose.

**Decision:** A (API Byte-Range `206 Partial Content` streaming + `Content-Disposition: attachment` download)
**Libraries:** @aws-sdk/client-s3

---

## TD-08: Upload Limits, Allowed Video Formats & Access Policy

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** Upload initiation and video endpoints need explicit boundaries for maximum file size (10GB), multipart chunk sizing, allowed MIME types, and authorization (remembering `JwtAuthGuard` is registered globally as `APP_GUARD` in Phase 02).

**Options:**

### Option A: Strict Allowlist + 10GB Hard Cap + Owner-Protected Mutations / Public `READY` Playback
- **Size limits:** `MAX_VIDEO_FILE_SIZE_BYTES = 10 * 1024 * 1024 * 1024` (10 GiB = `10737418240` bytes); multipart `partSize` bounded between `5 MiB` (`5242880`) and `100 MiB` (`104857600`), default `10 MiB` (`10485760`), max 10,000 parts per S3 spec.
- **Allowed MIME types:** `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska` (fail-fast at upload initiation; FFprobe in the worker verifies the actual media streams post-upload).
- **Presigned URL TTL:** 1 hour (`3600` seconds), configurable via `STORAGE_PRESIGNED_URL_EXPIRES_IN`.
- **Authorization:** Upload initiation, part URL generation, upload completion, upload abort, and owner video lookup require JWT authentication (`JwtAuthGuard`) + channel ownership check (`video.channel_id === userChannel.id`). Public playback endpoints (`GET /videos/:shortCode`, `/stream`, `/download`, `/thumbnail`) are decorated with `@Public()` and serve `READY` videos only (returning `404` / domain error if not `READY`, consistent with anonymous watching in `docs/project-plan.md`).
- **Pros:** Prevents abusing storage with arbitrary/oversized files; honors global default-protected JWT guard and anonymous video watching principle; aligns cleanly with S3 multipart constraints.
- **Cons:** Adding new video containers later requires appending to the MIME allowlist.

### Option B: Accept Any `video/*` MIME Type and Rely Solely on Worker FFprobe Validation
- Accepts any `video/*` string at initiation and lets the worker reject unsupported files.
- **Pros:** Slightly more flexible for exotic formats.
- **Cons:** Allows uploading gigabytes of unsupported files before failing asynchronously.

**Recommendation:** **Option A (Strict MIME allowlist + 10GB cap + owner-protected upload mutations + `@Public()` `READY` playback)** — Fails fast before storage consumption, respects S3 multipart specs (5 MiB minimum part size), and matches StreamTube's core rule ("anonymous users can watch freely; authenticated users upload/manage").

**Decision:** A (Strict MIME allowlist + 10GB cap + owner-protected upload mutations + `@Public()` READY playback)
**Libraries:** —

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|----------------|--------|
| TD-01 | Backend | Message Queue Technology | Option A (BullMQ + Redis) | A |
| TD-02 | Backend | Object Storage SDK, Bucket Layout & Presigned Endpoint Strategy | Option A (AWS SDK v3 + single bucket + dual endpoint) | A |
| TD-03 | Cross-layer | Large Video Upload Strategy (up to 10GB) | Option A (S3 Multipart Upload with Presigned Part URLs) | A |
| TD-04 | Backend | Video Lifecycle State Machine & Failure Handling | Option A (4-State Enum: DRAFT → PROCESSING → READY \| FAILED) | A |
| TD-05 | Backend | Video Worker Runtime Architecture & FFmpeg Integration | Option A (Dedicated NestJS Worker container + native `execFile` ffmpeg/ffprobe) | A |
| TD-06 | Cross-layer | Unique Short Video URL Identifier Strategy | Option A (11-char URL-safe `node:crypto` + UNIQUE index + retry) | A |
| TD-07 | Cross-layer | Video Streaming & Download Delivery Strategy | Option A (API Byte-Range `206` streaming + `attachment` download) | A |
| TD-08 | Backend | Upload Limits, Allowed Video Formats & Access Policy | Option A (Strict MIME allowlist + 10GB cap + owner-protected mutations) | A |
