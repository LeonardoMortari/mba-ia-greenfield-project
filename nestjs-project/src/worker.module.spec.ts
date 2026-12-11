import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { StorageService } from './storage/storage.service';
import { Video } from './videos/entities/video.entity';
import { FfmpegService } from './videos/ffmpeg.service';
import { VIDEO_PROCESSING_QUEUE } from './videos/videos.constants';
import { VideoProcessingProcessor } from './videos/worker/video-processing.processor';

describe('WorkerModule wiring (unit)', () => {
  it('resolves FfmpegService and VideoProcessingProcessor with DI', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        FfmpegService,
        VideoProcessingProcessor,
        {
          provide: getRepositoryToken(Video),
          useValue: { findOne: jest.fn(), update: jest.fn() },
        },
        {
          provide: StorageService,
          useValue: {
            getInternalPresignedGetUrl: jest.fn(),
            putObjectBuffer: jest.fn(),
          },
        },
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: { add: jest.fn() },
        },
      ],
    }).compile();

    expect(moduleRef.get(FfmpegService)).toBeInstanceOf(FfmpegService);
    expect(moduleRef.get(VideoProcessingProcessor)).toBeInstanceOf(
      VideoProcessingProcessor,
    );
  });
});
