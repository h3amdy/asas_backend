// src/school/teacher/lesson-targeting/lesson-delivery.service.ts
// ─── محرك النشر (Per-Target Publishing — DEC-020→024 v3.0) ─────────────
// مسؤول عن:
//   1. نشر فوري (OPEN) → لكل target: published_at = NOW
//   2. جدولة (SCHEDULED) → لكل target: scheduled_at = computed
//   3. Cron → publishDueTargets → targets المستحقة
//   4. إلغاء الجدولة → targets المجدولة
//   5. أرشفة → دروس منشورة/مجدولة
//   6. إعادة حساب Lesson.status (Derived Aggregate)
// ───────────────────────────────────────────────────────────────────────

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { markDirtySchoolTermByLessonAfterCommit } from '../../../supervision/reporting/helpers/dirty-snapshot.helper';
import { DeliveryPolicy } from '@prisma/client';
import { computeEarliestSlotScheduledAtUtc } from '../../common/helpers/lesson-schedule-time.helper';
import { isTimetableSlotValidForLesson } from '../../common/helpers/lesson-slot-validity.helper';

@Injectable()
export class LessonDeliveryService {
    private readonly logger = new Logger(LessonDeliveryService.name);

    constructor(private readonly prisma: PrismaService) {}

    // ═══════════════════════════════════════════════════════════════════
    // ██ ENTRY POINT — deliver() ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * نقطة الدخول الرئيسية للنشر — يقرأ سياسة المدرسة ويُنفّذ
     * SRS-P4-05: النشر
     */
    async deliverLesson(params: {
        lessonId: number;
        schoolId: number;
        actorUserId: number;
        policy: DeliveryPolicy;
    }) {
        const { lessonId, schoolId, actorUserId, policy } = params;

        switch (policy) {
            case 'OPEN':
                return this.deliverOpen(lessonId, actorUserId);

            case 'SCHEDULED':
                return this.deliverScheduled(lessonId, actorUserId);

            case 'MANUAL':
                throw new BadRequestException(
                    'سياسة المدرسة تتطلب موافقة المدير/المشرف — هذه الميزة غير متاحة حالياً',
                );
        }
    }

