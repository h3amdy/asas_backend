// src/school/shared/platform-content/platform-lesson-sync.helper.ts
//
// Shared transactional sync engine for copying & updating Platform LessonTemplate
// content, questions, and metadata into a School LessonTemplate fork.
// Used by:
//   - DistributionService.pushUpdate (auto-updating Clean Forks)
//   - PlatformContentService.applyPlatformUpdate (teacher-triggered update on Customized Forks)
//   - PlatformContentService.forkLesson / forkForPublish (initial deep copy)

import { NotFoundException } from '@nestjs/common';
import { MediaLifecycleService } from '../../../shared/media/media-lifecycle.service';
import {
    bumpContentRevision,
    bumpQuestionsRevision,
    recordSharedMetadataEditAudit,
    touchRelatedLessons,
} from '../../common/helpers/lesson-revision.helper';

export type PlatformUpdateScope = 'ALL' | 'CONTENT' | 'QUESTIONS';

export interface PlatformUpdateParts {
    content: boolean;
    questions: boolean;
    metadata: boolean;
}

export interface PlatformTemplateRevisionSnapshot {
    id: number;
    title: string;
    coverMediaAssetId: number | null;
    templateVersion: number;
    contentRevision: number;
    questionsRevision: number;
    metadataRevision: number;
}

export interface SchoolTemplateRevisionSnapshot {
    id: number;
    coverMediaAssetId: number | null;
    sourceVersion: number | null;
    sourceContentRevision: number | null;
    sourceQuestionsRevision: number | null;
    sourceMetadataRevision: number | null;
    contentModifiedLocally: boolean;
    questionsModifiedLocally: boolean;
    metadataModifiedLocally?: boolean;
}

export interface DistributionRevisionSnapshot {
    distributedVersion: number;
    distributedContentRevision: number;
    distributedQuestionsRevision: number;
    distributedMetadataRevision: number;
    dismissedVersion?: number | null;
}

/**
 * Compute what changed on the Platform LessonTemplate since a ContentDistribution row
 * was last sent to a school.
 */
export function computeDistributionPendingParts(
    source: Pick<
        PlatformTemplateRevisionSnapshot,
        'templateVersion' | 'contentRevision' | 'questionsRevision' | 'metadataRevision'
    >,
    dist: Pick<
        DistributionRevisionSnapshot,
        | 'distributedVersion'
        | 'distributedContentRevision'
        | 'distributedQuestionsRevision'
        | 'distributedMetadataRevision'
    >,
): { hasPendingUpdate: boolean; parts: PlatformUpdateParts } {
    const hasPendingUpdate = source.templateVersion > dist.distributedVersion;
    if (!hasPendingUpdate) {
        return {
            hasPendingUpdate: false,
            parts: { content: false, questions: false, metadata: false },
        };
    }

    let content = source.contentRevision > dist.distributedContentRevision;
    const questions = source.questionsRevision > dist.distributedQuestionsRevision;
    const metadata = source.metadataRevision > dist.distributedMetadataRevision;

    // Defensive fallback if legacy templateVersion bumped without granular revision
    if (!content && !questions && !metadata) {
        content = true;
    }

    return {
        hasPendingUpdate: true,
        parts: { content, questions, metadata },
    };
}

/**
 * Compute whether a forked school LessonTemplate has a pending (non-dismissed)
 * platform update that has already been explicitly pushed by Platform Admin.
 */
