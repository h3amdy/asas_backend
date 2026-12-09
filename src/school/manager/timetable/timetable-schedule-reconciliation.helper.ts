// src/school/manager/timetable/timetable-schedule-reconciliation.helper.ts
// ─── منطق مشترك لمواءمة جدولة الدروس عند تعديل أو حذف حصص الجدول (DR-022-05) ──
import { ForbiddenException } from '@nestjs/common';
import { computeEarliestSlotScheduledAtUtc } from '../../common/helpers/lesson-schedule-time.helper';

export type TimetableSlotChangeReason =
    | 'SLOT_DELETED'
    | 'SLOT_CLEARED'
    | 'SLOT_SUBJECT_CHANGED'
    | 'SLOT_RESCHEDULED';

export interface ChangedTimetableSlot {
    slotId: number;
    slotUuid: string;
    reason: TimetableSlotChangeReason;
    previousSubjectSectionId?: number | null;
    newSubjectSectionId?: number | null;
}

export interface ReconciliationResult {
    affectedTargets: number;
    invalidatedTargets: number;
    recalculatedTargets: number;
}

/**
 * يُعيد تقييم جميع أهداف الدروس المُجدولة (غير المنشورة وغير المؤرشفة)
 * المرتبطة بالحصص التي تغيّرت أو حُذفت داخل نفس معاملة قاعدة البيانات.
 */
export async function reconcileScheduledTargetsForChangedSlots(
    tx: any,
    params: {
        changedSlots: ChangedTimetableSlot[];
        actorUserId: number | null;
        now?: Date;
    },
): Promise<ReconciliationResult> {
    const { changedSlots, actorUserId } = params;
    const now = params.now ?? new Date();

    if (changedSlots.length === 0) {
        return { affectedTargets: 0, invalidatedTargets: 0, recalculatedTargets: 0 };
    }

    const changeBySlotId = new Map<number, ChangedTimetableSlot>();
    for (const change of changedSlots) {
        changeBySlotId.set(change.slotId, change);
    }

    const linkedLessonSlots = await tx.lessonTimetableSlot.findMany({
        where: { timetableSlotId: { in: Array.from(changeBySlotId.keys()) } },
        select: {
            timetableSlotId: true,
            target: {
                select: {
                    id: true,
                    lessonId: true,
                    sectionId: true,
                    publishedAt: true,
                    scheduledAt: true,
                },
            },
        },
    });

    const affectedByTarget = new Map<
        number,
        { currentScheduledAt: Date; changes: ChangedTimetableSlot[] }
    >();

    for (const lts of linkedLessonSlots) {
        const target = lts.target;
        // لا نتدخل مطلقاً إذا كان الـ target منشوراً بالفعل أو غير مُجدول
        if (!target || target.publishedAt || target.scheduledAt === null) continue;

        const change = changeBySlotId.get(lts.timetableSlotId);
        if (!change) continue;

        let entry = affectedByTarget.get(target.id);
        if (!entry) {
            entry = { currentScheduledAt: target.scheduledAt, changes: [] };
            affectedByTarget.set(target.id, entry);
        }
        entry.changes.push(change);
    }

    if (affectedByTarget.size === 0) {
        return { affectedTargets: 0, invalidatedTargets: 0, recalculatedTargets: 0 };
    }

    let invalidatedTargets = 0;
    let recalculatedTargets = 0;

    for (const [targetId, entry] of affectedByTarget) {
        const target = await tx.lessonTarget.findUnique({
            where: { id: targetId },
            select: {
                lessonId: true,
                sectionId: true,
                lesson: { select: { subjectId: true, status: true } },
            },
        });
        if (!target || target.lesson?.status === 'ARCHIVED') continue;

        const lessonSubjectId = target.lesson?.subjectId;
        const remainingSlots = await tx.lessonTimetableSlot.findMany({
            where: {
                targetId,
                timetableSlot: {
                    isDeleted: false,
                    subjectSectionId: { not: null },
                    ...(lessonSubjectId != null
                        ? {
                              subjectSection: {
                                  subjectId: lessonSubjectId,
                                  sectionId: target.sectionId,
                                  isDeleted: false,
                              },
                          }
                        : {}),
                },
            },
            include: {
                timetableSlot: {
                    include: {
                        timetable: {
                            include: { term: { select: { startDate: true } } },
                        },
                    },
                },
            },
        });

        const earliest =
            remainingSlots.length === 0
                ? null
                : computeEarliestSlotScheduledAtUtc(
                      remainingSlots.map((rs: any) => ({
                          weekDate: rs.weekDate,
                          weekday: rs.timetableSlot.weekday,
                          termStartDate: rs.timetableSlot.timetable?.term?.startDate ?? null,
                      })),
                      { onlyAfter: now },
                  );

        if (!earliest) {
            if (actorUserId == null) {
                throw new ForbiddenException('ACTOR_REQUIRED');
            }

            await tx.lessonTarget.update({
                where: { id: targetId },
                data: { scheduledAt: null },
            });

            const primaryChange = entry.changes[0];
            const reason =
                remainingSlots.length === 0
                    ? primaryChange.reason
                    : 'ALL_REMAINING_SLOTS_PAST';

            const detailsPayload: Record<string, unknown> = {
                reason,
                deletedSlotUuid: primaryChange.slotUuid,
                affectedSlotUuids: Array.from(
                    new Set(entry.changes.map((c) => c.slotUuid)),
                ),
                sectionId: target.sectionId,
            };
            if (primaryChange.previousSubjectSectionId !== undefined) {
                detailsPayload.previousSubjectSectionId =
                    primaryChange.previousSubjectSectionId;
                detailsPayload.newSubjectSectionId =
                    primaryChange.newSubjectSectionId ?? null;
            }

            await tx.lessonDeliveryLog.create({
                data: {
                    lessonId: target.lessonId,
                    targetId,
                    actorUserId,
                    action: 'INVALIDATE_SCHEDULE',
                    details: JSON.stringify(detailsPayload),
                },
            });

            invalidatedTargets++;
        } else {
            await tx.lessonTarget.update({
                where: { id: targetId },
                data: { scheduledAt: earliest },
            });
            recalculatedTargets++;
        }

        // إعادة حساب حالة الدرس (DEC-020 §10, DEC-022 §10)
        const lesson =
            target.lesson ??
            (await tx.lesson.findUnique({
                where: { id: target.lessonId },
                select: { status: true },
            }));
        if (lesson && lesson.status !== 'ARCHIVED') {
            const allTargets = await tx.lessonTarget.findMany({
                where: { lessonId: target.lessonId },
                select: { publishedAt: true, scheduledAt: true },
            });
            const allPublished = allTargets.every((t: any) => t.publishedAt !== null);
            const anyScheduled = allTargets.some(
                (t: any) => t.scheduledAt !== null && t.publishedAt === null,
            );
            const anyPublished = allTargets.some((t: any) => t.publishedAt !== null);

            let newStatus: string;
            if (allPublished) newStatus = 'PUBLISHED';
            else if (anyScheduled || anyPublished) newStatus = 'SCHEDULED';
            else newStatus = 'READY';

            await tx.lesson.update({
                where: { id: target.lessonId },
                data: { status: newStatus },
            });
        }
    }

    return {
        affectedTargets: affectedByTarget.size,
        invalidatedTargets,
        recalculatedTargets,
    };
}

