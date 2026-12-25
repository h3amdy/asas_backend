// src/school/teacher/lessons/teacher-lessons.service.ts
import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { MediaAccessPolicyService } from '../../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../../shared/media/media-lifecycle.service';
import { markDirtySchoolTermByTemplateAfterCommit } from '../../../supervision/reporting/helpers/dirty-snapshot.helper';
import { VideoMediaConfig } from '../../../shared/media/video-media.config';
import { CreateLessonDto } from './dto/create-lesson.dto';
import { UpdateLessonDto } from './dto/update-lesson.dto';
import { UpdateStatusDto } from './dto/update-status.dto';
import { MoveBlockItemDto } from './dto/move-block-item.dto';
import { CreateBlockDto } from './dto/create-block.dto';
import { UpdateBlockDto } from './dto/update-block.dto';
import { CreateBlockItemDto } from './dto/create-block-item.dto';
import { UpdateBlockItemDto } from './dto/update-block-item.dto';
import { ReorderBlocksDto } from './dto/reorder-blocks.dto';
import { ReorderBlockItemsDto } from './dto/reorder-block-items.dto';
import {
    bumpContentRevision,
    recordSharedMetadataEditAudit,
    touchRelatedLessons,
} from '../../common/helpers/lesson-revision.helper';
import { computeSchoolForkPendingUpdate } from '../../shared/platform-content/platform-lesson-sync.helper';
import {
    assertMinimumQuestionsForReady,
    lockLessonTemplateStatusForUpdate,
} from '../../../common/validation/lesson-questions.rule';
import { assertLessonMediaReadyForReady } from '../../../common/validation/lesson-media-readiness.rule';

@Injectable()
export class TeacherLessonsService {
    private readonly mediaLifecycle: MediaLifecycleService;
    private readonly mediaAccessPolicy: MediaAccessPolicyService;
    private readonly videoConfig: VideoMediaConfig;

    constructor(
        private readonly prisma: PrismaService,
        @Optional() mediaLifecycle?: MediaLifecycleService,
        @Optional() mediaAccessPolicy?: MediaAccessPolicyService,
        @Optional() videoConfig?: VideoMediaConfig,
    ) {
        this.mediaAccessPolicy =
            mediaAccessPolicy ?? new MediaAccessPolicyService(this.prisma);
        this.mediaLifecycle =
            mediaLifecycle ??
            new MediaLifecycleService(this.mediaAccessPolicy);
        this.videoConfig = videoConfig ?? new VideoMediaConfig();
    }

