import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import {
  addMasterEntryBodySchema,
  commitMasterImportSchema,
  createMasterRecordSchema,
  listMasterRecordsQuerySchema,
  masterSearchQuerySchema,
  masterVerifyBodySchema,
  updateMasterRecordSchema,
  type AddMasterEntryBody,
  type CommitMasterImportBody,
  type CreateMasterRecordBody,
  type ListMasterRecordsQuery,
  type MasterSearchQuery,
  type MasterVerifyBody,
  type UpdateMasterRecordBody,
} from './master.schemas.js';
import { MasterService } from './master.service.js';
import { SafeMatcherService } from './safe-matcher.service.js';

@ApiTags('master')
@ApiSecurity('x-api-key')
@Controller('master')
export class MasterController {
  constructor(
    private readonly masterService: MasterService,
    @Optional() private readonly safeMatcher?: SafeMatcherService,
  ) {}

  // ---- Master Library CRUD & Import Wizard (M1) ----

  @Get('records')
  @ApiOkResponse({
    description: 'List Master Library records with filtering and search',
  })
  async listRecords(
    @Query({ schema: listMasterRecordsQuerySchema })
    query: ListMasterRecordsQuery,
  ) {
    return this.masterService.listRecords(query);
  }

  @Post('records')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({ description: 'Create a Master Library record' })
  @UseInterceptors(
    FilesInterceptor('images', 10, {
      storage: memoryStorage(),
      limits: { fileSize: 20 * 1024 * 1024, files: 10 },
    }),
  )
  async createRecord(
    @Body({ schema: createMasterRecordSchema }) body: CreateMasterRecordBody,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const attached = (files ?? []).map((f) => ({
      buffer: f.buffer,
      originalname: f.originalname,
      mimetype: f.mimetype,
    }));
    return this.masterService.createRecord(body, attached);
  }

  @Get('records/:id')
  @ApiOkResponse({ description: 'Get a single Master Library record' })
  async getRecord(@Param('id') id: string) {
    return this.masterService.getRecord(id);
  }

  @Patch('records/:id')
  @ApiOkResponse({ description: 'Update a Master Library record' })
  async updateRecord(
    @Param('id') id: string,
    @Body({ schema: updateMasterRecordSchema }) body: UpdateMasterRecordBody,
  ) {
    return this.masterService.updateRecord(id, body);
  }

  @Delete('records/:id')
  @ApiOkResponse({ description: 'Delete a Master Library record' })
  async deleteRecord(@Param('id') id: string) {
    return this.masterService.deleteRecord(id);
  }

  @Post('records/:id/images')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FilesInterceptor('images', 10, {
      storage: memoryStorage(),
      limits: { fileSize: 20 * 1024 * 1024, files: 10 },
    }),
  )
  async attachRecordImages(
    @Param('id') id: string,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const attached = (files ?? []).map((f) => ({
      buffer: f.buffer,
      originalname: f.originalname,
      mimetype: f.mimetype,
    }));
    return this.masterService.attachImages(id, attached);
  }

  @Get('records/:id/images/:imageId')
  @ApiOkResponse({ description: 'Serve an attached Master Library image' })
  async getRecordImage(
    @Param('id') id: string,
    @Param('imageId') imageId: string,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, mimeType } = await this.masterService.getRecordImage(
      id,
      imageId,
    );
    res.setHeader('Content-Type', mimeType);
    res.send(buffer);
  }

  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  async previewImport(@UploadedFile() file: Express.Multer.File | undefined) {
    if (!file) {
      throw new BadRequestException('Import file is required');
    }
    return this.masterService.previewImport({
      buffer: file.buffer,
      originalname: file.originalname,
      mimetype: file.mimetype,
    });
  }

  @Post('import/commit')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description: 'Commit mapped rows into the Master Library (no OCR)',
  })
  async commitImport(
    @Body({ schema: commitMasterImportSchema }) body: CommitMasterImportBody,
  ) {
    return this.masterService.commitImport(body);
  }

  // ---- Backwards-compatible v1 endpoints ----

  @Post('upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        title: { type: 'string' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  async uploadMaster(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('title') title?: string,
  ) {
    if (!file) {
      throw new BadRequestException('Master document file is required');
    }
    return this.masterService.uploadMasterDocument(
      {
        buffer: file.buffer,
        originalname: file.originalname,
        mimetype: file.mimetype,
      },
      title,
    );
  }

  @Get()
  @ApiOkResponse({ description: 'List indexed master import batches' })
  async listMasters() {
    return this.masterService.listMasterDocuments();
  }

  @Get('search')
  @ApiOkResponse({
    description: 'Search master reference records',
  })
  async searchMaster(
    @Query({ schema: masterSearchQuerySchema }) query: MasterSearchQuery,
  ) {
    const candidates = await this.masterService.searchMaster(
      query.q,
      query.topK,
      query.masterDocId,
    );
    return {
      query: query.q,
      count: candidates.length,
      candidates,
    };
  }

  @Post('seed')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    description: 'Load or refresh the generic starter vocabulary',
  })
  async seedStarter() {
    return this.masterService.seedStarterMaster(true);
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    description:
      'Verify extracted text against indexed master reference records',
  })
  async verifyText(
    @Body({ schema: masterVerifyBodySchema }) body: MasterVerifyBody,
  ) {
    if (body.documentId && !body.text && this.safeMatcher) {
      return this.safeMatcher.matchDocument(body.documentId);
    }
    const text = body.text ?? '';
    const legacyReport = await this.masterService.verifyText(
      text,
      body.masterDocId,
      body.topK,
    );
    const safeMatch = this.safeMatcher
      ? await this.safeMatcher.matchPageText({
          ocrText: text,
          ocrConfidence: body.ocrConfidence,
          pageLegibility: body.pageLegibility,
          pageSource: body.pageSource,
        })
      : undefined;
    return {
      ...legacyReport,
      safeMatch,
    };
  }

  @Post(':id/entries')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description: 'Add a manual entry to a master batch',
  })
  async addEntry(
    @Param('id') id: string,
    @Body({ schema: addMasterEntryBodySchema }) body: AddMasterEntryBody,
  ) {
    return this.masterService.addEntryToMaster(id, body);
  }

  @Get(':id')
  @ApiOkResponse({ description: 'Get master batch or record entries' })
  async getMaster(@Param('id') id: string) {
    return this.masterService.getMasterDocument(id);
  }

  @Delete(':id')
  @ApiOkResponse({ description: 'Delete a master batch or record' })
  async deleteMaster(@Param('id') id: string) {
    return this.masterService.deleteMasterDocument(id);
  }
}
