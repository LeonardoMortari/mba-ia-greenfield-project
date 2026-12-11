import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  type CompletedPartInput,
  StorageService,
} from '../storage/storage.service';
import {
  Video,
  type VideoMetadata,
  VideoStatus,
} from './entities/video.entity';
import {
  ChannelNotFoundException,
  FileSizeLimitExceededException,
  InvalidPartSizeException,
  InvalidVideoFormatException,
  InvalidVideoStatusTransitionException,
  RangeNotSatisfiableException,
  ThumbnailNotFoundException,
  UploadCompletionFailedException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { parseByteRange } from './utils/range.util';
import { generateShortCode } from './utils/short-code.util';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  type AllowedVideoMimeType,
  DEFAULT_PART_SIZE_BYTES,
  MAX_MULTIPART_PARTS,
  MAX_PART_SIZE_BYTES,
  MAX_VIDEO_FILE_SIZE_BYTES,
  MIME_TYPE_EXTENSIONS,
  MIN_PART_SIZE_BYTES,
  PROCESS_VIDEO_JOB,
  type ProcessVideoJobData,
  VIDEO_JOB_DEFAULT_OPTIONS,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const MAX_SHORT_CODE_RETRIES = 5;

export interface InitiateUploadInput {
  title: string;
  filename: string;
  contentType: string;
  fileSize: number;
  partSize?: number;
}

export interface InitiateUploadResult {
  videoId: string;
  shortCode: string;
  status: VideoStatus;
  uploadId: string;
  partSize: number;
  totalParts: number;
  maxFileSizeBytes: number;
}

export interface PresignedPartUrl {
  partNumber: number;
  url: string;
}

export interface PresignedPartUrlsResult {
  uploadId: string;
  expiresIn: number;
  parts: PresignedPartUrl[];
}

export interface CompleteUploadResult {
  videoId: string;
  shortCode: string;
  status: VideoStatus;
}

export interface VideoDetailsResult {
  id: string;
  shortCode: string;
  channelId: string;
  title: string;
  status: VideoStatus;
  fileSize: number;
  mimeType: string;
  durationSeconds: number | null;
  metadata: VideoMetadata | null;
  errorMessage?: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  thumbnailUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VideoStreamResponse {
  statusCode: 200 | 206;
  stream: Readable;
  headers: Record<string, string>;
}

export interface BinaryStreamResponse {
  stream: Readable;
  headers: Record<string, string>;
}

function isAllowedMimeType(value: string): value is AllowedVideoMimeType {
  return (ALLOWED_VIDEO_MIME_TYPES as readonly string[]).includes(value);
}

function isShortCodeUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) {
    return false;
  }
  const pgErr = err as { code?: string; detail?: string; constraint?: string };
  return (
    pgErr.code === PG_UNIQUE_VIOLATION &&
    (pgErr.detail?.includes('short_code') === true ||
      pgErr.constraint?.includes('short_code') === true)
  );
}

