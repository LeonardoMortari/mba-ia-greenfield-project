import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { Readable } from 'node:stream';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
    );
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration — real MinIO)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();

    await moduleRef.init();
    storageService = moduleRef.get(StorageService);
  }, 15_000);

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await moduleRef.close();
  });

  it('completes a real presigned multipart upload and reads an exact byte range', async () => {
    const key = `test-integration/${Date.now()}-multipart.mp4`;
    createdKeys.push(key);
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

    const uploadId = await storageService.createMultipartUpload(
      key,
      'video/mp4',
    );
    expect(uploadId).toBeTruthy();

    const partUrl = await storageService.getPresignedPartUrl(key, uploadId, 1);
    expect(partUrl).toContain(key);

    const putResponse = await fetch(partUrl, {
      method: 'PUT',
      body: payload,
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(payload.length);

    const ranged = await storageService.getObjectStream(key, 'bytes=10-19');
    expect(ranged.contentLength).toBe(10);
    expect(ranged.contentRange).toBe(`bytes 10-19/${payload.length}`);
    const slice = await streamToBuffer(ranged.stream);
    expect(slice.toString('utf8')).toBe('abcdefghij');
  });

  it('stores and retrieves a thumbnail buffer via putObjectBuffer', async () => {
    const key = `test-integration/${Date.now()}-thumb.jpg`;
    createdKeys.push(key);
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    await storageService.putObjectBuffer(key, fakeJpeg, 'image/jpeg');

    const result = await storageService.getObjectStream(key);
    const body = await streamToBuffer(result.stream);
    expect(body).toEqual(fakeJpeg);
    expect(result.contentType).toBe('image/jpeg');
  });

  it('aborts an incomplete multipart upload cleanly', async () => {
    const key = `test-integration/${Date.now()}-aborted.mp4`;
    const uploadId = await storageService.createMultipartUpload(
      key,
      'video/mp4',
    );

    await expect(
      storageService.abortMultipartUpload(key, uploadId),
    ).resolves.toBeUndefined();
  });
});