export function computeSchoolForkPendingUpdate(
    dist: DistributionRevisionSnapshot,
    schoolTemplate: Pick<
        SchoolTemplateRevisionSnapshot,
        | 'sourceVersion'
        | 'sourceContentRevision'
        | 'sourceQuestionsRevision'
        | 'sourceMetadataRevision'
    >,
): { hasUpdate: boolean; parts: PlatformUpdateParts } {
    const isDismissed =
        dist.dismissedVersion != null &&
        dist.dismissedVersion >= dist.distributedVersion;

    if (isDismissed) {
        return {
            hasUpdate: false,
            parts: { content: false, questions: false, metadata: false },
        };
    }

    const schoolVersion = schoolTemplate.sourceVersion ?? 0;
    const isNewerPushed = dist.distributedVersion > schoolVersion;

    const hasGranularTracking =
        schoolTemplate.sourceContentRevision != null ||
        schoolTemplate.sourceQuestionsRevision != null ||
        schoolTemplate.sourceMetadataRevision != null;

    let content =
        dist.distributedContentRevision >
        (schoolTemplate.sourceContentRevision ?? 0);
    const questions =
        dist.distributedQuestionsRevision >
        (schoolTemplate.sourceQuestionsRevision ?? 0);
    const metadata =
        dist.distributedMetadataRevision >
        (schoolTemplate.sourceMetadataRevision ?? 0);

    const hasGranularPending = content || questions || metadata;

    // If granular revisions exist, any remaining unapplied part keeps the update available
    // (fixes partial apply hiding unapplied parts). Otherwise fall back to distributedVersion > sourceVersion.
    if (hasGranularTracking) {
        if (!hasGranularPending && !isNewerPushed) {
            return {
                hasUpdate: false,
                parts: { content: false, questions: false, metadata: false },
            };
        }
        if (!hasGranularPending && isNewerPushed) {
            content = true;
        }
        return {
            hasUpdate: true,
            parts: { content, questions, metadata },
        };
    }

    if (!isNewerPushed) {
        return {
            hasUpdate: false,
            parts: { content: false, questions: false, metadata: false },
        };
    }

    if (!content && !questions && !metadata) {
        content = true;
    }

    return {
        hasUpdate: true,
        parts: { content, questions, metadata },
    };
}

/**
 * Copy ContentBlocks + BlockItems from sourceTemplateId to targetTemplateId inside tx.
 * Assumes any needed media asset locks are either acquired here (lockAssets = true)
 * or already acquired by the caller (lockAssets = false).
 */
export async function copyBlocksAndItemsTx(
    tx: any,
    sourceTemplateId: number,
    targetTemplateId: number,
    mediaLifecycle: MediaLifecycleService,
    options?: { skipAssetLock?: boolean },
): Promise<void> {
    const blocks = await tx.lessonContentBlock.findMany({
        where: { templateId: sourceTemplateId, isDeleted: false },
        orderBy: { orderIndex: 'asc' },
        include: {
            items: {
                where: { isDeleted: false },
                orderBy: { orderIndex: 'asc' },
            },
        },
    });

    if (!options?.skipAssetLock) {
        const rawAssetIds: Array<number | null | undefined> = [];
        for (const block of blocks) {
            for (const item of block.items) {
                rawAssetIds.push(item.mediaAssetId);
            }
        }
        const assetIds = mediaLifecycle.normalizeAndSortAssetIds(rawAssetIds);
        if (assetIds.length > 0) {
            const lockedAssets = await mediaLifecycle.lockMediaAssetsForUpdate(
                tx,
                assetIds,
            );
            const lockedMap = new Map(lockedAssets.map((a) => [a.id, a]));
            for (const assetId of assetIds) {
                const locked = lockedMap.get(assetId);
                if (!locked || locked.isDeleted) {
                    throw new NotFoundException({
                        code: 'ASSET_NOT_FOUND',
                        message:
                            'Media asset referenced by lesson template was deleted',
                    });
                }
            }
        }
    }

    for (const block of blocks) {
        const newBlock = await tx.lessonContentBlock.create({
            data: {
                templateId: targetTemplateId,
                title: block.title,
                orderIndex: block.orderIndex,
            },
        });

        for (const item of block.items) {
            await tx.lessonBlockItem.create({
                data: {
                    blockId: newBlock.id,
                    itemType: item.itemType,
                    orderIndex: item.orderIndex,
                    textContent: item.textContent,
                    mediaAssetId: item.mediaAssetId,
                    caption: item.caption,
                    metadataJson: item.metadataJson,
                },
            });
        }
    }
}

/**
 * Copy Questions + all sub-items from sourceTemplateId to targetTemplateId inside tx.
 */
