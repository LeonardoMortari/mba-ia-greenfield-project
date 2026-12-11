import type { Queue } from 'bullmq';
import { Readable } from 'node:stream';
import type { Repository } from 'typeorm';
import type { ChannelsService } from '../channels/channels.service';
import type { Channel } from '../channels/entities/channel.entity';
import type { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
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
import {
  MAX_VIDEO_FILE_SIZE_BYTES,
  PROCESS_VIDEO_JOB,
  type ProcessVideoJobData,
} from './videos.constants';
import { VideosService } from './videos.service';

describe('VideosService (unit)', () => {
  let service: VideosService;
  let videoRepo: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  let channelsService: jest.Mocked<Pick<ChannelsService, 'findByUserId'>>;
  let storageService: jest.Mocked<
    Pick<
      StorageService,
      | 'createMultipartUpload'
      | 'getPresignedPartUrl'
      | 'completeMultipartUpload'
      | 'abortMultipartUpload'
      | 'headObject'
      | 'getObjectStream'
      | 'deleteObject'
      | 'getPresignedUrlExpiresIn'
    >
  >;
  let videoQueue: jest.Mocked<Pick<Queue<ProcessVideoJobData>, 'add'>>;

  const ownerChannel = {
    id: 'ch-owner',
    user_id: 'user-owner',
    name: 'owner',
    nickname: 'owner',
  } as Channel;

  beforeEach(() => {
    videoRepo = {
      findOne: jest.fn(),
      create: jest.fn((data) => data as Video),
      save: jest.fn(async (entity) => Promise.resolve(entity as Video)),
      update: jest.fn(),
      delete: jest.fn(),
    };
    channelsService = {
      findByUserId: jest.fn().mockResolvedValue(ownerChannel),
    };
    storageService = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-abc'),
      getPresignedPartUrl: jest
        .fn()
        .mockResolvedValue('http://minio:9000/signed-part'),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      headObject: jest.fn().mockResolvedValue({ contentLength: 1024 }),
      getObjectStream: jest.fn(),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      getPresignedUrlExpiresIn: jest.fn().mockReturnValue(3600),
    };
    videoQueue = {
      add: jest.fn().mockResolvedValue(undefined),
    };

    service = new VideosService(
      videoRepo as unknown as Repository<Video>,
      channelsService as unknown as ChannelsService,
      storageService as unknown as StorageService,
      videoQueue as unknown as Queue<ProcessVideoJobData>,
    );
  });

  describe('initiateUpload', () => {
    it('creates a DRAFT video and initiates multipart upload for up to 10GB', async () => {
      videoRepo.findOne.mockResolvedValue(null);

      const result = await service.initiateUpload('user-owner', {
        title: '10GB Raw Footage',
        filename: 'footage.mp4',
        contentType: 'video/mp4',
        fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
      });

      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.uploadId).toBe('upload-abc');
      expect(result.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(result.totalParts).toBe(1024);
      expect(result.maxFileSizeBytes).toBe(MAX_VIDEO_FILE_SIZE_BYTES);
    });

    it('rejects when user has no channel', async () => {
      channelsService.findByUserId.mockResolvedValue(null);
      await expect(
        service.initiateUpload('user-missing', {
          title: 'Test',
          filename: 'a.mp4',
          contentType: 'video/mp4',
          fileSize: 1000,
        }),
      ).rejects.toThrow(ChannelNotFoundException);
    });

    it('rejects unsupported MIME types', async () => {
      await expect(
        service.initiateUpload('user-owner', {
          title: 'Bad',
          filename: 'doc.pdf',
          contentType: 'application/pdf',
          fileSize: 1000,
        }),
      ).rejects.toThrow(InvalidVideoFormatException);
    });

    it('rejects file sizes exceeding 10GB', async () => {
      await expect(
        service.initiateUpload('user-owner', {
          title: 'Too Big',
          filename: 'huge.mp4',
          contentType: 'video/mp4',
          fileSize: MAX_VIDEO_FILE_SIZE_BYTES + 1,
        }),
      ).rejects.toThrow(FileSizeLimitExceededException);
    });

    it('rejects multi-part partSize below 5 MiB', async () => {
      await expect(
        service.initiateUpload('user-owner', {
          title: 'Small Chunks',
          filename: 'a.mp4',
          contentType: 'video/mp4',
          fileSize: 20 * 1024 * 1024,
          partSize: 1 * 1024 * 1024,
        }),
      ).rejects.toThrow(InvalidPartSizeException);
    });

    it('aborts S3 multipart upload if DB persistence fails', async () => {
      videoRepo.findOne.mockResolvedValue(null);
      videoRepo.save.mockRejectedValue(new Error('DB write error'));

      await expect(
        service.initiateUpload('user-owner', {
          title: 'Fail Save',
          filename: 'a.mp4',
          contentType: 'video/mp4',
          fileSize: 1024,
        }),
      ).rejects.toThrow('DB write error');

      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
        expect.stringContaining('videos/ch-owner/'),
        'upload-abc',
      );
    });
  });

  describe('ownership & state transitions', () => {
    it('denies access when another user tries to sign part URLs', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        channel_id: 'ch-someone-else',
        status: VideoStatus.DRAFT,
        upload_id: 'upload-1',
      } as Video);

      await expect(
        service.getUploadPartUrls('user-owner', 'vid-1', [1]),
      ).rejects.toThrow(VideoAccessDeniedException);
    });

    it('rejects completeUpload when video is not in DRAFT status', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        channel_id: 'ch-owner',
        status: VideoStatus.PROCESSING,
        upload_id: null,
      } as Video);

      await expect(
        service.completeUpload('user-owner', 'vid-1', [
          { partNumber: 1, etag: '"e1"' },
        ]),
      ).rejects.toThrow(InvalidVideoStatusTransitionException);
    });

    it('wraps storage errors in UploadCompletionFailedException', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        channel_id: 'ch-owner',
        status: VideoStatus.DRAFT,
        upload_id: 'upload-1',
        storage_key: 'videos/ch-owner/vid-1/original.mp4',
        file_size: 1024,
      } as Video);
      storageService.completeMultipartUpload.mockRejectedValue(
        new Error('InvalidPart'),
      );

      await expect(
        service.completeUpload('user-owner', 'vid-1', [
          { partNumber: 1, etag: '"bad"' },
        ]),
      ).rejects.toThrow(UploadCompletionFailedException);
    });

    it('transitions DRAFT to PROCESSING and enqueues BullMQ job on completeUpload', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        channel_id: 'ch-owner',
        short_code: 'abc12345678',
        status: VideoStatus.DRAFT,
        upload_id: 'upload-1',
        storage_key: 'videos/ch-owner/vid-1/original.mp4',
        file_size: 1024,
      } as Video);

      const res = await service.completeUpload('user-owner', 'vid-1', [
        { partNumber: 1, etag: '"etag-1"' },
      ]);

      expect(res.status).toBe(VideoStatus.PROCESSING);
      expect(videoRepo.update).toHaveBeenCalledWith(
        { id: 'vid-1' },
        expect.objectContaining({
          status: VideoStatus.PROCESSING,
          upload_id: null,
        }),
      );
      expect(videoQueue.add).toHaveBeenCalledWith(
        PROCESS_VIDEO_JOB,
        {
          videoId: 'vid-1',
          storageKey: 'videos/ch-owner/vid-1/original.mp4',
        },
        expect.objectContaining({
          jobId: 'process-video-vid-1',
        }),
      );
    });
  });

  describe('playback, streaming & download', () => {
    const readyVideo = {
      id: 'vid-ready',
      channel_id: 'ch-owner',
      short_code: 'readyCode11',
      title: 'Demo Video!',
      status: VideoStatus.READY,
      storage_key: 'videos/ch-owner/vid-ready/original.mp4',
      thumbnail_key: 'thumbnails/ch-owner/vid-ready/thumb.jpg',
      file_size: 5000,
      mime_type: 'video/mp4',
      duration_seconds: 12,
      metadata: null,
      error_message: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as Video;

    it('throws VideoNotFoundException for unknown shortCode', async () => {
      videoRepo.findOne.mockResolvedValue(null);
      await expect(
        service.getPublicVideoByShortCode('missingCode'),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws VideoNotReadyException when video is still PROCESSING', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...readyVideo,
        status: VideoStatus.PROCESSING,
      } as Video);
      await expect(
        service.getPublicVideoByShortCode('readyCode11'),
      ).rejects.toThrow(VideoNotReadyException);
    });

    it('returns 206 Partial Content headers for valid Range request', async () => {
      videoRepo.findOne.mockResolvedValue(readyVideo);
      storageService.getObjectStream.mockResolvedValue({
        stream: Readable.from(Buffer.alloc(100)),
        contentLength: 100,
        contentRange: 'bytes 0-99/5000',
      });

      const res = await service.getVideoStream('readyCode11', 'bytes=0-99');

      expect(res.statusCode).toBe(206);
      expect(res.headers['Content-Range']).toBe('bytes 0-99/5000');
      expect(res.headers['Content-Length']).toBe('100');
      expect(res.headers['Accept-Ranges']).toBe('bytes');
    });

    it('throws RangeNotSatisfiableException for invalid Range header', async () => {
      videoRepo.findOne.mockResolvedValue(readyVideo);

      await expect(
        service.getVideoStream('readyCode11', 'bytes=99999-100000'),
      ).rejects.toThrow(RangeNotSatisfiableException);
    });

    it('returns attachment Content-Disposition header for download', async () => {
      videoRepo.findOne.mockResolvedValue(readyVideo);
      storageService.getObjectStream.mockResolvedValue({
        stream: Readable.from(Buffer.alloc(10)),
        contentLength: 5000,
      });

      const res = await service.getVideoDownload('readyCode11');
      expect(res.headers['Content-Disposition']).toBe(
        'attachment; filename="Demo_Video.mp4"',
      );
    });

    it('throws ThumbnailNotFoundException when thumbnail_key is null', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...readyVideo,
        thumbnail_key: null,
      } as Video);

      await expect(service.getVideoThumbnail('readyCode11')).rejects.toThrow(
        ThumbnailNotFoundException,
      );
    });
  });
});
