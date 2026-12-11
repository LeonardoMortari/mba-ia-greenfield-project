import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  Max,
  Min,
} from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../videos.constants';

export class PresignPartsDto {
  @ApiProperty({
    type: [Number],
    example: [1, 2, 3],
    description: '1-based multipart part numbers to sign (max 100 per call)',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_MULTIPART_PARTS, { each: true })
  partNumbers: number[];
}