export async function copyQuestionsTx(
    tx: any,
    sourceTemplateId: number,
    targetTemplateId: number,
    mediaLifecycle: MediaLifecycleService,
    options?: { skipAssetLock?: boolean },
): Promise<void> {
    const questions = await tx.question.findMany({
        where: { templateId: sourceTemplateId, isDeleted: false },
        orderBy: { orderIndex: 'asc' },
        include: {
            options: { where: { isDeleted: false } },
            matchingPairs: { where: { isDeleted: false } },
            orderingItems: { where: { isDeleted: false } },
            fillBlanks: { where: { isDeleted: false } },
            fillAnswers: { where: { isDeleted: false } },
        },
    });

    if (!options?.skipAssetLock) {
        const rawAssetIds = collectQuestionAssetIds(questions);
        const assetIds = mediaLifecycle.normalizeAndSortAssetIds(rawAssetIds);
        if (assetIds.length > 0) {
            const lockedAssets = await mediaLifecycle.lockMediaAssetsForUpdate(
                tx,
                assetIds,
            );
            const lockedMap = new Map(lockedAssets.map((a) => [a.id, a]));
            for (const assetId of assetIds) {
                const locked = lockedMap.get(assetId);
                if (!locked || locked.isDeleted) {
                    throw new NotFoundException({
                        code: 'ASSET_NOT_FOUND',
                        message:
                            'Media asset referenced by question template was deleted',
                    });
                }
            }
        }
    }

    for (const q of questions) {
        const newQ = await tx.question.create({
            data: {
                templateId: targetTemplateId,
                type: q.type,
                orderIndex: q.orderIndex,
                instructionText: q.instructionText,
                questionText: q.questionText,
                questionImageAssetId: q.questionImageAssetId,
                questionAudioAssetId: q.questionAudioAssetId,
                score: q.score,
                explanationText: q.explanationText,
                explanationImageAssetId: q.explanationImageAssetId,
                explanationAudioAssetId: q.explanationAudioAssetId,
            },
        });

        for (const o of q.options) {
            await tx.questionOption.create({
                data: {
                    questionId: newQ.id,
                    optionText: o.optionText,
                    imageAssetId: o.imageAssetId,
                    audioAssetId: o.audioAssetId,
                    isCorrect: o.isCorrect,
                    orderIndex: o.orderIndex,
                },
            });
        }

        for (const p of q.matchingPairs) {
            await tx.questionMatchingPair.create({
                data: {
                    questionId: newQ.id,
                    pairKey: p.pairKey,
                    leftText: p.leftText,
                    leftImageAssetId: p.leftImageAssetId,
                    leftAudioAssetId: p.leftAudioAssetId,
                    rightText: p.rightText,
                    rightImageAssetId: p.rightImageAssetId,
                    rightAudioAssetId: p.rightAudioAssetId,
                    leftOrderIndex: p.leftOrderIndex,
                    rightOrderIndex: p.rightOrderIndex,
                },
            });
        }

        for (const oi of q.orderingItems) {
            await tx.questionOrderingItem.create({
                data: {
                    questionId: newQ.id,
                    itemText: oi.itemText,
                    imageAssetId: oi.imageAssetId,
                    audioAssetId: oi.audioAssetId,
                    correctIndex: oi.correctIndex,
                    orderIndex: oi.orderIndex,
                },
            });
        }

        for (const fb of q.fillBlanks) {
            await tx.questionFillBlank.create({
                data: {
                    questionId: newQ.id,
                    blankKey: fb.blankKey,
                    orderIndex: fb.orderIndex,
                    placeholder: fb.placeholder,
                },
            });
        }

        for (const fa of q.fillAnswers) {
            await tx.questionFillAnswer.create({
                data: {
                    questionId: newQ.id,
                    blankKey: fa.blankKey,
                    answerText: fa.answerText,
                    isPrimary: fa.isPrimary,
                },
            });
        }
    }
}

