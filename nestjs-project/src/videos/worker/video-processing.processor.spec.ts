import type { Job } from 'bullmq';
import type { Repository } from 'typeorm';
import type { StorageService } from '../../storage/storage.service';
import { Video, VideoStatus } from '../entities/video.entity';
import type { FfmpegService } from '../ffmpeg.service';
import type { ProcessVideoJobData } from '../videos.constants';
import { VideoProcessingProcessor } from './video-processing.processor';

function createJob(
  overrides: Partial<Job<ProcessVideoJobData>> = {},
): Job<ProcessVideoJobData> {
  return {
    id: 'job-1',
    data: {
      videoId: 'vid-1',
      storageKey: 'videos/ch-1/vid-1/original.mp4',
    },
    attemptsMade: 1,
    opts: { attempts: 3 },
    ...overrides,
  } as Job<ProcessVideoJobData>;
}

describe('VideoProcessingProcessor (unit)', () => {
  let processor: VideoProcessingProcessor;
  let videoRepo: jest.Mocked<Pick<Repository<Video>, 'findOne' | 'update'>>;
  let storageService: jest.Mocked<
    Pick<StorageService, 'getInternalPresignedGetUrl' | 'putObjectBuffer'>
  >;
  let ffmpegService: jest.Mocked<
    Pick<FfmpegService, 'probe' | 'generateThumbnail'>
  >;

  beforeEach(() => {
    videoRepo = {
      findOne: jest.fn(),
      update: jest.fn(),
    };
    storageService = {
      getInternalPresignedGetUrl: jest.fn(),
      putObjectBuffer: jest.fn(),
    };
    ffmpegService = {
      probe: jest.fn(),
      generateThumbnail: jest.fn(),
    };

    processor = new VideoProcessingProcessor(
      videoRepo as unknown as Repository<Video>,
      storageService as unknown as StorageService,
      ffmpegService as unknown as FfmpegService,
    );
  });

  it('skips silently when video record does not exist', async () => {
    videoRepo.findOne.mockResolvedValue(null);

    await processor.process(createJob());

    expect(storageService.getInternalPresignedGetUrl).not.toHaveBeenCalled();
    expect(videoRepo.update).not.toHaveBeenCalled();
  });

  it('skips idempotently when video is already READY', async () => {
    videoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      status: VideoStatus.READY,
    } as Video);

    await processor.process(createJob());

    expect(ffmpegService.probe).not.toHaveBeenCalled();
    expect(videoRepo.update).not.toHaveBeenCalled();
  });

  it('probes video, uploads thumbnail, and marks status READY', async () => {
    videoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      channel_id: 'ch-1',
      short_code: 'abc12345678',
      status: VideoStatus.PROCESSING,
      storage_key: 'videos/ch-1/vid-1/original.mp4',
    } as Video);
    storageService.getInternalPresignedGetUrl.mockResolvedValue(
      'http://minio:9000/signed',
    );
    ffmpegService.probe.mockResolvedValue({
      durationSeconds: 10.5,
      metadata: {
        width: 1280,
        height: 720,
        videoCodec: 'h264',
        audioCodec: 'aac',
        bitrate: 1500000,
        formatName: 'mov,mp4',
        frameRate: '30/1',
      },
    });
    const fakeThumb = Buffer.from([0xff, 0xd8, 0xff]);
    ffmpegService.generateThumbnail.mockResolvedValue(fakeThumb);

    await processor.process(createJob());

    expect(storageService.putObjectBuffer).toHaveBeenCalledWith(
      'thumbnails/ch-1/vid-1/thumb.jpg',
      fakeThumb,
      'image/jpeg',
    );
    expect(videoRepo.update).toHaveBeenCalledWith(
      { id: 'vid-1' },
      expect.objectContaining({
        status: VideoStatus.READY,
        duration_seconds: 10.5,
        thumbnail_key: 'thumbnails/ch-1/vid-1/thumb.jpg',
        error_message: null,
      }),
    );
  });

  it('does not mark FAILED on intermediate retry failure', async () => {
    await processor.onFailed(
      createJob({ attemptsMade: 1, opts: { attempts: 3 } }),
      new Error('transient error'),
    );

    expect(videoRepo.update).not.toHaveBeenCalled();
  });

  it('marks video FAILED with error_message when all retries are exhausted', async () => {
    await processor.onFailed(
      createJob({ attemptsMade: 3, opts: { attempts: 3 } }),
      new Error('No video stream found'),
    );

    expect(videoRepo.update).toHaveBeenCalledWith(
      { id: 'vid-1' },
      {
        status: VideoStatus.FAILED,
        error_message: 'No video stream found',
      },
    );
  });
});