function sanitizeDownloadName(title: string): string {
  const cleaned = title
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return cleaned || 'video';
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue<ProcessVideoJobData>,
  ) {}

  async initiateUpload(
    userId: string,
    input: InitiateUploadInput,
  ): Promise<InitiateUploadResult> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    if (!isAllowedMimeType(input.contentType)) {
      throw new InvalidVideoFormatException(input.contentType);
    }

    if (
      !Number.isInteger(input.fileSize) ||
      input.fileSize < 1 ||
      input.fileSize > MAX_VIDEO_FILE_SIZE_BYTES
    ) {
      throw new FileSizeLimitExceededException();
    }

    const partSize = input.partSize ?? DEFAULT_PART_SIZE_BYTES;
    if (!Number.isInteger(partSize) || partSize < 1) {
      throw new InvalidPartSizeException(
        'Part size must be a positive integer',
      );
    }

    const totalParts = Math.ceil(input.fileSize / partSize);
    if (totalParts > 1 && partSize < MIN_PART_SIZE_BYTES) {
      throw new InvalidPartSizeException(
        `Part size must be at least ${MIN_PART_SIZE_BYTES} bytes for multi-part uploads`,
      );
    }
    if (partSize > MAX_PART_SIZE_BYTES) {
      throw new InvalidPartSizeException(
        `Part size must not exceed ${MAX_PART_SIZE_BYTES} bytes`,
      );
    }
    if (totalParts > MAX_MULTIPART_PARTS) {
      throw new InvalidPartSizeException(
        `Total parts (${totalParts}) exceeds S3 limit of ${MAX_MULTIPART_PARTS}`,
      );
    }

    const videoId = randomUUID();
    const ext = MIME_TYPE_EXTENSIONS[input.contentType];
    const storageKey = `videos/${channel.id}/${videoId}/original.${ext}`;

    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      input.contentType,
    );

    try {
      const saved = await this.saveDraftWithUniqueShortCode({
        id: videoId,
        channel_id: channel.id,
        title: input.title.trim(),
        status: VideoStatus.DRAFT,
        storage_key: storageKey,
        thumbnail_key: null,
        upload_id: uploadId,
        file_size: input.fileSize,
        mime_type: input.contentType,
        duration_seconds: null,
        metadata: null,
        error_message: null,
      });

      return {
        videoId: saved.id,
        shortCode: saved.short_code,
        status: saved.status,
        uploadId,
        partSize,
        totalParts,
        maxFileSizeBytes: MAX_VIDEO_FILE_SIZE_BYTES,
      };
    } catch (err) {
      await this.storageService
        .abortMultipartUpload(storageKey, uploadId)
        .catch(() => undefined);
      throw err;
    }
  }

  async getUploadPartUrls(
    userId: string,
    videoId: string,
    partNumbers: number[],
  ): Promise<PresignedPartUrlsResult> {
    const video = await this.loadOwnedDraftVideo(userId, videoId);
    const uploadId = video.upload_id!;

    const uniquePartNumbers = [...new Set(partNumbers)];
    for (const partNumber of uniquePartNumbers) {
      if (
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > MAX_MULTIPART_PARTS
      ) {
        throw new InvalidPartSizeException(
          `Part number ${partNumber} must be between 1 and ${MAX_MULTIPART_PARTS}`,
        );
      }
    }

    const parts = await Promise.all(
      uniquePartNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storageService.getPresignedPartUrl(
          video.storage_key,
          uploadId,
          partNumber,
        ),
      })),
    );

    return {
      uploadId,
      expiresIn: this.storageService.getPresignedUrlExpiresIn(),
      parts,
    };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    parts: CompletedPartInput[],
  ): Promise<CompleteUploadResult> {
    const video = await this.loadOwnedDraftVideo(userId, videoId);
    const uploadId = video.upload_id!;

    try {
      await this.storageService.completeMultipartUpload(
        video.storage_key,
        uploadId,
        parts,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : undefined;
      throw new UploadCompletionFailedException(detail);
    }

    const head = await this.storageService.headObject(video.storage_key);
    if (head.contentLength > MAX_VIDEO_FILE_SIZE_BYTES) {
      await this.storageService
        .deleteObject(video.storage_key)
        .catch(() => undefined);
      throw new FileSizeLimitExceededException();
    }

    const verifiedSize =
      head.contentLength > 0 ? head.contentLength : video.file_size;

    await this.videoRepository.update(
      { id: video.id },
      {
        status: VideoStatus.PROCESSING,
        upload_id: null,
        file_size: verifiedSize,
        error_message: null,
      },
    );

    await this.videoQueue.add(
      PROCESS_VIDEO_JOB,
      {
        videoId: video.id,
        storageKey: video.storage_key,
      },
      {
        ...VIDEO_JOB_DEFAULT_OPTIONS,
        jobId: `process-video-${video.id}`,
      },
    );

    return {
      videoId: video.id,
      shortCode: video.short_code,
      status: VideoStatus.PROCESSING,
    };
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.loadOwnedDraftVideo(userId, videoId);
    const uploadId = video.upload_id!;

    await this.storageService.abortMultipartUpload(video.storage_key, uploadId);
    await this.videoRepository.delete({ id: video.id });
  }

  async getOwnerVideoById(
    userId: string,
    videoId: string,
  ): Promise<VideoDetailsResult> {
    const video = await this.loadOwnedVideo(userId, videoId);
    return this.formatVideoDetails(video, true);
  }

  async getPublicVideoByShortCode(
    shortCode: string,
  ): Promise<VideoDetailsResult> {
    const video = await this.loadReadyVideoByShortCode(shortCode);
    return this.formatVideoDetails(video, false);
  }

  async getVideoStream(
    shortCode: string,
    rangeHeader?: string,
  ): Promise<VideoStreamResponse> {
    const video = await this.loadReadyVideoByShortCode(shortCode);

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, video.file_size);
      if (!parsed) {
        throw new RangeNotSatisfiableException(video.file_size);
      }

      const objectStream = await this.storageService.getObjectStream(
        video.storage_key,
        `bytes=${parsed.start}-${parsed.end}`,
      );

      return {
        statusCode: 206,
        stream: objectStream.stream,
        headers: {
          'Content-Type': video.mime_type,
          'Content-Length': String(parsed.contentLength),
          'Content-Range': parsed.contentRange,
          'Accept-Ranges': 'bytes',
        },
      };
    }

    const objectStream = await this.storageService.getObjectStream(
      video.storage_key,
    );

    return {
      statusCode: 200,
      stream: objectStream.stream,
      headers: {
        'Content-Type': video.mime_type,
        'Content-Length': String(video.file_size),
        'Accept-Ranges': 'bytes',
      },
    };
  }

  async getVideoDownload(shortCode: string): Promise<BinaryStreamResponse> {
    const video = await this.loadReadyVideoByShortCode(shortCode);
    const objectStream = await this.storageService.getObjectStream(
      video.storage_key,
    );

    const ext = isAllowedMimeType(video.mime_type)
      ? MIME_TYPE_EXTENSIONS[video.mime_type]
      : 'mp4';
    const safeFilename = `${sanitizeDownloadName(video.title)}.${ext}`;

    return {
      stream: objectStream.stream,
      headers: {
        'Content-Type': video.mime_type,
        'Content-Length': String(video.file_size),
        'Content-Disposition': `attachment; filename="${safeFilename}"`,
      },
    };
  }

  async getVideoThumbnail(shortCode: string): Promise<BinaryStreamResponse> {
    const video = await this.loadReadyVideoByShortCode(shortCode);
    if (!video.thumbnail_key) {
      throw new ThumbnailNotFoundException();
    }

    const objectStream = await this.storageService.getObjectStream(
      video.thumbnail_key,
    );

    return {
      stream: objectStream.stream,
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(objectStream.contentLength),
        'Cache-Control': 'public, max-age=86400',
      },
    };
  }

  private async loadOwnedVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.channel_id !== channel.id) {
      throw new VideoAccessDeniedException();
    }

    return video;
  }

  private async loadOwnedDraftVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.loadOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new InvalidVideoStatusTransitionException(
        `Video must be in DRAFT status with an active upload (current: ${video.status})`,
      );
    }
    return video;
  }

  private async loadReadyVideoByShortCode(shortCode: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { short_code: shortCode },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async saveDraftWithUniqueShortCode(
    data: Omit<Video, 'short_code' | 'created_at' | 'updated_at' | 'channel'>,
  ): Promise<Video> {
    for (let attempt = 0; attempt < MAX_SHORT_CODE_RETRIES; attempt++) {
      const shortCode = generateShortCode();
      const existing = await this.videoRepository.findOne({
        where: { short_code: shortCode },
      });
      if (existing) {
        continue;
      }

      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            ...data,
            short_code: shortCode,
          }),
        );
      } catch (err) {
        if (isShortCodeUniqueViolation(err)) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Could not generate a unique short_code after max retries');
  }

  private formatVideoDetails(
    video: Video,
    includeOwnerFields: boolean,
  ): VideoDetailsResult {
    const isReady = video.status === VideoStatus.READY;
    return {
      id: video.id,
      shortCode: video.short_code,
      channelId: video.channel_id,
      title: video.title,
      status: video.status,
      fileSize: video.file_size,
      mimeType: video.mime_type,
      durationSeconds: video.duration_seconds,
      metadata: video.metadata,
      ...(includeOwnerFields ? { errorMessage: video.error_message } : {}),
      streamUrl: isReady ? `/videos/${video.short_code}/stream` : null,
      downloadUrl: isReady ? `/videos/${video.short_code}/download` : null,
      thumbnailUrl:
        isReady && video.thumbnail_key
          ? `/videos/${video.short_code}/thumbnail`
          : null,
      createdAt: video.created_at,
      updatedAt: video.updated_at,
    };
  }
}