function collectQuestionAssetIds(questions: any[]): Array<number | null | undefined> {
    const ids: Array<number | null | undefined> = [];
    for (const q of questions) {
        ids.push(
            q.questionImageAssetId,
            q.questionAudioAssetId,
            q.explanationImageAssetId,
            q.explanationAudioAssetId,
        );
        for (const o of q.options ?? []) {
            ids.push(o.imageAssetId, o.audioAssetId);
        }
        for (const p of q.matchingPairs ?? []) {
            ids.push(
                p.leftImageAssetId,
                p.leftAudioAssetId,
                p.rightImageAssetId,
                p.rightAudioAssetId,
            );
        }
        for (const oi of q.orderingItems ?? []) {
            ids.push(oi.imageAssetId, oi.audioAssetId);
        }
    }
    return ids;
}

export interface ApplyPlatformUpdateResult {
    appliedContent: boolean;
    appliedQuestions: boolean;
    appliedMetadata: boolean;
}

/**
 * Atomically apply a Platform LessonTemplate update onto an existing School LessonTemplate fork.
 *
 * Key invariants:
 * - Soft-deletes replaced blocks/items/questions (preserving historical StudentAnswer rows).
 * - Locks all involved MediaAssets in sorted order before modifying links, and reconciles
 *   orphaned school-owned assets to avoid R2 / quota leaks.
 * - Metadata-only updates (Decision 2-ب) update title/cover and touch Lesson.updatedAt
 *   WITHOUT bumping contentRevision or questionsRevision (students aren't disturbed).
 * - Content/Questions updates call bumpContentRevision / bumpQuestionsRevision with
 *   markLocallyModified=false so students see «تم تحديث الدرس» while local modification
 *   flags are cleanly reset for the applied parts.
 */
