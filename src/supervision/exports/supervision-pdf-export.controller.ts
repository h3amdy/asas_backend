// src/supervision/exports/supervision-pdf-export.controller.ts
import {
  Body,
  Controller,
  Get,
  Header,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { SupervisionJwtAuthGuard } from '../auth/guards/supervision-jwt-auth.guard';
import { SupervisionUserThrottlerGuard } from '../auth/guards/supervision-user-throttler.guard';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { ExportSupervisionPdfDto } from './dto/export-pdf.dto';
import { SupervisionPdfExportService } from './supervision-pdf-export.service';

interface SupervisionRequest {
  supervisionActor: SupervisionAuthenticatedActor;
}

@Controller('supervision/exports/pdf')
@UseGuards(SupervisionJwtAuthGuard)
export class SupervisionPdfExportController {
  constructor(private readonly pdfService: SupervisionPdfExportService) {}

  @Post()
  @UseGuards(SupervisionUserThrottlerGuard)
  @Throttle({
    short: { ttl: 60000, limit: 10 },
    long: { ttl: 3600000, limit: 120 },
  })
  async exportPdf(
    @Req() req: SupervisionRequest,
    @Body() dto: ExportSupervisionPdfDto,
    @Res() res: Response,
  ) {
    let result;
    try {
      result = await this.pdfService.requestPdfExport(
        req.supervisionActor,
        dto,
      );
    } catch (err: any) {
      const resp = err?.getResponse?.();
      if (resp?.retryAfterSeconds) {
        res.setHeader('Retry-After', String(resp.retryAfterSeconds));
      }
      throw err;
    }

    res.setHeader('Cache-Control', 'no-store');
    if (result.mode === 'ASYNC') {
      return res.status(HttpStatus.ACCEPTED).json({
        data: {
          jobUuid: result.jobUuid,
          status: result.status,
          rowCount: result.rowCount,
        },
      });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.fileName}"`,
    );
    return res.status(HttpStatus.OK).send(result.buffer);
  }

  @Get(':jobUuid')
  @Header('Cache-Control', 'no-store')
  getJobStatus(
    @Req() req: SupervisionRequest,
    @Param('jobUuid', new ParseUUIDPipe()) jobUuid: string,
  ) {
    return this.pdfService.getJobStatus(req.supervisionActor, jobUuid);
  }

  @Get(':jobUuid/download')
  async downloadJobPdf(
    @Req() req: SupervisionRequest,
    @Param('jobUuid', new ParseUUIDPipe()) jobUuid: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.pdfService.getJobDownload(
      req.supervisionActor,
      jobUuid,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.status(HttpStatus.OK).send(buffer);
  }
}
