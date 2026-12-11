import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ChannelsService } from '../channels/channels.service';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from './videos.constants';
import { VideosController } from './videos.controller';
import { VideosService } from './videos.service';

describe('VideosModule wiring (unit)', () => {
  it('compiles VideosController and VideosService with DI', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [VideosController],
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: {} },
        { provide: ChannelsService, useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: {} },
      ],
    }).compile();

    expect(moduleRef.get(VideosController)).toBeInstanceOf(VideosController);
    expect(moduleRef.get(VideosService)).toBeInstanceOf(VideosService);
  });
});
