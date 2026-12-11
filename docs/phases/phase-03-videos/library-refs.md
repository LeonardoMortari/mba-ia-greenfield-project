---
libs:
  "@nestjs/bullmq":
    version: "^11.0.5"
    source: "official NestJS docs (docs.nestjs.com/techniques/queues) & @nestjs/bullmq v11"
    fetched_at: "2026-12-10T23:11:00Z"
  bullmq:
    version: "^5.81.6"
    source: "official BullMQ docs (docs.bullmq.io)"
    fetched_at: "2026-12-10T23:11:00Z"
  ioredis:
    version: "^5.11.1"
    source: "official BullMQ / ioredis connection docs"
    fetched_at: "2026-12-10T23:11:00Z"
  "@aws-sdk/client-s3":
    version: "^3.1189.0"
    source: "official AWS SDK for JavaScript v3 docs (docs.aws.amazon.com/AWSJavaScriptSDK/v3)"
    fetched_at: "2026-12-10T23:11:00Z"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1189.0"
    source: "official AWS SDK v3 S3 Request Presigner docs"
    fetched_at: "2026-12-10T23:11:00Z"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-10T23:37:23.298Z"
---

# phase-03-videos — Library References

Distilled official API references for libraries newly introduced in Phase 03 (`phase-03-videos/TD-01`, `TD-02`, `TD-03`, `TD-05`, `TD-07`).

---

## `@nestjs/bullmq` + `bullmq` + `ioredis`

**Maps to:** `phase-03-videos/TD-01`, `phase-03-videos/TD-05`
**Compatibility:** `@nestjs/bullmq@^11` matches `@nestjs/core@^11.0.1` on Node.js 20+. Pairs with `bullmq@^5` and Redis 7 (`redis:7-alpine`).

### Module Registration (Async with `registerAs` config)

```typescript
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';

BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: {
      host: cfg.redisHost,
      port: cfg.redisPort,
      maxRetriesPerRequest: null, // required by BullMQ blocking commands
    },
  }),
});

BullModule.registerQueue({
  name: VIDEO_PROCESSING_QUEUE,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: false,
  },
});
```

### Producer (API Process)

```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

constructor(
  @InjectQueue(VIDEO_PROCESSING_QUEUE)
  private readonly videoQueue: Queue<ProcessVideoJobData>,
) {}

await this.videoQueue.add(
  PROCESS_VIDEO_JOB,
  { videoId: video.id, storageKey: video.storage_key },
  { jobId: `process-video-${video.id}` }, // idempotency key
);
```

### Consumer / Worker (Separate Container Process)

```typescript
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    // Runs inside dedicated video-worker container (NestFactory.createApplicationContext)
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<ProcessVideoJobData> | undefined, err: Error): Promise<void> {
    // Only mark FAILED in DB when all retry attempts are exhausted
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      // persist VideoStatus.FAILED + error_message
    }
  }
}
```

### Key Pitfalls
- **Worker isolation:** Only register `VideoProcessingProcessor` in `WorkerModule` (loaded by `src/worker.ts`), NOT in `AppModule` (API process), so the HTTP API only produces jobs and never executes FFmpeg in-process.
- **Shutdown:** In tests and worker `onModuleDestroy`, close the Nest application/context cleanly (`await app.close()`) so BullMQ Redis connections do not leave Jest open handles.
- **Queue cleanup in tests:** Use `await queue.obliterate({ force: true })` or `await queue.drain()` + `clean()` between integration tests.

---

## `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`

**Maps to:** `phase-03-videos/TD-02`, `phase-03-videos/TD-03`, `phase-03-videos/TD-07`
**Compatibility:** AWS SDK v3 (`^3.x`), CommonJS/ESM dual support, full TypeScript typings, compatible with MinIO S3 API.

### Client Initialization (MinIO + S3 Parity)

```typescript
import { S3Client } from '@aws-sdk/client-s3';

// Internal client for container-to-container calls (http://minio:9000)
const internalClient = new S3Client({
  region: cfg.region,
  endpoint: cfg.endpoint,
  credentials: {
    accessKeyId: cfg.accessKey,
    secretAccessKey: cfg.secretKey,
  },
  forcePathStyle: cfg.forcePathStyle, // true for MinIO
});

// Public signing client for presigned URLs returned to clients
const presignClient = new S3Client({
  region: cfg.region,
  endpoint: cfg.publicEndpoint,
  credentials: {
    accessKeyId: cfg.accessKey,
    secretAccessKey: cfg.secretKey,
  },
  forcePathStyle: cfg.forcePathStyle,
});
```

### Multipart Upload Lifecycle (10GB Support)

```typescript
import {
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// 1. Initiate
const { UploadId } = await internalClient.send(
  new CreateMultipartUploadCommand({
    Bucket: bucket,
    Key: key,
    ContentType: contentType,
  }),
);

// 2. Presigned URL per part (signed with presignClient)
const url = await getSignedUrl(
  presignClient,
  new UploadPartCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  }),
  { expiresIn: presignedUrlExpiresIn },
);

// 3. Complete (parts MUST be sorted ascending by PartNumber; ETags preserved)
await internalClient.send(
  new CompleteMultipartUploadCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: parts
        .slice()
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
    },
  }),
);

// 4. Abort
await internalClient.send(
  new AbortMultipartUploadCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
  }),
);
```

### Object Retrieval, Range Streaming & Thumbnail Upload

```typescript
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';

// Byte-range stream for HTTP 206 Partial Content
const res = await internalClient.send(
  new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    Range: `bytes=${start}-${end}`,
  }),
);
const stream = res.Body as Readable;

// Upload generated thumbnail buffer
await internalClient.send(
  new PutObjectCommand({
    Bucket: bucket,
    Key: thumbnailKey,
    Body: jpegBuffer,
    ContentType: 'image/jpeg',
  }),
);
```

### Key Pitfalls
- **`forcePathStyle: true`:** Required for MinIO so URLs use `http://minio:9000/bucket/key` rather than virtual-hosted `http://bucket.minio:9000/key`.
- **Single-part multipart uploads:** S3/MinIO allows a 1-part multipart upload of any size (>0 bytes). The 5 MiB minimum part size only applies to non-final parts (`partNumber < totalParts`).
- **ETag quotes:** MinIO/S3 returns `ETag` wrapped in quotes (`"abc123"`). Preserve or normalize consistently when passing `ETag` to `CompleteMultipartUploadCommand`.
- **Client cleanup:** Call `client.destroy()` on `onModuleDestroy()` to release keep-alive HTTP sockets and prevent Jest open handles.

---

## Native `node:child_process` (`execFile`) for `ffprobe` / `ffmpeg`

**Maps to:** `phase-03-videos/TD-05`
**Note:** `fluent-ffmpeg` is officially archived and deprecated; system `ffmpeg`/`ffprobe` binaries installed in the worker Docker image are invoked directly via `execFile` (no shell spawned, preventing command injection).

```typescript
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Metadata extraction via ffprobe (reads directly from internal presigned GET URL via HTTP Range)
const { stdout } = await execFileAsync(
  'ffprobe',
  ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputUrl],
  { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
);

// Thumbnail frame extraction via ffmpeg (piped to stdout buffer as MJPEG)
const { stdout: thumbBuf } = await execFileAsync(
  'ffmpeg',
  [
    '-ss', String(seekSeconds),
    '-i', inputUrl,
    '-frames:v', '1',
    '-q:v', '2',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ],
  { encoding: 'buffer', timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
);
```
