import { DomainException } from '../../common/exceptions/domain.exception';

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'Channel not found for authenticated user');
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super(
      'VIDEO_ACCESS_DENIED',
      403,
      'You do not have permission to access this video',
    );
  }
}

export class InvalidVideoFormatException extends DomainException {
  constructor(mimeType?: string) {
    super(
      'INVALID_VIDEO_FORMAT',
      400,
      mimeType
        ? `Unsupported video MIME type: ${mimeType}`
        : 'Unsupported video MIME type',
    );
  }
}

export class FileSizeLimitExceededException extends DomainException {
  constructor() {
    super(
      'FILE_SIZE_LIMIT_EXCEEDED',
      400,
      'File size exceeds the maximum limit of 10GB',
    );
  }
}

export class InvalidPartSizeException extends DomainException {
  constructor(detail?: string) {
    super(
      'INVALID_PART_SIZE',
      400,
      detail ?? 'Invalid multipart part size or part count',
    );
  }
}

export class InvalidVideoStatusTransitionException extends DomainException {
  constructor(detail?: string) {
    super(
      'INVALID_VIDEO_STATUS_TRANSITION',
      409,
      detail ?? 'Video is not in a valid status for this operation',
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready for playback');
  }
}

export class ThumbnailNotFoundException extends DomainException {
  constructor() {
    super('THUMBNAIL_NOT_FOUND', 404, 'Thumbnail not available for this video');
  }
}

export class UploadCompletionFailedException extends DomainException {
  constructor(detail?: string) {
    super(
      'UPLOAD_COMPLETION_FAILED',
      400,
      detail ?? 'Failed to complete multipart upload in storage',
    );
  }
}

export class RangeNotSatisfiableException extends DomainException {
  constructor(public readonly totalSize: number) {
    super(
      'RANGE_NOT_SATISFIABLE',
      416,
      'Requested byte range is not satisfiable',
    );
  }
}
