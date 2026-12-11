import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../../storage/storage.service';
import { Video, VideoStatus } from '../entities/video.entity';
import { FfmpegService } from '../ffmpeg.service';
import {
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../videos.constants';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId } = job.data;
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });

    if (!video) {
      this.logger.warn(`Video ${videoId} not found — skipping job ${job.id}`);
      return;
    }

    if (video.status === VideoStatus.READY) {
      this.logger.log(`Video ${videoId} already READY — skipping idempotently`);
      return;
    }

    const presignedInputUrl =
      await this.storageService.getInternalPresignedGetUrl(video.storage_key);

    const probeResult = await this.ffmpegService.probe(presignedInputUrl);
    const thumbnailBuffer = await this.ffmpegService.generateThumbnail(
      presignedInputUrl,
      probeResult.durationSeconds,
    );

    const thumbnailKey = `thumbnails/${video.channel_id}/${video.id}/thumb.jpg`;
    await this.storageService.putObjectBuffer(
      thumbnailKey,
      thumbnailBuffer,
      'image/jpeg',
    );

    await this.videoRepository.update(
      { id: video.id },
      {
        status: VideoStatus.READY,
        duration_seconds: probeResult.durationSeconds,
        metadata: probeResult.metadata,
        thumbnail_key: thumbnailKey,
        error_message: null,
      },
    );

    this.logger.log(
      `Video ${video.id} (${video.short_code}) processed successfully (${probeResult.durationSeconds}s)`,
    );
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    err: Error,
  ): Promise<void> {
    if (!job) {
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      this.logger.warn(
        `Video job ${job.id} attempt ${job.attemptsMade}/${maxAttempts} failed: ${err.message}`,
      );
      return;
    }

    const errorMessage = (
      err.message || 'Unknown video processing error'
    ).slice(0, 1000);
    await this.videoRepository.update(
      { id: job.data.videoId },
      {
        status: VideoStatus.FAILED,
        error_message: errorMessage,
      },
    );

    this.logger.error(
      `Video ${job.data.videoId} permanently FAILED after ${job.attemptsMade} attempt(s): ${errorMessage}`,
    );
  }
}