    private getEffectiveAssetBytes(
        asset?: {
            originalSizeBytes?: bigint | number | null;
            sizeBytes?: bigint | number | null;
        } | null,
    ): number {
        const raw = asset?.originalSizeBytes ?? asset?.sizeBytes ?? 0;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) return 0;
        return Math.trunc(parsed);
    }

    private formatBytesAr(bytes: number): string {
        if (bytes >= 1024 * 1024) {
            const mb = (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
            return `${mb} MB`;
        }
        return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }

    private async computeLessonVideoUsage(
        tx: Prisma.TransactionClient | PrismaService,
        lessonTemplateId: number,
        options?: { excludeItemId?: number },
    ): Promise<{
        usedVideoBytes: number;
        videoCount: number;
        assetIds: Set<number>;
    }> {
        const videoItems = await tx.lessonBlockItem.findMany({
            where: {
                itemType: 'VIDEO',
                isDeleted: false,
                mediaAssetId: { not: null },
                ...(options?.excludeItemId !== undefined
                    ? { id: { not: options.excludeItemId } }
                    : {}),
                block: {
                    templateId: lessonTemplateId,
                    isDeleted: false,
                },
            },
            select: {
                id: true,
                mediaAssetId: true,
                mediaAsset: {
                    select: {
                        sizeBytes: true,
                        originalSizeBytes: true,
                        isDeleted: true,
                    },
                },
            },
        });

        const activeVideoItems = videoItems.filter(
            (row) => row.mediaAsset?.isDeleted !== true,
        );

        const assetSizes = new Map<number, number>();
        for (const row of activeVideoItems) {
            if (row.mediaAssetId == null) continue;
            if (!assetSizes.has(row.mediaAssetId)) {
                assetSizes.set(
                    row.mediaAssetId,
                    this.getEffectiveAssetBytes(row.mediaAsset),
                );
            }
        }

        let usedVideoBytes = 0;
        for (const sz of assetSizes.values()) {
            usedVideoBytes += sz;
        }

        return {
            usedVideoBytes,
            videoCount: activeVideoItems.length,
            assetIds: new Set(assetSizes.keys()),
        };
    }

    private async assertLessonVideoQuota(
        tx: Prisma.TransactionClient,
        lessonTemplateId: number,
        incomingAssetId: number,
        options?: { excludeItemId?: number },
    ): Promise<void> {
        if (typeof (tx as any).$executeRaw === 'function') {
            await tx.$executeRaw(
                Prisma.sql`SELECT pg_advisory_xact_lock(CAST(71042 AS INTEGER), CAST(${lessonTemplateId} AS INTEGER))`,
            );
        }

        const maxLessonVideoBytes = this.videoConfig.schoolLessonMaxVideoBytes;
        const { usedVideoBytes, assetIds } =
            await this.computeLessonVideoUsage(tx, lessonTemplateId, options);

        // إعادة ربط أصل فيديو محسوب بالفعل داخل نفس الدرس لا يستهلك حصة إضافية
        if (assetIds.has(incomingAssetId)) {
            return;
        }

        const incomingAsset = await tx.mediaAsset.findUnique({
            where: { id: incomingAssetId },
            select: { sizeBytes: true, originalSizeBytes: true },
        });
        const incomingVideoBytes = this.getEffectiveAssetBytes(incomingAsset);

        if (usedVideoBytes + incomingVideoBytes > maxLessonVideoBytes) {
            const remainingVideoBytes = Math.max(
                0,
                maxLessonVideoBytes - usedVideoBytes,
            );
            throw new BadRequestException({
                code: 'LESSON_VIDEO_QUOTA_EXCEEDED',
                message: `تجاوز إجمالي فيديوهات الدرس الحد المسموح (${this.formatBytesAr(maxLessonVideoBytes)}): حجم الفيديو المختار ${this.formatBytesAr(incomingVideoBytes)}، بينما المتبقي للدرس ${this.formatBytesAr(remainingVideoBytes)}.`,
                details: {
                    maxLessonVideoBytes,
                    usedVideoBytes,
                    remainingVideoBytes,
                    incomingVideoBytes,
                },
            });
        }
    }

    private async assertValidCoverMediaAssetId(
        schoolId: number,
        coverMediaAssetId: number | null | undefined,
    ) {
        if (coverMediaAssetId === undefined || coverMediaAssetId === null) {
            return;
        }
        const asset = await this.prisma.mediaAsset.findFirst({
            where: { id: coverMediaAssetId, isDeleted: false },
            select: {
                id: true,
                uuid: true,
                ownerType: true,
                schoolId: true,
                kind: true,
                processingStatus: true,
                isDeleted: true,
            },
        });
        if (!asset) {
            throw new NotFoundException({
                code: 'ASSET_NOT_FOUND',
                message: 'Media asset not found',
            });
        }
        await this.mediaAccessPolicy.assertCanLinkNonVideoAsset(
            this.prisma,
            asset.uuid,
            {
                targetOwnerType: 'SCHOOL',
                schoolId,
                allowedKinds: ['IMAGE'],
            },
        );
    }

    // ─────────────────────────────────────────────────────────
    // Helper: التحقق أن المعلم مسند لهذه المادة
    // ─────────────────────────────────────────────────────────
    private async assertTeacherOwnsSubject(
        schoolId: number,
        userUuid: string,
        subjectUuid: string,
    ) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId },
            include: { teacher: { select: { userId: true } } },
        });

        if (!user || !user.teacher) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }

        const subject = await this.prisma.subject.findFirst({
            where: { uuid: subjectUuid, schoolId, isDeleted: false },
        });

        if (!subject) {
            throw new NotFoundException('المادة غير موجودة');
        }

        const assignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId: user.teacher.userId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    subjectId: subject.id,
                    isDeleted: false,
                },
            },
        });

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        return { teacherId: user.teacher.userId, subjectId: subject.id, userId: user.id };
    }

    // ─────────────────────────────────────────────────────────
    // Helper: التحقق من ملكية درس
    // ─────────────────────────────────────────────────────────
    private async assertTeacherOwnsLesson(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId },
            include: { teacher: { select: { userId: true } } },
        });

        if (!user || !user.teacher) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }

        const lesson = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonUuid, schoolId, isDeleted: false },
            include: { unit: true },
        });

        if (!lesson) {
            throw new NotFoundException('الدرس غير موجود');
        }

        // تحقق أن المعلم مسند لمادة الدرس
        const assignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId: user.teacher.userId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    subjectId: lesson.subjectId!,
                    isDeleted: false,
                },
            },
        });

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الدرس');
        }

        return { lesson, userId: user.id, teacherId: user.teacher.userId };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-LSN-01 — عرض الدروس مقسّمة بالوحدات
    // ═════════════════════════════════════════════════════════
    async getLessonsByUnits(
        schoolId: number,
        userUuid: string,
        subjectUuid: string,
    ) {
        const { subjectId, teacherId, userId } = await this.assertTeacherOwnsSubject(
            schoolId,
            userUuid,
            subjectUuid,
        );

        const units = await this.prisma.unit.findMany({
            where: { subjectId, isDeleted: false },
            orderBy: { orderIndex: 'asc' },
            include: {
                lessonTemplates: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        lastEditedByUser: {
                            select: { id: true, name: true, displayName: true },
                        },
                        lessons: {
                            where: { schoolId, isDeleted: false, status: { not: 'ARCHIVED' } },
                            select: {
                                uuid: true,
                                teacherId: true,
                                status: true,
                                acknowledgedContentRevision: true,
                                acknowledgedQuestionsRevision: true,
                                teacher: {
                                    select: {
                                        user: {
                                            select: { name: true, displayName: true },
                                        },
                                    },
                                },
                                targets: {
                                    select: {
                                        publishedAt: true,
                                        scheduledAt: true,
                                        section: {
                                            select: { uuid: true, name: true },
                                        },
                                    },
                                },
                            },
                        },
                        _count: {
                            select: {
                                contentBlocks: { where: { isDeleted: false } },
                                questions: { where: { isDeleted: false } },
                            },
                        },
                        contentBlocks: {
                            where: { isDeleted: false },
                            select: {
                                _count: {
                                    select: {
                                        items: { where: { isDeleted: false } },
                                    },
                                },
                            },
                        },
                        distributionsAsTarget: {
                            where: {
                                schoolId,
                                status: 'ACTIVE',
                                isDeleted: false,
                            },
                            select: {
                                distributedVersion: true,
                                distributedContentRevision: true,
                                distributedQuestionsRevision: true,
                                distributedMetadataRevision: true,
                                lastUpdateNote: true,
                                lastUpdateSentAt: true,
                                dismissedVersion: true,
                                sourceLessonTemplate: {
                                    select: {
                                        uuid: true,
                                        status: true,
                                        templateVersion: true,
                                        isDeleted: true,
                                    },
                                },
                            },
                            take: 1,
                        },
                    },
                },
            },
        });

        return {
            units: units.map((u) => ({
                id: u.id,
                uuid: u.uuid,
                title: u.title,
                orderIndex: u.orderIndex,
                description: u.description,
                lessons: u.lessonTemplates.map((lt) => {
                    const itemsCount = lt.contentBlocks.reduce(
                        (sum, b) => sum + b._count.items, 0,
                    );
                    // DEC-020 & DEC-027: حالة العرض = حالة Lesson الخاصة بالمعلم الحالي فقط
                    const templateLessons = lt.lessons ?? [];
                    const myLesson =
                        templateLessons.find((l) => l.teacherId === teacherId) ?? null;

                    let derivedStatus = lt.status; // fallback: حالة القالب
                    if (
                        myLesson &&
                        ['PUBLISHED', 'SCHEDULED', 'READY'].includes(myLesson.status)
                    ) {
                        derivedStatus = myLesson.status;
                    }

                    // ملخص نشر الزملاء في الشُعب الأخرى (عرض معلوماتي شفاف)
                    const colleagueDeliveries = templateLessons
                        .filter(
                            (l) =>
                                l.teacherId !== teacherId &&
                                ['PUBLISHED', 'SCHEDULED'].includes(l.status),
                        )
                        .map((cl) => ({
                            teacherName:
                                cl.teacher?.user?.displayName ||
                                cl.teacher?.user?.name ||
                                'معلم آخر',
                            status: cl.status,
                            sections: (cl.targets ?? []).map((t) => ({
                                uuid: t.section.uuid,
                                name: t.section.name,
                                isPublished: t.publishedAt !== null,
                                isScheduled:
                                    t.scheduledAt !== null && t.publishedAt === null,
                            })),
                        }));

                    // شفافية التعديل المشترك (DEC-027)
                    const lastEdit = lt.lastEditedByUser
                        ? {
                              editorName:
                                  lt.lastEditedByUser.displayName ||
                                  lt.lastEditedByUser.name,
                              editedAt: lt.lastEditedAt ?? null,
                              scope: lt.lastEditScope ?? null,
                              isByMe: lt.lastEditedByUserId === userId,
                          }
                        : null;

                    let colleagueEditNotice: Record<string, any> | null = null;
                    if (
                        myLesson &&
                        ['PUBLISHED', 'SCHEDULED'].includes(myLesson.status)
                    ) {
                        const contentChanged =
                            myLesson.acknowledgedContentRevision != null &&
                            lt.contentRevision >
                                myLesson.acknowledgedContentRevision;
                        const questionsChanged =
                            myLesson.acknowledgedQuestionsRevision != null &&
                            lt.questionsRevision >
                                myLesson.acknowledgedQuestionsRevision;

                        if (contentChanged || questionsChanged) {
                            const editorName =
                                lt.lastEditedByUserId == null
                                    ? 'تحديث المنصة'
                                    : lt.lastEditedByUserId === userId
                                      ? 'زميل آخر'
                                      : lt.lastEditedByUser
                                        ? lt.lastEditedByUser.displayName ||
                                          lt.lastEditedByUser.name
                                        : 'زميل آخر';

                            colleagueEditNotice = {
                                editorName,
                                editedAt: lt.lastEditedAt ?? null,
                                contentChanged,
                                questionsChanged,
                                contentRevision: lt.contentRevision,
                                questionsRevision: lt.questionsRevision,
                            };
                        }
                    }

                    let platformUpdate: Record<string, any> | null = null;
                    const activeDist = lt.distributionsAsTarget?.[0];
                    if (
                        lt.sourceTemplateId != null &&
                        activeDist &&
                        activeDist.sourceLessonTemplate &&
                        !activeDist.sourceLessonTemplate.isDeleted
                    ) {
                        const pending = computeSchoolForkPendingUpdate(
                            activeDist,
                            lt,
                        );
                        if (pending.hasUpdate) {
                            platformUpdate = {
                                hasUpdate: true,
                                platformLessonUuid:
                                    activeDist.sourceLessonTemplate.uuid,
                                distributedVersion:
                                    activeDist.distributedVersion,
                                sourceVersion: lt.sourceVersion ?? 1,
                                updateNote: activeDist.lastUpdateNote ?? null,
                                lastUpdateSentAt:
                                    activeDist.lastUpdateSentAt ?? null,
                                contentUpdated: pending.parts.content,
                                questionsUpdated: pending.parts.questions,
                                metadataUpdated: pending.parts.metadata,
                                contentModifiedLocally:
                                    lt.contentModifiedLocally,
                                questionsModifiedLocally:
                                    lt.questionsModifiedLocally,
                                metadataModifiedLocally:
                                    lt.metadataModifiedLocally,
                                canApply:
                                    ['READY', 'PUBLISHED'].includes(
                                        activeDist.sourceLessonTemplate.status,
                                    ) &&
                                    activeDist.sourceLessonTemplate
                                        .templateVersion <=
                                        activeDist.distributedVersion,
                            };
                        }
                    }

                    return {
                        id: lt.id,
                        uuid: lt.uuid,
                        title: lt.title,
                        orderIndex: lt.orderIndex,
                        status: derivedStatus,
                        coverMediaAssetId: lt.coverMediaAssetId,
                        blocksCount: lt._count.contentBlocks,
                        itemsCount,
                        questionsCount: lt._count.questions,
                        contentRevision: lt.contentRevision,
                        questionsRevision: lt.questionsRevision,
                        platformUpdate,
                        colleagueDeliveries,
                        lastEdit,
                        colleagueEditNotice,
                    };
                }),
            })),
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-LSN-02 — إنشاء درس
    // ═════════════════════════════════════════════════════════
    async createLesson(
        schoolId: number,
        userUuid: string,
        subjectUuid: string,
        unitUuid: string,
        dto: CreateLessonDto,
    ) {
        const { subjectId, userId } = await this.assertTeacherOwnsSubject(
            schoolId,
            userUuid,
            subjectUuid,
        );

        await this.assertValidCoverMediaAssetId(schoolId, dto.coverMediaAssetId);

        const lesson = await this.prisma.$transaction(async (tx) => {
            // تحقق من الوحدة
            const unit = await tx.unit.findFirst({
                where: { uuid: unitUuid, subjectId, isDeleted: false },
            });

            if (!unit) {
                throw new NotFoundException('الوحدة غير موجودة أو لا تتبع لهذه المادة');
            }

            const maxOrderResult = await tx.lessonTemplate.aggregate({
                where: { unitId: unit.id, isDeleted: false },
                _max: { orderIndex: true },
            });
            const nextAvailableOrder = (maxOrderResult._max.orderIndex ?? 0) + 1;

            let resolvedOrder = nextAvailableOrder;
            if (dto.orderIndex !== undefined) {
                const existing = await tx.lessonTemplate.findFirst({
                    where: {
                        unitId: unit.id,
                        orderIndex: dto.orderIndex,
                        isDeleted: false,
                    },
                });
                if (!existing) {
                    resolvedOrder = dto.orderIndex;
                }
            }

            return tx.lessonTemplate.create({
                data: {
                    ownerType: 'SCHOOL',
                    schoolId,
                    subjectId,
                    unitId: unit.id,
                    title: dto.title,
                    orderIndex: resolvedOrder,
                    status: 'DRAFT',
                    coverMediaAssetId: dto.coverMediaAssetId ?? null,
                    createdByUserId: userId,
                },
            });
        });

        return {
            id: lesson.id,
            uuid: lesson.uuid,
            title: lesson.title,
            unitId: lesson.unitId,
            orderIndex: lesson.orderIndex,
            status: lesson.status,
            coverMediaAssetId: lesson.coverMediaAssetId,
            blocksCount: 0,
            itemsCount: 0,
            questionsCount: 0,
            createdAt: lesson.createdAt,
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-LSN-03 — تعديل درس
    // ═════════════════════════════════════════════════════════
    async updateLesson(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: UpdateLessonDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        await this.assertValidCoverMediaAssetId(schoolId, dto.coverMediaAssetId);

        // DEC-026 Phase 5: Administrative mutation + Sync signal (no revision bump)
        const updated = await this.prisma.$transaction(async (tx) => {
            let targetUnitId = lesson.unitId;

            if (dto.unitUuid) {
                const newUnit = await tx.unit.findFirst({
                    where: {
                        uuid: dto.unitUuid,
                        subjectId: lesson.subjectId,
                        isDeleted: false,
                    },
                });

                if (!newUnit) {
                    throw new BadRequestException('الوحدة لا تتبع لنفس المادة');
                }

                targetUnitId = newUnit.id;
            }

            const unitChanged = targetUnitId !== lesson.unitId;
            let resolvedOrder = lesson.orderIndex;

            if (unitChanged) {
                const maxOrderResult = await tx.lessonTemplate.aggregate({
                    where: {
                        unitId: targetUnitId,
                        isDeleted: false,
                        id: { not: lesson.id },
                    },
                    _max: { orderIndex: true },
                });
                const nextAvailableOrder = (maxOrderResult._max.orderIndex ?? 0) + 1;

                if (dto.orderIndex === undefined) {
                    resolvedOrder = nextAvailableOrder;
                } else {
                    const conflict = await tx.lessonTemplate.findFirst({
                        where: {
                            unitId: targetUnitId,
                            orderIndex: dto.orderIndex,
                            isDeleted: false,
                            id: { not: lesson.id },
                        },
                    });
                    resolvedOrder = conflict ? nextAvailableOrder : dto.orderIndex;
                }
            } else if (dto.orderIndex !== undefined && dto.orderIndex !== lesson.orderIndex) {
                const conflict = await tx.lessonTemplate.findFirst({
                    where: {
                        unitId: targetUnitId,
                        orderIndex: dto.orderIndex,
                        isDeleted: false,
                        id: { not: lesson.id },
                    },
                });

                if (!conflict) {
                    resolvedOrder = dto.orderIndex;
                } else {
                    // إعادة ترتيب دروس نفس الوحدة دون تعارض 409 عبر أرقام سالبة مؤقتة
                    const activeLessons = await tx.lessonTemplate.findMany({
                        where: { unitId: targetUnitId, isDeleted: false },
                        orderBy: { orderIndex: 'asc' },
                    });
                    const others = activeLessons.filter((l) => l.id !== lesson.id);
                    const targetIndex = Math.max(
                        0,
                        Math.min(dto.orderIndex - 1, others.length),
                    );
                    const reordered = [...others];
                    reordered.splice(targetIndex, 0, lesson);

                    for (let i = 0; i < reordered.length; i++) {
                        await tx.lessonTemplate.update({
                            where: { id: reordered[i].id },
                            data: { orderIndex: -(i + 1) },
                        });
                    }
                    for (let i = 0; i < reordered.length; i++) {
                        await tx.lessonTemplate.update({
                            where: { id: reordered[i].id },
                            data: { orderIndex: i + 1 },
                        });
                    }
                    resolvedOrder = targetIndex + 1;
                }
            }

            const metadataChanged =
                (dto.title !== undefined && dto.title !== lesson.title) ||
                (dto.coverMediaAssetId !== undefined &&
                    dto.coverMediaAssetId !== lesson.coverMediaAssetId);

            const result = await tx.lessonTemplate.update({
                where: { id: lesson.id },
                data: {
                    ...(dto.title !== undefined && { title: dto.title }),
                    ...(unitChanged && { unitId: targetUnitId }),
                    ...(resolvedOrder !== lesson.orderIndex && {
                        orderIndex: resolvedOrder,
                    }),
                    ...(dto.coverMediaAssetId !== undefined && {
                        coverMediaAssetId: dto.coverMediaAssetId,
                    }),
                    ...(metadataChanged && {
                        metadataModifiedLocally: true,
                        lastEditedByUserId: userId,
                        lastEditedAt: new Date(),
                        lastEditScope: 'METADATA',
                    }),
                },
            });

            if (metadataChanged) {
                await recordSharedMetadataEditAudit(tx, {
                    templateId: lesson.id,
                    templateUuid: lesson.uuid,
                    schoolId,
                    actorUserId: userId,
                    actorTeacherId: teacherId,
                    scope: 'METADATA',
                    contentRevision: result?.contentRevision,
                    questionsRevision: result?.questionsRevision,
                });
            }

            // Sync signal: Lesson.updatedAt لإعلام Flutter بالتغيير
            await touchRelatedLessons(tx, lesson.id);

            return result;
        });

        return {
            id: updated.id,
            uuid: updated.uuid,
            title: updated.title,
            unitId: updated.unitId,
            orderIndex: updated.orderIndex,
            status: updated.status,
            coverMediaAssetId: updated.coverMediaAssetId,
            updatedAt: updated.updatedAt,
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-LSN-04 — حذف درس
    // ═════════════════════════════════════════════════════════
    async deleteLesson(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { lesson } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const now = new Date();
        let releasedMediaAssetUuids: string[] = [];

        await this.prisma.$transaction(async (tx) => {
            const currentStatus = await lockLessonTemplateStatusForUpdate(
                tx,
                lesson.id,
                lesson.status,
            );

            if (currentStatus !== 'DRAFT') {
                throw new BadRequestException(
                    'لا يمكن حذف درس غير مسودة. أعده مسودة أولاً.',
                );
            }

            // DEC-020 §10.3: لا يمكن حذف القالب إذا يوجد Lesson نشط (غير مؤرشف)
            const activeLessonCount = await tx.lesson.count({
                where: {
                    templateId: lesson.id,
                    schoolId,
                    isDeleted: false,
                    status: { notIn: ['ARCHIVED'] },
                },
            });

            if (activeLessonCount > 0) {
                throw new BadRequestException(
                    'لا يمكن حذف القالب — يوجد درس نشط مرتبط به. أرشف الدرس أولاً.',
                );
            }

            const itemsWithMedia = await tx.lessonBlockItem.findMany({
                where: {
                    block: { templateId: lesson.id },
                    isDeleted: false,
                    mediaAssetId: { not: null },
                },
                select: { mediaAssetId: true },
            });
            const assetIds = this.mediaLifecycle.normalizeAndSortAssetIds(
                itemsWithMedia.map((i) => i.mediaAssetId),
            );
            if (assetIds.length > 0) {
                await this.mediaLifecycle.lockMediaAssetsForUpdate(tx, assetIds);
            }

            // 1. Soft-delete أبناء الأسئلة
            await tx.questionOption.updateMany({
                where: { question: { templateId: lesson.id }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionMatchingPair.updateMany({
                where: { question: { templateId: lesson.id }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionOrderingItem.updateMany({
                where: { question: { templateId: lesson.id }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillBlank.updateMany({
                where: { question: { templateId: lesson.id }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillAnswer.updateMany({
                where: { question: { templateId: lesson.id }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });

            // 2. Soft-delete الأسئلة
            await tx.question.updateMany({
                where: { templateId: lesson.id, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });

            // 3. Soft-delete عناصر الفقرات
            await tx.lessonBlockItem.updateMany({
                where: {
                    block: { templateId: lesson.id },
                    isDeleted: false,
                },
                data: { isDeleted: true, deletedAt: now },
            });

            // 4. Soft-delete الفقرات
            await tx.lessonContentBlock.updateMany({
                where: { templateId: lesson.id, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });

            // 5. Soft-delete الدرس غير المؤرشف (لمنع ظهوره للطلاب مع الحفاظ على السجلات التاريخية المؤرشفة)
            await tx.lesson.updateMany({
                where: {
                    templateId: lesson.id,
                    isDeleted: false,
                    status: { not: 'ARCHIVED' },
                },
                data: { isDeleted: true, deletedAt: now },
            });

            // 6. Soft-delete القالب
            await tx.lessonTemplate.update({
                where: { id: lesson.id },
                data: { isDeleted: true, deletedAt: now },
            });

            if (assetIds.length > 0) {
                const reconcile =
                    await this.mediaLifecycle.reconcileUnlinkedAssetsUnderLock(
                        tx,
                        assetIds,
                    );
                releasedMediaAssetUuids = reconcile?.softDeletedAssetUuids ?? [];
            }
        });

        await markDirtySchoolTermByTemplateAfterCommit(
            this.prisma,
            lesson.id,
            'LESSON_DELETE',
        );

        return {
            message: 'تم حذف الدرس بنجاح',
            releasedMediaAssetUuids,
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-LSN-06 — تغيير حالة الدرس
    // ═════════════════════════════════════════════════════════
    async updateStatus(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: UpdateStatusDto,
    ) {
        const { lesson, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const now = new Date();
        return await this.prisma.$transaction(async (tx) => {
            const currentStatus = await lockLessonTemplateStatusForUpdate(
                tx,
                lesson.id,
                lesson.status,
            );

            // DRAFT → READY: تحقق من الشروط تحت قفل الصف لمنع سباقات التزامن مع حذف الأسئلة
            if (dto.status === 'READY' && currentStatus === 'DRAFT') {
                const blocksCount = await tx.lessonContentBlock.count({
                    where: { templateId: lesson.id, isDeleted: false },
                });

                if (blocksCount === 0) {
                    throw new BadRequestException(
                        'أضف فقرة واحدة على الأقل قبل تجهيز الدرس.',
                    );
                }

                const questionsCount = await tx.question.count({
                    where: { templateId: lesson.id, isDeleted: false },
                });
                assertMinimumQuestionsForReady(questionsCount);
                await assertLessonMediaReadyForReady(tx, lesson.id);
            }

            // DEC-020 §10.3 & DEC-027: إرجاع القالب لمسودة — ممنوع إذا كان هناك درس منشور/مجدول أو استهداف لزميل آخر
            if (dto.status === 'DRAFT') {
                const publishedOrScheduledCount = await tx.lesson.count({
                    where: {
                        templateId: lesson.id,
                        isDeleted: false,
                        status: { in: ['PUBLISHED', 'SCHEDULED'] },
                    },
                });

                if (publishedOrScheduledCount > 0) {
                    throw new BadRequestException(
                        'لا يمكن إرجاع القالب لمسودة — يوجد درس نشط (منشور أو مُجدول). أرشف الدرس أولاً.',
                    );
                }

                const colleagueActiveCount = await tx.lesson.count({
                    where: {
                        templateId: lesson.id,
                        teacherId: { not: teacherId },
                        isDeleted: false,
                        status: { not: 'ARCHIVED' },
                    },
                });

                if (colleagueActiveCount > 0) {
                    throw new BadRequestException(
                        'لا يمكن إرجاع القالب لمسودة — يوجد معلم آخر قام باستهداف هذا الدرس لشُعبه.',
                    );
                }

                // حذف منطقي لسجل READY الخاص بالمعلم الحالي فقط (دون المساس بسجلات الزملاء أو ARCHIVED)
                await tx.lesson.updateMany({
                    where: {
                        templateId: lesson.id,
                        teacherId,
                        status: 'READY',
                        isDeleted: false,
                    },
                    data: { isDeleted: true, deletedAt: now },
                });
            }

            const updated = await tx.lessonTemplate.update({
                where: { id: lesson.id },
                data: { status: dto.status },
            });

            return {
                id: updated.id,
                uuid: updated.uuid,
                status: updated.status,
                updatedAt: updated.updatedAt,
            };
        });
    }

    // ══════════════════════════════════════════════════════════════
    //  فقرات المحتوى (Content Blocks)
    async getBlocks(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { lesson } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const blocks = await this.prisma.lessonContentBlock.findMany({
            where: { templateId: lesson.id, isDeleted: false },
            orderBy: { orderIndex: 'asc' },
            include: {
                items: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        mediaAsset: {
                            select: {
                                uuid: true,
                                kind: true,
                                sizeBytes: true,
                                originalSizeBytes: true,
                                durationSec: true,
                                isDeleted: true,
                            },
                        },
                    },
                },
            },
        });

        const videoAssetSizes = new Map<string, number>();
        let videoCount = 0;
        for (const b of blocks) {
            for (const item of b.items) {
                if (item.mediaAsset?.isDeleted === true) continue;
                if (item.itemType !== 'VIDEO' || !item.mediaAsset?.uuid) continue;
                videoCount++;
                if (!videoAssetSizes.has(item.mediaAsset.uuid)) {
                    videoAssetSizes.set(
                        item.mediaAsset.uuid,
                        this.getEffectiveAssetBytes(item.mediaAsset),
                    );
                }
            }
        }

        let usedVideoBytes = 0;
        for (const sz of videoAssetSizes.values()) {
            usedVideoBytes += sz;
        }
        const maxLessonVideoBytes = this.videoConfig.schoolLessonMaxVideoBytes;

        return {
            blocks: blocks.map((b) => ({
                uuid: b.uuid,
                title: b.title,
                orderIndex: b.orderIndex,
                items: b.items
                    .filter((item) => item.mediaAsset?.isDeleted !== true)
                    .map((item) => ({
                    uuid: item.uuid,
                    itemType: item.itemType,
                    orderIndex: item.orderIndex,
                    textContent: item.textContent,
                    mediaAssetUuid: item.mediaAsset?.uuid ?? null,
                    mediaAssetKind: item.mediaAsset?.kind ?? null,
                    mediaSizeBytes: item.mediaAsset
                        ? this.getEffectiveAssetBytes(item.mediaAsset)
                        : null,
                    durationSec: item.mediaAsset?.durationSec ?? null,
                    caption: item.caption,
                })),
            })),
            videoQuota: {
                maxLessonVideoBytes,
                usedVideoBytes,
                remainingVideoBytes: Math.max(
                    0,
                    maxLessonVideoBytes - usedVideoBytes,
                ),
                videoCount,
            },
            contentRevision: lesson.contentRevision,
            questionsRevision: lesson.questionsRevision,
        };
    }

    // ─────── إنشاء فقرة ──────────────────────────────────────────
    async createBlock(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: CreateBlockDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        // تحقق من تعارض الترتيب
        const existing = await this.prisma.lessonContentBlock.findFirst({
            where: {
                templateId: lesson.id,
                orderIndex: dto.orderIndex,
                isDeleted: false,
            },
        });

        let finalOrderIndex = dto.orderIndex;
        if (existing) {
            const maxOrder = await this.prisma.lessonContentBlock.aggregate({
                where: { templateId: lesson.id, isDeleted: false },
                _max: { orderIndex: true },
            });
            finalOrderIndex = (maxOrder._max.orderIndex ?? 0) + 1;
        }

        return await this.prisma.$transaction(async (tx) => {
            const block = await tx.lessonContentBlock.create({
                data: {
                    templateId: lesson.id,
                    title: dto.title ?? null,
                    orderIndex: finalOrderIndex,
                },
            });

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            return {
                uuid: block.uuid,
                title: block.title,
                orderIndex: block.orderIndex,
                items: [],
            };
        });
    }

    // ─────── تعديل فقرة ──────────────────────────────────────────
    async updateBlock(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
        dto: UpdateBlockDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        return await this.prisma.$transaction(async (tx) => {
            const updated = await tx.lessonContentBlock.update({
                where: { id: block.id },
                data: {
                    ...(dto.title !== undefined && { title: dto.title }),
                },
            });

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            return {
                uuid: updated.uuid,
                title: updated.title,
                orderIndex: updated.orderIndex,
            };
        });
    }

    // ─────── حذف فقرة (مع عناصرها) ───────────────────────────────
    async deleteBlock(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        const now = new Date();
        let releasedMediaAssetUuids: string[] = [];

        await this.prisma.$transaction(async (tx) => {
            const itemsWithMedia = await tx.lessonBlockItem.findMany({
                where: {
                    blockId: block.id,
                    isDeleted: false,
                    mediaAssetId: { not: null },
                },
                select: { mediaAssetId: true },
            });
            const assetIds = this.mediaLifecycle.normalizeAndSortAssetIds(
                itemsWithMedia.map((i) => i.mediaAssetId),
            );
            if (assetIds.length > 0) {
                await this.mediaLifecycle.lockMediaAssetsForUpdate(tx, assetIds);
            }

            // soft-delete العناصر
            await tx.lessonBlockItem.updateMany({
                where: { blockId: block.id, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            // soft-delete الفقرة
            await tx.lessonContentBlock.update({
                where: { id: block.id },
                data: { isDeleted: true, deletedAt: now },
            });

            if (assetIds.length > 0) {
                const reconcile =
                    await this.mediaLifecycle.reconcileUnlinkedAssetsUnderLock(
                        tx,
                        assetIds,
                    );
                releasedMediaAssetUuids = reconcile?.softDeletedAssetUuids ?? [];
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return {
            message: 'تم حذف الفقرة بنجاح',
            releasedMediaAssetUuids,
        };
    }

    // ─────── إعادة ترتيب الفقرات ─────────────────────────────────
    async reorderBlocks(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: ReorderBlocksDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        // جلب كل الفقرات للتحقق من شمولية القائمة
        const allBlocks = await this.prisma.lessonContentBlock.findMany({
            where: { templateId: lesson.id, isDeleted: false },
        });

        if (dto.orderedUuids.length !== allBlocks.length) {
            throw new BadRequestException(
                `يجب إرسال جميع الفقرات (${allBlocks.length}) في قائمة الترتيب، تم إرسال ${dto.orderedUuids.length} فقط`,
            );
        }

        const blocks = allBlocks.filter((b) => dto.orderedUuids.includes(b.uuid));
        if (blocks.length !== dto.orderedUuids.length) {
            throw new NotFoundException('بعض الفقرات غير موجودة أو لا تنتمي لهذا الدرس');
        }

        // بما أنه لا يوجد unique constraint → يمكن التحديث مباشرة
        await this.prisma.$transaction(async (tx) => {
            for (let i = 0; i < dto.orderedUuids.length; i++) {
                const block = blocks.find((b) => b.uuid === dto.orderedUuids[i])!;
                await tx.lessonContentBlock.update({
                    where: { id: block.id },
                    data: { orderIndex: i + 1 },
                });
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return { message: 'تم إعادة ترتيب الفقرات بنجاح' };
    }

    // ─────── إضافة عنصر داخل فقرة ────────────────────────────────
    async createBlockItem(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
        dto: CreateBlockItemDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        // ترتيب آمن
        let finalOrderIndex = dto.orderIndex;
        const existingOrder = await this.prisma.lessonBlockItem.findFirst({
            where: { blockId: block.id, orderIndex: dto.orderIndex, isDeleted: false },
        });

        if (existingOrder) {
            const maxOrder = await this.prisma.lessonBlockItem.aggregate({
                where: { blockId: block.id, isDeleted: false },
                _max: { orderIndex: true },
            });
            finalOrderIndex = (maxOrder._max.orderIndex ?? 0) + 1;
        }

        return await this.prisma.$transaction(async (tx) => {
            let mediaAssetId: number | null = null;
            if (dto.mediaAssetUuid) {
                const lockedAsset =
                    await this.mediaLifecycle.resolveAndLockAssetForLink(tx, {
                        assetUuid: dto.mediaAssetUuid,
                        expectedKind: dto.itemType as
                            | 'IMAGE'
                            | 'AUDIO'
                            | 'VIDEO',
                        targetOwnerType: 'SCHOOL',
                        schoolId,
                    });
                mediaAssetId = lockedAsset.id;
                if (dto.itemType === 'VIDEO') {
                    await this.assertLessonVideoQuota(tx, lesson.id, mediaAssetId);
                }
            }

            const item = await tx.lessonBlockItem.create({
                data: {
                    blockId: block.id,
                    itemType: dto.itemType,
                    orderIndex: finalOrderIndex,
                    textContent: dto.textContent ?? null,
                    mediaAssetId,
                    caption: dto.caption ?? null,
                },
                include: {
                    mediaAsset: {
                        select: {
                            uuid: true,
                            kind: true,
                            sizeBytes: true,
                            originalSizeBytes: true,
                            durationSec: true,
                        },
                    },
                },
            });

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            return {
                uuid: item.uuid,
                itemType: item.itemType,
                orderIndex: item.orderIndex,
                textContent: item.textContent,
                mediaAssetUuid: item.mediaAsset?.uuid ?? null,
                mediaAssetKind: item.mediaAsset?.kind ?? null,
                mediaSizeBytes: item.mediaAsset
                    ? this.getEffectiveAssetBytes(item.mediaAsset)
                    : null,
                durationSec: item.mediaAsset?.durationSec ?? null,
                caption: item.caption,
            };
        });
    }

    // ─────── تعديل عنصر ──────────────────────────────────────────
    async updateBlockItem(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
        itemUuid: string,
        dto: UpdateBlockItemDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        const item = await this.prisma.lessonBlockItem.findFirst({
            where: { uuid: itemUuid, blockId: block.id, isDeleted: false },
        });

        if (!item) {
            throw new NotFoundException('العنصر غير موجود');
        }

        return await this.prisma.$transaction(async (tx) => {
            let resolvedMediaAssetId: number | undefined = undefined;
            if (dto.mediaAssetUuid !== undefined) {
                const lockedAsset =
                    await this.mediaLifecycle.resolveAndLockAssetForLink(tx, {
                        assetUuid: dto.mediaAssetUuid,
                        expectedKind: item.itemType as
                            | 'IMAGE'
                            | 'AUDIO'
                            | 'VIDEO',
                        targetOwnerType: 'SCHOOL',
                        schoolId,
                        previousAssetId: item.mediaAssetId,
                    });
                resolvedMediaAssetId = lockedAsset.id;
                if (item.itemType === 'VIDEO') {
                    await this.assertLessonVideoQuota(
                        tx,
                        lesson.id,
                        resolvedMediaAssetId,
                        { excludeItemId: item.id },
                    );
                }
            }

            const updated = await tx.lessonBlockItem.update({
                where: { id: item.id },
                data: {
                    ...(dto.textContent !== undefined && { textContent: dto.textContent }),
                    ...(resolvedMediaAssetId !== undefined && { mediaAssetId: resolvedMediaAssetId }),
                    ...(dto.caption !== undefined && { caption: dto.caption }),
                },
                include: {
                    mediaAsset: {
                        select: {
                            uuid: true,
                            kind: true,
                            sizeBytes: true,
                            originalSizeBytes: true,
                            durationSec: true,
                        },
                    },
                },
            });

            let releasedMediaAssetUuids: string[] = [];
            if (
                resolvedMediaAssetId !== undefined &&
                item.mediaAssetId != null &&
                item.mediaAssetId !== resolvedMediaAssetId
            ) {
                const reconcile =
                    await this.mediaLifecycle.reconcileUnlinkedAssetsUnderLock(
                        tx,
                        [item.mediaAssetId],
                    );
                releasedMediaAssetUuids = reconcile?.softDeletedAssetUuids ?? [];
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            return {
                uuid: updated.uuid,
                itemType: updated.itemType,
                orderIndex: updated.orderIndex,
                textContent: updated.textContent,
                mediaAssetUuid: updated.mediaAsset?.uuid ?? null,
                mediaAssetKind: updated.mediaAsset?.kind ?? null,
                mediaSizeBytes: updated.mediaAsset
                    ? this.getEffectiveAssetBytes(updated.mediaAsset)
                    : null,
                durationSec: updated.mediaAsset?.durationSec ?? null,
                caption: updated.caption,
                releasedMediaAssetUuids,
            };
        });
    }

    // ─────── حذف عنصر ────────────────────────────────────────────
    async deleteBlockItem(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
        itemUuid: string,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        const item = await this.prisma.lessonBlockItem.findFirst({
            where: { uuid: itemUuid, blockId: block.id, isDeleted: false },
        });

        if (!item) {
            throw new NotFoundException('العنصر غير موجود');
        }

        let releasedMediaAssetUuids: string[] = [];
        await this.prisma.$transaction(async (tx) => {
            const assetIds = this.mediaLifecycle.normalizeAndSortAssetIds([
                item.mediaAssetId,
            ]);
            if (assetIds.length > 0) {
                await this.mediaLifecycle.lockMediaAssetsForUpdate(
                    tx,
                    assetIds,
                );
            }

            await tx.lessonBlockItem.update({
                where: { id: item.id },
                data: { isDeleted: true, deletedAt: new Date() },
            });

            if (assetIds.length > 0) {
                const reconcile =
                    await this.mediaLifecycle.reconcileUnlinkedAssetsUnderLock(
                        tx,
                        assetIds,
                    );
                releasedMediaAssetUuids = reconcile?.softDeletedAssetUuids ?? [];
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return {
            message: 'تم حذف العنصر بنجاح',
            releasedMediaAssetUuids,
        };
    }

    // ─────── إعادة ترتيب العناصر ─────────────────────────────────
    async reorderBlockItems(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        blockUuid: string,
        dto: ReorderBlockItemsDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        const block = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: blockUuid, templateId: lesson.id, isDeleted: false },
        });

        if (!block) {
            throw new NotFoundException('الفقرة غير موجودة');
        }

        // جلب كل العناصر للتحقق من شمولية القائمة (مع عزل أي عناصر يتيمة لأصول محذوفة)
        const allItems = await this.prisma.lessonBlockItem.findMany({
            where: { blockId: block.id, isDeleted: false },
            include: { mediaAsset: { select: { isDeleted: true } } },
        });
        const orphanedItems = allItems.filter(
            (it) => it.mediaAsset?.isDeleted === true,
        );
        const activeItems = allItems.filter(
            (it) => it.mediaAsset?.isDeleted !== true,
        );

        if (dto.orderedUuids.length !== activeItems.length) {
            throw new BadRequestException(
                `يجب إرسال جميع العناصر (${activeItems.length}) في قائمة الترتيب، تم إرسال ${dto.orderedUuids.length} فقط`,
            );
        }

        const items = activeItems.filter((it) => dto.orderedUuids.includes(it.uuid));
        if (items.length !== dto.orderedUuids.length) {
            throw new NotFoundException('بعض العناصر غير موجودة أو لا تنتمي لهذه الفقرة');
        }

        await this.prisma.$transaction(async (tx) => {
            if (orphanedItems.length > 0) {
                await tx.lessonBlockItem.updateMany({
                    where: {
                        id: { in: orphanedItems.map((it) => it.id) },
                        isDeleted: false,
                    },
                    data: { isDeleted: true, deletedAt: new Date() },
                });
            }

            for (let i = 0; i < dto.orderedUuids.length; i++) {
                const item = items.find((it) => it.uuid === dto.orderedUuids[i])!;
                await tx.lessonBlockItem.update({
                    where: { id: item.id },
                    data: { orderIndex: i + 1 },
                });
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return { message: 'تم إعادة ترتيب العناصر بنجاح' };
    }

    // ─────── نقل عنصر من فقرة لأخرى ─────────────────────────────────
    async moveItemToBlock(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        sourceBlockUuid: string,
        itemUuid: string,
        dto: MoveBlockItemDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(
            schoolId,
            userUuid,
            lessonUuid,
        );

        // التحقق من الفقرة المصدر
        const sourceBlock = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: sourceBlockUuid, templateId: lesson.id, isDeleted: false },
        });
        if (!sourceBlock) {
            throw new NotFoundException('الفقرة المصدر غير موجودة');
        }

        // التحقق من الفقرة الهدف
        const targetBlock = await this.prisma.lessonContentBlock.findFirst({
            where: { uuid: dto.targetBlockUuid, templateId: lesson.id, isDeleted: false },
        });
        if (!targetBlock) {
            throw new NotFoundException('الفقرة الهدف غير موجودة');
        }

        // التحقق من العنصر
        const item = await this.prisma.lessonBlockItem.findFirst({
            where: { uuid: itemUuid, blockId: sourceBlock.id, isDeleted: false },
        });
        if (!item) {
            throw new NotFoundException('العنصر غير موجود');
        }

        // إذا نفس الفقرة — مجرد إعادة ترتيب
        if (sourceBlock.id === targetBlock.id) {
            await this.prisma.$transaction(async (tx) => {
                await tx.lessonBlockItem.update({
                    where: { id: item.id },
                    data: { orderIndex: dto.targetOrderIndex },
                });
                // إعادة ترقيم كل عناصر الفقرة
                const items = await tx.lessonBlockItem.findMany({
                    where: { blockId: sourceBlock.id, isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                });
                for (let i = 0; i < items.length; i++) {
                    await tx.lessonBlockItem.update({
                        where: { id: items[i].id },
                        data: { orderIndex: i + 1 },
                    });
                }

                await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
            });
            return { message: 'تم نقل العنصر بنجاح' };
        }

        // نقل بين فقرتين مختلفتين
        await this.prisma.$transaction(async (tx) => {
            // 1. نقل العنصر للفقرة الهدف
            await tx.lessonBlockItem.update({
                where: { id: item.id },
                data: {
                    blockId: targetBlock.id,
                    orderIndex: dto.targetOrderIndex,
                },
            });

            // 2. إعادة ترقيم عناصر الفقرة المصدر
            const sourceItems = await tx.lessonBlockItem.findMany({
                where: { blockId: sourceBlock.id, isDeleted: false },
                orderBy: { orderIndex: 'asc' },
            });
            for (let i = 0; i < sourceItems.length; i++) {
                await tx.lessonBlockItem.update({
                    where: { id: sourceItems[i].id },
                    data: { orderIndex: i + 1 },
                });
            }

            // 3. إعادة ترقيم عناصر الفقرة الهدف
            const targetItems = await tx.lessonBlockItem.findMany({
                where: { blockId: targetBlock.id, isDeleted: false },
                orderBy: { orderIndex: 'asc' },
            });
            for (let i = 0; i < targetItems.length; i++) {
                await tx.lessonBlockItem.update({
                    where: { id: targetItems[i].id },
                    data: { orderIndex: i + 1 },
                });
            }

            await bumpContentRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return { message: 'تم نقل العنصر بنجاح' };
    }
}
