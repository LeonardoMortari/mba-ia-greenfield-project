import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  MAX_PART_SIZE_BYTES,
  MAX_VIDEO_FILE_SIZE_BYTES,
} from '../videos.constants';

export class InitiateUploadDto {
  @ApiProperty({ example: 'Introdução ao StreamTube', maxLength: 150 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  title: string;

  @ApiProperty({ example: 'intro.mp4', maxLength: 255 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  @ApiProperty({ enum: ALLOWED_VIDEO_MIME_TYPES, example: 'video/mp4' })
  @IsString()
  @IsIn(ALLOWED_VIDEO_MIME_TYPES)
  contentType: string;

  @ApiProperty({
    example: 104857600,
    minimum: 1,
    maximum: MAX_VIDEO_FILE_SIZE_BYTES,
    description: 'Total file size in bytes (up to 10 GiB)',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_FILE_SIZE_BYTES)
  fileSize: number;

  @ApiPropertyOptional({
    example: 10485760,
    minimum: 1,
    maximum: MAX_PART_SIZE_BYTES,
    description:
      'Optional chunk size in bytes (default 10 MiB; min 5 MiB for multi-part uploads)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_PART_SIZE_BYTES)
  partSize?: number;
}
