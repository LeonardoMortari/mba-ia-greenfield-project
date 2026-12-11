import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  MAX_VIDEO_FILE_SIZE_BYTES,
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/videos.constants';

const execFileAsync = promisify(execFile);

interface InitiateResponseBody {
  videoId: string;
  shortCode: string;
  status: string;
  uploadId: string;
  partSize: number;
  totalParts: number;
  maxFileSizeBytes: number;
}

interface PartUrlsResponseBody {
  uploadId: string;
  expiresIn: number;
  parts: { partNumber: number; url: string }[];
}

interface VideoResponseBody {
  id: string;
  shortCode: string;
  status: VideoStatus;
  durationSeconds: number | null;
  metadata: {
    width: number;
    height: number;
    videoCodec: string | null;
  } | null;
  errorMessage?: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  thumbnailUrl: string | null;
}

interface ErrorResponseBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

async function waitForVideoTerminalStatus(
  app: INestApplication<App>,
  token: string,
  videoId: string,
  timeoutMs = 25_000,
): Promise<VideoResponseBody> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app.getHttpServer())
      .get(`/videos/mine/${videoId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const body = res.body as VideoResponseBody;
    if (
      body.status === VideoStatus.READY ||
      body.status === VideoStatus.FAILED
    ) {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(
    `Timed out waiting for video ${videoId} to reach READY/FAILED`,
  );
}

describe('Videos (e2e — real Postgres + MinIO + Redis + FFmpeg Worker)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storageService: StorageService;
  let videoQueue: Queue<ProcessVideoJobData>;
  let throttlerStorage: ThrottlerStorageService;
  let tempDir: string;
  let sampleMp4: Buffer;
  const createdStorageKeys: string[] = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'streamtube-e2e-videos-'));
    const samplePath = join(tempDir, 'sample.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      samplePath,
    ]);
    sampleMp4 = readFileSync(samplePath);

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storageService = moduleFixture.get(StorageService);
    videoQueue = moduleFixture.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30_000);

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function registerAndLogin(email: string): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as {
        mailService: {
          sendConfirmationEmail: (...args: unknown[]) => Promise<void>;
        };
      }
    ).mailService;
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockResolvedValueOnce(undefined);

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password: 'password123' })
      .expect(201);

    await dataSource
      .getRepository(User)
      .update({ email }, { is_confirmed: true });

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: 'password123' })
      .expect(200);

    return (loginRes.body as { access_token: string }).access_token;
  }

  it('rejects unauthenticated upload initiation with 401', async () => {
    await request(app.getHttpServer())
      .post('/videos/uploads')
      .send({
        title: 'No Auth',
        filename: 'a.mp4',
        contentType: 'video/mp4',
        fileSize: 1024,
      })
      .expect(401);
  });

  it('rejects >10GB fileSize and unsupported MIME types via ValidationPipe', async () => {
    const token = await registerAndLogin('limits@example.com');

    const overRes = await request(app.getHttpServer())
      .post('/videos/uploads')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Oversized',
        filename: 'huge.mp4',
        contentType: 'video/mp4',
        fileSize: MAX_VIDEO_FILE_SIZE_BYTES + 1,
      })
      .expect(400);
    expect((overRes.body as ErrorResponseBody).error).toBe('VALIDATION_ERROR');

    const mimeRes = await request(app.getHttpServer())
      .post('/videos/uploads')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Bad Format',
        filename: 'file.txt',
        contentType: 'text/plain',
        fileSize: 1024,
      })
      .expect(400);
    expect((mimeRes.body as ErrorResponseBody).error).toBe('VALIDATION_ERROR');
  });

  it('completes full lifecycle: initiate (DRAFT) → MinIO PUT → complete (PROCESSING) → worker (READY) → stream 206 → download → thumbnail', async () => {
    const token = await registerAndLogin('creator@example.com');

    // 1. Initiate upload (auto pre-registers DRAFT with unique shortCode)
    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'StreamTube Demo Video',
        filename: 'demo.mp4',
        contentType: 'video/mp4',
        fileSize: sampleMp4.length,
      })
      .expect(201);

    const init = initRes.body as InitiateResponseBody;
    expect(init.status).toBe(VideoStatus.DRAFT);
    expect(init.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(init.totalParts).toBe(1);

    // Public lookup while DRAFT must return 409 VIDEO_NOT_READY
    const notReadyRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}`)
      .expect(409);
    expect((notReadyRes.body as ErrorResponseBody).error).toBe(
      'VIDEO_NOT_READY',
    );

    // 2. Get presigned part URL and PUT bytes directly to MinIO
    const partUrlsRes = await request(app.getHttpServer())
      .post(`/videos/${init.videoId}/uploads/parts/urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ partNumbers: [1] })
      .expect(200);

    const partUrls = partUrlsRes.body as PartUrlsResponseBody;
    expect(partUrls.parts).toHaveLength(1);

    const putRes = await fetch(partUrls.parts[0].url, {
      method: 'PUT',
      body: new Uint8Array(sampleMp4),
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag')!;

    // 3. Complete multipart upload → transitions to PROCESSING & enqueues job
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${init.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: [{ partNumber: 1, etag }] })
      .expect(202);
    expect((completeRes.body as { status: string }).status).toBe(
      VideoStatus.PROCESSING,
    );

    // 4. Wait for the dedicated video-worker container to finish FFmpeg processing
    const processed = await waitForVideoTerminalStatus(
      app,
      token,
      init.videoId,
    );
    expect(processed.status).toBe(VideoStatus.READY);
    expect(processed.durationSeconds).toBeGreaterThanOrEqual(1.8);
    expect(processed.metadata?.width).toBe(320);
    expect(processed.metadata?.height).toBe(240);
    expect(processed.metadata?.videoCodec).toBe('h264');
    expect(processed.streamUrl).toBe(`/videos/${init.shortCode}/stream`);
    expect(processed.downloadUrl).toBe(`/videos/${init.shortCode}/download`);
    expect(processed.thumbnailUrl).toBe(`/videos/${init.shortCode}/thumbnail`);

    const dbVideo = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: init.videoId });
    createdStorageKeys.push(dbVideo.storage_key);
    if (dbVideo.thumbnail_key) {
      createdStorageKeys.push(dbVideo.thumbnail_key);
    }

    // 5. Public metadata endpoint (anonymous access)
    const publicRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}`)
      .expect(200);
    expect((publicRes.body as VideoResponseBody).shortCode).toBe(
      init.shortCode,
    );

    // 6. Byte-Range streaming (206 Partial Content without downloading full file)
    const rangeRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}/stream`)
      .set('Range', 'bytes=0-1023')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(206);

    expect(rangeRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeRes.headers['content-range']).toBe(
      `bytes 0-1023/${sampleMp4.length}`,
    );
    expect(rangeRes.headers['content-length']).toBe('1024');
    expect((rangeRes.body as Buffer).equals(sampleMp4.subarray(0, 1024))).toBe(
      true,
    );

    // 7. Invalid range returns 416 Range Not Satisfiable
    const invalidRangeRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}/stream`)
      .set('Range', `bytes=${sampleMp4.length + 100}-${sampleMp4.length + 200}`)
      .expect(416);
    expect(invalidRangeRes.headers['content-range']).toBe(
      `bytes */${sampleMp4.length}`,
    );

    // 8. Video download endpoint returns attachment with exact bytes
    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}/download`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(downloadRes.headers['content-disposition']).toContain('attachment');
    expect(downloadRes.headers['content-disposition']).toContain('.mp4');
    expect((downloadRes.body as Buffer).equals(sampleMp4)).toBe(true);

    // 9. Thumbnail endpoint returns real JPEG bytes (0xFF 0xD8 SOI)
    const thumbRes = await request(app.getHttpServer())
      .get(`/videos/${init.shortCode}/thumbnail`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(thumbRes.headers['content-type']).toBe('image/jpeg');
    const thumbBuf = thumbRes.body as Buffer;
    expect(thumbBuf.length).toBeGreaterThan(500);
    expect(thumbBuf[0]).toBe(0xff);
    expect(thumbBuf[1]).toBe(0xd8);
  }, 40_000);

  it('enforces ownership (403) and supports aborting a DRAFT upload (204)', async () => {
    const ownerToken = await registerAndLogin('owner_a@example.com');
    const otherToken = await registerAndLogin('other_b@example.com');

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'Private Draft',
        filename: 'draft.mp4',
        contentType: 'video/mp4',
        fileSize: 2048,
      })
      .expect(201);

    const { videoId } = initRes.body as InitiateResponseBody;

    // Another user cannot request part URLs or abort
    await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/parts/urls`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ partNumbers: [1] })
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/videos/${videoId}/uploads`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(403);

    // Owner aborts cleanly
    await request(app.getHttpServer())
      .delete(`/videos/${videoId}/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);

    await request(app.getHttpServer())
      .get(`/videos/mine/${videoId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(404);
  });

  it('transitions video to FAILED when worker processes a corrupt file', async () => {
    const token = await registerAndLogin('corrupt@example.com');
    const corruptBytes = Buffer.from('not-a-valid-mp4-binary-stream');

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Corrupt Upload',
        filename: 'corrupt.mp4',
        contentType: 'video/mp4',
        fileSize: corruptBytes.length,
      })
      .expect(201);

    const init = initRes.body as InitiateResponseBody;

    const partUrlsRes = await request(app.getHttpServer())
      .post(`/videos/${init.videoId}/uploads/parts/urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ partNumbers: [1] })
      .expect(200);

    const putRes = await fetch(
      (partUrlsRes.body as PartUrlsResponseBody).parts[0].url,
      {
        method: 'PUT',
        body: new Uint8Array(corruptBytes),
      },
    );
    const etag = putRes.headers.get('etag')!;

    await request(app.getHttpServer())
      .post(`/videos/${init.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: [{ partNumber: 1, etag }] })
      .expect(202);

    const failed = await waitForVideoTerminalStatus(
      app,
      token,
      init.videoId,
      30_000,
    );
    expect(failed.status).toBe(VideoStatus.FAILED);
    expect(failed.errorMessage).toBeTruthy();

    const dbVideo = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: init.videoId });
    createdStorageKeys.push(dbVideo.storage_key);
    await videoQueue.clean(0, 100, 'failed').catch(() => undefined);
  }, 40_000);
});
