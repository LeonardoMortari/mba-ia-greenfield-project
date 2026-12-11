export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const PROCESS_VIDEO_JOB = 'process-video';

export const MAX_VIDEO_FILE_SIZE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
export const MIN_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (S3 non-final part minimum)
export const MAX_PART_SIZE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_MULTIPART_PARTS = 10_000;
export const DEFAULT_STREAM_CHUNK_BYTES = 1 * 1024 * 1024; // 1 MiB

export const ALLOWED_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
] as const;

export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];

export const MIME_TYPE_EXTENSIONS: Record<AllowedVideoMimeType, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

export const VIDEO_JOB_DEFAULT_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 2000,
  },
  removeOnComplete: 100,
  removeOnFail: false,
};

export interface ProcessVideoJobData {
  videoId: string;
  storageKey: string;
}