    private async lockLessonAndCheckCrossTeacher(
        tx: any,
        lessonId: number,
    ): Promise<{
        alreadyDeliveredResponse?: any;
        lockedLesson: any;
    }> {
        // 1. قراءة أولية خفيفة (بدون FOR UPDATE) لمعرفة (templateId, teacherId) وتوحيد ترتيب الأقفال مع saveTargeting
        const initialLesson = await tx.lesson.findUnique({
            where: { id: lessonId },
            select: {
                id: true,
                templateId: true,
                teacherId: true,
            },
        });

        if (!initialLesson) {
            throw new BadRequestException('الدرس غير موجود');
        }

        // 2. أخذ قفل (templateId, -teacherId) ثم أقفال (templateId, sectionId) بترتيب تصاعدي قبل أي قفل صف على lessons (منع Deadlock AB-BA)
        if (
            typeof tx?.$executeRaw === 'function' &&
            initialLesson.templateId != null &&
            initialLesson.teacherId != null
        ) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${initialLesson.templateId} AS INTEGER), CAST(${-initialLesson.teacherId} AS INTEGER))`;

            if (typeof tx.lessonTarget?.findMany === 'function') {
                const currentTargets = await tx.lessonTarget.findMany({
                    where: { lessonId },
                    select: { sectionId: true },
                });
                const initialSectionIds = (currentTargets ?? [])
                    .map((t: any) => t.sectionId)
                    .filter((id: unknown): id is number => typeof id === 'number');
                const sorted = [...new Set<number>(initialSectionIds)].sort((a, b) => a - b);
                for (const sectionId of sorted) {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${initialLesson.templateId} AS INTEGER), CAST(${sectionId} AS INTEGER))`;
                }
            }
        }

        // 3. الآن قفل صف Lesson بعد اكتساب الأقفال الاستشارية بالترتيب الموحد
        if (typeof tx?.$queryRaw === 'function') {
            await tx.$queryRaw`SELECT "id" FROM "lessons" WHERE "id" = ${lessonId} FOR UPDATE`;
        }

        const lockedLesson = await tx.lesson.findUnique({
            where: { id: lessonId },
            select: {
                id: true,
                uuid: true,
                schoolId: true,
                subjectId: true,
                templateId: true,
                teacherId: true,
                status: true,
                deliveryMethod: true,
                linkType: true,
                template: {
                    select: { contentRevision: true, questionsRevision: true },
                },
                targets: {
                    include: {
                        section: { select: { uuid: true, name: true } },
                    },
                },
            },
        });

        if (!lockedLesson) {
            throw new BadRequestException('الدرس غير موجود');
        }

        if (lockedLesson.status === 'ARCHIVED') {
            throw new BadRequestException('الدرس مؤرشف — لا يمكن نشره');
        }

        if (lockedLesson.status === 'DRAFT') {
            throw new BadRequestException('الدرس مسودة — يجب تجهيزه واستهدافه أولاً');
        }

        if (
            lockedLesson.status === 'PUBLISHED' ||
            lockedLesson.status === 'SCHEDULED'
        ) {
            const targets = lockedLesson.targets ?? [];
            const hasDeliveredOrScheduledTarget = targets.some(
                (t: any) => t.publishedAt !== null || t.scheduledAt !== null,
            );
            if (!hasDeliveredOrScheduledTarget) {
                throw new BadRequestException(
                    'حالة الدرس غير متسقة — لا توجد شُعب منشورة أو مجدولة فعلياً',
                );
            }
            return {
                lockedLesson,
                alreadyDeliveredResponse: {
                    uuid: lockedLesson.uuid,
                    status: lockedLesson.status,
                    deliveryMethod: lockedLesson.deliveryMethod ?? 'OPEN',
                    alreadyDelivered: true,
                    summary: {
                        publishedNow: targets.filter((t: any) => t.publishedAt !== null)
                            .length,
                        scheduledForLater: targets.filter(
                            (t: any) => t.scheduledAt !== null && t.publishedAt === null,
                        ).length,
                    },
                    targets: targets.map((t: any) => ({
                        sectionUuid: t.section?.uuid ?? '',
                        sectionName: t.section?.name ?? '',
                        publishedAt: t.publishedAt
                            ? new Date(t.publishedAt).toISOString()
                            : null,
                        scheduledAt: t.scheduledAt
                            ? new Date(t.scheduledAt).toISOString()
                            : null,
                    })),
                },
            };
        }

        const sectionIds = (lockedLesson.targets ?? [])
            .map((t: any) => t.sectionId)
            .filter((id: unknown): id is number => typeof id === 'number');

        if (
            lockedLesson.templateId != null &&
            lockedLesson.teacherId != null &&
            sectionIds.length > 0
        ) {
            if (typeof tx.lessonTarget?.findMany === 'function') {
                const conflicts = await tx.lessonTarget.findMany({
                    where: {
                        sectionId: { in: sectionIds },
                        lesson: {
                            templateId: lockedLesson.templateId,
                            schoolId: lockedLesson.schoolId,
                            teacherId: { not: lockedLesson.teacherId },
                            isDeleted: false,
                            status: { not: 'ARCHIVED' },
                        },
                    },
                    include: {
                        section: { select: { name: true } },
                        lesson: {
                            select: {
                                teacher: {
                                    select: {
                                        user: {
                                            select: { name: true, displayName: true },
                                        },
                                    },
                                },
                            },
                        },
                    },
                });
                if (Array.isArray(conflicts) && conflicts.length > 0) {
                    const first = conflicts[0];
                    const colleagueName =
                        first.lesson?.teacher?.user?.displayName ||
                        first.lesson?.teacher?.user?.name ||
                        'زميل آخر';
                    throw new ConflictException(
                        `الشعبة "${first.section?.name ?? ''}" مستهدفة أو منشورة مسبقاً لهذا الدرس بواسطة ${colleagueName}`,
                    );
                }
            }
        }

        return { lockedLesson };
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ OPEN — نشر فوري لكل targets ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * DEC-022 §5: OPEN → كل targets تُنشر فوراً
     * لكل target: published_at = NOW
     * ثم recalculateLessonStatus → PUBLISHED
     */
    private async deliverOpen(lessonId: number, actorUserId: number) {
        const result = await this.prisma.$transaction(async (tx) => {
            const { lockedLesson, alreadyDeliveredResponse } =
                await this.lockLessonAndCheckCrossTeacher(tx, lessonId);
            if (alreadyDeliveredResponse) {
                return alreadyDeliveredResponse;
            }

            return this.executeOpenDeliveryTx(tx, lockedLesson, actorUserId);
        });
        if (
            !(result as any)?.alreadyDelivered &&
            (result?.summary?.publishedNow ?? 0) > 0
        ) {
            await markDirtySchoolTermByLessonAfterCommit(
                this.prisma,
                lessonId,
                'LESSON_PUBLISH',
            );
        }
        return result;
    }

    private async executeOpenDeliveryTx(
        tx: any,
        lockedLesson: any,
        actorUserId: number,
    ) {
        const lessonId = lockedLesson.id;
        const now = new Date();

        // 1. نشر كل targets
        const targets = await tx.lessonTarget.findMany({
            where: { lessonId },
            include: { section: { select: { uuid: true, name: true } } },
        });

        if (targets.length === 0) {
            throw new BadRequestException('يجب استهداف شعبة واحدة على الأقل');
        }

        const publishedTargets: Array<{
            targetId: number;
            sectionUuid: string;
            sectionName: string;
        }> = [];

        for (const target of targets) {
            await tx.lessonTarget.update({
                where: { id: target.id },
                data: { publishedAt: now },
            });

            // سجل لكل target
            await tx.lessonDeliveryLog.create({
                data: {
                    lessonId,
                    targetId: target.id,
                    actorUserId,
                    action: 'PUBLISH_TARGET',
                    policyAtTime: 'OPEN',
                    details: JSON.stringify({
                        sectionId: target.sectionId,
                        publishedAt: now.toISOString(),
                    }),
                },
            });

            publishedTargets.push({
                targetId: target.id,
                sectionUuid: target.section.uuid,
                sectionName: target.section.name,
            });
        }

        // 2. سجل إجمالي — DEC-021 §6: OPEN → PUBLISH_ALL
        await tx.lessonDeliveryLog.create({
            data: {
                lessonId,
                actorUserId,
                action: 'PUBLISH_ALL',
                policyAtTime: 'OPEN',
                details: JSON.stringify({
                    targetCount: publishedTargets.length,
                    publishedAt: now.toISOString(),
                    targetIds: publishedTargets.map(t => t.targetId),
                }),
            },
        });

        // 3. إعادة حساب حالة الدرس + تعيين deliveryMethod + مزامنة المراجعة المعتمدة
        const newStatus = await this.recalculateLessonStatus(tx, lessonId);

        await tx.lesson.update({
            where: { id: lessonId },
            data: {
                deliveryMethod: 'OPEN',
                ...(lockedLesson.template
                    ? {
                          acknowledgedContentRevision:
                              lockedLesson.template.contentRevision,
                          acknowledgedQuestionsRevision:
                              lockedLesson.template.questionsRevision,
                      }
                    : {}),
            },
        });

        return {
            uuid: lockedLesson.uuid,
            status: newStatus,
            deliveryMethod: 'OPEN',
            summary: {
                publishedNow: publishedTargets.length,
                scheduledForLater: 0,
            },
            targets: publishedTargets.map((t) => ({
                sectionUuid: t.sectionUuid,
                sectionName: t.sectionName,
                publishedAt: now.toISOString(),
                scheduledAt: null,
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ SCHEDULED — جدولة حسب الحصص (per-target) ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * DEC-022 §5: SCHEDULED
     * - ADDITIONAL → نشر فوري (لا جدولة للدروس الإضافية — BR-P4-09)
     * - SLOT_COVERAGE → لكل target: حساب scheduledAt من حصصها
     *   → إذا التاريخ مرّ: published_at = NOW (late delivery)
     *   → إذا التاريخ مستقبلي: scheduled_at = computed
     */
    private async deliverScheduled(lessonId: number, actorUserId: number) {
        const result = await this.prisma.$transaction(async (tx) => {
            const { lockedLesson, alreadyDeliveredResponse } =
                await this.lockLessonAndCheckCrossTeacher(tx, lessonId);
            if (alreadyDeliveredResponse) {
                return alreadyDeliveredResponse;
            }

            // BR-P4-09: دروس ADDITIONAL تُنشر فوراً مع SCHEDULED (تحت نفس القفل والمعاملة)
            if (lockedLesson.linkType !== 'SLOT_COVERAGE') {
                this.logger.log(
                    `Lesson ${lockedLesson.uuid}: ADDITIONAL with SCHEDULED policy → publishing immediately`,
                );
                return this.executeOpenDeliveryTx(tx, lockedLesson, actorUserId);
            }

            const now = new Date();

            // جلب targets مع حصصها والتحقق من صلاحيتها حسب حالة الجدول الحالية
            const targets = await tx.lessonTarget.findMany({
                where: { lessonId },
                include: {
                    section: { select: { uuid: true, name: true } },
                    timetableSlots: {
                        include: {
                            timetableSlot: {
                                select: {
                                    uuid: true,
                                    weekday: true,
                                    lessonNumber: true,
                                    isDeleted: true,
                                    subjectSectionId: true,
                                    timetable: {
                                        select: {
                                            sectionId: true,
                                            status: true,
                                            isDeleted: true,
                                            section: {
                                                select: {
                                                    isDeleted: true,
                                                    grade: {
                                                        select: {
                                                            schoolId: true,
                                                            isDeleted: true,
                                                        },
                                                    },
                                                },
                                            },
                                            term: { select: { startDate: true } },
                                        },
                                    },
                                    subjectSection: {
                                        select: {
                                            subjectId: true,
                                            sectionId: true,
                                            isDeleted: true,
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            });

            if (targets.length === 0) {
                throw new BadRequestException('يجب استهداف شعبة واحدة على الأقل');
            }

            const targetedSectionIds = new Set(targets.map((t) => t.sectionId));
            const targetsWithValidSlots = targets.map((target) => ({
                target,
                validSlots: target.timetableSlots.filter((lts) =>
                    isTimetableSlotValidForLesson(lts.timetableSlot, {
                        schoolId: lockedLesson.schoolId,
                        subjectId: lockedLesson.subjectId,
                        expectedSectionId: target.sectionId,
                        targetedSectionIds,
                    }),
                ),
            }));

            // DR-022-02 (S4): SLOT_COVERAGE بدون حصص صالحة مربوطة → خطأ 400
            const totalSlots = targetsWithValidSlots.reduce(
                (sum, item) => sum + item.validSlots.length,
                0,
            );
            if (totalSlots === 0) {
                throw new BadRequestException(
                    'يجب ربط حصة واحدة على الأقل في سياسة حسب الجدول. يمكنك إضافة حصص أو تغيير نوع الربط إلى "إضافي".',
                );
            }

            let publishedNow = 0;
            let scheduledForLater = 0;
            const targetResults: Array<{
                sectionUuid: string;
                sectionName: string;
                publishedAt: string | null;
                scheduledAt: string | null;
            }> = [];

            for (const { target, validSlots } of targetsWithValidSlots) {
                // حساب أقرب تاريخ حصة صالحة لهذا الـ target
                const scheduledAt = this.computeEarliestSlotDate(validSlots);

                if (!scheduledAt || scheduledAt <= now) {
                    // لا حصص أو التاريخ مرّ → نشر فوري
                    await tx.lessonTarget.update({
                        where: { id: target.id },
                        data: { publishedAt: now },
                    });

                    await tx.lessonDeliveryLog.create({
                        data: {
                            lessonId,
                            targetId: target.id,
                            actorUserId,
                            action: 'PUBLISH_TARGET',
                            policyAtTime: 'SCHEDULED',
                            details: JSON.stringify({
                                sectionId: target.sectionId,
                                lateDelivery: !!scheduledAt,
                                noSlots: !scheduledAt && validSlots.length === 0,
                                publishedAt: now.toISOString(),
                            }),
                        },
                    });

                    publishedNow++;
                    targetResults.push({
                        sectionUuid: target.section.uuid,
                        sectionName: target.section.name,
                        publishedAt: now.toISOString(),
                        scheduledAt: null,
                    });
                } else {
                    // التاريخ مستقبلي → جدولة
                    await tx.lessonTarget.update({
                        where: { id: target.id },
                        data: { scheduledAt },
                    });

                    await tx.lessonDeliveryLog.create({
                        data: {
                            lessonId,
                            targetId: target.id,
                            actorUserId,
                            action: 'SCHEDULE_TARGETS',
                            policyAtTime: 'SCHEDULED',
                            details: JSON.stringify({
                                sectionId: target.sectionId,
                                scheduledAt: scheduledAt.toISOString(),
                            }),
                        },
                    });

                    scheduledForLater++;
                    targetResults.push({
                        sectionUuid: target.section.uuid,
                        sectionName: target.section.name,
                        publishedAt: null,
                        scheduledAt: scheduledAt.toISOString(),
                    });
                }
            }

            // deliveryMethod + مزامنة المراجعة المعتمدة + إعادة حساب الحالة
            await tx.lesson.update({
                where: { id: lessonId },
                data: {
                    deliveryMethod: 'SCHEDULED',
                    ...(lockedLesson.template
                        ? {
                              acknowledgedContentRevision:
                                  lockedLesson.template.contentRevision,
                              acknowledgedQuestionsRevision:
                                  lockedLesson.template.questionsRevision,
                          }
                        : {}),
                },
            });
            const newStatus = await this.recalculateLessonStatus(tx, lessonId);

            return {
                uuid: lockedLesson.uuid,
                status: newStatus,
                deliveryMethod: 'SCHEDULED',
                summary: { publishedNow, scheduledForLater },
                targets: targetResults,
            };
        });
        if (
            !(result as any)?.alreadyDelivered &&
            (result?.summary?.publishedNow ?? 0) > 0
        ) {
            await markDirtySchoolTermByLessonAfterCommit(
                this.prisma,
                lessonId,
                'LESSON_PUBLISH',
            );
        }
        return result;
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ CRON — نشر targets المستحقة ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * SRS-P4-06: Cron Job — publishDueTargets
     * يبحث عن targets: scheduled_at <= NOW AND published_at IS NULL
     * @returns عدد الـ targets المنشورة
     */
    async publishDueTargets(): Promise<number> {
        const now = new Date();

        const dueTargets = await this.prisma.lessonTarget.findMany({
            where: {
                scheduledAt: { lte: now },
                publishedAt: null,
                lesson: {
                    isDeleted: false,
                    status: 'SCHEDULED', // DEC-020 §9: Cron يبحث في targets لدروس SCHEDULED فقط
                },
            },
            select: {
                id: true,
                lessonId: true,
                sectionId: true,
                lesson: { select: { uuid: true, teacherId: true } },
            },
        });

        if (dueTargets.length === 0) return 0;

        this.logger.log(`Found ${dueTargets.length} due target(s) to publish`);

        let published = 0;

        for (const target of dueTargets) {
            try {
                await this.prisma.$transaction(async (tx) => {
                    // 1. نشر الـ target
                    await tx.lessonTarget.update({
                        where: { id: target.id },
                        data: { publishedAt: now },
                    });

                    // 2. سجل — المنفّذ هو النظام (المعلم صاحب الدرس)
                    await tx.lessonDeliveryLog.create({
                        data: {
                            lessonId: target.lessonId,
                            targetId: target.id,
                            actorUserId: target.lesson.teacherId,
                            action: 'PUBLISH_TARGET',
                            policyAtTime: 'SCHEDULED',
                            details: JSON.stringify({
                                triggeredBy: 'CRON_JOB',
                                sectionId: target.sectionId,
                                publishedAt: now.toISOString(),
                            }),
                        },
                    });

                    // 3. إعادة حساب حالة الدرس
                    await this.recalculateLessonStatus(tx, target.lessonId);
                });

                await markDirtySchoolTermByLessonAfterCommit(
                    this.prisma,
                    target.lessonId,
                    'LESSON_SCHEDULED_PUBLISH',
                );
                published++;
                this.logger.log(
                    `Published target ${target.id} for lesson ${target.lesson.uuid}`,
                );
            } catch (error) {
                this.logger.error(
                    `Failed to publish target ${target.id}: ${error}`,
                );
                // تابع مع الأخرى — retry في الدورة التالية
            }
        }

        return published;
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ CANCEL — إلغاء الجدولة ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * SRS-P4-07: إلغاء الجدولة
     * Pre-condition: لا يوجد target منشور (published_at != null)
     * يُرجع كل targets إلى scheduled_at = null
     * ثم recalculateLessonStatus → READY
     */
    async cancelSchedule(params: {
        lessonId: number;
        actorUserId: number;
    }): Promise<{ uuid: string; status: string }> {
        const { lessonId, actorUserId } = params;

        return this.prisma.$transaction(async (tx) => {
            const lesson = await tx.lesson.findUnique({
                where: { id: lessonId },
                select: { uuid: true, status: true },
            });

            if (!lesson) throw new BadRequestException('الدرس غير موجود');
            if (lesson.status !== 'SCHEDULED') {
                throw new BadRequestException('الدرس ليس مُجدولاً');
            }

            // تحقق: لا targets منشورة (DEC-020 E7)
            const publishedCount = await tx.lessonTarget.count({
                where: { lessonId, publishedAt: { not: null } },
            });
            if (publishedCount > 0) {
                throw new BadRequestException(
                    'لا يمكن إلغاء الجدولة — يوجد شُعب منشورة بالفعل',
                );
            }

            // إلغاء جدولة كل targets
            await tx.lessonTarget.updateMany({
                where: { lessonId, scheduledAt: { not: null } },
                data: { scheduledAt: null },
            });

            // سجل
            await tx.lessonDeliveryLog.create({
                data: {
                    lessonId,
                    actorUserId,
                    action: 'CANCEL_SCHEDULE',
                    details: JSON.stringify({ cancelledAt: new Date().toISOString() }),
                },
            });

            // إعادة حساب → READY
            const newStatus = await this.recalculateLessonStatus(tx, lessonId);

            return { uuid: lesson.uuid, status: newStatus };
        });
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ ARCHIVE — أرشفة ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * SRS-P4-08: الأرشفة — حدث مستقل (DEC-021 §4.3)
     * يُلغي كل targets المجدولة ثم يُؤرشف
     */
    async archiveLessons(params: {
        yearId: number;
        termId?: number;
        actorUserId: number;
    }): Promise<number> {
        const { yearId, termId, actorUserId } = params;

        const whereClause: any = {
            yearId,
            status: { in: ['PUBLISHED', 'SCHEDULED'] },
            isDeleted: false,
        };
        if (termId) whereClause.termId = termId;

        const lessons = await this.prisma.lesson.findMany({
            where: whereClause,
            select: { id: true, uuid: true },
        });

        let archived = 0;

        for (const lesson of lessons) {
            try {
                await this.prisma.$transaction(async (tx) => {
                    // إلغاء targets المجدولة (INV-005)
                    await tx.lessonTarget.updateMany({
                        where: {
                            lessonId: lesson.id,
                            scheduledAt: { not: null },
                            publishedAt: null,
                        },
                        data: { scheduledAt: null },
                    });

                    // أرشفة
                    await tx.lesson.update({
                        where: { id: lesson.id },
                        data: { status: 'ARCHIVED' },
                    });

                    // سجل
                    await tx.lessonDeliveryLog.create({
                        data: {
                            lessonId: lesson.id,
                            actorUserId,
                            action: 'ARCHIVE',
                            details: JSON.stringify({
                                yearId,
                                termId: termId ?? null,
                            }),
                        },
                    });
                });

                archived++;
            } catch (error) {
                this.logger.error(`Failed to archive lesson ${lesson.uuid}: ${error}`);
            }
        }

        return archived;
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ INVALIDATE — إبطال الجدولة عند حذف حصة ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * DEC-022 DR-022-05: عند حذف حصة → أبطل جدولة الـ target
     * فقط إذا لم يُنشر بعد
     */
    async handleScheduleInvalidated(targetId: number, actorUserId: number): Promise<void> {
        const target = await this.prisma.lessonTarget.findUnique({
            where: { id: targetId },
            select: { id: true, publishedAt: true, scheduledAt: true, lessonId: true },
        });

        if (!target || target.publishedAt || !target.scheduledAt) return;

        await this.prisma.$transaction(async (tx) => {
            await tx.lessonTarget.update({
                where: { id: targetId },
                data: { scheduledAt: null },
            });

            await tx.lessonDeliveryLog.create({
                data: {
                    lessonId: target.lessonId,
                    targetId,
                    actorUserId,
                    action: 'INVALIDATE_SCHEDULE',
                    details: JSON.stringify({ reason: 'SLOT_DELETED' }),
                },
            });

            await this.recalculateLessonStatus(tx, target.lessonId);
        });
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ PRIVATE — recalculateLessonStatus (DEC-020 §12) ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Derived Aggregate: يحسب Lesson.status من حالة الـ targets
     * 
     * القواعد (DEC-020 v3.0):
     * - كل targets published → PUBLISHED
     * - بعض targets scheduled (وبقيتها published أو لا شيء) → SCHEDULED
     * - لا scheduled ولا published → READY
     * - ARCHIVED → لا يتغير (فقط عبر archive())
     */
    private async recalculateLessonStatus(
        tx: any,
        lessonId: number,
    ): Promise<string> {
        const lesson = await tx.lesson.findUnique({
            where: { id: lessonId },
            select: { status: true },
        });

        // لا نُغيّر ARCHIVED
        if (lesson?.status === 'ARCHIVED') return 'ARCHIVED';

        const targets = await tx.lessonTarget.findMany({
            where: { lessonId },
            select: { publishedAt: true, scheduledAt: true },
        });

        if (targets.length === 0) {
            await tx.lesson.update({
                where: { id: lessonId },
                data: { status: 'READY' },
            });
            return 'READY';
        }

        const allPublished = targets.every((t: any) => t.publishedAt !== null);
        const anyScheduled = targets.some((t: any) => t.scheduledAt !== null && t.publishedAt === null);

        let newStatus: string;
        if (allPublished) {
            newStatus = 'PUBLISHED';
        } else if (anyScheduled) {
            newStatus = 'SCHEDULED';
        } else {
            // بعض targets منشورة + بعضها بدون جدولة → لا يزال SCHEDULED
            // (لأن الدرس لم يكتمل نشره)
            const anyPublished = targets.some((t: any) => t.publishedAt !== null);
            newStatus = anyPublished ? 'SCHEDULED' : 'READY';
        }

        await tx.lesson.update({
            where: { id: lessonId },
            data: { status: newStatus },
        });

        // DEC-020 §12: التحقق من الثوابت بعد كل عملية
        this.assertLessonInvariants(newStatus, targets);

        return newStatus;
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ PRIVATE — حساب تاريخ النشر ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * حساب أقرب تاريخ حصة من بيانات LessonTimetableSlot
     * يعتمد على weekDate + weekday لحساب التاريخ الفعلي بتوقيت المدرسة (Asia/Aden)
     */
    private computeEarliestSlotDate(
        timetableSlots: Array<{
            weekDate: Date | null;
            timetableSlot: {
                weekday: number;
                timetable: {
                    term: { startDate: Date | null };
                };
            };
        }>,
    ): Date | null {
        return computeEarliestSlotScheduledAtUtc(
            timetableSlots.map((lts) => ({
                weekDate: lts.weekDate,
                weekday: lts.timetableSlot.weekday,
                termStartDate: lts.timetableSlot.timetable.term.startDate,
            })),
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    // ██ PRIVATE — التحقق من الثوابت المعمارية (DEC-020 §12-13) ██
    // ═══════════════════════════════════════════════════════════════════

    /**
     * DEC-020 §12: التحقق من صحة الحالة بعد كل عملية
     * IMP-001 → IMP-005: حالات مستحيلة = Bug
     */
    private assertLessonInvariants(
        status: string,
        targets: Array<{ publishedAt: Date | null; scheduledAt: Date | null }>,
    ): void {
        const allPublished = targets.every((t) => t.publishedAt !== null);
        const anyPublished = targets.some((t) => t.publishedAt !== null);
        const anyScheduled = targets.some(
            (t) => t.scheduledAt !== null && t.publishedAt === null,
        );

        // IMP-001: PUBLISHED + target بدون published_at
        if (status === 'PUBLISHED' && !allPublished) {
            this.logger.error(
                `[INVARIANT VIOLATION IMP-001] status=PUBLISHED but not all targets published`,
            );
        }

        // IMP-002: READY + target فيه published_at
        if (status === 'READY' && anyPublished) {
            this.logger.error(
                `[INVARIANT VIOLATION IMP-002] status=READY but some targets have published_at`,
            );
        }

        // IMP-003: READY + target فيه scheduled_at
        if (status === 'READY' && anyScheduled) {
            this.logger.error(
                `[INVARIANT VIOLATION IMP-003] status=READY but some targets have scheduled_at`,
            );
        }

        // IMP-005: ARCHIVED + target مُجدول غير منشور
        if (status === 'ARCHIVED' && anyScheduled) {
            this.logger.error(
                `[INVARIANT VIOLATION IMP-005] status=ARCHIVED but some targets still scheduled`,
            );
        }
    }
}
