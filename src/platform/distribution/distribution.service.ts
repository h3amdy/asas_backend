// src/platform/distribution/distribution.service.ts
import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaAccessPolicyService } from '../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../shared/media/media-lifecycle.service';
import {
    applyPlatformUpdateToSchoolTemplateTx,
    computeDistributionPendingParts,
} from '../../school/shared/platform-content/platform-lesson-sync.helper';
import { CreateDistributionDto } from './dto/create-distribution.dto';
import { DistributionQueryDto } from './dto/distribution-query.dto';
import { PreviewUpdateDto } from './dto/preview-update.dto';
import { PushUpdateDto } from './dto/push-update.dto';

@Injectable()
export class DistributionService {
    private readonly logger = new Logger(DistributionService.name);
    private readonly mediaLifecycle: MediaLifecycleService;

    constructor(
        private readonly prisma: PrismaService,
        @Optional() mediaLifecycle?: MediaLifecycleService,
        @Optional() mediaAccessPolicy?: MediaAccessPolicyService,
    ) {
        const policy =
            mediaAccessPolicy ?? new MediaAccessPolicyService(this.prisma);
        this.mediaLifecycle =
            mediaLifecycle ?? new MediaLifecycleService(policy);
    }

    // ─────────────────────────────────────────────────────────
    // Helper: التحقق من صلاحية المستخدم (PLATFORM_ADMIN فقط)
    // ─────────────────────────────────────────────────────────
    private async assertPlatformAdmin(platformUserUuid: string) {
        const user = await this.prisma.platformUser.findFirst({
            where: { uuid: platformUserUuid, isDeleted: false, isActive: true },
        });

        if (!user) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }

        if (user.role !== 'PLATFORM_ADMIN') {
            throw new ForbiddenException('التوزيع متاح فقط لمدير المنصة');
        }

