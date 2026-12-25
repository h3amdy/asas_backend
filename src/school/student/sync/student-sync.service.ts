// src/school/student/sync/student-sync.service.ts
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    HttpException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { markDirtySchoolTermByLessonAfterCommit } from '../../../supervision/reporting/helpers/dirty-snapshot.helper';
import { buildSanitizedVariantsMap } from '../../../shared/media/video-delivery.helper';
import { SyncPullDto } from './dto/sync-pull.dto';
import { SyncPushDto, ClientChange } from './dto/sync-push.dto';
import { parseCursor, paginateResult, PaginatedSyncResult } from './helpers/cursor-paginator';
import {
    parseIsoDateOrNull,
    resolveEffectiveEventTime,
} from './helpers/event-clock.helper';
import {
    QUESTION_EVALUATION_INCLUDE,
    evaluateQuestionAnswer,
    getGradeLabel,
} from '../quiz/helpers/answer-evaluator';

/**
 * أنواع الكيانات المدعومة في Pull
 */
const VALID_PULL_ENTITIES = ['subjects', 'lessons', 'questions', 'progress', 'timetable'] as const;
type PullEntity = typeof VALID_PULL_ENTITIES[number];

/**
 * أنواع الكيانات المدعومة في Push (تم إيقاف lesson_result حسب قرار المنتج؛ وأُضيف lesson_attempt وفق D-03 / R-02)
 */
const VALID_PUSH_ENTITY_TYPES = [
    'lesson_attempt',
    'student_answer',
    'lesson_progress',
] as const;
const VALID_PROGRESS_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED'] as const;
const MAX_SYNC_ATTEMPTS = 999;
const MAX_ATTEMPT_QUESTIONS = 200;

const PUSH_ENTITY_PRIORITY: Record<string, number> = {
    lesson_attempt: 0,
    student_answer: 1,
    lesson_progress: 2,
};

interface StudentSubscriptionWindow {
    allowed: boolean;
    active: boolean;
    reason: 'SUBSCRIPTION_REQUIRED' | 'SUBSCRIPTION_EXPIRED' | null;
    cutoff: Date | null;
}

@Injectable()
export class StudentSyncService {
    private readonly logger = new Logger(StudentSyncService.name);

    constructor(private readonly prisma: PrismaService) { }

    // ═══════════════════════════════════════════════════════════════
    // Helper: جلب Student + Enrollment
    // ═══════════════════════════════════════════════════════════════

