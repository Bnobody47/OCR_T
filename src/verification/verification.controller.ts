import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  confirmPageMatchSchema,
  exportTrainingQuerySchema,
  pageNumberParamSchema,
  promotePageToMasterSchema,
  savePageCorrectionSchema,
  type ConfirmPageMatchBody,
  type ExportTrainingQuery,
  type PromotePageToMasterBody,
  type SavePageCorrectionBody,
} from './verification.schemas.js';
import { VerificationService } from './verification.service.js';

@ApiTags('verification')
@ApiSecurity('x-api-key')
@Controller()
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  @Post('documents/:id/pages/:n/correction')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description:
      'Save a verified page image + human-verified text pair to storage/verified/ (raw OCR text unchanged)',
  })
  async saveCorrection(
    @Param('id') id: string,
    @Param('n', { schema: pageNumberParamSchema }) pageNumber: number,
    @Body({ schema: savePageCorrectionSchema }) body: SavePageCorrectionBody,
  ) {
    return this.verificationService.savePageCorrection(id, pageNumber, body);
  }

  @Post('documents/:id/pages/:n/add-to-master')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description:
      'Create a Master Library record (source: from_correction) using verified text, structured fields, and page image',
  })
  async addToMaster(
    @Param('id') id: string,
    @Param('n', { schema: pageNumberParamSchema }) pageNumber: number,
    @Body({ schema: promotePageToMasterSchema }) body: PromotePageToMasterBody,
  ) {
    return this.verificationService.promotePageToMaster(id, pageNumber, body);
  }

  @Post('documents/:id/match')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    description:
      'Run safe evidence-gated Master matching + offline barcode scan for every page in a document',
  })
  async matchDocument(@Param('id') id: string) {
    return this.verificationService.matchDocument(id);
  }

  @Post('documents/:id/pages/:n/confirm-match')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description:
      'Persist human confirmation/rejection of a candidate Master match (never overwrites raw OCR text)',
  })
  async confirmMatch(
    @Param('id') id: string,
    @Param('n', { schema: pageNumberParamSchema }) pageNumber: number,
    @Body({ schema: confirmPageMatchSchema }) body: ConfirmPageMatchBody,
  ) {
    return this.verificationService.confirmPageMatch(id, pageNumber, body);
  }

  @Get('export/training-data/stats')
  @ApiOkResponse({
    description: 'Count of saved verified (image, text) pairs',
  })
  async trainingStats() {
    return this.verificationService.getStats();
  }

  @Get('export/training-data')
  @ApiOkResponse({
    description:
      'Export saved verified (page image, verified text) pairs as JSONL',
  })
  async exportTrainingData(
    @Query({ schema: exportTrainingQuerySchema }) query: ExportTrainingQuery,
    @Res() res: Response,
  ): Promise<void> {
    const exported = await this.verificationService.exportTrainingData(
      query.format,
    );
    res.setHeader('Content-Type', exported.contentType);
    if (query.format === 'jsonl') {
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="verified-training-data.jsonl"',
      );
    }
    res.send(exported.body);
  }
}
