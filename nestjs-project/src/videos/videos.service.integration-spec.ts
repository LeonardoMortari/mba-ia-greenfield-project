import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import {
  type ProcessVideoJobData,
  VIDEO_JOB_DEFAULT_OPTIONS,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';
import { VideosService } from './videos.service';

describe('VideosService (integration — real Postgres + MinIO + Redis/BullMQ)', () => {
  let dataSource: DataSource;
  let moduleRef: TestingModule;
  let videosService: VideosService;
  let channelsService: ChannelsService;
  let storageService: StorageService;
  let videoQueue: Queue<ProcessVideoJobData>;
  let userRepo: Repository<User>;
  let videoRepo: Repository<Video>;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    dataSource = createTestDataSource([
      User,
      Channel,
      RefreshToken,
      VerificationToken,
      Video,
    ]);
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    videoRepo = dataSource.getRepository(Video);
    channelsService = new ChannelsService(dataSource);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        BullModule.forRootAsync({
          imports: [ConfigModule],
          inject: [queueConfig.KEY],
          useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
            connection: {
              host: cfg.redisHost,
              port: cfg.redisPort,
              maxRetriesPerRequest: null,
            },
          }),
        }),
        BullModule.registerQueue({
          name: VIDEO_PROCESSING_QUEUE,
          defaultJobOptions: VIDEO_JOB_DEFAULT_OPTIONS,
        }),
        StorageModule,
      ],
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepo },
        { provide: ChannelsService, useValue: channelsService },
      ],
    }).compile();

    await moduleRef.init();
    videosService = moduleRef.get(VideosService);
    storageService = moduleRef.get(StorageService);
    videoQueue = moduleRef.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 20_000);

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await videoQueue.obliterate({ force: true }).catch(() => undefined);
    await moduleRef.close();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await videoQueue.obliterate({ force: true }).catch(() => undefined);
  });

  async function createUserWithChannel(email: string): Promise<User> {
    const user = await userRepo.save(
      userRepo.create({ email, password: 'hash' }),
    );
    await channelsService.createChannel(user.id, email);
    return user;
  }

  it('orchestrates initiate → presigned PUT to MinIO → complete → PROCESSING + BullMQ job', async () => {
    const user = await createUserWithChannel('vid_int_1@example.com');
    const body = Buffer.from('synthetic-video-payload-bytes');

    const init = await videosService.initiateUpload(user.id, {
      title: 'Integration Upload',
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      fileSize: body.length,
    });
    expect(init.status).toBe(VideoStatus.DRAFT);

    const draftRow = await videoRepo.findOneByOrFail({ id: init.videoId });
    createdKeys.push(draftRow.storage_key);
    expect(draftRow.status).toBe(VideoStatus.DRAFT);
    expect(draftRow.upload_id).toBe(init.uploadId);

    const signed = await videosService.getUploadPartUrls(
      user.id,
      init.videoId,
      [1],
    );
    expect(signed.parts).toHaveLength(1);

    const putRes = await fetch(signed.parts[0].url, {
      method: 'PUT',
      body,
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag')!;

    const completed = await videosService.completeUpload(
      user.id,
      init.videoId,
      [{ partNumber: 1, etag }],
    );
    expect(completed.status).toBe(VideoStatus.PROCESSING);

    const processingRow = await videoRepo.findOneByOrFail({ id: init.videoId });
    expect(processingRow.status).toBe(VideoStatus.PROCESSING);
    expect(processingRow.upload_id).toBeNull();

    const job = await videoQueue.getJob(`process-video-${init.videoId}`);
    expect(job).toBeDefined();
    expect(job!.data).toEqual({
      videoId: init.videoId,
      storageKey: draftRow.storage_key,
    });
  });

  it('aborts an incomplete DRAFT upload and removes the DB row', async () => {
    const user = await createUserWithChannel('vid_int_2@example.com');
    const init = await videosService.initiateUpload(user.id, {
      title: 'Cancelled Upload',
      filename: 'cancel.mp4',
      contentType: 'video/mp4',
      fileSize: 1024,
    });

    await videosService.abortUpload(user.id, init.videoId);

    const remaining = await videoRepo.findOneBy({ id: init.videoId });
    expect(remaining).toBeNull();
  });
});
