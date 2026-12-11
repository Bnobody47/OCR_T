import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import {
  listDocumentsQuerySchema,
  pageNumberParamSchema,
  uploadDocumentBodySchema,
  uploadDocumentQuerySchema,
  type ListDocumentsQuery,
  type UploadDocumentBody,
  type UploadDocumentQuery,
} from './documents.schemas.js';
import { DocumentsService } from './documents.service.js';

@ApiTags('documents')
@ApiSecurity('x-api-key')
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
        },
        profile: { type: 'string', default: 'generic' },
        provider: { type: 'string' },
        routing: { type: 'string', enum: ['vlm_only', 'cascade', 'compare'] },
        languageHints: { type: 'string', example: 'am,en' },
        maxPages: { type: 'integer', minimum: 1, maximum: 200, default: 200 },
      },
    },
  })
  @ApiAcceptedResponse({ description: 'Document accepted for OCR processing' })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'file', maxCount: 200 },
        { name: 'files', maxCount: 200 },
      ],
      {
        storage: memoryStorage(),
        limits: { fileSize: 25 * 1024 * 1024, files: 200 },
      },
    ),
  )
  async upload(
    @UploadedFiles()
    uploaded: {
      file?: Express.Multer.File[];
      files?: Express.Multer.File[];
    },
    @Body({ schema: uploadDocumentBodySchema }) body: UploadDocumentBody,
    @Query({ schema: uploadDocumentQuerySchema }) query: UploadDocumentQuery,
  ) {
    const allFiles = [...(uploaded?.file ?? []), ...(uploaded?.files ?? [])];
    return this.documentsService.upload(allFiles, body, query.wait);
  }

  @Get()
  @ApiOkResponse({ description: 'Paginated list of documents' })
  async list(
    @Query({ schema: listDocumentsQuerySchema }) query: ListDocumentsQuery,
  ) {
    return this.documentsService.list(query);
  }

  @Get(':id')
  @ApiOkResponse({ description: 'Document detail with pages and extractions' })
  async getById(@Param('id') id: string) {
    return this.documentsService.getById(id);
  }

  @Get(':id/text')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @ApiOkResponse({ description: 'Plain-text merged OCR output' })
  async getText(@Param('id') id: string): Promise<string> {
    return this.documentsService.getText(id);
  }

  @Get(':id/pages/:n/image')
  @ApiOkResponse({ description: 'Preprocessed PNG image for page n' })
  async getPageImage(
    @Param('id') id: string,
    @Param('n', { schema: pageNumberParamSchema }) pageNumber: number,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, mimeType } = await this.documentsService.getPageImage(
      id,
      pageNumber,
    );
    res.setHeader('Content-Type', mimeType);
    res.send(buffer);
  }
}
