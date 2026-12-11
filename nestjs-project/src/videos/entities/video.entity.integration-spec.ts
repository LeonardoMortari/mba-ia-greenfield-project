import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video Entity (integration)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createOwnerChannel(suffix: string): Promise<Channel> {
    const user = await userRepo.save(
      userRepo.create({
        email: `video_ent_${suffix}@example.com`,
        password: 'hashed-password',
      }),
    );
    return channelRepo.save(
      channelRepo.create({
        name: `Channel ${suffix}`,
        nickname: `ch_vid_${suffix}`,
        user_id: user.id,
      }),
    );
  }

  it('persists a video with DRAFT default status, nullable fields, and bigint file_size', async () => {
    const channel = await createOwnerChannel('1');
    const tenGbBytes = 10 * 1024 * 1024 * 1024;

    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        title: 'Large Upload Test',
        short_code: 'aB3_xY9-kL2',
        storage_key: `videos/${channel.id}/test/original.mp4`,
        upload_id: 'upload-123',
        file_size: tenGbBytes,
        mime_type: 'video/mp4',
      }),
    );

    const found = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.file_size).toBe(tenGbBytes);
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration_seconds).toBeNull();
    expect(found.metadata).toBeNull();
    expect(found.error_message).toBeNull();
    expect(found.created_at).toBeInstanceOf(Date);
    expect(found.updated_at).toBeInstanceOf(Date);
  });

  it('enforces UNIQUE constraint on short_code', async () => {
    const channel = await createOwnerChannel('2');

    await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        title: 'First Video',
        short_code: 'uniqueCode1',
        storage_key: `videos/${channel.id}/v1/original.mp4`,
        file_size: 1024,
        mime_type: 'video/mp4',
      }),
    );

    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: channel.id,
          title: 'Second Video',
          short_code: 'uniqueCode1',
          storage_key: `videos/${channel.id}/v2/original.mp4`,
          file_size: 2048,
          mime_type: 'video/mp4',
        }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('enforces foreign key constraint on channel_id', async () => {
    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: '00000000-0000-0000-0000-000000000000',
          title: 'Orphan Video',
          short_code: 'orphanCode1',
          storage_key: 'videos/none/v1/original.mp4',
          file_size: 1024,
          mime_type: 'video/mp4',
        }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('persists READY state with JSONB metadata and duration', async () => {
    const channel = await createOwnerChannel('3');

    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        title: 'Processed Video',
        short_code: 'readyCode01',
        status: VideoStatus.READY,
        storage_key: `videos/${channel.id}/v3/original.mp4`,
        thumbnail_key: `thumbnails/${channel.id}/v3/thumb.jpg`,
        upload_id: null,
        file_size: 512000,
        mime_type: 'video/mp4',
        duration_seconds: 12.5,
        metadata: {
          width: 1920,
          height: 1080,
          videoCodec: 'h264',
          audioCodec: 'aac',
          bitrate: 2500000,
          formatName: 'mov,mp4',
          frameRate: '30/1',
        },
      }),
    );

    const found = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.READY);
    expect(found.duration_seconds).toBe(12.5);
    expect(found.metadata).toEqual({
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      audioCodec: 'aac',
      bitrate: 2500000,
      formatName: 'mov,mp4',
      frameRate: '30/1',
    });
  });
});
