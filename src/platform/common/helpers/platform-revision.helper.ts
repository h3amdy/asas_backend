// src/platform/common/helpers/platform-revision.helper.ts
//
// Atomic revision helpers for Platform LessonTemplate edits.
// Each edit category increments templateVersion + its specific revision counter
// inside the same Prisma transaction as the mutation.

import { PrismaService } from '../../../prisma/prisma.service';

export type PlatformPrismaTransaction = Parameters<
    Parameters<PrismaService['$transaction']>[0]
>[0];

/**
 * Increment templateVersion + contentRevision when platform lesson blocks or items change.
 */
export async function bumpPlatformContentRevision(
    tx: PlatformPrismaTransaction,
    templateId: number,
): Promise<{ templateVersion: number; contentRevision: number }> {
    const updated = await tx.lessonTemplate.update({
        where: { id: templateId },
        data: {
            templateVersion: { increment: 1 },
            contentRevision: { increment: 1 },
        },
        select: {
            templateVersion: true,
            contentRevision: true,
        },
    });
    return updated;
}

/**
 * Increment templateVersion + questionsRevision when platform lesson questions change.
 */
export async function bumpPlatformQuestionsRevision(
    tx: PlatformPrismaTransaction,
    templateId: number,
): Promise<{ templateVersion: number; questionsRevision: number }> {
    const updated = await tx.lessonTemplate.update({
        where: { id: templateId },
        data: {
            templateVersion: { increment: 1 },
            questionsRevision: { increment: 1 },
        },
        select: {
            templateVersion: true,
            questionsRevision: true,
        },
    });
    return updated;
}

/**
 * Increment templateVersion + metadataRevision when platform lesson title or cover image changes.
 * Does NOT bump contentRevision or questionsRevision (Decision 2-ب).
 */
export async function bumpPlatformMetadataRevision(
    tx: PlatformPrismaTransaction,
    templateId: number,
): Promise<{ templateVersion: number; metadataRevision: number }> {
    const updated = await tx.lessonTemplate.update({
        where: { id: templateId },
        data: {
            templateVersion: { increment: 1 },
            metadataRevision: { increment: 1 },
        },
        select: {
            templateVersion: true,
            metadataRevision: true,
        },
    });
    return updated;
}
