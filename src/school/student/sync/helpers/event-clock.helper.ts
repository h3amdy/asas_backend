// src/school/student/sync/helpers/event-clock.helper.ts
import { ForbiddenException } from '@nestjs/common';
import { EventClockTrustStatus } from '@prisma/client';

/**
 * سياسة حسم توقيت الأحداث وساعة الجهاز الأوفلاين (Reporting Data Spec v1.3 §3.2 — R-02):
 *  - رفض صريح إذا وصل الحدث للخادم قبل نشر الدرس للشعبة الحالية (receivedAt < publishedAt).
 *  - نافذة التسامح المستقبلية: +5 دقائق.
 *  - نافذة الأقدمية التاريخية القصوى: 60 يوماً.
 */
export const CLOCK_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
export const CLOCK_MAX_BACKDATE_MS = 60 * 24 * 60 * 60 * 1000;

export function parseIsoDateOrNull(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export interface ResolvedEventClock {
  occurredAt: Date | null;
  receivedAt: Date;
  effectiveEventAt: Date;
  clockTrustStatus: EventClockTrustStatus;
}

export function resolveEffectiveEventTime(params: {
  occurredAt: Date | null;
  receivedAt: Date;
  publishedAt: Date | null;
}): ResolvedEventClock {
  const { occurredAt, receivedAt, publishedAt } = params;

  // قاعدة منع تسجيل نشاط على درس غير منشور بعد (Reporting Data Spec v1.3 §3.2)
  if (publishedAt && receivedAt.getTime() < publishedAt.getTime()) {
    throw new ForbiddenException('LESSON_NOT_ACCESSIBLE');
  }

  if (!occurredAt) {
    return {
      occurredAt: null,
      receivedAt,
      effectiveEventAt: receivedAt,
      clockTrustStatus: EventClockTrustStatus.FALLBACK_SERVER,
    };
  }

  const occMs = occurredAt.getTime();
  const recMs = receivedAt.getTime();
  const pubMs = publishedAt ? publishedAt.getTime() : null;

  if (occMs > recMs + CLOCK_FUTURE_TOLERANCE_MS) {
    return {
      occurredAt,
      receivedAt,
      effectiveEventAt: receivedAt,
      clockTrustStatus: EventClockTrustStatus.CLAMPED_FUTURE,
    };
  }

  if (pubMs !== null && occMs < pubMs) {
    return {
      occurredAt,
      receivedAt,
      effectiveEventAt: publishedAt!,
      clockTrustStatus: EventClockTrustStatus.CLAMPED_BEFORE_PUBLISH,
    };
  }

  const backdateFloorMs = recMs - CLOCK_MAX_BACKDATE_MS;
  if (occMs < backdateFloorMs) {
    const clampedMs =
      pubMs !== null ? Math.max(backdateFloorMs, pubMs) : backdateFloorMs;
    return {
      occurredAt,
      receivedAt,
      effectiveEventAt: new Date(clampedMs),
      clockTrustStatus: EventClockTrustStatus.CLAMPED_BACKDATE,
    };
  }

  return {
    occurredAt,
    receivedAt,
    effectiveEventAt: occurredAt,
    clockTrustStatus: EventClockTrustStatus.TRUSTED,
  };
}