export async function applyPlatformUpdateToSchoolTemplateTx(
    tx: any,
    params: {
        sourceTemplate: PlatformTemplateRevisionSnapshot;
        schoolTemplate: SchoolTemplateRevisionSnapshot;
        scope: PlatformUpdateScope;
        mediaLifecycle: MediaLifecycleService;
        actorUserId?: number;
        actorTeacherId?: number;
        schoolId?: number;
    },
): Promise<ApplyPlatformUpdateResult> {
    const {
        sourceTemplate,
        schoolTemplate,
        scope,
        mediaLifecycle,
        actorUserId,
        actorTeacherId,
        schoolId,
    } = params;
    const now = new Date();

    const contentChanged =
        sourceTemplate.contentRevision >
        (schoolTemplate.sourceContentRevision ?? 0);
    const questionsChanged =
        sourceTemplate.questionsRevision >
        (schoolTemplate.sourceQuestionsRevision ?? 0);
    const metadataChanged =
        sourceTemplate.metadataRevision >
        (schoolTemplate.sourceMetadataRevision ?? 0);

    const shouldApplyContent =
        scope === 'CONTENT' ||
        (scope === 'ALL' &&
            (contentChanged || (!questionsChanged && !metadataChanged)));
    const shouldApplyQuestions =
        scope === 'QUESTIONS' || (scope === 'ALL' && questionsChanged);
    const shouldApplyMetadata = scope === 'ALL' && metadataChanged;

    // 1. Gather all media asset IDs across removed & incoming rows to lock ONCE in sorted order
    const removedAssetIdsRaw: Array<number | null | undefined> = [];
    const incomingAssetIdsRaw: Array<number | null | undefined> = [];

    if (shouldApplyMetadata) {
        if (
            schoolTemplate.coverMediaAssetId != null &&
            schoolTemplate.coverMediaAssetId !== sourceTemplate.coverMediaAssetId
        ) {
            removedAssetIdsRaw.push(schoolTemplate.coverMediaAssetId);
        }
        if (sourceTemplate.coverMediaAssetId != null) {
            incomingAssetIdsRaw.push(sourceTemplate.coverMediaAssetId);
        }
    }

    if (shouldApplyContent) {
        const oldItems = await tx.lessonBlockItem.findMany({
            where: {
                block: { templateId: schoolTemplate.id, isDeleted: false },
                isDeleted: false,
                mediaAssetId: { not: null },
            },
            select: { mediaAssetId: true },
        });
        for (const item of oldItems) {
            removedAssetIdsRaw.push(item.mediaAssetId);
        }

        const sourceItems = await tx.lessonBlockItem.findMany({
            where: {
                block: { templateId: sourceTemplate.id, isDeleted: false },
                isDeleted: false,
                mediaAssetId: { not: null },
            },
            select: { mediaAssetId: true },
        });
        for (const item of sourceItems) {
            incomingAssetIdsRaw.push(item.mediaAssetId);
        }
    }

    let oldQuestionIds: number[] = [];
    if (shouldApplyQuestions) {
        const oldQuestions = await tx.question.findMany({
            where: { templateId: schoolTemplate.id, isDeleted: false },
            include: {
                options: { where: { isDeleted: false } },
                matchingPairs: { where: { isDeleted: false } },
                orderingItems: { where: { isDeleted: false } },
            },
        });
        oldQuestionIds = oldQuestions.map((q: any) => q.id);
        removedAssetIdsRaw.push(...collectQuestionAssetIds(oldQuestions));

        const sourceQuestions = await tx.question.findMany({
            where: { templateId: sourceTemplate.id, isDeleted: false },
            include: {
                options: { where: { isDeleted: false } },
                matchingPairs: { where: { isDeleted: false } },
                orderingItems: { where: { isDeleted: false } },
            },
        });
        incomingAssetIdsRaw.push(...collectQuestionAssetIds(sourceQuestions));
    }

    const allAssetIdsToLock = mediaLifecycle.normalizeAndSortAssetIds([
        ...removedAssetIdsRaw,
        ...incomingAssetIdsRaw,
    ]);
    const incomingAssetIds =
        mediaLifecycle.normalizeAndSortAssetIds(incomingAssetIdsRaw);
    const removedAssetIds =
        mediaLifecycle.normalizeAndSortAssetIds(removedAssetIdsRaw);

    if (allAssetIdsToLock.length > 0) {
        const lockedAssets = await mediaLifecycle.lockMediaAssetsForUpdate(
            tx,
            allAssetIdsToLock,
        );
        const lockedMap = new Map(lockedAssets.map((a) => [a.id, a]));
        for (const assetId of incomingAssetIds) {
            const locked = lockedMap.get(assetId);
            if (!locked || locked.isDeleted) {
                throw new NotFoundException({
                    code: 'ASSET_NOT_FOUND',
                    message:
                        'Media asset referenced by platform lesson template was deleted',
                });
            }
        }
    }

    // 2. Replace Content Blocks + Items (if requested)
    if (shouldApplyContent) {
        await tx.lessonBlockItem.updateMany({
            where: {
                block: { templateId: schoolTemplate.id },
                isDeleted: false,
            },
            data: { isDeleted: true, deletedAt: now },
        });
        await tx.lessonContentBlock.updateMany({
            where: { templateId: schoolTemplate.id, isDeleted: false },
            data: { isDeleted: true, deletedAt: now },
        });

        await copyBlocksAndItemsTx(
            tx,
            sourceTemplate.id,
            schoolTemplate.id,
            mediaLifecycle,
            { skipAssetLock: true },
        );
    }

    // 3. Replace Questions (Soft Delete old + Insert new)
    if (shouldApplyQuestions) {
        if (oldQuestionIds.length > 0) {
            await tx.questionOption.updateMany({
                where: { questionId: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionMatchingPair.updateMany({
                where: { questionId: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionOrderingItem.updateMany({
                where: { questionId: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillBlank.updateMany({
                where: { questionId: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillAnswer.updateMany({
                where: { questionId: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.question.updateMany({
                where: { id: { in: oldQuestionIds }, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            });
        }

        await copyQuestionsTx(
            tx,
            sourceTemplate.id,
            schoolTemplate.id,
            mediaLifecycle,
            { skipAssetLock: true },
        );
    }

    // 4. Update LessonTemplate metadata & source revision tracking
    const nextSourceContentRevision = shouldApplyContent
        ? sourceTemplate.contentRevision
        : (schoolTemplate.sourceContentRevision ?? 0);
    const nextSourceQuestionsRevision = shouldApplyQuestions
        ? sourceTemplate.questionsRevision
        : (schoolTemplate.sourceQuestionsRevision ?? 0);
    const nextSourceMetadataRevision =
        shouldApplyMetadata || scope === 'ALL'
            ? sourceTemplate.metadataRevision
            : (schoolTemplate.sourceMetadataRevision ?? 0);

    const allPartsCaughtUp =
        nextSourceContentRevision >= sourceTemplate.contentRevision &&
        nextSourceQuestionsRevision >= sourceTemplate.questionsRevision &&
        nextSourceMetadataRevision >= sourceTemplate.metadataRevision;

    const templateUpdateData: Record<string, any> = {};

    if (scope === 'ALL' || allPartsCaughtUp) {
        templateUpdateData.sourceVersion = sourceTemplate.templateVersion;
    }

    if (shouldApplyMetadata) {
        templateUpdateData.title = sourceTemplate.title;
        templateUpdateData.coverMediaAssetId = sourceTemplate.coverMediaAssetId;
        templateUpdateData.sourceMetadataRevision =
            sourceTemplate.metadataRevision;
        templateUpdateData.metadataModifiedLocally = false;
    } else if (scope === 'ALL') {
        templateUpdateData.sourceMetadataRevision =
            sourceTemplate.metadataRevision;
    }

    if (shouldApplyContent) {
        templateUpdateData.sourceContentRevision =
            sourceTemplate.contentRevision;
        templateUpdateData.contentModifiedLocally = false;
    }

    if (shouldApplyQuestions) {
        templateUpdateData.sourceQuestionsRevision =
            sourceTemplate.questionsRevision;
        templateUpdateData.questionsModifiedLocally = false;
    }

    if (
        !shouldApplyContent &&
        !shouldApplyQuestions &&
        shouldApplyMetadata
    ) {
        if (actorUserId != null) {
            templateUpdateData.lastEditedByUserId = actorUserId;
            templateUpdateData.lastEditedAt = now;
            templateUpdateData.lastEditScope = 'METADATA';
        } else {
            templateUpdateData.lastEditedByUserId = null;
            templateUpdateData.lastEditedAt = now;
            templateUpdateData.lastEditScope = 'METADATA';
        }
    }

    if (Object.keys(templateUpdateData).length > 0) {
        await tx.lessonTemplate.update({
            where: { id: schoolTemplate.id },
            data: templateUpdateData,
        });
    }

    // 5. Reconcile removed school media assets (only unlinked ones will be queued/cleaned)
    if (removedAssetIds.length > 0) {
        await mediaLifecycle.reconcileUnlinkedAssetsUnderLock(
            tx,
            removedAssetIds,
        );
    }

    // 6. Revision bumps & student sync signal
    if (shouldApplyContent) {
        await bumpContentRevision(tx, schoolTemplate.id, {
            markLocallyModified: false,
            ...(actorUserId != null
                ? { actorUserId }
                : { isPlatformSync: true }),
            ...(actorTeacherId != null && { actorTeacherId }),
            ...(schoolId != null && { schoolId }),
        });
    }
    if (shouldApplyQuestions) {
        await bumpQuestionsRevision(tx, schoolTemplate.id, {
            markLocallyModified: false,
            ...(actorUserId != null
                ? { actorUserId }
                : { isPlatformSync: true }),
            ...(actorTeacherId != null && { actorTeacherId }),
            ...(schoolId != null && { schoolId }),
        });
    }
    if (!shouldApplyContent && !shouldApplyQuestions && shouldApplyMetadata) {
        if (actorUserId != null) {
            await recordSharedMetadataEditAudit(tx, {
                templateId: schoolTemplate.id,
                schoolId: schoolId ?? null,
                actorUserId,
                actorTeacherId,
                scope: 'METADATA',
            });
        }
        // Metadata-only update (Decision 2-ب): sync title/cover without student update badge
        await touchRelatedLessons(tx, schoolTemplate.id);
    }

    return {
        appliedContent: shouldApplyContent,
        appliedQuestions: shouldApplyQuestions,
        appliedMetadata: shouldApplyMetadata,
    };
}
