// src/school/teacher/lesson-targeting/teacher-lesson-targeting.service.ts
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SaveTargetingDto } from '../lessons/dto/save-targeting.dto';
import { AcknowledgeColleagueEditDto } from '../lessons/dto/acknowledge-colleague-edit.dto';
import { LessonDeliveryService } from './lesson-delivery.service';
import { assertMinimumQuestionsForPublish } from '../../../common/validation/lesson-questions.rule';
import { assertLessonMediaReadyForPublish } from '../../../common/validation/lesson-media-readiness.rule';
import { isTimetableSlotValidForLesson } from '../../common/helpers/lesson-slot-validity.helper';

@Injectable()
export class TeacherLessonTargetingService {
    private readonly logger = new Logger(TeacherLessonTargetingService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly deliveryService: LessonDeliveryService,
    ) {}

    private async getTeacherContext(schoolId: number, userUuid: string) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId },
            include: { teacher: { select: { userId: true } } },
        });
        if (!user || !user.teacher) throw new ForbiddenException('ليس لديك صلاحية');
        return { userId: user.id, teacherId: user.teacher.userId };
    }

    private async assertOwnsSubject(schoolId: number, teacherId: number, subjectUuid: string) {
        const subject = await this.prisma.subject.findFirst({ where: { uuid: subjectUuid, schoolId, isDeleted: false } });
        if (!subject) throw new NotFoundException('المادة غير موجودة');
        const a = await this.prisma.subjectSectionTeacher.findFirst({
            where: { teacherId, isDeleted: false, isActive: true, subjectSection: { subjectId: subject.id, isDeleted: false } },
        });
        if (!a) throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        return { subjectId: subject.id };
    }

    private async assertOwnsTemplateSubject(
        schoolId: number,
        teacherId: number,
        subjectId: number | null,
    ) {
        if (!subjectId) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الدرس');
        }
        const assignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    subjectId,
                    isDeleted: false,
                    subject: { schoolId, isDeleted: false },
                },
            },
            select: { id: true },
        });
        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }
    }

    private async findCrossTeacherSectionConflicts(
        client: any,
        schoolId: number,
        templateId: number,
        teacherId: number,
        sectionIds: number[],
    ): Promise<
        Array<{
            sectionId: number;
            sectionUuid: string;
            sectionName: string;
            teacherName: string;
            status: string;
        }>
    > {
        if (sectionIds.length === 0 || typeof client.lessonTarget?.findMany !== 'function') {
            return [];
        }

        const targets = await client.lessonTarget.findMany({
            where: {
                sectionId: { in: sectionIds },
                lesson: {
                    templateId,
                    schoolId,
                    teacherId: { not: teacherId },
                    isDeleted: false,
                    status: { not: 'ARCHIVED' },
                },
            },
            include: {
                section: { select: { id: true, uuid: true, name: true } },
                lesson: {
                    select: {
                        status: true,
                        teacher: {
                            select: {
                                user: { select: { name: true, displayName: true } },
                            },
                        },
                    },
                },
            },
        });

        if (!Array.isArray(targets) || targets.length === 0) {
            return [];
        }

        return targets.map((t: any) => ({
            sectionId: t.section.id,
            sectionUuid: t.section.uuid,
            sectionName: t.section.name,
            teacherName:
                t.lesson?.teacher?.user?.displayName ||
                t.lesson?.teacher?.user?.name ||
                'زميل آخر',
            status: t.lesson?.status ?? 'READY',
        }));
    }

    /**
     * أقفال معاملات مرتبة على (templateId, sectionId) لمنع سباقات التزامن بين المعلمين عند الاستهداف/النشر.
     */
    private async acquireTemplateSectionLocks(
        tx: any,
        templateId: number,
        sectionIds: number[],
    ): Promise<void> {
        if (typeof tx?.$executeRaw !== 'function') return;
        const sortedIds = [...new Set(sectionIds)].sort((a, b) => a - b);
        for (const sectionId of sortedIds) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${templateId} AS INTEGER), CAST(${sectionId} AS INTEGER))`;
        }
    }

    private formatCrossTeacherConflictMessage(
        conflicts: Array<{ sectionName: string; teacherName: string }>,
    ): string {
        if (conflicts.length === 1) {
            const c = conflicts[0];
            return `الشعبة "${c.sectionName}" مستهدفة أو منشورة مسبقاً لهذا الدرس بواسطة ${c.teacherName}`;
        }
        const details = conflicts
            .map((c) => `"${c.sectionName}" (${c.teacherName})`)
            .join('، ');
        return `الشُعب التالية مستهدفة أو منشورة مسبقاً لهذا الدرس من زملائك: ${details}`;
    }

    private buildAlreadyDeliveredResponse(lesson: any) {
        const targets = lesson.targets ?? [];
        const publishedNow = targets.filter((t: any) => t.publishedAt !== null).length;
        const scheduledForLater = targets.filter(
            (t: any) => t.scheduledAt !== null && t.publishedAt === null,
        ).length;
        return {
            uuid: lesson.uuid,
            status: lesson.status,
            deliveryMethod: lesson.deliveryMethod ?? 'OPEN',
            alreadyDelivered: true,
            summary: { publishedNow, scheduledForLater },
            targets: targets.map((t: any) => ({
                sectionUuid: t.section?.uuid ?? '',
                sectionName: t.section?.name ?? '',
                publishedAt: t.publishedAt ? new Date(t.publishedAt).toISOString() : null,
                scheduledAt: t.scheduledAt ? new Date(t.scheduledAt).toISOString() : null,
            })),
        };
    }

    // SRS-P4-01: الشُعب المتاحة
    async getAvailableSections(
        schoolId: number,
        userUuid: string,
        subjectUuid: string,
        lessonTemplateUuid?: string,
    ) {
        const { teacherId } = await this.getTeacherContext(schoolId, userUuid);
        const { subjectId } = await this.assertOwnsSubject(schoolId, teacherId, subjectUuid);
        const assignments = await this.prisma.subjectSectionTeacher.findMany({
            where: {
                teacherId, isDeleted: false, isActive: true,
                subjectSection: { subjectId, isDeleted: false, section: { isDeleted: false, isActive: true } },
            },
            include: {
                subjectSection: {
                    include: {
                        section: {
                            include: {
                                grade: true,
                                timetables: {
                                    where: { isDeleted: false, status: 'PUBLISHED' },
                                    orderBy: { publishedAt: 'desc' },
                                    take: 1,
                                    select: { id: true },
                                },
                            },
                        },
                    },
                },
            },
        });

        // حساب عدد حصص هذه المادة داخل أحدث جدول منشور لكل شعبة باستعلام واحد
        const timetableIds = [
            ...new Set(
                assignments
                    .map((a) => a.subjectSection.section.timetables[0]?.id)
                    .filter((id): id is number => id !== undefined),
            ),
        ];
        const subjectSectionIds = [
            ...new Set(assignments.map((a) => a.subjectSection.id)),
        ];

        const slotCountMap = new Map<string, number>();
        if (timetableIds.length > 0 && subjectSectionIds.length > 0) {
            const groupedSlots = await this.prisma.timetableSlot.groupBy({
                by: ['timetableId', 'subjectSectionId'],
                where: {
                    timetableId: { in: timetableIds },
                    subjectSectionId: { in: subjectSectionIds },
                    isDeleted: false,
                },
                _count: { _all: true },
            });
            for (const row of groupedSlots) {
                if (row.subjectSectionId != null) {
                    slotCountMap.set(
                        `${row.timetableId}:${row.subjectSectionId}`,
                        row._count._all,
                    );
                }
            }
        }

        // فحص الشُعب المغطاة من زملاء لنفس الدرس (عند تمرير lessonTemplateUuid)
        const colleagueCoverageMap = new Map<
            number,
            { teacherName: string; status: string }
        >();
        if (lessonTemplateUuid && assignments.length > 0) {
            const template = await this.prisma.lessonTemplate.findFirst({
                where: {
                    uuid: lessonTemplateUuid,
                    schoolId,
                    subjectId,
                    isDeleted: false,
                },
                select: { id: true },
            });
            if (template) {
                const sectionIds = assignments.map((a) => a.subjectSection.sectionId);
                const conflicts = await this.findCrossTeacherSectionConflicts(
                    this.prisma,
                    schoolId,
                    template.id,
                    teacherId,
                    sectionIds,
                );
                for (const c of conflicts) {
                    colleagueCoverageMap.set(c.sectionId, {
                        teacherName: c.teacherName,
                        status: c.status,
                    });
                }
            }
        }

        return {
            sections: assignments.map((a) => {
                const publishedTt = a.subjectSection.section.timetables[0];
                const subjectSlotsCount = publishedTt
                    ? (slotCountMap.get(`${publishedTt.id}:${a.subjectSection.id}`) ?? 0)
                    : 0;
                const coveredByColleague =
                    colleagueCoverageMap.get(a.subjectSection.sectionId) ?? null;
                return {
                    uuid: a.subjectSection.section.uuid,
                    name: a.subjectSection.section.name,
                    gradeName: a.subjectSection.section.grade.displayName,
                    gradeId: a.subjectSection.section.gradeId,
                    sectionId: a.subjectSection.sectionId,
                    subjectSectionId: a.subjectSection.id,
                    hasPublishedTimetable: publishedTt !== undefined,
                    subjectSlotsCount,
                    coveredByColleague,
                };
            }),
        };
    }

    // SRS-P4-02: حصص المادة في شعبة — مع تغطية أسبوعية (MS-13A)
    async getTimetableSlotsForSection(
        schoolId: number, userUuid: string,
        subjectUuid: string, sectionUuid: string,
    ) {
        const { teacherId } = await this.getTeacherContext(schoolId, userUuid);
        const { subjectId } = await this.assertOwnsSubject(schoolId, teacherId, subjectUuid);

        const section = await this.prisma.section.findFirst({
            where: { uuid: sectionUuid, isDeleted: false, grade: { schoolId } },
        });
        if (!section) throw new NotFoundException('الشعبة غير موجودة');

        const ss = await this.prisma.subjectSection.findFirst({
            where: { subjectId, sectionId: section.id, isDeleted: false },
        });
        if (!ss) throw new NotFoundException('المادة غير مرتبطة بهذه الشعبة');

        const teacherAssignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: { teacherId, subjectSectionId: ss.id, isActive: true, isDeleted: false },
            select: { id: true },
        });
        if (!teacherAssignment) {
            throw new ForbiddenException('الشعبة غير مسندة لك في هذه المادة');
        }

        // جلب الفصل الحالي (termStartDate / termEndDate)
        const cy = await this.prisma.year.findFirst({
            where: { schoolId, isCurrent: true, isDeleted: false },
            include: { terms: { where: { isCurrent: true, isDeleted: false }, take: 1 } },
        });
        const currentTerm = cy?.terms?.[0] ?? null;

        const tt = await this.prisma.timetable.findFirst({
            where: { sectionId: section.id, isDeleted: false, status: 'PUBLISHED' },
            orderBy: { publishedAt: 'desc' },
        });
        if (!tt) return {
            termStartDate: currentTerm?.startDate ?? null,
            termEndDate: currentTerm?.endDate ?? null,
            slots: [],
            coverage: [],
        };

        const slots = await this.prisma.timetableSlot.findMany({
            where: { timetableId: tt.id, subjectSectionId: ss.id, isDeleted: false },
            orderBy: [{ weekday: 'asc' }, { lessonNumber: 'asc' }],
            include: {
                lessonTimetableSlots: {
                    where: { lesson: { schoolId, isDeleted: false, status: { not: 'ARCHIVED' } } },
                    include: {
                        lesson: { include: { template: { select: { title: true } } } },
                    },
                },
            },
        });

        // ── Sparse Coverage (MS-13A) ──
        // weekDate = مصدر الحقيقة. weekNumber = derived في Flutter.
        const coverage: Array<{
            slotUuid: string;
            weekDate: Date | null;
            coveredByLessonTitle: string;
            coveredByLessonUuid: string;
        }> = [];

        for (const slot of slots) {
            for (const lts of slot.lessonTimetableSlots) {
                if (lts.lesson.isDeleted || lts.lesson.status === 'ARCHIVED') continue;
                coverage.push({
                    slotUuid: slot.uuid,
                    weekDate: lts.weekDate,
                    coveredByLessonTitle: lts.lesson.template.title,
                    coveredByLessonUuid: lts.lesson.uuid,
                });
            }
        }

        return {
            termStartDate: currentTerm?.startDate ?? null,
            termEndDate: currentTerm?.endDate ?? null,
            slots: slots.map((s) => ({
                uuid: s.uuid,
                weekday: s.weekday,
                lessonNumber: s.lessonNumber,
            })),
            coverage,
        };
    }

    // حفظ الاستهداف
    async saveTargeting(
        schoolId: number, userUuid: string,
        lessonTemplateUuid: string, dto: SaveTargetingDto,
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);
        if (template.status !== 'READY') {
            throw new BadRequestException('الدرس يجب أن يكون "جاهز" قبل الاستهداف');
        }

        const cy = await this.prisma.year.findFirst({
            where: { schoolId, isCurrent: true, isDeleted: false },
            include: { terms: { where: { isCurrent: true, isDeleted: false }, take: 1 } },
        });
        if (!cy || cy.terms.length === 0) {
            throw new BadRequestException('لا يوجد سنة أو فصل دراسي حالي');
        }

        const uniqueSectionUuids = [...new Set(dto.sectionUuids)];
        if (uniqueSectionUuids.length === 0) {
            throw new BadRequestException('يجب اختيار شعبة واحدة على الأقل');
        }
        const sections = await this.prisma.section.findMany({
            where: {
                uuid: { in: uniqueSectionUuids },
                isDeleted: false,
                isActive: true,
                grade: { schoolId, isDeleted: false },
            },
        });
        if (sections.length !== uniqueSectionUuids.length) {
            throw new BadRequestException('بعض الشُعب غير موجودة');
        }

        const assignedSections = await this.prisma.subjectSectionTeacher.findMany({
            where: {
                teacherId,
                isActive: true,
                isDeleted: false,
                subjectSection: {
                    subjectId: template.subjectId!,
                    sectionId: { in: sections.map((s) => s.id) },
                    isDeleted: false,
                },
            },
            select: { subjectSection: { select: { sectionId: true } } },
        });
        const assignedSectionIds = new Set(
            assignedSections.map((a) => a.subjectSection.sectionId),
        );
        if (assignedSectionIds.size !== sections.length) {
            throw new ForbiddenException('بعض الشُعب المختارة غير مسندة لك في هذه المادة');
        }

        // حماية الدروس القديمة READY بأقل من 5 أسئلة قبل حفظ الاستهداف (بعد اكتمال فحوصات الصلاحية)
        const questionsCount = await this.prisma.question.count({
            where: { templateId: template.id, isDeleted: false },
        });
        assertMinimumQuestionsForPublish(questionsCount);

        const existingPre = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
            },
        });

        // DEC-020 §14.11: Immutability — لا يمكن تعديل الاستهداف بعد النشر
        if (existingPre && ['PUBLISHED', 'SCHEDULED'].includes(existingPre.status)) {
            throw new BadRequestException('لا يمكن تعديل الاستهداف بعد نشر الدرس');
        }

        const targetSectionIds = sections.map((s) => s.id);

        try {
            return await this.prisma.$transaction(async (tx) => {
                // قفل على مستوى (templateId, teacherId) + أقفال (templateId, sectionId) لمنع سباقات التزامن
                if (typeof (tx as any).$executeRaw === 'function') {
                    await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(CAST(${template.id} AS INTEGER), CAST(${-teacherId} AS INTEGER))`;
                }
                await this.acquireTemplateSectionLocks(tx, template.id, targetSectionIds);

                const existing =
                    typeof (tx as any).lesson?.findFirst === 'function'
                        ? await (tx as any).lesson.findFirst({
                              where: {
                                  templateId: template.id,
                                  teacherId,
                                  schoolId,
                                  isDeleted: false,
                                  status: { not: 'ARCHIVED' },
                              },
                          })
                        : existingPre;

                if (existing && ['PUBLISHED', 'SCHEDULED'].includes(existing.status)) {
                    throw new BadRequestException('لا يمكن تعديل الاستهداف بعد نشر الدرس');
                }

                // DEC-027: منع استهداف نفس الشعبة لنفس الدرس من أكثر من معلم
                const conflicts = await this.findCrossTeacherSectionConflicts(
                    tx,
                    schoolId,
                    template.id,
                    teacherId,
                    targetSectionIds,
                );
                if (conflicts.length > 0) {
                    throw new ConflictException(
                        this.formatCrossTeacherConflictMessage(conflicts),
                    );
                }

                let lesson;

                if (existing) {
                    // DEC-020 §10.2: linkType لا يتغير بعد إنشاء الاستهداف — قرار معماري
                    if (existing.linkType !== dto.linkType) {
                        throw new BadRequestException(
                            'لا يمكن تغيير نوع الربط بعد إنشاء الاستهداف. احذف الاستهداف وأنشئه من جديد.',
                        );
                    }
                    // حذف slots أولاً (FK dependency على targets)
                    await tx.lessonTimetableSlot.deleteMany({ where: { lessonId: existing.id } });
                    await tx.lessonTarget.deleteMany({ where: { lessonId: existing.id } });
                    lesson = await tx.lesson.update({
                        where: { id: existing.id },
                        data: {
                            linkType: dto.linkType,
                            acknowledgedContentRevision: template.contentRevision,
                            acknowledgedQuestionsRevision: template.questionsRevision,
                        },
                    });
                } else {
                    lesson = await tx.lesson.create({
                        data: {
                            templateId: template.id,
                            schoolId,
                            teacherId,
                            subjectId: template.subjectId!,
                            yearId: cy.id,
                            termId: cy.terms[0].id,
                            status: 'READY',
                            linkType: dto.linkType,
                            acknowledgedContentRevision: template.contentRevision,
                            acknowledgedQuestionsRevision: template.questionsRevision,
                        },
                    });
                }

                // إنشاء targets + بناء map للربط بالحصص
                const sectionIdToTargetId = new Map<number, number>();

                for (const sec of sections) {
                    const target = await tx.lessonTarget.create({
                        data: { lessonId: lesson.id, sectionId: sec.id },
                    });
                    sectionIdToTargetId.set(sec.id, target.id);
                }

                // ربط الحصص بالـ targets (DEC-020 v3.0)
                if (dto.linkType === 'SLOT_COVERAGE' && dto.slotAssignments) {
                    // بناء sectionUuid → sectionId map
                    const sectionUuidToId = new Map<string, number>();
                    for (const sec of sections) {
                        sectionUuidToId.set(sec.uuid, sec.id);
                    }

                    for (const sa of dto.slotAssignments) {
                        const sectionId = sectionUuidToId.get(sa.sectionUuid);
                        if (!sectionId) {
                            throw new BadRequestException(
                                'الشعبة المرتبطة بالحصة غير موجودة ضمن الشعب المستهدفة',
                            );
                        }

                        const slot = await tx.timetableSlot.findFirst({
                            where: {
                                uuid: sa.slotUuid,
                                isDeleted: false,
                                timetable: {
                                    sectionId,
                                    status: 'PUBLISHED',
                                    isDeleted: false,
                                    section: { grade: { schoolId, isDeleted: false } },
                                },
                                subjectSection: {
                                    subjectId: template.subjectId!,
                                    sectionId,
                                    isDeleted: false,
                                    teachers: {
                                        some: {
                                            teacherId,
                                            isActive: true,
                                            isDeleted: false,
                                        },
                                    },
                                },
                            },
                        });
                        if (!slot) {
                            throw new ForbiddenException(
                                'الحصة الدراسية غير صالحة أو لا تتبع لهذه المادة والشعبة',
                            );
                        }

                        const targetId = sectionIdToTargetId.get(sectionId);
                        await tx.lessonTimetableSlot.create({
                            data: {
                                lessonId: lesson.id,
                                timetableSlotId: slot.id,
                                targetId: targetId ?? null,
                                weekDate: sa.weekDate ? new Date(sa.weekDate) : null, // MS-13A: per-week
                            },
                        });
                    }
                }

                await tx.lessonDeliveryLog.create({
                    data: {
                        lessonId: lesson.id,
                        actorUserId: userId,
                        action: 'SAVE_TARGETING',
                        details: JSON.stringify({
                            sectionCount: sections.length,
                            slotCount: dto.slotAssignments?.length ?? 0,
                            linkType: dto.linkType,
                        }),
                    },
                });

                return {
                    lessonUuid: lesson.uuid,
                    targetedSections: sections.map((s) => s.uuid),
                    linkType: dto.linkType,
                    slotCount: dto.slotAssignments?.length ?? 0,
                };
            });
        } catch (error) {
            if (
                error instanceof Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2002'
            ) {
                const targetMeta = String((error.meta as any)?.target ?? '');
                if (targetMeta.includes('lesson_targets_active_template_section')) {
                    throw new ConflictException(
                        'إحدى الشُعب المختارة تم استهدافها أو نشرها للتو بواسطة زميل آخر لنفس الدرس',
                    );
                }
                throw new ConflictException(
                    'يوجد استهداف نشط لهذا الدرس قيد المعالجة، يرجى المحاولة مرة أخرى',
                );
            }
            throw error;
        }
    }

    // جلب الاستهداف الحالي (للقراءة فقط — يستبعد الحصص المفرّغة أو غير الصالحة دون حذف أي سجل تاريخي)
    async getTargeting(schoolId: number, userUuid: string, lessonTemplateUuid: string) {
        const { teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);

        const lesson = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
            },
            include: {
                targets: {
                    include: { section: { select: { id: true, uuid: true, name: true } } },
                },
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
                        target: {
                            select: {
                                sectionId: true,
                                section: { select: { uuid: true } },
                            },
                        },
                    },
                },
            },
        });
        if (!lesson) throw new NotFoundException('لم يتم استهداف هذا الدرس بعد');

        const targetedSectionIds = new Set(
            lesson.targets
                .map((t) => t.sectionId ?? t.section?.id)
                .filter((id): id is number => typeof id === 'number'),
        );

        // DEC-020 §10.1 / INV-007: الدروس المنشورة والمؤرشفة تبقى قراءتها التاريخية كاملة دون إسقاط حصصها
        const isHistoricalImmutable =
            lesson.status === 'PUBLISHED' || lesson.status === 'ARCHIVED';
        const slotsToReturn = isHistoricalImmutable
            ? lesson.timetableSlots.filter((l) => l.timetableSlot != null)
            : lesson.timetableSlots.filter((l) =>
                  isTimetableSlotValidForLesson(l.timetableSlot, {
                      schoolId,
                      subjectId: template.subjectId,
                      expectedSectionId: l.target?.sectionId ?? null,
                      targetedSectionIds,
                  }),
              );
        const excludedInvalidSlotsCount = isHistoricalImmutable
            ? 0
            : lesson.timetableSlots.length - slotsToReturn.length;

        return {
            lessonUuid: lesson.uuid,
            status: lesson.status,
            deliveryMethod: lesson.deliveryMethod,
            linkType: lesson.linkType,
            targetedSections: lesson.targets.map((t) => ({
                uuid: t.section.uuid,
                name: t.section.name,
                scheduledAt: t.scheduledAt,
                publishedAt: t.publishedAt,
            })),
            assignedSlots: slotsToReturn.map((l) => ({
                slotUuid: l.timetableSlot.uuid,
                sectionUuid: l.target?.section?.uuid ?? null,
                weekday: l.timetableSlot.weekday,
                lessonNumber: l.timetableSlot.lessonNumber,
                weekDate: l.weekDate,
            })),
            excludedInvalidSlotsCount,
        };
    }

    // SRS-P4-05: نشر الدرس — يتحقق من سياسة المدرسة
    async publishLesson(schoolId: number, userUuid: string, lessonTemplateUuid: string) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);

        const lesson = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
            },
            include: {
                targets: {
                    include: { section: { select: { uuid: true, name: true } } },
                },
            },
        });
        if (!lesson) throw new BadRequestException('يجب استهداف الدرس أولاً');
        if (lesson.targets.length === 0) throw new BadRequestException('يجب اختيار شعبة واحدة');

        // Idempotency: عند إعادة المحاولة بعد انقطاع الشبكة والدرس منشور/مجدول مسبقاً → إرجاع الحالة الحالية
        if (lesson.status === 'PUBLISHED' || lesson.status === 'SCHEDULED') {
            return this.buildAlreadyDeliveredResponse(lesson);
        }

        // إعادة التحقق من إسناد الشُعب للمعلم وقت النشر (ربما تغيّر الإسناد بين الحفظ والنشر)
        const targetSectionIds = lesson.targets
            .map((t: any) => t.sectionId)
            .filter((id: unknown): id is number => typeof id === 'number');
        if (
            targetSectionIds.length > 0 &&
            typeof this.prisma.subjectSectionTeacher?.findMany === 'function'
        ) {
            const currentAssignments = await this.prisma.subjectSectionTeacher.findMany({
                where: {
                    teacherId,
                    isActive: true,
                    isDeleted: false,
                    subjectSection: {
                        subjectId: template.subjectId!,
                        sectionId: { in: targetSectionIds },
                        isDeleted: false,
                        section: { isDeleted: false, isActive: true },
                    },
                },
                select: { subjectSection: { select: { sectionId: true } } },
            });
            const currentAssignedIds = new Set(
                currentAssignments.map((a) => a.subjectSection.sectionId),
            );
            if (currentAssignedIds.size !== new Set(targetSectionIds).size) {
                throw new ForbiddenException(
                    'بعض الشُعب المستهدفة لم تعد مسندة لك في هذه المادة. حدّث الاستهداف أولاً.',
                );
            }
        }

        // DEC-027: إعادة فحص تضارب الشُعب عبر المعلمين قبل النشر الفعلي
        const conflicts = await this.findCrossTeacherSectionConflicts(
            this.prisma,
            schoolId,
            template.id,
            teacherId,
            targetSectionIds,
        );
        if (conflicts.length > 0) {
            throw new ConflictException(
                this.formatCrossTeacherConflictMessage(conflicts),
            );
        }

        // حماية إضافية: منع نشر أي درس قديم كان READY بأقل من الحد الأدنى من الأسئلة
        const questionsCount = await this.prisma.question.count({
            where: { templateId: template.id, isDeleted: false },
        });
        assertMinimumQuestionsForPublish(questionsCount);
        await assertLessonMediaReadyForPublish(this.prisma, template.id);

        // جلب سياسة المدرسة
        const school = await this.prisma.school.findUnique({
            where: { id: schoolId },
            select: { deliveryPolicy: true },
        });
        if (!school) throw new NotFoundException('المدرسة غير موجودة');

        // تفويض القرار لمحرك النشر
        return this.deliveryService.deliverLesson({
            lessonId: lesson.id,
            schoolId,
            actorUserId: userId,
            policy: school.deliveryPolicy,
        });
    }

    // SRS-P4-07: إلغاء الجدولة
    async cancelSchedule(schoolId: number, userUuid: string, lessonTemplateUuid: string) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);

        const lesson = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
            },
        });
        if (!lesson) throw new BadRequestException('الدرس غير مستهدف');

        return this.deliveryService.cancelSchedule({
            lessonId: lesson.id,
            actorUserId: userId,
        });
    }

    // حالة النشر التفصيلية — per-target status
    async getDeliveryStatus(schoolId: number, userUuid: string, lessonTemplateUuid: string) {
        const { teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);

        const lesson = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
            },
            include: {
                targets: {
                    include: {
                        section: { select: { uuid: true, name: true } },
                    },
                },
            },
        });
        if (!lesson) throw new NotFoundException('الدرس لم يُستهدف بعد');

        // التحقق من توافق البيانات (Invariant Violation Check)
        const allPublished = lesson.targets.every((t) => t.publishedAt !== null);
        if (lesson.status === 'PUBLISHED' && !allPublished) {
            this.logger.error(
                `[INVARIANT VIOLATION IMP-001] Lesson status is PUBLISHED for template ${lessonTemplateUuid}, but not all targets have publishedAt set.`,
            );
        }

        return {
            lessonUuid: lesson.uuid,
            status: lesson.status,
            deliveryMethod: lesson.deliveryMethod,
            linkType: lesson.linkType,
            targets: lesson.targets.map((t) => ({
                sectionUuid: t.section.uuid,
                sectionName: t.section.name,
                scheduledAt: t.scheduledAt,
                publishedAt: t.publishedAt,
                isPublished: t.publishedAt !== null,
                isScheduled: t.scheduledAt !== null && t.publishedAt === null,
            })),
            summary: {
                totalTargets: lesson.targets.length,
                publishedCount: lesson.targets.filter((t) => t.publishedAt !== null).length,
                scheduledCount: lesson.targets.filter((t) => t.scheduledAt !== null && t.publishedAt === null).length,
                pendingCount: lesson.targets.filter((t) => t.scheduledAt === null && t.publishedAt === null).length,
            },
        };
    }

    // DEC-027: تأكيد مراجعة تعديل الزميل على الدرس المنشور (Revision-Pinned & Monotonic)
    async acknowledgeColleagueEdit(
        schoolId: number,
        userUuid: string,
        lessonTemplateUuid: string,
        dto?: AcknowledgeColleagueEditDto,
    ) {
        const { teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const template = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonTemplateUuid, schoolId, isDeleted: false },
            select: {
                id: true,
                subjectId: true,
                contentRevision: true,
                questionsRevision: true,
            },
        });
        if (!template) throw new NotFoundException('الدرس غير موجود');
        await this.assertOwnsTemplateSubject(schoolId, teacherId, template.subjectId);

        const lesson = await this.prisma.lesson.findFirst({
            where: {
                templateId: template.id,
                teacherId,
                schoolId,
                isDeleted: false,
                status: { in: ['PUBLISHED', 'SCHEDULED'] },
            },
            select: {
                id: true,
                uuid: true,
                acknowledgedContentRevision: true,
                acknowledgedQuestionsRevision: true,
            },
        });
        if (!lesson) {
            throw new NotFoundException('لم يتم العثور على سجل نشر أو جدولة خاص بك لهذا الدرس');
        }

        const currentAckContent = lesson.acknowledgedContentRevision ?? 0;
        const currentAckQuestions = lesson.acknowledgedQuestionsRevision ?? 0;

        const targetContentRev =
            dto?.seenContentRevision != null
                ? Math.max(
                      currentAckContent,
                      Math.min(dto.seenContentRevision, template.contentRevision),
                  )
                : template.contentRevision;

        const targetQuestionsRev =
            dto?.seenQuestionsRevision != null
                ? Math.max(
                      currentAckQuestions,
                      Math.min(dto.seenQuestionsRevision, template.questionsRevision),
                  )
                : template.questionsRevision;

        await this.prisma.lesson.update({
            where: { id: lesson.id },
            data: {
                acknowledgedContentRevision: targetContentRev,
                acknowledgedQuestionsRevision: targetQuestionsRev,
            },
        });

        const hasNewerUnseenChanges =
            targetContentRev < template.contentRevision ||
            targetQuestionsRev < template.questionsRevision;

        return {
            lessonUuid: lesson.uuid,
            acknowledgedContentRevision: targetContentRev,
            acknowledgedQuestionsRevision: targetQuestionsRev,
            currentContentRevision: template.contentRevision,
            currentQuestionsRevision: template.questionsRevision,
            hasNewerUnseenChanges,
        };
    }
}