    private async getStudentContext(schoolId: number, userUuid: string) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId, userType: 'STUDENT', isDeleted: false },
            include: { student: { select: { userId: true, uuid: true } } },
        });

        if (!user || !user.student) {
            throw new ForbiddenException('USER_IS_NOT_STUDENT');
        }

        const enrollment = await this.prisma.studentEnrollment.findFirst({
            where: {
                studentId: user.student.userId,
                isCurrent: true,
                status: 'ACTIVE',
                isDeleted: false,
            },
            include: {
                year: { select: { uuid: true } },
                grade: { select: { uuid: true } },
                section: { select: { uuid: true } },
            },
        });

        if (!enrollment) {
            throw new NotFoundException('ENROLLMENT_NOT_FOUND');
        }

        // جلب الفصل الحالي
        const currentTerm = await this.prisma.term.findFirst({
            where: {
                yearId: enrollment.yearId,
                isCurrent: true,
                isDeleted: false,
            },
            select: { uuid: true, id: true },
        });

        return {
            studentId: user.student.userId,
            studentUuid: user.student.uuid,
            sectionId: enrollment.sectionId,
            gradeId: enrollment.gradeId,
            yearId: enrollment.yearId,
            termId: currentTerm?.id ?? null,
            // Academic Snapshot — يُرسل للتطبيق لاكتشاف تغيير السياق
            academicSnapshot: {
                enrollmentUuid: enrollment.uuid,
                yearUuid: enrollment.year.uuid,
                gradeUuid: enrollment.grade.uuid,
                sectionUuid: enrollment.section.uuid,
                termUuid: currentTerm?.uuid ?? null,
            },
        };
    }

    /**
     * SRS-SUB-005 §3.4 — هل الطالب يحق له المحتوى؟
     * true عند: مدرسة مجانية أو فترة وصول سارية.
     */
    private async hasContentAccess(schoolId: number, studentId: number): Promise<boolean> {
        const settings = await this.prisma.schoolSubscriptionSettings.findUnique({
            where: { schoolId },
            select: { isActivated: true },
        });
        if (!settings?.isActivated) return true; // مدرسة مجانية

        const now = new Date();
        const active = await this.prisma.studentAccessPeriod.findFirst({
            where: {
                schoolId,
                studentUserId: studentId,
                endedEarlyAt: null,
                expiresAt: { gt: now },
            },
            select: { id: true },
        });
        return !!active;
    }

    // ═══════════════════════════════════════════════════════════════
    // MANIFEST — معلومات المزامنة
    // ═══════════════════════════════════════════════════════════════

    async getManifest(schoolId: number, userUuid: string) {
        const ctx = await this.getStudentContext(schoolId, userUuid);
        const contentEntitled = await this.hasContentAccess(schoolId, ctx.studentId);
        return {
            serverTime: new Date(),
            academicSnapshot: ctx.academicSnapshot,
            contentEntitled,
        };
    }

    // ═══════════════════════════════════════════════════════════════
    // PULL — سحب البيانات (Delta أو Bootstrap)
    // ═══════════════════════════════════════════════════════════════

    async pull(schoolId: number, userUuid: string, dto: SyncPullDto) {
        const ctx = await this.getStudentContext(schoolId, userUuid);
        const limit = dto.limit ?? 200;
        const serverTime = new Date();
        const data: Record<string, any> = {};

        // SRS-SUB-005 §8.0 — فحص استحقاق المحتوى مرة واحدة
        const contentEntitled = await this.hasContentAccess(schoolId, ctx.studentId);

        for (const [entity, cursorStr] of Object.entries(dto.cursors)) {
            if (!VALID_PULL_ENTITIES.includes(entity as PullEntity)) {
                this.logger.warn(`Unknown entity type in pull: ${entity}`);
                continue;
            }

            const cursor = parseCursor(cursorStr);

            switch (entity as PullEntity) {
                case 'subjects':
                    data.subjects = await this.pullSubjects(schoolId, ctx, cursor, limit);
                    break;
                case 'lessons':
                    data.lessons = await this.pullLessons(schoolId, ctx, cursor, limit, contentEntitled);
                    break;
                case 'questions':
                    data.questions = contentEntitled
                        ? await this.pullQuestions(schoolId, ctx, cursor, limit)
                        : { items: [], hasMore: false, cursor: null };
                    break;
                case 'progress':
                    data.progress = await this.pullProgress(ctx, cursor, limit);
                    break;
                case 'timetable':
                    data.timetable = await this.pullTimetable(ctx, cursor, limit);
                    break;
            }
        }

        return {
            serverTime,
            academicSnapshot: ctx.academicSnapshot,
            contentEntitled,
            data,
        };
    }

    // ── Pull: المواد ─────────────────────────────────────────────

    private async pullSubjects(
        schoolId: number,
        ctx: Awaited<ReturnType<typeof this.getStudentContext>>,
        cursor: { updatedAt: Date; uuid: string } | null,
        limit: number,
    ) {
        const where: any = {
            schoolId,
            gradeId: ctx.gradeId,
        };

        if (cursor) {
            where.OR = [
                { updatedAt: { gt: cursor.updatedAt } },
                { AND: [{ updatedAt: cursor.updatedAt }, { uuid: { gt: cursor.uuid } }] },
            ];
        }

        const items = await this.prisma.subject.findMany({
            where,
            orderBy: [{ updatedAt: 'asc' }, { uuid: 'asc' }],
            take: limit + 1,
            select: {
                uuid: true,
                displayName: true,
                shortName: true,
                code: true,
                isActive: true,
                isDeleted: true,
                updatedAt: true,
                coverMediaAsset: { select: { uuid: true } },
            },
        });

        return paginateResult(
            items.map(s => ({
                uuid: s.uuid,
                displayName: s.displayName,
                shortName: s.shortName,
                code: s.code,
                isActive: s.isActive,
                isDeleted: s.isDeleted,
                updatedAt: s.updatedAt,
                coverMediaAssetUuid: s.coverMediaAsset?.uuid ?? null,
            })),
            limit,
        );
    }

    // ── Pull: الدروس ────────────────────────────────────────────

    private async pullLessons(
        schoolId: number,
        ctx: Awaited<ReturnType<typeof this.getStudentContext>>,
        cursor: { updatedAt: Date; uuid: string } | null,
        limit: number,
        contentEntitled: boolean = true,
    ) {
        const where: any = {
            schoolId,
            status: { not: 'ARCHIVED' },
            // DEC-024 v3.0: Per-Target visibility
            targets: { some: { sectionId: ctx.sectionId, publishedAt: { not: null } } },
        };

        if (cursor) {
            where.OR = [
                { updatedAt: { gt: cursor.updatedAt } },
                { AND: [{ updatedAt: cursor.updatedAt }, { uuid: { gt: cursor.uuid } }] },
            ];
        }

        const items = await this.prisma.lesson.findMany({
            where,
            orderBy: [{ updatedAt: 'asc' }, { uuid: 'asc' }],
            take: limit + 1,
            include: {
                template: {
                    include: {
                        unit: { select: { uuid: true, title: true, orderIndex: true } },
                        coverMediaAsset: { select: { uuid: true } },
                        _count: {
                            select: { questions: { where: { isDeleted: false } } },
                        },
                        // محتوى الدرس (فقرات + عناصر)
                        contentBlocks: {
                            where: { isDeleted: false },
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
                                                contentType: true,
                                                durationSec: true,
                                                processingStatus: true,
                                                variantsJson: true,
                                                isDeleted: true,
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                subject: { select: { uuid: true, displayName: true, isDeleted: true, isActive: true } },
                // Per-Target: جلب target الطالب للحصول على publishedAt
                targets: {
                    where: { sectionId: ctx.sectionId, publishedAt: { not: null } },
                    select: { publishedAt: true },
                    take: 1,
                },
            },
        });

        return paginateResult(
            items.map(lesson => ({
                uuid: lesson.uuid,
                subjectUuid: lesson.subject.uuid,
                subjectName: lesson.subject.displayName,
                title: lesson.template.title,
                unitUuid: lesson.template.unit?.uuid ?? null,
                unitName: lesson.template.unit?.title ?? null,
                unitOrder: lesson.template.unit?.orderIndex ?? 0,
                orderIndex: lesson.template.orderIndex,
                questionCount: lesson.template._count.questions,
                contentRevision: lesson.template.contentRevision,
                questionsRevision: lesson.template.questionsRevision,
                coverMediaAssetUuid: lesson.template.coverMediaAsset?.uuid ?? null,
                status: lesson.status,
                publishedAt: lesson.targets[0]?.publishedAt ?? null, // Per-Target
                isActive: lesson.isActive && lesson.subject.isActive,
                // درس تابع لمادة محذوفة يُعامل كمحذوف — وإلا يبني التطبيق مادة "شبح" مكررة
                // من الدروس القديمة بجانب المادة المُعاد استيرادها (نفس الاسم، UUID مختلف)
                isDeleted: lesson.isDeleted || lesson.subject.isDeleted,
                updatedAt: lesson.updatedAt,
                // محتوى الدرس — يُحذف لغير المشترك (SRS-SUB-005 §8.0)
                contentBlocks: contentEntitled
                    ? lesson.template.contentBlocks.map(b => ({
                        uuid: b.uuid,
                        title: b.title,
                        orderIndex: b.orderIndex,
                        items: b.items
                            .filter(item => item.mediaAsset?.isDeleted !== true)
                            .map(item => ({
                            uuid: item.uuid,
                            itemType: item.itemType,
                            orderIndex: item.orderIndex,
                            textContent: item.textContent,
                            caption: item.caption,
                            mediaAssetUuid: item.mediaAsset?.uuid ?? null,
                            mediaAssetKind: item.mediaAsset?.kind ?? null,
                            contentType: item.mediaAsset?.contentType ?? null,
                            durationSec: item.mediaAsset?.durationSec ?? null,
                            mediaVariants:
                                item.mediaAsset?.kind === 'VIDEO'
                                    ? buildSanitizedVariantsMap(
                                          'VIDEO',
                                          item.mediaAsset.variantsJson ?? null,
                                      )
                                    : null,
                        })),
                    }))
                    : [],
                // قائمة UUIDs الوسائط للتحميل المسبق
                mediaAssetUuids: contentEntitled
                    ? this.extractMediaUuids(lesson.template.contentBlocks, lesson.template.coverMediaAsset?.uuid)
                    : (lesson.template.coverMediaAsset?.uuid ? [lesson.template.coverMediaAsset.uuid] : []),
                contentLocked: !contentEntitled,
            })),
            limit,
        );
    }

    /**
     * استخراج كل UUIDs الوسائط من محتوى الدرس (للتحميل المسبق)
     * W-049: يتم استثناء أصول VIDEO من mediaAssetUuids لأن تنزيلها يتم عبر /download-url?variant=...
     */
    private extractMediaUuids(blocks: any[], coverUuid?: string | null): string[] {
        const uuids = new Set<string>();
        if (coverUuid) uuids.add(coverUuid);

        for (const block of blocks) {
            for (const item of block.items) {
                if (
                    item.mediaAsset?.uuid &&
                    item.mediaAsset.isDeleted !== true &&
                    item.mediaAsset.kind !== 'VIDEO' &&
                    item.itemType !== 'VIDEO'
                ) {
                    uuids.add(item.mediaAsset.uuid);
                }
            }
        }
        return Array.from(uuids);
    }

    // ── Pull: الأسئلة ───────────────────────────────────────────

    private async pullQuestions(
        schoolId: number,
        ctx: Awaited<ReturnType<typeof this.getStudentContext>>,
        cursor: { updatedAt: Date; uuid: string } | null,
        limit: number,
    ) {
        // نجلب أسئلة الدروس المستهدفة لشعبة الطالب فقط
        const where: any = {
            // Include deleted questions as well; client will process isDeleted flag
            template: {
                lessons: {
                    some: {
                        schoolId,
                        isActive: true,
                        status: { not: 'ARCHIVED' },
                        // DEC-024 v3.0: Per-Target visibility
                        targets: { some: { sectionId: ctx.sectionId, publishedAt: { not: null } } },
                    },
                },
            },
        };

        if (cursor) {
            where.OR = [
                { updatedAt: { gt: cursor.updatedAt } },
                { AND: [{ updatedAt: cursor.updatedAt }, { uuid: { gt: cursor.uuid } }] },
            ];
        }

        const items = await this.prisma.question.findMany({
            where,
            orderBy: [{ updatedAt: 'asc' }, { uuid: 'asc' }],
            take: limit + 1,
            include: {
                template: { select: { uuid: true } },
                questionImageAsset: { select: { uuid: true } },
                questionAudioAsset: { select: { uuid: true } },
                explanationImageAsset: { select: { uuid: true } },
                explanationAudioAsset: { select: { uuid: true } },
                options: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        imageAsset: { select: { uuid: true } },
                        audioAsset: { select: { uuid: true } },
                    },
                },
                matchingPairs: {
                    where: { isDeleted: false },
                    include: {
                        leftImageAsset: { select: { uuid: true } },
                        leftAudioAsset: { select: { uuid: true } },
                        rightImageAsset: { select: { uuid: true } },
                        rightAudioAsset: { select: { uuid: true } },
                    },
                },
                orderingItems: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        imageAsset: { select: { uuid: true } },
                        audioAsset: { select: { uuid: true } },
                    },
                },
                fillBlanks: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                },
                fillAnswers: {
                    where: { isDeleted: false },
                },
            },
        });

        return paginateResult(
            items.map(q => ({
                uuid: q.uuid,
                lessonTemplateUuid: q.template.uuid,
                type: q.type,
                orderIndex: q.orderIndex,
                instructionText: q.instructionText,
                questionText: q.questionText,
                score: q.score,
                explanationText: q.explanationText,
                isDeleted: q.isDeleted,
                updatedAt: q.updatedAt,
                // Media UUIDs
                questionImageAssetUuid: q.questionImageAsset?.uuid ?? null,
                questionAudioAssetUuid: q.questionAudioAsset?.uuid ?? null,
                explanationImageAssetUuid: q.explanationImageAsset?.uuid ?? null,
                explanationAudioAssetUuid: q.explanationAudioAsset?.uuid ?? null,
                // بيانات حسب النوع
                options: q.options.map(o => ({
                    uuid: o.uuid,
                    optionText: o.optionText,
                    isCorrect: o.isCorrect,
                    orderIndex: o.orderIndex,
                    imageAssetUuid: o.imageAsset?.uuid ?? null,
                    audioAssetUuid: o.audioAsset?.uuid ?? null,
                })),
                matchingPairs: q.matchingPairs.map(mp => ({
                    uuid: mp.uuid,
                    pairKey: mp.pairKey,
                    leftText: mp.leftText,
                    rightText: mp.rightText,
                    leftOrderIndex: mp.leftOrderIndex,
                    rightOrderIndex: mp.rightOrderIndex,
                    leftImageAssetUuid: mp.leftImageAsset?.uuid ?? null,
                    leftAudioAssetUuid: mp.leftAudioAsset?.uuid ?? null,
                    rightImageAssetUuid: mp.rightImageAsset?.uuid ?? null,
                    rightAudioAssetUuid: mp.rightAudioAsset?.uuid ?? null,
                })),
                orderingItems: q.orderingItems.map(oi => ({
                    uuid: oi.uuid,
                    itemText: oi.itemText,
                    correctIndex: oi.correctIndex,
                    orderIndex: oi.orderIndex,
                    imageAssetUuid: oi.imageAsset?.uuid ?? null,
                    audioAssetUuid: oi.audioAsset?.uuid ?? null,
                })),
                fillBlanks: q.fillBlanks.map(fb => ({
                    uuid: fb.uuid,
                    blankKey: fb.blankKey,
                    orderIndex: fb.orderIndex,
                    placeholder: fb.placeholder,
                })),
                fillAnswers: q.fillAnswers.map(fa => ({
                    uuid: fa.uuid,
                    blankKey: fa.blankKey,
                    answerText: fa.answerText,
                    isPrimary: fa.isPrimary,
                })),
                // قائمة وسائط للتحميل
                mediaAssetUuids: this.extractQuestionMediaUuids(q),
            })),
            limit,
        );
    }

    private extractQuestionMediaUuids(q: any): string[] {
        const uuids = new Set<string>();

        if (q.questionImageAsset?.uuid) uuids.add(q.questionImageAsset.uuid);
        if (q.questionAudioAsset?.uuid) uuids.add(q.questionAudioAsset.uuid);
        if (q.explanationImageAsset?.uuid) uuids.add(q.explanationImageAsset.uuid);
        if (q.explanationAudioAsset?.uuid) uuids.add(q.explanationAudioAsset.uuid);

        for (const o of q.options ?? []) {
            if (o.imageAsset?.uuid) uuids.add(o.imageAsset.uuid);
            if (o.audioAsset?.uuid) uuids.add(o.audioAsset.uuid);
        }
        for (const mp of q.matchingPairs ?? []) {
            if (mp.leftImageAsset?.uuid) uuids.add(mp.leftImageAsset.uuid);
            if (mp.leftAudioAsset?.uuid) uuids.add(mp.leftAudioAsset.uuid);
            if (mp.rightImageAsset?.uuid) uuids.add(mp.rightImageAsset.uuid);
            if (mp.rightAudioAsset?.uuid) uuids.add(mp.rightAudioAsset.uuid);
        }
        for (const oi of q.orderingItems ?? []) {
            if (oi.imageAsset?.uuid) uuids.add(oi.imageAsset.uuid);
            if (oi.audioAsset?.uuid) uuids.add(oi.audioAsset.uuid);
        }

        return Array.from(uuids);
    }

    // ── Pull: تقدم الطالب ───────────────────────────────────────

    private async pullProgress(
        ctx: Awaited<ReturnType<typeof this.getStudentContext>>,
        cursor: { updatedAt: Date; uuid: string } | null,
        limit: number,
    ) {
        const where: any = {
            studentId: ctx.studentId,
            isDeleted: false,
        };

        if (cursor) {
            where.OR = [
                { updatedAt: { gt: cursor.updatedAt } },
                { AND: [{ updatedAt: cursor.updatedAt }, { uuid: { gt: cursor.uuid } }] },
            ];
        }

        const items = await this.prisma.studentLessonProgress.findMany({
            where,
            orderBy: [{ updatedAt: 'asc' }, { uuid: 'asc' }],
            take: limit + 1,
            include: {
                lesson: { select: { uuid: true } },
            },
        });

        return paginateResult(
            items.map(p => ({
                uuid: p.uuid,
                lessonUuid: p.lesson.uuid,
                status: p.status,
                lastPosition: p.lastPosition,
                seenContentRevision: p.seenContentRevision,
                seenQuestionsRevision: p.seenQuestionsRevision,
                isDeleted: p.isDeleted,
                updatedAt: p.updatedAt,
                rowVersion: p.rowVersion,
            })),
            limit,
        );
    }

    // ── Pull: الجدول الدراسي ────────────────────────────────────

    private async pullTimetable(
        ctx: Awaited<ReturnType<typeof this.getStudentContext>>,
        cursor: { updatedAt: Date; uuid: string } | null,
        limit: number,
    ) {
        // الجدول الدراسي لشعبة الطالب في الفصل الحالي
        if (!ctx.termId) {
            return { items: [], hasMore: false, cursor: null };
        }

        const where: any = {
            sectionId: ctx.sectionId,
            yearId: ctx.yearId,
            termId: ctx.termId,
            isDeleted: false,
        };

        if (cursor) {
            where.OR = [
                { updatedAt: { gt: cursor.updatedAt } },
                { AND: [{ updatedAt: cursor.updatedAt }, { uuid: { gt: cursor.uuid } }] },
            ];
        }

        const timetables = await this.prisma.timetable.findMany({
            where,
            orderBy: [{ updatedAt: 'asc' }, { uuid: 'asc' }],
            take: limit + 1,
            include: {
                slots: {
                    where: { isDeleted: false },
                    orderBy: [{ weekday: 'asc' }, { lessonNumber: 'asc' }],
                    include: {
                        subjectSection: {
                            include: {
                                subject: { select: { uuid: true, displayName: true } },
                                teachers: {
                                    where: { isActive: true, isDeleted: false },
                                    include: {
                                        teacher: {
                                            include: {
                                                user: { select: { displayName: true } },
                                            },
                                        },
                                    },
                                    take: 1,
                                },
                            },
                        },
                    },
                },
            },
        });

        return paginateResult(
            timetables.map(tt => ({
                uuid: tt.uuid,
                status: tt.status,
                isDeleted: tt.isDeleted,
                updatedAt: tt.updatedAt,
                slots: tt.slots.map(s => ({
                    uuid: s.uuid,
                    weekday: s.weekday,
                    lessonNumber: s.lessonNumber,
                    subjectUuid: s.subjectSection?.subject?.uuid ?? null,
                    subjectName: s.subjectSection?.subject?.displayName ?? null,
                    teacherName: s.subjectSection?.teachers?.[0]?.teacher?.user?.displayName ?? null,
                })),
            })),
            limit,
        );
    }

    // ═══════════════════════════════════════════════════════════════
    // PUSH — دفع التغييرات من Outbox (ذري + مقيّد بالملكية والاحتساب الخادمي)
    // ═══════════════════════════════════════════════════════════════

    private async getStudentSubscriptionWindow(
        db: Prisma.TransactionClient | PrismaService,
        schoolId: number,
        studentId: number,
    ): Promise<StudentSubscriptionWindow> {
        const settings = await db.schoolSubscriptionSettings.findUnique({
            where: { schoolId },
            select: { isActivated: true },
        });
        if (!settings?.isActivated) {
            return { allowed: true, active: true, reason: null, cutoff: null };
        }

        const periods = await db.studentAccessPeriod.findMany({
            where: { schoolId, studentUserId: studentId },
            select: { expiresAt: true, endedEarlyAt: true },
        });

        const now = new Date();
        if (periods.some((p) => p.endedEarlyAt === null && p.expiresAt > now)) {
            return { allowed: true, active: true, reason: null, cutoff: null };
        }

        if (periods.length === 0) {
            return {
                allowed: false,
                active: false,
                reason: 'SUBSCRIPTION_REQUIRED',
                cutoff: null,
            };
        }

        let cutoff: Date | null = null;
        for (const p of periods) {
            const effectiveEnd =
                p.endedEarlyAt && p.endedEarlyAt < p.expiresAt ? p.endedEarlyAt : p.expiresAt;
            if (!cutoff || effectiveEnd > cutoff) {
                cutoff = effectiveEnd;
            }
        }

        return {
            allowed: true,
            active: false,
            reason: 'SUBSCRIPTION_EXPIRED',
            cutoff,
        };
    }

    private assertLessonSubscriptionAccess(
        subWindow: StudentSubscriptionWindow,
        lessonPublishedAt: Date | null | undefined,
    ): void {
        if (subWindow.active) {
            return;
        }
        if (!subWindow.allowed) {
            throw new ForbiddenException('SUBSCRIPTION_REQUIRED');
        }
        // قرار المنتج #3: قبول التقدم/الإجابات المنجزة أوفلاين لدروس نُشرت قبل انتهاء الاشتراك
        if (lessonPublishedAt && subWindow.cutoff && lessonPublishedAt <= subWindow.cutoff) {
            return;
        }
        throw new ForbiddenException('SUBSCRIPTION_EXPIRED');
    }

    private async resolveAccessibleLessonTx(
        tx: Prisma.TransactionClient,
        schoolId: number,
        sectionId: number,
        lessonUuid: unknown,
    ) {
        if (typeof lessonUuid !== 'string' || lessonUuid.trim().length === 0) {
            throw new ForbiddenException('LESSON_NOT_ACCESSIBLE');
        }

        const lesson = await tx.lesson.findFirst({
            where: {
                uuid: lessonUuid,
                schoolId,
                isDeleted: false,
                isActive: true,
                status: { not: 'ARCHIVED' },
                targets: {
                    some: {
                        sectionId,
                        publishedAt: { not: null },
                    },
                },
            },
            select: {
                id: true,
                uuid: true,
                templateId: true,
                template: {
                    select: {
                        contentRevision: true,
                        questionsRevision: true,
                        _count: { select: { questions: true } },
                    },
                },
                targets: {
                    where: { sectionId, publishedAt: { not: null } },
                    select: { publishedAt: true },
                    take: 1,
                },
            },
        });

        if (!lesson) {
            throw new ForbiddenException('LESSON_NOT_ACCESSIBLE');
        }

        return lesson;
    }

    private async resolveAccessibleQuestionTx(
        tx: Prisma.TransactionClient,
        schoolId: number,
        sectionId: number,
        questionUuid: unknown,
        lessonUuid?: unknown,
        yearId?: number,
    ) {
        if (typeof questionUuid !== 'string' || questionUuid.trim().length === 0) {
            throw new ForbiddenException('QUESTION_NOT_ACCESSIBLE');
        }

        // B-4: إذا أرسل العميل lessonUuid (حتى كسلسلة فارغة أو نوع خاطئ)، نتحقق منه بصرامة بلا تراجع صامت
        if (lessonUuid !== undefined && lessonUuid !== null) {
            if (typeof lessonUuid !== 'string' || lessonUuid.trim().length === 0) {
                throw new ForbiddenException('QUESTION_NOT_ACCESSIBLE');
            }
            const lesson = await this.resolveAccessibleLessonTx(tx, schoolId, sectionId, lessonUuid);
            const question = await tx.question.findFirst({
                where: {
                    uuid: questionUuid,
                    templateId: lesson.templateId,
                    isDeleted: false,
                },
                include: QUESTION_EVALUATION_INCLUDE,
            });
            if (!question) {
                throw new ForbiddenException('QUESTION_NOT_ACCESSIBLE');
            }
            return { lesson, question };
        }

        const accessibleLessonFilter = {
            schoolId,
            isDeleted: false,
            isActive: true,
            status: { not: 'ARCHIVED' as const },
            targets: {
                some: {
                    sectionId,
                    publishedAt: { not: null },
                },
            },
        };

        const question = await tx.question.findFirst({
            where: {
                uuid: questionUuid,
                isDeleted: false,
                template: {
                    lessons: {
                        some: accessibleLessonFilter,
                    },
                },
            },
            include: {
                ...QUESTION_EVALUATION_INCLUDE,
                template: {
                    select: {
                        questionsRevision: true,
                        lessons: {
                            where: accessibleLessonFilter,
                            select: {
                                id: true,
                                uuid: true,
                                yearId: true,
                                templateId: true,
                                template: { select: { questionsRevision: true } },
                                targets: {
                                    where: { sectionId, publishedAt: { not: null } },
                                    select: { publishedAt: true },
                                    orderBy: { publishedAt: 'desc' },
                                    take: 1,
                                },
                            },
                        },
                    },
                },
            },
        });

        const accessibleLessons = question?.template?.lessons ?? [];
        if (!question || accessibleLessons.length === 0) {
            throw new ForbiddenException('QUESTION_NOT_ACCESSIBLE');
        }

        // B-4: اختيار حتمي للدرس المطابق لسنة الطالب الحالية وأحدث تاريخ نشر
        const currentYearMatches =
            yearId !== undefined
                ? accessibleLessons.filter((l) => l.yearId === yearId)
                : [];
        const pool = currentYearMatches.length > 0 ? currentYearMatches : accessibleLessons;
        const lesson = [...pool].sort((a, b) => {
            const diff =
                (b.targets[0]?.publishedAt?.getTime() ?? 0) -
                (a.targets[0]?.publishedAt?.getTime() ?? 0);
            return diff !== 0 ? diff : b.id - a.id;
        })[0];

        return { lesson, question };
    }

    async push(schoolId: number, userUuid: string, dto: SyncPushDto) {
        const ctx = await this.getStudentContext(schoolId, userUuid);
        const subWindow = await this.getStudentSubscriptionWindow(
            this.prisma,
            schoolId,
            ctx.studentId,
        );
        const indexedResults = new Array<{
            clientChangeUuid: string;
            status: string;
            error?: string;
            details?: Record<string, any>;
        }>(dto.changes.length);

        // API Contracts v1.5 §9.1ب: معالجة lesson_attempt قبل student_answer ثم lesson_progress مع الحفاظ على ترتيب النتائج الأصلي
        const orderedEntries = dto.changes
            .map((change, originalIndex) => ({ change, originalIndex }))
            .sort((a, b) => {
                const pa = PUSH_ENTITY_PRIORITY[a.change.entityType] ?? 9;
                const pb = PUSH_ENTITY_PRIORITY[b.change.entityType] ?? 9;
                return pa !== pb ? pa - pb : a.originalIndex - b.originalIndex;
            });

        const lessonAttemptDisabled =
            process.env.SUPERVISION_DISABLE_LESSON_ATTEMPT === 'true';

        for (const { change, originalIndex } of orderedEntries) {
            try {
                if (typeof change.clientChangeUuid !== 'string' || change.clientChangeUuid.trim().length === 0) {
                    throw new BadRequestException('INVALID_CLIENT_CHANGE_UUID');
                }
                if (change.operation?.toLowerCase() !== 'upsert') {
                    throw new BadRequestException('OPERATION_NOT_SUPPORTED');
                }
                if (change.entityType === 'lesson_result') {
                    // قرار المنتج #7: رفض lesson_result المباشر من العميل
                    throw new BadRequestException('ENTITY_TYPE_NOT_SUPPORTED');
                }
                if (!VALID_PUSH_ENTITY_TYPES.includes(change.entityType as any)) {
                    throw new BadRequestException('UNKNOWN_ENTITY_TYPE');
                }
                if (change.entityType === 'lesson_attempt' && lessonAttemptDisabled) {
                    throw new BadRequestException('LESSON_ATTEMPT_TEMPORARILY_DISABLED');
                }

                // SEC-R3-03: التحقق من Idempotency وتسجيله وتنفيذ التغيير داخل معاملة ذرية واحدة
                // تُجمع أحداث dirty داخل المعاملة وتُرسَل بعد COMMIT فقط لمنع 25P02.
                const dirtyEvents: Array<{ lessonId: number; reason: string }> = [];
                const status = await this.prisma.$transaction(async (tx) => {
                    const existing = await tx.processedClientChange.findUnique({
                        where: { clientChangeUuid: change.clientChangeUuid },
                        select: { studentId: true },
                    });

                    if (existing) {
                        if (existing.studentId !== ctx.studentId) {
                            throw new ForbiddenException('CLIENT_CHANGE_CONFLICT');
                        }
                        return 'ALREADY_PROCESSED';
                    }

                    await tx.processedClientChange.create({
                        data: {
                            clientChangeUuid: change.clientChangeUuid,
                            entityType: change.entityType,
                            entityUuid: change.entityUuid ?? '',
                            studentId: ctx.studentId,
                        },
                    });

                    if (change.entityType === 'lesson_attempt') {
                        return this.processAttemptEnvelopeChangeTx(
                            tx,
                            ctx,
                            schoolId,
                            subWindow,
                            change,
                        );
                    } else if (change.entityType === 'lesson_progress') {
                        await this.processProgressChangeTx(
                            tx,
                            ctx,
                            schoolId,
                            subWindow,
                            change,
                            dirtyEvents,
                        );
                    } else if (change.entityType === 'student_answer') {
                        return this.processAnswerChangeTx(
                            tx,
                            ctx,
                            schoolId,
                            subWindow,
                            change,
                            lessonAttemptDisabled,
                            dirtyEvents,
                        );
                    }

                    return 'OK';
                });

                if (dirtyEvents.length > 0) {
                    const uniqueByLesson = new Map<number, string>();
                    for (const ev of dirtyEvents) {
                        uniqueByLesson.set(ev.lessonId, ev.reason);
                    }
                    for (const [lessonId, reason] of uniqueByLesson.entries()) {
                        await markDirtySchoolTermByLessonAfterCommit(
                            this.prisma,
                            lessonId,
                            reason,
                        );
                    }
                }

                indexedResults[originalIndex] = {
                    clientChangeUuid: change.clientChangeUuid,
                    status,
                };
            } catch (error: any) {
                // عند تزامن اتصالين متوازيين بنفس clientChangeUuid، يسقط الثاني بـ P2002 وتنتفي الازدواجية
                const isPrismaUniqueError =
                    error?.code === 'P2002' ||
                    (typeof error?.message === 'string' &&
                        error.message.includes('Unique constraint'));
                const metaTarget = error?.meta?.target;
                const targetsClientChangeUuid =
                    !metaTarget ||
                    (Array.isArray(metaTarget) &&
                        metaTarget.some(
                            (t: unknown) =>
                                String(t).includes('client_change_uuid') ||
                                String(t).includes('clientChangeUuid'),
                        )) ||
                    (typeof metaTarget === 'string' &&
                        (metaTarget.includes('client_change_uuid') ||
                            metaTarget.includes('clientChangeUuid')));

                if (isPrismaUniqueError && targetsClientChangeUuid) {
                    const existingRow = await this.prisma.processedClientChange.findUnique({
                        where: { clientChangeUuid: change.clientChangeUuid },
                        select: { studentId: true },
                    });
                    if (existingRow && existingRow.studentId === ctx.studentId) {
                        indexedResults[originalIndex] = {
                            clientChangeUuid: change.clientChangeUuid,
                            status: 'ALREADY_PROCESSED',
                        };
                        continue;
                    }
                    indexedResults[originalIndex] = {
                        clientChangeUuid: change.clientChangeUuid,
                        status: 'ERROR',
                        error: 'CLIENT_CHANGE_CONFLICT',
                    };
                    continue;
                }

                this.logger.error(
                    `Failed to process change ${change.clientChangeUuid}: ${error?.message ?? 'Unknown error'}`,
                    error?.stack,
                );
                let errorCode =
                    error instanceof HttpException ? error.message : 'INTERNAL_SYNC_ERROR';
                let details: Record<string, any> | undefined;
                if (error instanceof HttpException) {
                    const resp = error.getResponse();
                    if (resp && typeof resp === 'object') {
                        const r = resp as Record<string, any>;
                        if (typeof r.errorCode === 'string') {
                            errorCode = r.errorCode;
                        } else if (typeof r.message === 'string') {
                            errorCode = r.message;
                        }
                        if (r.details && typeof r.details === 'object') {
                            details = r.details;
                        }
                    }
                }
                indexedResults[originalIndex] = {
                    clientChangeUuid: change.clientChangeUuid,
                    status: 'ERROR',
                    error: errorCode,
                    ...(details ? { details } : {}),
                };
            }
        }

        return {
            results: indexedResults,
            serverTime: new Date(),
        };
    }

    private normalizePositiveRevision(value: unknown, maxRevision?: number): number | null {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            return null;
        }
        if (typeof maxRevision === 'number' && Number.isInteger(maxRevision) && maxRevision >= 1) {
            return Math.min(value, maxRevision);
        }
        return value;
    }

    /**
     * D-03 / R-02 / C-01(ب): إنشاء/التحقق من غلاف محاولة أوفلاين مستقلة بمفتاح (student_id, lesson_id, attempt_uuid)
     */
    private async processAttemptEnvelopeChangeTx(
        tx: Prisma.TransactionClient,
        ctx: { studentId: number; sectionId: number },
        schoolId: number,
        subWindow: StudentSubscriptionWindow,
        change: ClientChange,
    ): Promise<'OK' | 'ALREADY_PROCESSED'> {
        const {
            attemptUuid: rawAttemptUuid,
            lessonUuid,
            questionsRevision,
            attemptOccurredAt,
            questionUuids,
        } = change.payload ?? {};

        const attemptUuid =
            typeof rawAttemptUuid === 'string' ? rawAttemptUuid.trim() : '';
        if (!attemptUuid || attemptUuid.length > 120) {
            throw new BadRequestException('INVALID_ATTEMPT_UUID');
        }
        if (change.entityUuid && change.entityUuid.trim() !== attemptUuid) {
            throw new BadRequestException('ATTEMPT_UUID_MISMATCH');
        }
        if (
            typeof questionsRevision !== 'number' ||
            !Number.isInteger(questionsRevision) ||
            questionsRevision < 1
        ) {
            throw new BadRequestException('INVALID_QUESTIONS_REVISION');
        }
        const occurredAt =
            parseIsoDateOrNull(attemptOccurredAt) ??
            parseIsoDateOrNull(change.clientTimestamp);
        if (!occurredAt) {
            throw new BadRequestException('INVALID_ATTEMPT_OCCURRED_AT');
        }
        if (
            !Array.isArray(questionUuids) ||
            questionUuids.length === 0 ||
            questionUuids.length > MAX_ATTEMPT_QUESTIONS
        ) {
            throw new BadRequestException('INVALID_ATTEMPT_QUESTION_UUIDS');
        }
        const normalizedQuestionUuids = Array.from(
            new Set(
                questionUuids
                    .filter((u): u is string => typeof u === 'string')
                    .map((u) => u.trim())
                    .filter(Boolean),
            ),
        );
        if (normalizedQuestionUuids.length !== questionUuids.length) {
            throw new BadRequestException('DUPLICATE_OR_INVALID_QUESTION_UUIDS');
        }

        const lesson = await this.resolveAccessibleLessonTx(
            tx,
            schoolId,
            ctx.sectionId,
            lessonUuid,
        );
        const publishedAt = lesson.targets[0]?.publishedAt ?? null;
        this.assertLessonSubscriptionAccess(subWindow, publishedAt);

        const now = new Date();
        // فحص منع النشاط قبل النشر (Reporting Data Spec v1.3 §3.2)
        resolveEffectiveEventTime({ occurredAt, receivedAt: now, publishedAt });

        if (typeof (tx as any).$executeRaw === 'function') {
            await tx.$executeRaw(
                Prisma.sql`SELECT pg_advisory_xact_lock(CAST(${ctx.studentId} AS INTEGER), CAST(${lesson.id} AS INTEGER))`,
            );
        }

        const serverQuestionsRevision = lesson.template?.questionsRevision ?? 1;
        if (questionsRevision > serverQuestionsRevision) {
            throw new BadRequestException('INVALID_QUESTIONS_REVISION');
        }
        // C-01 (ب): رفض أي مراجعة أقدم من المراجعة الحالية بـ 409 QUESTIONS_REVISION_STALE
        if (questionsRevision < serverQuestionsRevision) {
            throw new ConflictException({
                errorCode: 'QUESTIONS_REVISION_STALE',
                message: 'QUESTIONS_REVISION_STALE',
                details: {
                    currentQuestionsRevision: serverQuestionsRevision,
                    submittedQuestionsRevision: questionsRevision,
                },
            });
        }

        const activeQuestions = await tx.question.findMany({
            where: { templateId: lesson.templateId, isDeleted: false },
            select: { id: true, uuid: true },
        });
        if (activeQuestions.length === 0) {
            throw new BadRequestException('LESSON_HAS_NO_QUESTIONS');
        }

        const activeUuidSet = new Set(activeQuestions.map((q) => q.uuid));
        if (
            normalizedQuestionUuids.length !== activeUuidSet.size ||
            normalizedQuestionUuids.some((u) => !activeUuidSet.has(u))
        ) {
            throw new BadRequestException('ATTEMPT_QUESTIONS_MISMATCH');
        }
        const expectedQuestionIds = activeQuestions
            .map((q) => q.id)
            .sort((a, b) => a - b);

        const existingEnvelope = await tx.studentSyncAttemptEnvelope.findUnique({
            where: {
                studentId_lessonId_attemptUuid: {
                    studentId: ctx.studentId,
                    lessonId: lesson.id,
                    attemptUuid,
                },
            },
        });

        if (existingEnvelope) {
            if (existingEnvelope.status === 'DERIVED') {
                return 'ALREADY_PROCESSED';
            }
            if (existingEnvelope.status === 'EXPIRED') {
                throw new ConflictException('ATTEMPT_EXPIRED');
            }
            const sameIds =
                existingEnvelope.questionsRevision === questionsRevision &&
                existingEnvelope.expectedQuestionIds.length ===
                    expectedQuestionIds.length &&
                existingEnvelope.expectedQuestionIds.every(
                    (id, idx) => id === expectedQuestionIds[idx],
                );
            if (!sameIds) {
                throw new ConflictException('ATTEMPT_ENVELOPE_CONFLICT');
            }
            return 'ALREADY_PROCESSED';
        }

        await tx.studentSyncAttemptEnvelope.create({
            data: {
                studentId: ctx.studentId,
                lessonId: lesson.id,
                attemptUuid,
                questionsRevision,
                expectedQuestionIds,
                occurredAt,
                receivedAt: now,
                status: 'OPEN',
            },
        });

        return 'OK';
    }

    private async processProgressChangeTx(
        tx: Prisma.TransactionClient,
        ctx: { studentId: number; sectionId: number },
        schoolId: number,
        subWindow: StudentSubscriptionWindow,
        change: ClientChange,
        dirtyEvents?: Array<{ lessonId: number; reason: string }>,
    ) {
        const {
            lessonUuid,
            status,
            lastPosition,
            seenContentRevision,
            seenQuestionsRevision,
            completedOccurredAt,
            attemptUuid,
            questionsRevision,
        } = change.payload ?? {};

        if (!VALID_PROGRESS_STATUSES.includes(status)) {
            throw new BadRequestException('INVALID_PROGRESS_STATUS');
        }

        const lesson = await this.resolveAccessibleLessonTx(
            tx,
            schoolId,
            ctx.sectionId,
            lessonUuid,
        );
        const publishedAt = lesson.targets[0]?.publishedAt ?? null;
        this.assertLessonSubscriptionAccess(subWindow, publishedAt);

        const serverContentRevision = lesson.template?.contentRevision ?? 1;
        const serverQuestionsRevision = lesson.template?.questionsRevision ?? 1;
        const questionCount = lesson.template?._count?.questions ?? 0;

        // C-01 (ب) / P2: ربط إكمال الدروس ذات الأسئلة بـ attemptUuid ومراجعة الأسئلة
        // - يحافظ على التوافق الكامل مع العملاء القدامى (بدون attemptUuid) ومع الدروس القرائية بلا أسئلة (questionCount === 0)
        // - لا يُلغي أي إكمال سابق قبله الخادم، ويُعيد hadServerCompleted للعميل لحسم التراجع المحلي بدقة
        const normalizedAttemptUuid =
            typeof attemptUuid === 'string' && attemptUuid.trim().length > 0
                ? attemptUuid.trim()
                : null;
        if (status === 'COMPLETED' && questionCount > 0 && normalizedAttemptUuid) {
            const existingProgress = await tx.studentLessonProgress.findUnique({
                where: {
                    studentId_lessonId: {
                        studentId: ctx.studentId,
                        lessonId: lesson.id,
                    },
                },
                select: { status: true },
            });
            const hadServerCompleted = existingProgress?.status === 'COMPLETED';
            const submittedRev =
                questionsRevision !== undefined &&
                questionsRevision !== null &&
                Number.isInteger(Number(questionsRevision)) &&
                Number(questionsRevision) > 0
                    ? Number(questionsRevision)
                    : null;

            // العملاء الحديثون الذين يربطون lesson_progress بـ attemptUuid يجب أن يرسلوا questionsRevision صراحةً
            if (submittedRev === null) {
                throw new BadRequestException({
                    errorCode: 'QUESTIONS_REVISION_REQUIRED',
                    message: 'QUESTIONS_REVISION_REQUIRED',
                    details: {
                        attemptUuid: normalizedAttemptUuid,
                        hadServerCompleted,
                    },
                });
            }

            const envelope = await tx.studentSyncAttemptEnvelope.findUnique({
                where: {
                    studentId_lessonId_attemptUuid: {
                        studentId: ctx.studentId,
                        lessonId: lesson.id,
                        attemptUuid: normalizedAttemptUuid,
                    },
                },
                select: { status: true, questionsRevision: true },
            });

            // إذا قُبل غلاف المحاولة فعلاً على الخادم (DERIVED) قبل تغيير الأسئلة لاحقاً،
            // يُقبل الإكمال المتأخر المرتبط بنفس الغلاف ومراجعته حتى لو ارتفعت مراجعة أسئلة الدرس بعد ذلك.
            if (envelope && envelope.status === 'DERIVED') {
                if (submittedRev !== envelope.questionsRevision) {
                    throw new ConflictException({
                        errorCode: 'QUESTIONS_REVISION_STALE',
                        message: 'QUESTIONS_REVISION_STALE',
                        details: {
                            currentQuestionsRevision: serverQuestionsRevision,
                            envelopeQuestionsRevision: envelope.questionsRevision,
                            submittedQuestionsRevision: submittedRev,
                            attemptUuid: normalizedAttemptUuid,
                            hadServerCompleted,
                        },
                    });
                }
            } else if (submittedRev !== serverQuestionsRevision) {
                throw new ConflictException({
                    errorCode: 'QUESTIONS_REVISION_STALE',
                    message: 'QUESTIONS_REVISION_STALE',
                    details: {
                        currentQuestionsRevision: serverQuestionsRevision,
                        submittedQuestionsRevision: submittedRev,
                        attemptUuid: normalizedAttemptUuid,
                        hadServerCompleted,
                    },
                });
            } else if (!envelope || envelope.status === 'EXPIRED') {
                throw new ConflictException({
                    errorCode: 'ATTEMPT_ENVELOPE_NOT_FOUND',
                    message: 'ATTEMPT_ENVELOPE_NOT_FOUND',
                    details: {
                        currentQuestionsRevision: serverQuestionsRevision,
                        submittedQuestionsRevision: submittedRev,
                        attemptUuid: normalizedAttemptUuid,
                        hadServerCompleted,
                    },
                });
            } else {
                throw new ConflictException({
                    errorCode: 'ATTEMPT_NOT_COMMITTED',
                    message: 'ATTEMPT_NOT_COMMITTED',
                    details: {
                        attemptUuid: normalizedAttemptUuid,
                        envelopeStatus: envelope.status,
                        hadServerCompleted,
                    },
                });
            }
        }

        const now = new Date();
        const completedClock =
            status === 'COMPLETED'
                ? resolveEffectiveEventTime({
                      occurredAt:
                          parseIsoDateOrNull(completedOccurredAt) ??
                          parseIsoDateOrNull(change.clientTimestamp),
                      receivedAt: now,
                      publishedAt,
                  })
                : null;

        if (typeof (tx as any).$executeRaw === 'function') {
            await tx.$executeRaw(
                Prisma.sql`SELECT pg_advisory_xact_lock(CAST(${ctx.studentId} AS INTEGER), CAST(${lesson.id} AS INTEGER))`,
            );
        }

        const clampedSeenContent = this.normalizePositiveRevision(
            seenContentRevision,
            serverContentRevision,
        );
        const clampedSeenQuestions = this.normalizePositiveRevision(
            seenQuestionsRevision,
            serverQuestionsRevision,
        );
        const insertSeenContent =
            clampedSeenContent ?? (status === 'COMPLETED' ? serverContentRevision : null);
        const insertSeenQuestions =
            clampedSeenQuestions ?? (status === 'COMPLETED' ? serverQuestionsRevision : null);

        const serializedPosition =
            lastPosition == null
                ? null
                : typeof lastPosition === 'string'
                  ? lastPosition
                  : JSON.stringify(lastPosition);

        const compAt = completedClock ? completedClock.effectiveEventAt : null;
        const occAt = completedClock ? completedClock.occurredAt : null;
        const recAt = completedClock ? completedClock.receivedAt : null;
        const accAt = completedClock ? now : null;
        const clockStatus = completedClock ? completedClock.clockTrustStatus : null;

        // Decision 1 (P4-5d) + R-02: حماية COMPLETED من التراجع وحفظ أول وقت إكمال فعلي دون تغييره لاحقاً
        if (typeof (tx as any).$executeRaw === 'function') {
            await tx.$executeRaw(Prisma.sql`
                INSERT INTO "student_lesson_progress" (
                    "uuid",
                    "student_id",
                    "lesson_id",
                    "status",
                    "last_position",
                    "seen_content_revision",
                    "seen_questions_revision",
                    "completed_at",
                    "occurred_at",
                    "received_at",
                    "accepted_at",
                    "effective_completed_at",
                    "clock_trust_status",
                    "is_legacy_backfill",
                    "created_at",
                    "updated_at"
                ) VALUES (
                    gen_random_uuid(),
                    ${ctx.studentId},
                    ${lesson.id},
                    ${status},
                    ${serializedPosition},
                    ${insertSeenContent},
                    ${insertSeenQuestions},
                    ${compAt},
                    ${occAt},
                    ${recAt},
                    ${accAt},
                    ${compAt},
                    ${clockStatus}::"EventClockTrustStatus",
                    false,
                    NOW(),
                    NOW()
                )
                ON CONFLICT ("student_id", "lesson_id") DO UPDATE SET
                    "status" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' THEN 'COMPLETED'
                        ELSE EXCLUDED."status"
                    END,
                    "last_position" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND EXCLUDED."status" <> 'COMPLETED'
                            THEN "student_lesson_progress"."last_position"
                        ELSE EXCLUDED."last_position"
                    END,
                    "seen_content_revision" = CASE
                        WHEN ${clampedSeenContent}::INTEGER IS NOT NULL THEN
                            GREATEST(COALESCE("student_lesson_progress"."seen_content_revision", 0), ${clampedSeenContent}::INTEGER)
                        WHEN EXCLUDED."status" = 'COMPLETED' AND "student_lesson_progress"."seen_content_revision" IS NULL THEN
                            ${serverContentRevision}::INTEGER
                        ELSE "student_lesson_progress"."seen_content_revision"
                    END,
                    "seen_questions_revision" = CASE
                        WHEN ${clampedSeenQuestions}::INTEGER IS NOT NULL THEN
                            GREATEST(COALESCE("student_lesson_progress"."seen_questions_revision", 0), ${clampedSeenQuestions}::INTEGER)
                        WHEN EXCLUDED."status" = 'COMPLETED' AND "student_lesson_progress"."seen_questions_revision" IS NULL THEN
                            ${serverQuestionsRevision}::INTEGER
                        ELSE "student_lesson_progress"."seen_questions_revision"
                    END,
                    "completed_at" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."completed_at"
                        ELSE COALESCE(EXCLUDED."completed_at", "student_lesson_progress"."completed_at")
                    END,
                    "occurred_at" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."effective_completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."occurred_at"
                        ELSE COALESCE(EXCLUDED."occurred_at", "student_lesson_progress"."occurred_at")
                    END,
                    "received_at" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."effective_completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."received_at"
                        ELSE COALESCE(EXCLUDED."received_at", "student_lesson_progress"."received_at")
                    END,
                    "accepted_at" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."effective_completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."accepted_at"
                        ELSE COALESCE(EXCLUDED."accepted_at", "student_lesson_progress"."accepted_at")
                    END,
                    "effective_completed_at" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."effective_completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."effective_completed_at"
                        ELSE COALESCE(EXCLUDED."effective_completed_at", "student_lesson_progress"."effective_completed_at")
                    END,
                    "clock_trust_status" = CASE
                        WHEN "student_lesson_progress"."status" = 'COMPLETED' AND "student_lesson_progress"."effective_completed_at" IS NOT NULL
                            THEN "student_lesson_progress"."clock_trust_status"
                        ELSE COALESCE(EXCLUDED."clock_trust_status", "student_lesson_progress"."clock_trust_status")
                    END,
                    "is_deleted" = false,
                    "deleted_at" = NULL,
                    "updated_at" = NOW()
            `);
            if (status === 'COMPLETED') {
                dirtyEvents?.push({ lessonId: lesson.id, reason: 'SYNC_PROGRESS' });
            }
        } else {
            const existingProgress = await tx.studentLessonProgress?.findUnique?.({
                where: {
                    studentId_lessonId: {
                        studentId: ctx.studentId,
                        lessonId: lesson.id,
                    },
                },
                select: {
                    status: true,
                    lastPosition: true,
                    seenContentRevision: true,
                    seenQuestionsRevision: true,
                },
            });
            const isAlreadyCompleted = existingProgress?.status === 'COMPLETED';
            const nextStatus = isAlreadyCompleted ? 'COMPLETED' : status;
            const nextLastPosition =
                isAlreadyCompleted && status !== 'COMPLETED'
                    ? existingProgress?.lastPosition ?? serializedPosition
                    : serializedPosition;

            const nextSeenContent =
                clampedSeenContent !== null
                    ? Math.max(existingProgress?.seenContentRevision ?? 0, clampedSeenContent)
                    : status === 'COMPLETED' && existingProgress?.seenContentRevision == null
                      ? serverContentRevision
                      : existingProgress?.seenContentRevision ?? null;
            const nextSeenQuestions =
                clampedSeenQuestions !== null
                    ? Math.max(existingProgress?.seenQuestionsRevision ?? 0, clampedSeenQuestions)
                    : status === 'COMPLETED' && existingProgress?.seenQuestionsRevision == null
                      ? serverQuestionsRevision
                      : existingProgress?.seenQuestionsRevision ?? null;

            await tx.studentLessonProgress.upsert({
                where: {
                    studentId_lessonId: {
                        studentId: ctx.studentId,
                        lessonId: lesson.id,
                    },
                },
                update: {
                    status: nextStatus,
                    lastPosition: nextLastPosition,
                    seenContentRevision: nextSeenContent,
                    seenQuestionsRevision: nextSeenQuestions,
                    ...(!isAlreadyCompleted && completedClock
                        ? {
                              completedAt: compAt,
                              occurredAt: occAt,
                              receivedAt: recAt,
                              acceptedAt: accAt,
                              effectiveCompletedAt: compAt,
                              clockTrustStatus: clockStatus,
                              isLegacyBackfill: false,
                          }
                        : {}),
                    isDeleted: false,
                    deletedAt: null,
                },
                create: {
                    studentId: ctx.studentId,
                    lessonId: lesson.id,
                    status,
                    lastPosition: serializedPosition,
                    seenContentRevision: insertSeenContent,
                    seenQuestionsRevision: insertSeenQuestions,
                    ...(completedClock
                        ? {
                              completedAt: compAt,
                              occurredAt: occAt,
                              receivedAt: recAt,
                              acceptedAt: accAt,
                              effectiveCompletedAt: compAt,
                              clockTrustStatus: clockStatus,
                              isLegacyBackfill: false,
                          }
                        : {}),
                },
            });
        }

        if (status === 'COMPLETED') {
            dirtyEvents?.push({ lessonId: lesson.id, reason: 'SYNC_PROGRESS' });
            await this.maybeDeriveLessonResultTx(
                tx,
                ctx.studentId,
                lesson,
                completedClock,
                dirtyEvents,
            );
        }
    }

    private async processAnswerChangeTx(
        tx: Prisma.TransactionClient,
        ctx: { studentId: number; sectionId: number; yearId?: number },
        schoolId: number,
        subWindow: StudentSubscriptionWindow,
        change: ClientChange,
        lessonAttemptDisabled = false,
        dirtyEvents?: Array<{ lessonId: number; reason: string }>,
    ): Promise<'OK' | 'ALREADY_PROCESSED'> {
        const { questionUuid, answerValue, lessonUuid, attemptUuid: rawAttemptUuid } =
            change.payload ?? {};

        const { lesson, question } = await this.resolveAccessibleQuestionTx(
            tx,
            schoolId,
            ctx.sectionId,
            questionUuid,
            lessonUuid,
            ctx.yearId,
        );

        const publishedAt = lesson.targets[0]?.publishedAt ?? null;
        this.assertLessonSubscriptionAccess(subWindow, publishedAt);

        const attemptUuid =
            typeof rawAttemptUuid === 'string' && rawAttemptUuid.trim().length > 0
                ? rawAttemptUuid.trim()
                : null;

        if (typeof (tx as any).$executeRaw === 'function') {
            await tx.$executeRaw(
                Prisma.sql`SELECT pg_advisory_xact_lock(CAST(${ctx.studentId} AS INTEGER), CAST(${lesson.id} AS INTEGER))`,
            );
        }

        // إعادة التقييم بالكامل على الخادم وتجاهل isCorrect/correctness/scoreAwarded/resultUuid القادمة من العميل
        const isCorrect = evaluateQuestionAnswer(question, answerValue);
        const correctness = isCorrect ? 'CORRECT' : 'WRONG';
        const scoreAwarded = isCorrect ? question.score : 0;
        const serializedAnswer =
            typeof answerValue === 'string' ? answerValue : JSON.stringify(answerValue ?? null);

        // المسار الحديث المعزول بغلاف المحاولة (D-03 / R-02)
        if (attemptUuid && !lessonAttemptDisabled) {
            const now = new Date();
            if (publishedAt && now.getTime() < publishedAt.getTime()) {
                throw new ForbiddenException('LESSON_NOT_ACCESSIBLE');
            }

            const envelope = await tx.studentSyncAttemptEnvelope.findUnique({
                where: {
                    studentId_lessonId_attemptUuid: {
                        studentId: ctx.studentId,
                        lessonId: lesson.id,
                        attemptUuid,
                    },
                },
            });

            if (!envelope) {
                throw new ConflictException('ATTEMPT_ENVELOPE_NOT_FOUND');
            }
            if (envelope.status === 'EXPIRED') {
                throw new ConflictException('ATTEMPT_EXPIRED');
            }
            if (!envelope.expectedQuestionIds.includes(question.id)) {
                throw new BadRequestException('QUESTION_NOT_IN_ATTEMPT_ENVELOPE');
            }

            const existingAns = await tx.studentSyncAttemptAnswer.findUnique({
                where: {
                    envelopeId_questionId: {
                        envelopeId: envelope.id,
                        questionId: question.id,
                    },
                },
            });
            if (existingAns) {
                if (existingAns.answerValue === serializedAnswer) {
                    return 'ALREADY_PROCESSED';
                }
                throw new ConflictException('DUPLICATE_ATTEMPT_ANSWER');
            }
            if (envelope.status === 'DERIVED') {
                throw new ConflictException('ATTEMPT_ALREADY_DERIVED');
            }

            await tx.studentSyncAttemptAnswer.create({
                data: {
                    envelopeId: envelope.id,
                    questionId: question.id,
                    answerValue: serializedAnswer,
                    correctness,
                    isCorrect,
                    scoreAwarded,
                },
            });

            const answeredCount = await tx.studentSyncAttemptAnswer.count({
                where: { envelopeId: envelope.id },
            });

            if (answeredCount === envelope.expectedQuestionIds.length) {
                await this.deriveEnvelopeResultTx(
                    tx,
                    ctx.studentId,
                    lesson,
                    envelope,
                    publishedAt,
                    dirtyEvents,
                );
            }

            return 'OK';
        }

        // المسار القديم المتوافق خلفياً (عميل بدون attemptUuid)
        await tx.studentAnswer.upsert({
            where: {
                studentId_questionId: {
                    studentId: ctx.studentId,
                    questionId: question.id,
                },
            },
            update: {
                answerValue: serializedAnswer,
                correctness,
                isCorrect,
                scoreAwarded,
                isDeleted: false,
                deletedAt: null,
            },
            create: {
                studentId: ctx.studentId,
                questionId: question.id,
                answerValue: serializedAnswer,
                correctness,
                isCorrect,
                scoreAwarded,
            },
        });

        // SEC-R3-04: إذا وصل التقدم COMPLETED قبل الإجابات، تشتق النتيجة تلقائياً بمجرد اكتمال إجابات القالب
        const progress = await tx.studentLessonProgress.findUnique({
            where: {
                studentId_lessonId: {
                    studentId: ctx.studentId,
                    lessonId: lesson.id,
                },
            },
            select: { status: true, isDeleted: true },
        });
        if (progress && !progress.isDeleted && progress.status === 'COMPLETED') {
            await this.maybeDeriveLessonResultTx(
                tx,
                ctx.studentId,
                lesson,
                undefined,
                dirtyEvents,
            );
        }
        return 'OK';
    }

    /**
     * اشتقاق StudentLessonResult مستقلة لغلاف محاولة أوفلاين عند اكتمال إجاباته (D-03)
     * مع إسقاط student_answers للنتيجة الفائزة الأحدث فقط وفق §4.1 من Reporting Data Spec v1.3
     */
    private async deriveEnvelopeResultTx(
        tx: Prisma.TransactionClient,
        studentId: number,
        lesson: {
            id: number;
            templateId: number;
            template?: { contentRevision?: number; questionsRevision: number } | null;
        },
        envelope: {
            id: number;
            attemptUuid: string;
            questionsRevision: number;
            expectedQuestionIds: number[];
            occurredAt: Date | null;
            receivedAt: Date;
        },
        publishedAt: Date | null,
        dirtyEvents?: Array<{ lessonId: number; reason: string }>,
    ) {
        const attemptCount = await tx.studentLessonResult.count({
            where: { studentId, lessonId: lesson.id, isDeleted: false },
        });
        if (attemptCount >= MAX_SYNC_ATTEMPTS) {
            throw new ConflictException('MAX_SYNC_ATTEMPTS_EXCEEDED');
        }

        const questions = await tx.question.findMany({
            where: { id: { in: envelope.expectedQuestionIds } },
            include: QUESTION_EVALUATION_INCLUDE,
        });
        const envAnswers = await tx.studentSyncAttemptAnswer.findMany({
            where: { envelopeId: envelope.id },
        });
        const answerByQuestionId = new Map(envAnswers.map((a) => [a.questionId, a]));

        const totalQuestions = questions.length;
        const totalPoints = questions.reduce((sum, q) => sum + q.score, 0);
        let correctQuestions = 0;
        let earnedPoints = 0;

        for (const q of questions) {
            const ans = answerByQuestionId.get(q.id);
            if (!ans) return;
            const isCorrect = evaluateQuestionAnswer(q, ans.answerValue);
            if (isCorrect) {
                correctQuestions++;
                earnedPoints += q.score;
            }
        }

        const percent =
            totalPoints > 0
                ? Math.max(0, Math.min(100, (earnedPoints / totalPoints) * 100))
                : 0;
        const gradeLabel = getGradeLabel(percent);

        const acceptedAt = new Date();
        const clock = resolveEffectiveEventTime({
            occurredAt: envelope.occurredAt,
            receivedAt: envelope.receivedAt,
            publishedAt,
        });

        const versionAgg = await tx.studentLessonResult.aggregate({
            where: { studentId, lessonId: lesson.id },
            _max: { version: true },
        });
        const nextVersion = (versionAgg._max.version ?? 0) + 1;

        const newResult = await tx.studentLessonResult.create({
            data: {
                studentId,
                lessonId: lesson.id,
                totalQuestions,
                correctQuestions,
                totalPoints,
                earnedPoints,
                percent,
                gradeLabel,
                calculatedAt: acceptedAt,
                version: nextVersion,
                questionsRevisionAtSubmit: envelope.questionsRevision,
                attemptUuid: envelope.attemptUuid,
                occurredAt: clock.occurredAt,
                receivedAt: clock.receivedAt,
                acceptedAt,
                effectiveEventAt: clock.effectiveEventAt,
                clockTrustStatus: clock.clockTrustStatus,
                isLegacyBackfill: false,
            },
        });

        await tx.studentSyncAttemptEnvelope.update({
            where: { id: envelope.id },
            data: {
                status: 'DERIVED',
                derivedResultId: newResult.id,
                effectiveEventAt: clock.effectiveEventAt,
                clockTrustStatus: clock.clockTrustStatus,
            },
        });

        // إسقاط الإجابات على جدول المراجعة student_answers فقط إذا كانت النتيجة الجديدة هي الفائزة الأحدث (§4.1)
        const winningLatest = await tx.studentLessonResult.findFirst({
            where: { studentId, lessonId: lesson.id, isDeleted: false },
            orderBy: [
                { effectiveEventAt: 'desc' },
                { acceptedAt: 'desc' },
                { version: 'desc' },
                { id: 'desc' },
            ],
            select: { id: true },
        });

        if (winningLatest && winningLatest.id === newResult.id) {
            for (const ans of envAnswers) {
                await tx.studentAnswer.upsert({
                    where: {
                        studentId_questionId: {
                            studentId,
                            questionId: ans.questionId,
                        },
                    },
                    update: {
                        answerValue: ans.answerValue,
                        correctness: ans.correctness,
                        isCorrect: ans.isCorrect,
                        scoreAwarded: ans.scoreAwarded,
                        resultId: newResult.id,
                        isDeleted: false,
                        deletedAt: null,
                    },
                    create: {
                        studentId,
                        questionId: ans.questionId,
                        answerValue: ans.answerValue,
                        correctness: ans.correctness,
                        isCorrect: ans.isCorrect,
                        scoreAwarded: ans.scoreAwarded,
                        resultId: newResult.id,
                    },
                });
            }
        }

        // ترقية progress إلى COMPLETED إن لم يكن مكتملاً بعد (مع الحفاظ على أول وقت إكمال)
        const existingProgress = await tx.studentLessonProgress.findUnique({
            where: { studentId_lessonId: { studentId, lessonId: lesson.id } },
            select: { status: true, effectiveCompletedAt: true },
        });
        if (!existingProgress || existingProgress.status !== 'COMPLETED') {
            await tx.studentLessonProgress.upsert({
                where: { studentId_lessonId: { studentId, lessonId: lesson.id } },
                update: {
                    status: 'COMPLETED',
                    completedAt: clock.effectiveEventAt,
                    occurredAt: clock.occurredAt,
                    receivedAt: clock.receivedAt,
                    acceptedAt,
                    effectiveCompletedAt: clock.effectiveEventAt,
                    clockTrustStatus: clock.clockTrustStatus,
                    isLegacyBackfill: false,
                    isDeleted: false,
                    deletedAt: null,
                },
                create: {
                    studentId,
                    lessonId: lesson.id,
                    status: 'COMPLETED',
                    seenQuestionsRevision: envelope.questionsRevision,
                    completedAt: clock.effectiveEventAt,
                    occurredAt: clock.occurredAt,
                    receivedAt: clock.receivedAt,
                    acceptedAt,
                    effectiveCompletedAt: clock.effectiveEventAt,
                    clockTrustStatus: clock.clockTrustStatus,
                    isLegacyBackfill: false,
                },
            });
        }

        dirtyEvents?.push({ lessonId: lesson.id, reason: 'SYNC_ATTEMPT_DERIVED' });
    }

    private async maybeDeriveLessonResultTx(
        tx: Prisma.TransactionClient,
        studentId: number,
        lesson: {
            id: number;
            templateId: number;
            template?: { questionsRevision: number } | null;
        },
        readingClock?: {
            occurredAt: Date | null;
            receivedAt: Date;
            effectiveEventAt: Date;
            clockTrustStatus: any;
        } | null,
        dirtyEvents?: Array<{ lessonId: number; reason: string }>,
    ) {
        const latestResult = await tx.studentLessonResult.findFirst({
            where: { studentId, lessonId: lesson.id, isDeleted: false },
            orderBy: [{ calculatedAt: 'desc' }, { version: 'desc' }],
        });

        const questions = await tx.question.findMany({
            where: { templateId: lesson.templateId, isDeleted: false },
            include: QUESTION_EVALUATION_INCLUDE,
        });

        const serverQuestionsRevision = lesson.template?.questionsRevision ?? 1;
        const now = new Date();

        if (questions.length === 0) {
            if (latestResult) {
                return;
            }
            const versionAgg = await tx.studentLessonResult.aggregate({
                where: { studentId, lessonId: lesson.id },
                _max: { version: true },
            });
            const nextVersion = (versionAgg._max.version ?? 0) + 1;

            // قرار المنتج #5: درس قرائي متاح بدون أسئلة → نتيجة 100%
            await tx.studentLessonResult.create({
                data: {
                    studentId,
                    lessonId: lesson.id,
                    totalQuestions: 0,
                    correctQuestions: 0,
                    totalPoints: 0,
                    earnedPoints: 0,
                    percent: 100,
                    gradeLabel: 'تمت القراءة',
                    calculatedAt: now,
                    version: nextVersion,
                    questionsRevisionAtSubmit: serverQuestionsRevision,
                    occurredAt: readingClock?.occurredAt ?? null,
                    receivedAt: readingClock?.receivedAt ?? now,
                    acceptedAt: now,
                    effectiveEventAt: readingClock?.effectiveEventAt ?? now,
                    clockTrustStatus:
                        readingClock?.clockTrustStatus ?? 'FALLBACK_SERVER',
                    isLegacyBackfill: false,
                },
            });
            dirtyEvents?.push({ lessonId: lesson.id, reason: 'SYNC_RESULT_DERIVED' });
            return;
        }

        const questionIds = questions.map((q) => q.id);
        const answers = await tx.studentAnswer.findMany({
            where: {
                studentId,
                questionId: { in: questionIds },
                isDeleted: false,
            },
        });

        // SEC-R3-04: لا نشتق نتيجة 0% مبكرة قبل وصول إجابات كافة أسئلة القالب
        if (answers.length < questions.length) {
            return;
        }

        const answerByQuestionId = new Map(answers.map((a) => [a.questionId, a]));
        const totalQuestions = questions.length;
        const totalPoints = questions.reduce((sum, q) => sum + q.score, 0);

        let correctQuestions = 0;
        let earnedPoints = 0;

        for (const q of questions) {
            const ans = answerByQuestionId.get(q.id);
            if (!ans) {
                return;
            }
            const isCorrect = evaluateQuestionAnswer(q, ans.answerValue);
            if (isCorrect) {
                correctQuestions++;
                earnedPoints += q.score;
            }
        }

        const percent =
            totalPoints > 0
                ? Math.max(0, Math.min(100, (earnedPoints / totalPoints) * 100))
                : 0;
        const gradeLabel = getGradeLabel(percent);

        // B-1 (OBS-W2-01 + إعادة المحاولة أوفلاين): إذا تغيّرت الدرجة أو معطيات التقييم عن آخر نتيجة
        // نشتق إصدار نتيجة جديد ونربط الإجابات به بدلاً من تجميد النتيجة على القيمة القديمة
        if (latestResult) {
            const scoreChanged =
                latestResult.totalQuestions !== totalQuestions ||
                latestResult.correctQuestions !== correctQuestions ||
                latestResult.totalPoints !== totalPoints ||
                latestResult.earnedPoints !== earnedPoints ||
                latestResult.questionsRevisionAtSubmit !== serverQuestionsRevision;

            if (!scoreChanged) {
                await tx.studentAnswer.updateMany({
                    where: {
                        studentId,
                        questionId: { in: questionIds },
                        isDeleted: false,
                        OR: [
                            { resultId: null },
                            { resultId: { not: latestResult.id } },
                        ],
                    },
                    data: {
                        resultId: latestResult.id,
                    },
                });
                return;
            }

            const attemptCount = await tx.studentLessonResult.count({
                where: { studentId, lessonId: lesson.id, isDeleted: false },
            });
            if (attemptCount >= MAX_SYNC_ATTEMPTS) {
                return;
            }
        }

        const versionAgg = await tx.studentLessonResult.aggregate({
            where: { studentId, lessonId: lesson.id },
            _max: { version: true },
        });
        const nextVersion = (versionAgg._max.version ?? 0) + 1;

        const result = await tx.studentLessonResult.create({
            data: {
                studentId,
                lessonId: lesson.id,
                totalQuestions,
                correctQuestions,
                totalPoints,
                earnedPoints,
                percent,
                gradeLabel,
                calculatedAt: now,
                version: nextVersion,
                questionsRevisionAtSubmit: serverQuestionsRevision,
                occurredAt: null,
                receivedAt: now,
                acceptedAt: now,
                effectiveEventAt: now,
                clockTrustStatus: 'FALLBACK_SERVER',
                isLegacyBackfill: false,
            },
        });

        await tx.studentAnswer.updateMany({
            where: {
                studentId,
                questionId: { in: questionIds },
                isDeleted: false,
            },
            data: {
                resultId: result.id,
            },
        });
        dirtyEvents?.push({ lessonId: lesson.id, reason: 'SYNC_RESULT_DERIVED' });
    }
}
