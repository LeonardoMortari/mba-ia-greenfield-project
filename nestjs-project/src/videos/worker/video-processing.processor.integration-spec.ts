import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import storageConfig from '../../config/storage.config';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from '../entities/video.entity';
import { FfmpegService } from '../ffmpeg.service';
import type { ProcessVideoJobData } from '../videos.constants';
import { VideoProcessingProcessor } from './video-processing.processor';

const execFileAsync = promisify(execFile);

describe('VideoProcessingProcessor (integration — real Postgres + MinIO + FFmpeg)', () => {
  let dataSource: DataSource;
  let moduleRef: TestingModule;
  let processor: VideoProcessingProcessor;
  let storageService: StorageService;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;
  let tempDir: string;
  let sampleMp4: Buffer;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'streamtube-worker-int-'));
    const samplePath = join(tempDir, 'sample.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1.5:size=320x240:rate=25',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      samplePath,
    ]);
    sampleMp4 = readFileSync(samplePath);

    dataSource = createTestDataSource([
      User,
      Channel,
      RefreshToken,
      VerificationToken,
      Video,
    ]);
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
      providers: [
        FfmpegService,
        VideoProcessingProcessor,
        {
          provide: getRepositoryToken(Video),
          useValue: videoRepo,
        },
      ],
    }).compile();

    await moduleRef.init();
    processor = moduleRef.get(VideoProcessingProcessor);
    storageService = moduleRef.get(StorageService);
  }, 30_000);

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await moduleRef.close();
    await dataSource.destroy();
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createVideoRecord(
    suffix: string,
    payload: Buffer,
  ): Promise<Video> {
    const user = await userRepo.save(
      userRepo.create({
        email: `worker_int_${suffix}@example.com`,
        password: 'hash',
      }),
    );
    const channel = await channelRepo.save(
      channelRepo.create({
        name: `WorkerCh${suffix}`,
        nickname: `worker_ch_${suffix}`,
        user_id: user.id,
      }),
    );

    const storageKey = `videos/${channel.id}/test-${suffix}/original.mp4`;
    createdKeys.push(storageKey);
    await storageService.putObjectBuffer(storageKey, payload, 'video/mp4');

    return videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        title: `Worker Video ${suffix}`,
        short_code: `wrkCode000${suffix}`,
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
        file_size: payload.length,
        mime_type: 'video/mp4',
      }),
    );
  }

  it('processes a real uploaded MP4 into READY with metadata and thumbnail in MinIO', async () => {
    const video = await createVideoRecord('1', sampleMp4);

    await processor.process({
      id: 'int-job-1',
      data: { videoId: video.id, storageKey: video.storage_key },
      attemptsMade: 1,
      opts: { attempts: 1 },
    } as Job<ProcessVideoJobData>);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.READY);
    expect(updated.duration_seconds).toBeGreaterThanOrEqual(1.0);
    expect(updated.metadata?.width).toBe(320);
    expect(updated.metadata?.height).toBe(240);
    expect(updated.thumbnail_key).toBe(
      `thumbnails/${video.channel_id}/${video.id}/thumb.jpg`,
    );
    expect(updated.error_message).toBeNull();

    createdKeys.push(updated.thumbnail_key!);
    const thumbHead = await storageService.headObject(updated.thumbnail_key!);
    expect(thumbHead.contentLength).toBeGreaterThan(500);
  });

  it('marks video FAILED with error_message when processing a corrupt file', async () => {
    const video = await createVideoRecord('2', Buffer.from('corrupt-bytes'));
    const job = {
      id: 'int-job-2',
      data: { videoId: video.id, storageKey: video.storage_key },
      attemptsMade: 1,
      opts: { attempts: 1 },
    } as Job<ProcessVideoJobData>;

    let caughtError: Error | undefined;
    try {
      await processor.process(job);
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeDefined();
    await processor.onFailed(job, caughtError!);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.FAILED);
    expect(updated.error_message).toBeTruthy();
  });
});
