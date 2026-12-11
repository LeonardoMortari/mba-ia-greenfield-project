import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Readable } from 'node:stream';
import storageConfig from '../config/storage.config';

export interface CompletedPartInput {
  partNumber: number;
  etag: string;
}

export interface ObjectHeadResult {
  contentLength: number;
  contentType?: string;
}

export interface ObjectStreamResult {
  stream: Readable;
  contentLength: number;
  contentRange?: string;
  contentType?: string;
}

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly internalClient: S3Client;
  private readonly presignClient: S3Client;
  private readonly bucket: string;
  private readonly presignedUrlExpiresIn: number;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    const baseClientConfig = {
      region: config.region,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: config.forcePathStyle,
    };

    this.internalClient = new S3Client({
      ...baseClientConfig,
      endpoint: config.endpoint,
    });

    this.presignClient = new S3Client({
      ...baseClientConfig,
      endpoint: config.publicEndpoint,
    });

    this.bucket = config.bucket;
    this.presignedUrlExpiresIn = config.presignedUrlExpiresIn;
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  onModuleDestroy(): void {
    this.internalClient.destroy();
    this.presignClient.destroy();
  }

  getPresignedUrlExpiresIn(): number {
    return this.presignedUrlExpiresIn;
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.internalClient.send(
        new HeadBucketCommand({ Bucket: this.bucket }),
      );
    } catch (err: unknown) {
      const s3Err = err as {
        name?: string;
        $metadata?: { httpStatusCode?: number };
      };
      const status = s3Err?.$metadata?.httpStatusCode;
      if (
        status === 404 ||
        s3Err?.name === 'NotFound' ||
        s3Err?.name === 'NoSuchBucket'
      ) {
        try {
          await this.internalClient.send(
            new CreateBucketCommand({ Bucket: this.bucket }),
          );
        } catch (createErr: unknown) {
          const ce = createErr as { name?: string };
          if (
            ce?.name !== 'BucketAlreadyOwnedByYou' &&
            ce?.name !== 'BucketAlreadyExists'
          ) {
            throw createErr;
          }
        }
        return;
      }
      throw err;
    }
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const response = await this.internalClient.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );

    if (!response.UploadId) {
      throw new Error('Object storage did not return an UploadId');
    }

    return response.UploadId;
  }

  async getPresignedPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
  ): Promise<string> {
    const command = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    });

    return getSignedUrl(this.presignClient, command, {
      expiresIn: this.presignedUrlExpiresIn,
    });
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPartInput[],
  ): Promise<void> {
    const sortedParts = [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({
        PartNumber: part.partNumber,
        ETag: part.etag,
      }));

    await this.internalClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sortedParts,
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.internalClient.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  async headObject(key: string): Promise<ObjectHeadResult> {
    const response = await this.internalClient.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );

    return {
      contentLength: response.ContentLength ?? 0,
      contentType: response.ContentType,
    };
  }

  async getObjectStream(
    key: string,
    range?: string,
  ): Promise<ObjectStreamResult> {
    const response = await this.internalClient.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }),
    );

    if (!response.Body) {
      throw new Error(`Object storage returned empty body for key: ${key}`);
    }

    return {
      stream: response.Body as Readable,
      contentLength: response.ContentLength ?? 0,
      contentRange: response.ContentRange,
      contentType: response.ContentType,
    };
  }

  async getInternalPresignedGetUrl(
    key: string,
    expiresIn: number = 900,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    return getSignedUrl(this.internalClient, command, { expiresIn });
  }

  async putObjectBuffer(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async deleteObject(key: string): Promise<void> {
    await this.internalClient.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
