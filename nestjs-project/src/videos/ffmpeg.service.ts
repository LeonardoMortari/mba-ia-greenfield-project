import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoMetadata } from './entities/video.entity';

const execFileAsync = promisify(execFile);

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  bit_rate?: string;
}

interface FfprobeFormat {
  duration?: string;
  bit_rate?: string;
  format_name?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export interface VideoProbeResult {
  durationSeconds: number;
  metadata: VideoMetadata;
}

@Injectable()
export class FfmpegService {
  async probe(input: string): Promise<VideoProbeResult> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ],
      {
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    if (!videoStream) {
      throw new Error('No video stream found in uploaded file');
    }

    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const rawDuration = Number(parsed.format?.duration ?? 0);
    const durationSeconds = Number.isFinite(rawDuration) ? rawDuration : 0;
    const rawBitrate = Number(
      parsed.format?.bit_rate ?? videoStream.bit_rate ?? 0,
    );

    return {
      durationSeconds,
      metadata: {
        width: videoStream.width ?? 0,
        height: videoStream.height ?? 0,
        videoCodec: videoStream.codec_name ?? null,
        audioCodec: audioStream?.codec_name ?? null,
        bitrate:
          Number.isFinite(rawBitrate) && rawBitrate > 0 ? rawBitrate : null,
        formatName: parsed.format?.format_name ?? null,
        frameRate: videoStream.r_frame_rate ?? null,
      },
    };
  }

  async generateThumbnail(
    input: string,
    durationSeconds: number,
  ): Promise<Buffer> {
    const seekSeconds =
      durationSeconds > 1
        ? Math.min(Math.max(durationSeconds * 0.1, 0.5), durationSeconds - 0.1)
        : 0;

    const firstAttempt = await this.extractFrameAt(input, seekSeconds);
    if (firstAttempt.length > 0) {
      return firstAttempt;
    }

    if (seekSeconds > 0) {
      const fallback = await this.extractFrameAt(input, 0);
      if (fallback.length > 0) {
        return fallback;
      }
    }

    throw new Error('FFmpeg produced an empty thumbnail buffer');
  }

  private async extractFrameAt(
    input: string,
    seekSeconds: number,
  ): Promise<Buffer> {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-ss',
        seekSeconds.toFixed(2),
        '-i',
        input,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      {
        encoding: 'buffer',
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    return stdout;
  }
}
