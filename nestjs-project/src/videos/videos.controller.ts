import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import {
  type CompleteUploadResult,
  type InitiateUploadResult,
  type PresignedPartUrlsResult,
  type VideoDetailsResult,
  VideosService,
} from './videos.service';

@ApiTags('videos')
@SkipThrottle()
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post('uploads')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Initiate multipart video upload and pre-register DRAFT video',
  })
  @ApiResponse({
    status: 201,
    description: 'Upload initiated and DRAFT created',
  })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 401, type: ApiErrorEnvelope })
  initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/parts/urls')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Generate presigned PUT URLs for multipart upload chunks',
  })
  @ApiResponse({ status: 200, description: 'Presigned part URLs generated' })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  getUploadPartUrls(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) videoId: string,
    @Body() dto: PresignPartsDto,
  ): Promise<PresignedPartUrlsResult> {
    return this.videosService.getUploadPartUrls(
      user.sub,
      videoId,
      dto.partNumbers,
    );
  }

  @Post(':id/uploads/complete')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Complete multipart upload and enqueue asynchronous video processing',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed; video queued for processing',
  })
  @ApiResponse({ status: 400, type: ApiErrorEnvelope })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) videoId: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResult> {
    return this.videosService.completeUpload(user.sub, videoId, dto.parts);
  }

  @Delete(':id/uploads')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Abort an in-progress DRAFT upload and remove the draft record',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted and draft deleted' })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) videoId: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, videoId);
  }

  @Get('mine/:id')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Retrieve owner video details in any lifecycle status',
  })
  @ApiResponse({ status: 200, description: 'Owner video details' })
  @ApiResponse({ status: 403, type: ApiErrorEnvelope })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  getOwnerVideo(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) videoId: string,
  ): Promise<VideoDetailsResult> {
    return this.videosService.getOwnerVideoById(user.sub, videoId);
  }

  @Public()
  @Get(':shortCode')
  @ApiOperation({
    summary: 'Get public metadata and delivery URLs for a READY video',
  })
  @ApiResponse({ status: 200, description: 'Video metadata and URLs' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  getPublicVideo(
    @Param('shortCode') shortCode: string,
  ): Promise<VideoDetailsResult> {
    return this.videosService.getPublicVideoByShortCode(shortCode);
  }

  @Public()
  @Get(':shortCode/stream')
  @ApiOperation({
    summary:
      'Stream a READY video using HTTP Byte-Range requests (206 Partial Content)',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Byte range header (e.g., bytes=0-1048575)',
  })
  @ApiResponse({ status: 200, description: 'Full video stream' })
  @ApiResponse({ status: 206, description: 'Partial content video stream' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  @ApiResponse({ status: 416, type: ApiErrorEnvelope })
  async streamVideo(
    @Param('shortCode') shortCode: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoStream(
      shortCode,
      rangeHeader,
    );
    res.status(result.statusCode);
    for (const [key, value] of Object.entries(result.headers)) {
      res.setHeader(key, value);
    }
    result.stream.pipe(res);
  }

  @Public()
  @Get(':shortCode/download')
  @ApiOperation({ summary: 'Download a READY video file as an attachment' })
  @ApiResponse({ status: 200, description: 'Video file attachment stream' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  async downloadVideo(
    @Param('shortCode') shortCode: string,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoDownload(shortCode);
    res.status(HttpStatus.OK);
    for (const [key, value] of Object.entries(result.headers)) {
      res.setHeader(key, value);
    }
    result.stream.pipe(res);
  }

  @Public()
  @Get(':shortCode/thumbnail')
  @ApiOperation({
    summary: 'Retrieve the auto-generated JPEG thumbnail for a video',
  })
  @ApiResponse({ status: 200, description: 'JPEG thumbnail image' })
  @ApiResponse({ status: 404, type: ApiErrorEnvelope })
  @ApiResponse({ status: 409, type: ApiErrorEnvelope })
  async getThumbnail(
    @Param('shortCode') shortCode: string,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoThumbnail(shortCode);
    res.status(HttpStatus.OK);
    for (const [key, value] of Object.entries(result.headers)) {
      res.setHeader(key, value);
    }
    result.stream.pipe(res);
  }
}
