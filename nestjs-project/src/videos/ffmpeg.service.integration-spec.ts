import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { FfmpegService } from './ffmpeg.service';

const execFileAsync = promisify(execFile);

describe('FfmpegService (integration — real ffmpeg/ffprobe)', () => {
  const ffmpegService = new FfmpegService();
  let tempDir: string;
  let sampleVideoPath: string;
  let corruptFilePath: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'streamtube-ffmpeg-test-'));
    sampleVideoPath = join(tempDir, 'sample.mp4');
    corruptFilePath = join(tempDir, 'corrupt.mp4');

    // Generate a real 2-second 320x240 H.264/AAC MP4 fixture using ffmpeg
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      sampleVideoPath,
    ]);

    writeFileSync(corruptFilePath, Buffer.from('not-a-valid-video-file'));
  }, 30_000);

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('extracts duration and video/audio metadata using real ffprobe', async () => {
    const result = await ffmpegService.probe(sampleVideoPath);

    expect(result.durationSeconds).toBeGreaterThanOrEqual(1.8);
    expect(result.durationSeconds).toBeLessThanOrEqual(2.5);
    expect(result.metadata.width).toBe(320);
    expect(result.metadata.height).toBe(240);
    expect(result.metadata.videoCodec).toBe('h264');
    expect(result.metadata.audioCodec).toBe('aac');
    expect(result.metadata.formatName).toContain('mp4');
  });

  it('generates a valid JPEG thumbnail buffer from a video frame', async () => {
    const thumb = await ffmpegService.generateThumbnail(sampleVideoPath, 2.0);

    expect(thumb.length).toBeGreaterThan(500);
    // JPEG SOI magic bytes: 0xFF 0xD8
    expect(thumb[0]).toBe(0xff);
    expect(thumb[1]).toBe(0xd8);
  });

  it('throws an error when probing a corrupt file', async () => {
    await expect(ffmpegService.probe(corruptFilePath)).rejects.toThrow();
  });
});
