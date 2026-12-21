// src/supervision/audit/supervision-audit.service.ts
import { Injectable } from '@nestjs/common';
import {
  Prisma,
  SupervisionAuditActorType,
  SupervisionRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

const FORBIDDEN_SECRET_KEY_PATTERN =
  /password|secret|token|hash|cookie|authorization|otp|presigned|credential/i;

export interface RecordSupervisionAuditInput {
  actorType: SupervisionAuditActorType;
  actorId: number;
  actorRoleAtEvent?: SupervisionRole | null;
  action: string;
  targetType: string;
  targetId: string;
  provinceId?: number | null;
  districtId?: number | null;
  schoolId?: number | null;
  result: 'SUCCESS' | 'DENIED' | 'FAILED';
  reasonCode?: string | null;
  requestId?: string | null;
  beforeSafe?: unknown;
  afterSafe?: unknown;
}

export interface ListSupervisionAuditQuery {
  provinceId?: number;
  actorType?: SupervisionAuditActorType;
  actorId?: number;
  action?: string;
  actions?: string[];
  targetType?: string;
  targetId?: string;
  dateFrom?: Date;
  dateTo?: Date;
  page?: number;
  limit?: number;
}

/**
 * تصفية عميقة إلزامية لمنع تسرب أي كلمات مرور أو أسرار أو توكنات إلى سجل التدقيق (Zero-Secret Policy).
 */
export function sanitizeAuditPayload(
  value: unknown,
  depth = 0,
): Prisma.InputJsonValue | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (depth > 6) {
    return '[TRUNCATED]';
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeAuditPayload(item, depth + 1))
      .filter((item): item is Prisma.InputJsonValue => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, Prisma.InputJsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_PATTERN.test(k)) {
        continue;
      }
      const sanitized = sanitizeAuditPayload(v, depth + 1);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out;
  }
  return String(value);
}

/**
 * خدمة سجل التدقيق الإشرافي — Append-Only (إنشاء وقراءة فقط، بلا تعديل أو حذف).
 */
@Injectable()
export class SupervisionAuditService {
  constructor(private readonly prisma: PrismaService) {}

  async recordTx(
    tx: Prisma.TransactionClient,
    input: RecordSupervisionAuditInput,
  ) {
    return tx.supervisionAuditEvent.create({
      data: {
        actorType: input.actorType,
        actorId: input.actorId,
        actorRoleAtEvent: input.actorRoleAtEvent ?? null,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId,
        provinceId: input.provinceId ?? null,
        districtId: input.districtId ?? null,
        schoolId: input.schoolId ?? null,
        result: input.result,
        reasonCode: input.reasonCode ?? null,
        requestId: input.requestId ?? null,
        beforeSafe: sanitizeAuditPayload(input.beforeSafe) ?? Prisma.JsonNull,
        afterSafe: sanitizeAuditPayload(input.afterSafe) ?? Prisma.JsonNull,
      },
    });
  }

  async record(input: RecordSupervisionAuditInput) {
    return this.recordTx(this.prisma, input);
  }

  async listEvents(query: ListSupervisionAuditQuery) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const where: Prisma.SupervisionAuditEventWhereInput = {
      ...(query.provinceId !== undefined ? { provinceId: query.provinceId } : {}),
      ...(query.actorType ? { actorType: query.actorType } : {}),
      ...(query.actorId !== undefined ? { actorId: query.actorId } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.actions && query.actions.length > 0
        ? { action: { in: query.actions } }
        : {}),
      ...(query.targetType ? { targetType: query.targetType } : {}),
      ...(query.targetId ? { targetId: query.targetId } : {}),
      ...(query.dateFrom || query.dateTo
        ? {
            occurredAt: {
              ...(query.dateFrom ? { gte: query.dateFrom } : {}),
              ...(query.dateTo ? { lt: query.dateTo } : {}),
            },
          }
        : {}),
    };

    const [total, items] = await Promise.all([
      this.prisma.supervisionAuditEvent.count({ where }),
      this.prisma.supervisionAuditEvent.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: items.map((e) => ({
        eventUuid: e.eventUuid,
        actorType: e.actorType,
        actorId: e.actorId,
        actorRoleAtEvent: e.actorRoleAtEvent,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        provinceId: e.provinceId,
        districtId: e.districtId,
        schoolId: e.schoolId,
        result: e.result,
        reasonCode: e.reasonCode,
        requestId: e.requestId,
        beforeSafe: e.beforeSafe,
        afterSafe: e.afterSafe,
        occurredAt: e.occurredAt.toISOString(),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}