        return user;
    }

    // ─────────────────────────────────────────────────────────
    // Helper: تحويل اختيار المحتوى إلى قائمة lesson template IDs
    // ─────────────────────────────────────────────────────────
    private async resolveLessonTemplateIds(dto: CreateDistributionDto): Promise<number[]> {
        // الحالة 1: دروس محددة
        if (dto.lessonTemplateUuids?.length) {
            const templates = await this.prisma.lessonTemplate.findMany({
                where: {
                    uuid: { in: dto.lessonTemplateUuids },
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                    status: { in: ['READY', 'PUBLISHED'] },
                },
                select: { id: true, uuid: true },
            });

            if (templates.length === 0) {
                throw new BadRequestException('لم يتم العثور على دروس صالحة للتوزيع');
            }

            return templates.map((t) => t.id);
        }

        // الحالة 2: وحدة → كل دروسها
        if (dto.unitUuid) {
            const unit = await this.prisma.unit.findFirst({
                where: { uuid: dto.unitUuid, ownerType: 'PLATFORM', isDeleted: false },
            });
            if (!unit) throw new NotFoundException('الوحدة غير موجودة');

            const templates = await this.prisma.lessonTemplate.findMany({
                where: {
                    unitId: unit.id,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                    status: { in: ['READY', 'PUBLISHED'] },
                },
                select: { id: true },
            });

            if (templates.length === 0) {
                throw new BadRequestException('لا توجد دروس جاهزة في هذه الوحدة');
            }

            return templates.map((t) => t.id);
        }

        // الحالة 3: مادة → كل الوحدات → كل الدروس
        if (dto.subjectDictUuid) {
            const subjectDict = await this.prisma.subjectDictionary.findFirst({
                where: { uuid: dto.subjectDictUuid, isDeleted: false },
            });
            if (!subjectDict) throw new NotFoundException('المادة غير موجودة');

            const templates = await this.prisma.lessonTemplate.findMany({
                where: {
                    subjectDictionaryId: subjectDict.id,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                    status: { in: ['READY', 'PUBLISHED'] },
                },
                select: { id: true },
            });

            if (templates.length === 0) {
                throw new BadRequestException('لا توجد دروس جاهزة في هذه المادة');
            }

            return templates.map((t) => t.id);
        }

        // الحالة 4: صف → كل المواد → كل الوحدات → كل الدروس
        if (dto.gradeUuid) {
            const grade = await this.prisma.gradeDictionary.findFirst({
                where: { uuid: dto.gradeUuid, isDeleted: false },
            });
            if (!grade) throw new NotFoundException('الصف غير موجود');

            // جلب كل المواد المرتبطة بهذا الصف
            const subjectDicts = await this.prisma.subjectDictionary.findMany({
                where: { gradeDictionaryId: grade.id, isDeleted: false },
                select: { id: true },
            });

            if (subjectDicts.length === 0) {
                throw new BadRequestException('لا توجد مواد لهذا الصف');
            }

            const templates = await this.prisma.lessonTemplate.findMany({
                where: {
                    subjectDictionaryId: { in: subjectDicts.map((s) => s.id) },
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                    status: { in: ['READY', 'PUBLISHED'] },
                },
                select: { id: true },
            });

            if (templates.length === 0) {
                throw new BadRequestException('لا توجد دروس جاهزة لهذا الصف');
            }

            return templates.map((t) => t.id);
        }

        throw new BadRequestException(
            'يجب تحديد المحتوى: lessonTemplateUuids أو gradeUuid أو subjectDictUuid أو unitUuid',
        );
    }

    // ─────────────────────────────────────────────────────────
    // Helper: تحويل اختيار المدارس إلى قائمة school IDs
    // ─────────────────────────────────────────────────────────
    private async resolveSchoolIds(dto: CreateDistributionDto): Promise<number[]> {
        if (dto.allSchools) {
            const schools = await this.prisma.school.findMany({
                where: { isActive: true, isDeleted: false },
                select: { id: true },
            });

            if (schools.length === 0) {
                throw new BadRequestException('لا توجد مدارس نشطة');
            }

            return schools.map((s) => s.id);
        }

        if (dto.schoolUuids?.length) {
            const schools = await this.prisma.school.findMany({
                where: {
                    uuid: { in: dto.schoolUuids },
                    isActive: true,
                    isDeleted: false,
                },
                select: { id: true, uuid: true },
            });

            if (schools.length === 0) {
                throw new BadRequestException('لم يتم العثور على مدارس نشطة');
            }

            return schools.map((s) => s.id);
        }

        throw new BadRequestException('يجب تحديد المدارس: schoolUuids أو allSchools');
    }

    // ═══════════════════════════════════════════════════════════
    //  POST /platform/distribute — العملية الرئيسية
    // ═══════════════════════════════════════════════════════════
    async distribute(platformUserUuid: string, dto: CreateDistributionDto) {
        const platformUser = await this.assertPlatformAdmin(platformUserUuid);

        // 1. تحويل الاختيارات إلى IDs
        const lessonTemplateIds = await this.resolveLessonTemplateIds(dto);
        const schoolIds = await this.resolveSchoolIds(dto);

        // 2. جلب التوزيعات الموجودة مسبقاً لمنع التكرار
        const existingDistributions = await this.prisma.contentDistribution.findMany({
            where: {
                sourceLessonTemplateId: { in: lessonTemplateIds },
                schoolId: { in: schoolIds },
                isDeleted: false,
            },
            select: {
                schoolId: true,
                sourceLessonTemplateId: true,
            },
        });

        const existingSet = new Set(
            existingDistributions.map((d) => `${d.schoolId}-${d.sourceLessonTemplateId}`),
        );

        // 3. جلب بيانات الدروس (تشمل أرقام الإصدارات لتسجيلها في التوزيع) والمدارس
        const lessonTemplates = await this.prisma.lessonTemplate.findMany({
            where: { id: { in: lessonTemplateIds } },
            select: {
                id: true,
                uuid: true,
                title: true,
                templateVersion: true,
                contentRevision: true,
                questionsRevision: true,
                metadataRevision: true,
            },
        });

        const schools = await this.prisma.school.findMany({
            where: { id: { in: schoolIds } },
            select: { id: true, uuid: true, name: true },
        });

        const lessonMap = new Map(lessonTemplates.map((l) => [l.id, l]));
        const schoolMap = new Map(schools.map((s) => [s.id, s]));

        // 4. جمع التفاصيل وتنفيذ التوزيع
        const details: Array<{
            lessonTemplateId: number;
            schoolId: number;
            result: 'distributed' | 'skipped' | 'failed';
        }> = [];

        const newDistributions: Array<{
            schoolId: number;
            sourceLessonTemplateId: number;
            distributedByPlatformUserId: number;
            distributedVersion: number;
            distributedContentRevision: number;
            distributedQuestionsRevision: number;
            distributedMetadataRevision: number;
        }> = [];

        for (const lessonId of lessonTemplateIds) {
            const lessonInfo = lessonMap.get(lessonId);
            for (const schoolId of schoolIds) {
                const key = `${schoolId}-${lessonId}`;
                if (existingSet.has(key)) {
                    details.push({ lessonTemplateId: lessonId, schoolId, result: 'skipped' });
                } else {
                    newDistributions.push({
                        schoolId,
                        sourceLessonTemplateId: lessonId,
                        distributedByPlatformUserId: platformUser.id,
                        distributedVersion: lessonInfo?.templateVersion ?? 1,
                        distributedContentRevision: lessonInfo?.contentRevision ?? 1,
                        distributedQuestionsRevision: lessonInfo?.questionsRevision ?? 1,
                        distributedMetadataRevision: lessonInfo?.metadataRevision ?? 1,
                    });
                    details.push({ lessonTemplateId: lessonId, schoolId, result: 'distributed' });
                }
            }
        }

        // 5. إذا لم يكن هناك أي توزيعة جديدة (كلها مكررة) → لا ننشئ batch
        if (newDistributions.length === 0) {
            return {
                batchUuid: null,
                totalSchools: schoolIds.length,
                totalLessons: lessonTemplateIds.length,
                distributed: 0,
                skipped: details.length,
                failed: 0,
                message: 'جميع الدروس المحددة تم توزيعها مسبقاً على المدارس المختارة',
                details: details.map((d) => ({
                    lessonUuid: lessonMap.get(d.lessonTemplateId)?.uuid,
                    lessonTitle: lessonMap.get(d.lessonTemplateId)?.title,
                    schoolUuid: schoolMap.get(d.schoolId)?.uuid,
                    schoolName: schoolMap.get(d.schoolId)?.name,
                    result: d.result,
                })),
            };
        }

        // 5. حساب الإحصائيات
        const distributed = details.filter((d) => d.result === 'distributed').length;
        const skipped = details.filter((d) => d.result === 'skipped').length;
        const failed = details.filter((d) => d.result === 'failed').length;

        // 6. إنشاء سجل الأرشيف أولاً للحصول على batchId
        const batch = await this.prisma.distributionBatch.create({
            data: {
                platformUserId: platformUser.id,
                totalSchools: schoolIds.length,
                totalLessons: lessonTemplateIds.length,
                distributed,
                skipped,
                failed,
            },
        });

        // 7. إنشاء التوزيعات الجديدة مع ربطها بالـ batch
        await this.prisma.contentDistribution.createMany({
            data: newDistributions.map((d) => ({ ...d, batchId: batch.id })),
        });

        return {
            batchUuid: batch.uuid,
            totalSchools: schoolIds.length,
            totalLessons: lessonTemplateIds.length,
            distributed,
            skipped,
            failed,
            message: null,
            details: details.map((d) => ({
                lessonUuid: lessonMap.get(d.lessonTemplateId)?.uuid,
                lessonTitle: lessonMap.get(d.lessonTemplateId)?.title,
                schoolUuid: schoolMap.get(d.schoolId)?.uuid,
                schoolName: schoolMap.get(d.schoolId)?.name,
                result: d.result,
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  GET /platform/distributions — سجل التوزيعات
    // ═══════════════════════════════════════════════════════════
    async getDistributions(platformUserUuid: string, query: DistributionQueryDto) {
        await this.assertPlatformAdmin(platformUserUuid);

        const where: any = { isDeleted: false };

        if (query.batchUuid) {
            const batch = await this.prisma.distributionBatch.findFirst({
                where: { uuid: query.batchUuid },
            });
            if (batch) where.batchId = batch.id;
            else return { distributions: [] };
        }

        if (query.schoolUuid) {
            const school = await this.prisma.school.findFirst({
                where: { uuid: query.schoolUuid, isDeleted: false },
            });
            if (school) where.schoolId = school.id;
        }

        if (query.lessonTemplateUuid) {
            const lt = await this.prisma.lessonTemplate.findFirst({
                where: { uuid: query.lessonTemplateUuid, isDeleted: false },
            });
            if (lt) where.sourceLessonTemplateId = lt.id;
        }

        if (query.status) {
            where.status = query.status;
        }

        const distributions = await this.prisma.contentDistribution.findMany({
            where,
            orderBy: { distributedAt: 'desc' },
            take: 200,
            include: {
                school: { select: { uuid: true, name: true } },
                sourceLessonTemplate: {
                    select: {
                        uuid: true,
                        title: true,
                        templateVersion: true,
                        status: true,
                        unit: { select: { uuid: true, title: true } },
                        subjectDictionary: {
                            select: {
                                uuid: true,
                                defaultName: true,
                                gradeDictionary: { select: { uuid: true, defaultName: true } },
                            },
                        },
                    },
                },
            },
        });

        return {
            distributions: distributions.map((d) => ({
                uuid: d.uuid,
                status: d.status,
                distributedAt: d.distributedAt,
                school: {
                    uuid: d.school.uuid,
                    name: d.school.name,
                },
                lesson: {
                    uuid: d.sourceLessonTemplate.uuid,
                    title: d.sourceLessonTemplate.title,
                    templateVersion: d.sourceLessonTemplate.templateVersion,
                    status: d.sourceLessonTemplate.status,
                    unitTitle: d.sourceLessonTemplate.unit?.title ?? null,
                    subjectName: d.sourceLessonTemplate.subjectDictionary?.defaultName ?? null,
                    gradeName: d.sourceLessonTemplate.subjectDictionary?.gradeDictionary?.defaultName ?? null,
                },
                isForked: d.schoolLessonTemplateId !== null,
                distributedVersion: d.distributedVersion,
                lastUpdateSentAt: d.lastUpdateSentAt,
                lastUpdateNote: d.lastUpdateNote,
                hasPendingUpdate:
                    d.sourceLessonTemplate.templateVersion > d.distributedVersion,
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  GET /platform/distributions/summary — ملخص لكل مدرسة
    // ═══════════════════════════════════════════════════════════
    async getSummary(platformUserUuid: string) {
        await this.assertPlatformAdmin(platformUserUuid);

        const result = await this.prisma.contentDistribution.groupBy({
            by: ['schoolId'],
            where: { isDeleted: false, status: 'ACTIVE' },
            _count: { id: true },
        });

        if (result.length === 0) {
            return { schools: [], totalDistributions: 0, totalSchools: 0 };
        }

        const schoolIds = result.map((r) => r.schoolId);
        const schools = await this.prisma.school.findMany({
            where: { id: { in: schoolIds } },
            select: { id: true, uuid: true, name: true },
        });

        const schoolMap = new Map(schools.map((s) => [s.id, s]));

        // عدد التوزيعات التي تم Fork لها
        const forkedCounts = await this.prisma.contentDistribution.groupBy({
            by: ['schoolId'],
            where: {
                isDeleted: false,
                status: 'ACTIVE',
                schoolLessonTemplateId: { not: null },
            },
            _count: { id: true },
        });
        const forkedMap = new Map(forkedCounts.map((r) => [r.schoolId, r._count.id]));

        return {
            totalDistributions: result.reduce((sum, r) => sum + r._count.id, 0),
            totalSchools: result.length,
            schools: result.map((r) => ({
                uuid: schoolMap.get(r.schoolId)?.uuid,
                name: schoolMap.get(r.schoolId)?.name,
                totalDistributed: r._count.id,
                totalForked: forkedMap.get(r.schoolId) ?? 0,
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  GET /platform/distributions/batches — أرشيف العمليات
    // ═══════════════════════════════════════════════════════════
    async getBatches(platformUserUuid: string) {
        await this.assertPlatformAdmin(platformUserUuid);

        const batches = await this.prisma.distributionBatch.findMany({
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
                platformUser: { select: { uuid: true, name: true } },
            },
        });

        return {
            batches: batches.map((b) => ({
                uuid: b.uuid,
                batchType: b.batchType,
                totalSchools: b.totalSchools,
                totalLessons: b.totalLessons,
                distributed: b.distributed,
                updatedAuto: b.updatedAuto,
                notifiedPending: b.notifiedPending,
                skipped: b.skipped,
                failed: b.failed,
                description: b.description,
                createdAt: b.createdAt,
                distributedBy: {
                    uuid: b.platformUser.uuid,
                    name: b.platformUser.name,
                },
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  GET /platform/distributions/pending-updates
    //  قائمة الدروس الموزعة التي تملك تحديثات غير مُرسلة (PLATFORM_ADMIN)
    // ═══════════════════════════════════════════════════════════
    async getPendingUpdates(platformUserUuid: string) {
        await this.assertPlatformAdmin(platformUserUuid);

        // فلترة على مستوى SQL لتجنب تحميل كل التوزيعات المحدّثة إلى الذاكرة (فجوة #8)
        let pendingDistIds: number[] | null = null;
        if (typeof (this.prisma as any).$queryRaw === 'function') {
            const rows = await this.prisma.$queryRaw<Array<{ id: number }>>`
                SELECT cd.id
                FROM content_distributions cd
                INNER JOIN lesson_templates lt ON lt.id = cd.source_lesson_template_id
                INNER JOIN "School" s ON s.id = cd.school_id
                WHERE cd.is_deleted = false
                  AND cd.status = 'ACTIVE'
                  AND s."isActive" = true
                  AND s."isDeleted" = false
                  AND lt.owner_type = 'PLATFORM'
                  AND lt.is_deleted = false
                  AND lt.template_version > cd.distributed_version
            `;
            pendingDistIds = rows.map((r) => Number(r.id));
            if (pendingDistIds.length === 0) {
                return {
                    totalPendingLessons: 0,
                    readyPendingLessons: 0,
                    lessons: [],
                };
            }
        }

        const distributions = await this.prisma.contentDistribution.findMany({
            where: {
                ...(pendingDistIds !== null
                    ? { id: { in: pendingDistIds } }
                    : {}),
                isDeleted: false,
                status: 'ACTIVE',
                school: { isActive: true, isDeleted: false },
                sourceLessonTemplate: {
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    select: {
                        id: true,
                        uuid: true,
                        title: true,
                        status: true,
                        templateVersion: true,
                        contentRevision: true,
                        questionsRevision: true,
                        metadataRevision: true,
                        unit: { select: { uuid: true, title: true } },
                        subjectDictionary: {
                            select: {
                                uuid: true,
                                defaultName: true,
                                gradeDictionary: {
                                    select: { uuid: true, defaultName: true },
                                },
                            },
                        },
                    },
                },
                schoolLessonTemplate: {
                    select: {
                        id: true,
                        isDeleted: true,
                        contentModifiedLocally: true,
                        questionsModifiedLocally: true,
                        metadataModifiedLocally: true,
                    },
                },
            },
        });

        type LessonPendingAgg = {
            lessonUuid: string;
            title: string;
            status: string;
            canPushUpdate: boolean;
            subjectDictUuid: string | null;
            subjectName: string | null;
            gradeName: string | null;
            unitTitle: string | null;
            templateVersion: number;
            contentRevision: number;
            questionsRevision: number;
            metadataRevision: number;
            affectedSchoolsCount: number;
            cleanForksCount: number;
            customizedForksCount: number;
            unforkedCount: number;
            changedParts: {
                content: boolean;
                questions: boolean;
                metadata: boolean;
            };
            lastUpdateSentAt: Date | null;
        };

        const map = new Map<number, LessonPendingAgg>();

        for (const dist of distributions) {
            const src = dist.sourceLessonTemplate;
            const { hasPendingUpdate, parts } = computeDistributionPendingParts(
                src,
                dist,
            );
            if (!hasPendingUpdate) continue;

            let agg = map.get(src.id);
            if (!agg) {
                agg = {
                    lessonUuid: src.uuid,
                    title: src.title,
                    status: src.status,
                    canPushUpdate: ['READY', 'PUBLISHED'].includes(src.status),
                    subjectDictUuid: src.subjectDictionary?.uuid ?? null,
                    subjectName: src.subjectDictionary?.defaultName ?? null,
                    gradeName:
                        src.subjectDictionary?.gradeDictionary?.defaultName ??
                        null,
                    unitTitle: src.unit?.title ?? null,
                    templateVersion: src.templateVersion,
                    contentRevision: src.contentRevision,
                    questionsRevision: src.questionsRevision,
                    metadataRevision: src.metadataRevision,
                    affectedSchoolsCount: 0,
                    cleanForksCount: 0,
                    customizedForksCount: 0,
                    unforkedCount: 0,
                    changedParts: {
                        content: false,
                        questions: false,
                        metadata: false,
                    },
                    lastUpdateSentAt: dist.lastUpdateSentAt,
                };
                map.set(src.id, agg);
            }

            agg.affectedSchoolsCount += 1;
            if (parts.content) agg.changedParts.content = true;
            if (parts.questions) agg.changedParts.questions = true;
            if (parts.metadata) agg.changedParts.metadata = true;

            if (
                dist.lastUpdateSentAt &&
                (!agg.lastUpdateSentAt ||
                    dist.lastUpdateSentAt > agg.lastUpdateSentAt)
            ) {
                agg.lastUpdateSentAt = dist.lastUpdateSentAt;
            }

            const fork = dist.schoolLessonTemplate;
            if (!fork || fork.isDeleted) {
                agg.unforkedCount += 1;
            } else if (
                fork.contentModifiedLocally ||
                fork.questionsModifiedLocally ||
                fork.metadataModifiedLocally
            ) {
                agg.customizedForksCount += 1;
            } else {
                agg.cleanForksCount += 1;
            }
        }

        const lessons = Array.from(map.values()).sort((a, b) => {
            if (a.canPushUpdate !== b.canPushUpdate) {
                return a.canPushUpdate ? -1 : 1;
            }
            return b.affectedSchoolsCount - a.affectedSchoolsCount;
        });

        return {
            totalPendingLessons: lessons.length,
            readyPendingLessons: lessons.filter((l) => l.canPushUpdate).length,
            lessons,
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  POST /platform/distributions/preview-update
    //  معاينة أثر إرسال التحديث قبل التنفيذ (PLATFORM_ADMIN)
    // ═══════════════════════════════════════════════════════════
    async previewUpdate(platformUserUuid: string, dto: PreviewUpdateDto) {
        await this.assertPlatformAdmin(platformUserUuid);

        const templates = await this.prisma.lessonTemplate.findMany({
            where: {
                uuid: { in: dto.lessonTemplateUuids },
                ownerType: 'PLATFORM',
                isDeleted: false,
            },
            select: {
                id: true,
                uuid: true,
                title: true,
                status: true,
                templateVersion: true,
                contentRevision: true,
                questionsRevision: true,
                metadataRevision: true,
            },
        });

        if (templates.length === 0) {
            throw new NotFoundException('لم يتم العثور على الدروس المحددة');
        }

        const distWhere: any = {
            sourceLessonTemplateId: { in: templates.map((t) => t.id) },
            isDeleted: false,
            status: 'ACTIVE',
            school: { isActive: true, isDeleted: false },
        };

        if (dto.schoolUuids?.length) {
            distWhere.school = {
                uuid: { in: dto.schoolUuids },
                isActive: true,
                isDeleted: false,
            };
        }

        const distributions = await this.prisma.contentDistribution.findMany({
            where: distWhere,
            include: {
                school: { select: { id: true, uuid: true, name: true } },
                schoolLessonTemplate: {
                    select: {
                        id: true,
                        isDeleted: true,
                        contentModifiedLocally: true,
                        questionsModifiedLocally: true,
                        metadataModifiedLocally: true,
                    },
                },
            },
        });

        const templateMap = new Map(templates.map((t) => [t.id, t]));
        const lessonStats = new Map<
            number,
            {
                uuid: string;
                title: string;
                status: string;
                canPushUpdate: boolean;
                templateVersion: number;
                changedParts: {
                    content: boolean;
                    questions: boolean;
                    metadata: boolean;
                };
                affectedSchoolsCount: number;
                cleanForksCount: number;
                customizedForksCount: number;
                unforkedCount: number;
            }
        >();

        for (const t of templates) {
            lessonStats.set(t.id, {
                uuid: t.uuid,
                title: t.title,
                status: t.status,
                canPushUpdate: ['READY', 'PUBLISHED'].includes(t.status),
                templateVersion: t.templateVersion,
                changedParts: {
                    content: false,
                    questions: false,
                    metadata: false,
                },
                affectedSchoolsCount: 0,
                cleanForksCount: 0,
                customizedForksCount: 0,
                unforkedCount: 0,
            });
        }

        const schoolStats = new Map<
            number,
            {
                schoolUuid: string;
                schoolName: string;
                affectedLessonsCount: number;
                cleanForksCount: number;
                customizedForksCount: number;
                unforkedCount: number;
            }
        >();

        let totalDistributions = 0;
        let cleanForksCount = 0;
        let customizedForksCount = 0;
        let unforkedCount = 0;

        for (const dist of distributions) {
            const src = templateMap.get(dist.sourceLessonTemplateId);
            if (!src) continue;
            const { hasPendingUpdate, parts } = computeDistributionPendingParts(
                src,
                dist,
            );
            if (!hasPendingUpdate) continue;

            totalDistributions += 1;
            const lStat = lessonStats.get(src.id)!;
            lStat.affectedSchoolsCount += 1;
            if (parts.content) lStat.changedParts.content = true;
            if (parts.questions) lStat.changedParts.questions = true;
            if (parts.metadata) lStat.changedParts.metadata = true;

            let sStat = schoolStats.get(dist.schoolId);
            if (!sStat) {
                sStat = {
                    schoolUuid: dist.school.uuid,
                    schoolName: dist.school.name,
                    affectedLessonsCount: 0,
                    cleanForksCount: 0,
                    customizedForksCount: 0,
                    unforkedCount: 0,
                };
                schoolStats.set(dist.schoolId, sStat);
            }
            sStat.affectedLessonsCount += 1;

            const fork = dist.schoolLessonTemplate;
            if (!fork || fork.isDeleted) {
                unforkedCount += 1;
                lStat.unforkedCount += 1;
                sStat.unforkedCount += 1;
            } else if (
                fork.contentModifiedLocally ||
                fork.questionsModifiedLocally ||
                fork.metadataModifiedLocally
            ) {
                customizedForksCount += 1;
                lStat.customizedForksCount += 1;
                sStat.customizedForksCount += 1;
            } else {
                cleanForksCount += 1;
                lStat.cleanForksCount += 1;
                sStat.cleanForksCount += 1;
            }
        }

        const lessonsList = Array.from(lessonStats.values());
        const schoolsList = Array.from(schoolStats.values()).map((s) => {
            const activeTypes =
                (s.cleanForksCount > 0 ? 1 : 0) +
                (s.customizedForksCount > 0 ? 1 : 0) +
                (s.unforkedCount > 0 ? 1 : 0);
            let category:
                | 'CLEAN_FORK'
                | 'CUSTOMIZED_FORK'
                | 'UNFORKED'
                | 'MIXED' = 'MIXED';
            if (activeTypes === 1) {
                if (s.cleanForksCount > 0) category = 'CLEAN_FORK';
                else if (s.customizedForksCount > 0)
                    category = 'CUSTOMIZED_FORK';
                else category = 'UNFORKED';
            }
            return { ...s, category };
        });

        return {
            lessons: lessonsList,
            summary: {
                totalLessons: lessonsList.length,
                readyLessons: lessonsList.filter((l) => l.canPushUpdate).length,
                draftLessons: lessonsList.filter((l) => !l.canPushUpdate)
                    .length,
                totalSchools: schoolsList.length,
                totalDistributions,
                cleanForksCount,
                customizedForksCount,
                unforkedCount,
            },
            schools: schoolsList,
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  POST /platform/distributions/push-update
    //  إرسال التحديث للمدارس (Smart Hybrid + معاملات مستقلة لكل مدرسة)
    // ═══════════════════════════════════════════════════════════
    async pushUpdate(platformUserUuid: string, dto: PushUpdateDto) {
        const platformUser = await this.assertPlatformAdmin(platformUserUuid);

        const templates = await this.prisma.lessonTemplate.findMany({
            where: {
                uuid: { in: dto.lessonTemplateUuids },
                ownerType: 'PLATFORM',
                isDeleted: false,
            },
            select: {
                id: true,
                uuid: true,
                title: true,
                status: true,
                coverMediaAssetId: true,
                templateVersion: true,
                contentRevision: true,
                questionsRevision: true,
                metadataRevision: true,
            },
        });

        if (templates.length === 0) {
            throw new NotFoundException('لم يتم العثور على الدروس المحددة');
        }

        const draftLessons = templates.filter(
            (t) => !['READY', 'PUBLISHED'].includes(t.status),
        );
        if (draftLessons.length > 0) {
            throw new BadRequestException(
                `لا يمكن إرسال تحديث لدروس بحالة مسودة (${draftLessons.map((d) => d.title).join('، ')}). يرجى تحويلها إلى جاهز أولاً.`,
            );
        }

        const distWhere: any = {
            sourceLessonTemplateId: { in: templates.map((t) => t.id) },
            isDeleted: false,
            status: 'ACTIVE',
            school: { isActive: true, isDeleted: false },
        };

        if (dto.schoolUuids?.length) {
            distWhere.school = {
                uuid: { in: dto.schoolUuids },
                isActive: true,
                isDeleted: false,
            };
        }

        const candidateDistributions =
            await this.prisma.contentDistribution.findMany({
                where: distWhere,
                select: {
                    id: true,
                    schoolId: true,
                    sourceLessonTemplateId: true,
                    distributedVersion: true,
                    school: { select: { uuid: true, name: true } },
                },
            });

        const templateMap = new Map(templates.map((t) => [t.id, t]));
        const trimmedNote = dto.updateNote?.trim() || null;
        const now = new Date();

        let updatedAuto = 0;
        let notifiedPending = 0;
        let unforkedUpdated = 0;
        let skipped = 0;
        let failed = 0;

        const affectedSchoolIds = new Set<number>();
        const affectedLessonIds = new Set<number>();
        const details: Array<{
            lessonUuid: string;
            lessonTitle: string;
            schoolUuid: string;
            schoolName: string;
            result:
                | 'updated_auto'
                | 'notified_pending'
                | 'unforked_updated'
                | 'skipped'
                | 'failed';
            error?: string;
        }> = [];

        for (const candidate of candidateDistributions) {
            const source = templateMap.get(candidate.sourceLessonTemplateId);
            if (!source) continue;

            if (source.templateVersion <= candidate.distributedVersion) {
                skipped += 1;
                details.push({
                    lessonUuid: source.uuid,
                    lessonTitle: source.title,
                    schoolUuid: candidate.school.uuid,
                    schoolName: candidate.school.name,
                    result: 'skipped',
                });
                continue;
            }

            try {
                const outcome = await this.prisma.$transaction(
                    async (tx) => {
                        // Advisory lock per (schoolId, sourceLessonTemplateId) to prevent race with teacher edits/fork
                        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${candidate.schoolId}::int, ${source.id}::int)`;

                        const dist = await tx.contentDistribution.findUnique({
                            where: { id: candidate.id },
                            include: {
                                schoolLessonTemplate: {
                                    select: {
                                        id: true,
                                        isDeleted: true,
                                        coverMediaAssetId: true,
                                        sourceVersion: true,
                                        sourceContentRevision: true,
                                        sourceQuestionsRevision: true,
                                        sourceMetadataRevision: true,
                                        contentModifiedLocally: true,
                                        questionsModifiedLocally: true,
                                        metadataModifiedLocally: true,
                                    },
                                },
                            },
                        });

                        if (
                            !dist ||
                            dist.isDeleted ||
                            dist.status !== 'ACTIVE' ||
                            dist.distributedVersion >= source.templateVersion
                        ) {
                            return 'skipped' as const;
                        }

                        const fork = dist.schoolLessonTemplate;
                        const hasActiveFork = fork && !fork.isDeleted;

                        if (!hasActiveFork) {
                            // Unforked: update distributed markers; school will get latest READY on first fork
                            await tx.contentDistribution.update({
                                where: { id: dist.id },
                                data: {
                                    distributedVersion: source.templateVersion,
                                    distributedContentRevision:
                                        source.contentRevision,
                                    distributedQuestionsRevision:
                                        source.questionsRevision,
                                    distributedMetadataRevision:
                                        source.metadataRevision,
                                    lastUpdateSentAt: now,
                                    lastUpdateNote: trimmedNote,
                                    dismissedVersion: null,
                                },
                            });
                            return 'unforked_updated' as const;
                        }

                        const isCleanFork =
                            !fork.contentModifiedLocally &&
                            !fork.questionsModifiedLocally &&
                            !fork.metadataModifiedLocally;

                        if (isCleanFork) {
                            // Smart Hybrid (Decision 1-أ): Clean Fork -> auto-update immediately
                            await applyPlatformUpdateToSchoolTemplateTx(tx, {
                                sourceTemplate: source,
                                schoolTemplate: fork,
                                scope: 'ALL',
                                mediaLifecycle: this.mediaLifecycle,
                            });

                            await tx.contentDistribution.update({
                                where: { id: dist.id },
                                data: {
                                    distributedVersion: source.templateVersion,
                                    distributedContentRevision:
                                        source.contentRevision,
                                    distributedQuestionsRevision:
                                        source.questionsRevision,
                                    distributedMetadataRevision:
                                        source.metadataRevision,
                                    lastUpdateSentAt: now,
                                    lastUpdateNote: trimmedNote,
                                    dismissedVersion: null,
                                },
                            });
                            return 'updated_auto' as const;
                        }

                        // Customized Fork -> never overwrite teacher edits; notify teacher
                        await tx.contentDistribution.update({
                            where: { id: dist.id },
                            data: {
                                distributedVersion: source.templateVersion,
                                distributedContentRevision:
                                    source.contentRevision,
                                distributedQuestionsRevision:
                                    source.questionsRevision,
                                distributedMetadataRevision:
                                    source.metadataRevision,
                                lastUpdateSentAt: now,
                                lastUpdateNote: trimmedNote,
                                dismissedVersion: null,
                            },
                        });
                        return 'notified_pending' as const;
                    },
                    { timeout: 15000 },
                );

                if (outcome === 'updated_auto') {
                    updatedAuto += 1;
                    affectedSchoolIds.add(candidate.schoolId);
                    affectedLessonIds.add(source.id);
                } else if (outcome === 'notified_pending') {
                    notifiedPending += 1;
                    affectedSchoolIds.add(candidate.schoolId);
                    affectedLessonIds.add(source.id);
                } else if (outcome === 'unforked_updated') {
                    unforkedUpdated += 1;
                    affectedSchoolIds.add(candidate.schoolId);
                    affectedLessonIds.add(source.id);
                } else {
                    skipped += 1;
                }

                details.push({
                    lessonUuid: source.uuid,
                    lessonTitle: source.title,
                    schoolUuid: candidate.school.uuid,
                    schoolName: candidate.school.name,
                    result: outcome,
                });
            } catch (err: any) {
                failed += 1;
                this.logger.error(
                    `Failed to push update for lesson=${source.uuid} school=${candidate.school.uuid}: ${err?.message ?? err}`,
                );
                details.push({
                    lessonUuid: source.uuid,
                    lessonTitle: source.title,
                    schoolUuid: candidate.school.uuid,
                    schoolName: candidate.school.name,
                    result: 'failed',
                    error: err?.message ?? 'حدث خطأ أثناء إرسال التحديث',
                });
            }
        }

        const totalProcessed = updatedAuto + notifiedPending + unforkedUpdated;

        if (totalProcessed === 0 && failed === 0) {
            return {
                batchUuid: null,
                batchType: 'UPDATE',
                totalSchools: 0,
                totalLessons: templates.length,
                distributed: 0,
                updatedAuto: 0,
                notifiedPending: 0,
                unforkedUpdated: 0,
                skipped,
                failed: 0,
                message: 'جميع المدارس المختارة محدّثة بالفعل على آخر إصدار',
                details,
            };
        }

        const batch = await this.prisma.distributionBatch.create({
            data: {
                platformUserId: platformUser.id,
                batchType: 'UPDATE',
                totalSchools: affectedSchoolIds.size,
                totalLessons: affectedLessonIds.size || templates.length,
                distributed: totalProcessed,
                updatedAuto,
                notifiedPending,
                skipped,
                failed,
                description: trimmedNote,
            },
        });

        return {
            batchUuid: batch.uuid,
            batchType: 'UPDATE',
            totalSchools: affectedSchoolIds.size,
            totalLessons: affectedLessonIds.size || templates.length,
            distributed: totalProcessed,
            updatedAuto,
            notifiedPending,
            unforkedUpdated,
            skipped,
            failed,
            message: null,
            details,
        };
    }
}
