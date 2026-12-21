// src/supervision/supervision-feature-flag.ts
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * بوابة تشغيل آمنة للمرحلة الانتقالية (P7-B Stage 1 -> Stage 2):
 * عند ضبط SUPERVISION_PORTAL_ENABLED=false أثناء نافذة الـ Backfill القصيرة بعد (M1, M2, M3a) وقبل (M3b, M4, M5)،
 * يمنع الخادم أي قراءة أو كتابة على جداول M4 (rpt_*) وM5 (supervision_pdf_export_jobs)
 * مع استمرار عمل مسارات التوقيت الجديدة (M3a) بشكل طبيعي بالكامل.
 * القيمة الافتراضية true عند غياب المتغير للحفاظ على سلوك التطوير والاختبارات والتشغيل العادي.
 */
export function isSupervisionPortalEnabled(): boolean {
  const raw = process.env.SUPERVISION_PORTAL_ENABLED?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}

@Injectable()
export class SupervisionPortalEnabledMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction) {
    if (!isSupervisionPortalEnabled()) {
      res.status(503).json({
        statusCode: 503,
        errorCode: 'SUPERVISION_MAINTENANCE',
        message: 'بوابة الإشراف في وضع التهيئة المؤقت. يرجى المحاولة بعد قليل.',
      });
      return;
    }
    next();
  }
}
