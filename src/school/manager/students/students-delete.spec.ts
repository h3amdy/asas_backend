/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    NotFoundException,
} from '@nestjs/common';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { StudentSubscriptionService } from '../../student/subscription/student-subscription.service';

interface MockStudentState {
    id?: number;
    uuid?: string;
    name?: string;
    code?: number;
    isActive?: boolean;
    lastLoginAt?: Date | null;
    deletedAt?: Date | null;
    activePaidPeriod?: { id: number; expiresAt: Date } | null;
    activeTrialPeriod?: { id: number; expiresAt: Date } | null;
    consumedCodesCount?: number;
    quizResultsCount?: number;
    completedLessonsCount?: number;
    answersCount?: number;
    linkedParentsCount?: number;
    enrollments?: { id: number }[];
    parentLinks?: { id: number }[];
    trialPeriods?: { id: number }[];
    activeDevices?: { id: number }[];
    lastDeleteLogMetadata?: Record<string, unknown> | null;
    lastDeleteLogOldValues?: Record<string, unknown> | null;
    revokedSessionsCount?: number;
    deactivatedDevicesCount?: number;
    actorFound?: boolean;
    studentFound?: boolean;
    lockedStudentFound?: boolean;
}

function createDeleteTestHarness(state: MockStudentState = {}) {
    const actorRow = state.actorFound === false ? null : { id: 900 };
    const studentRow =
        state.studentFound === false
            ? null
            : {
                id: state.id ?? 42,
                uuid: state.uuid ?? 'stu-uuid-42',
                name: state.name ?? 'أحمد محمد',
                code: state.code ?? 2200042,
                isActive: state.isActive ?? true,
                lastLoginAt: state.lastLoginAt ?? null,
                deletedAt: state.deletedAt ?? null,
            };

    const lockedStudentRow =
        state.lockedStudentFound === false ? null : studentRow;

    const tx: any = {
        $executeRawUnsafe: jest.fn().mockResolvedValue(1),
        user: {
            findFirst: jest.fn().mockImplementation((args: any) => {
                const where = args?.where ?? {};
                // Actor lookup (has uuid without userType)
                if (where.uuid && !where.userType) {
                    return Promise.resolve(actorRow);
                }
                // Locked student re-read by id
                if (where.id !== undefined) {
                    return Promise.resolve(lockedStudentRow);
                }
                // Initial student lookup by uuid + userType: 'STUDENT'
                return Promise.resolve(studentRow);
            }),
            update: jest.fn().mockResolvedValue({}),
        },
        studentAccessPeriod: {
            findFirst: jest.fn().mockImplementation((args: any) => {
                if (args?.where?.periodType === 'PAID') {
                    return Promise.resolve(state.activePaidPeriod ?? null);
                }
                if (args?.where?.periodType === 'TRIAL') {
                    return Promise.resolve(state.activeTrialPeriod ?? null);
                }
                return Promise.resolve(null);
            }),
            findMany: jest
                .fn()
                .mockResolvedValue(
                    state.trialPeriods ??
                    (state.activeTrialPeriod ? [{ id: state.activeTrialPeriod.id }] : []),
                ),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        activationCode: {
            count: jest.fn().mockResolvedValue(state.consumedCodesCount ?? 0),
        },
        studentLessonResult: {
            count: jest.fn().mockResolvedValue(state.quizResultsCount ?? 0),
        },
        studentLessonProgress: {
            count: jest.fn().mockResolvedValue(state.completedLessonsCount ?? 0),
        },
        studentAnswer: {
            count: jest.fn().mockResolvedValue(state.answersCount ?? 0),
        },
        parentStudent: {
            count: jest.fn().mockResolvedValue(state.linkedParentsCount ?? 0),
            findMany: jest.fn().mockResolvedValue(state.parentLinks ?? []),
            updateMany: jest.fn().mockResolvedValue({ count: (state.parentLinks ?? []).length }),
        },
        studentEnrollment: {
            findMany: jest.fn().mockResolvedValue(state.enrollments ?? [{ id: 101 }]),
            updateMany: jest
                .fn()
                .mockResolvedValue({ count: (state.enrollments ?? [{ id: 101 }]).length }),
            update: jest.fn().mockResolvedValue({}),
        },
        authSession: {
            updateMany: jest
                .fn()
                .mockResolvedValue({ count: state.revokedSessionsCount ?? 0 }),
        },
        userDevice: {
            findMany: jest
                .fn()
                .mockResolvedValue(
                    state.activeDevices ??
                    (state.deactivatedDevicesCount
                        ? Array.from({ length: state.deactivatedDevicesCount }, (_, i) => ({
                            id: 700 + i,
                        }))
                        : []),
                ),
            updateMany: jest
                .fn()
                .mockResolvedValue({ count: state.deactivatedDevicesCount ?? 0 }),
        },
        auditLog: {
            findFirst: jest
                .fn()
                .mockResolvedValue(
                    state.lastDeleteLogMetadata !== undefined ||
                        state.lastDeleteLogOldValues !== undefined
                        ? {
                            oldValues: state.lastDeleteLogOldValues ?? null,
                            metadata: state.lastDeleteLogMetadata ?? null,
                        }
                        : null,
                ),
            create: jest.fn().mockResolvedValue({ id: 1 }),
        },
    };

    const prisma: any = {
        ...tx,
        $transaction: jest
            .fn()
            .mockImplementation(async (cb: (client: any) => Promise<any>) => cb(tx)),
    };

    const service = new StudentsService(prisma, {} as any, {} as any);
    const controller = new StudentsController(service);

    return { service, controller, prisma, tx, studentRow };
}

describe('StudentsService Safe Soft Delete & Restore', () => {
    describe('getDeletePreview', () => {
        it('returns SAFE_DIRECT for a clean student with no login, activity, or paid subscription', async () => {
            const trialExp = new Date('2026-12-20T00:00:00.000Z');
            const { service } = createDeleteTestHarness({
                activeTrialPeriod: { id: 7, expiresAt: trialExp },
                linkedParentsCount: 1,
            });

            const preview = await service.getDeletePreview('stu-uuid-42', 10);

            expect(preview).toEqual({
                tier: 'SAFE_DIRECT',
                canDelete: true,
                requiresConfirmation: false,
                blockReason: null,
                studentUuid: 'stu-uuid-42',
                studentName: 'أحمد محمد',
                studentCode: 2200042,
                hasLoggedIn: false,
                lastLoginAt: null,
                completedLessonsCount: 0,
                quizResultsCount: 0,
                answersCount: 0,
                linkedParentsCount: 1,
                hasActivePaidSubscription: false,
                activePaidExpiresAt: null,
                hasPastPaidCode: false,
                activeTrialExpiresAt: trialExp,
            });
        });

        it('returns REQUIRES_CONFIRMATION when student has logged in or has academic/code activity', async () => {
            const loginAt = new Date('2026-11-10T10:00:00.000Z');
            const { service } = createDeleteTestHarness({
                lastLoginAt: loginAt,
                completedLessonsCount: 3,
                quizResultsCount: 2,
                answersCount: 14,
                consumedCodesCount: 1,
            });

            const preview = await service.getDeletePreview('stu-uuid-42', 10);

            expect(preview.tier).toBe('REQUIRES_CONFIRMATION');
            expect(preview.canDelete).toBe(true);
            expect(preview.requiresConfirmation).toBe(true);
            expect(preview.blockReason).toBeNull();
            expect(preview.hasLoggedIn).toBe(true);
            expect(preview.hasPastPaidCode).toBe(true);
            expect(preview.quizResultsCount).toBe(2);
            expect(preview.completedLessonsCount).toBe(3);
            expect(preview.answersCount).toBe(14);
        });

        it('returns BLOCKED_ACTIVE_PAID when student has an active PAID period', async () => {
            const paidExp = new Date('2027-06-01T00:00:00.000Z');
            const { service } = createDeleteTestHarness({
                activePaidPeriod: { id: 99, expiresAt: paidExp },
                consumedCodesCount: 1,
            });

            const preview = await service.getDeletePreview('stu-uuid-42', 10);

            expect(preview.tier).toBe('BLOCKED_ACTIVE_PAID');
            expect(preview.canDelete).toBe(false);
            expect(preview.requiresConfirmation).toBe(false);
            expect(preview.blockReason).toBe('STUDENT_HAS_ACTIVE_PAID_SUBSCRIPTION');
            expect(preview.hasActivePaidSubscription).toBe(true);
            expect(preview.activePaidExpiresAt).toEqual(paidExp);
        });

        it('throws NotFoundException when student does not exist in school', async () => {
            const { service } = createDeleteTestHarness({ studentFound: false });

            await expect(service.getDeletePreview('missing-uuid', 10)).rejects.toThrow(
                NotFoundException,
            );
        });
    });

    describe('deleteStudent', () => {
        it('soft-deletes a SAFE_DIRECT student atomically with unified timestamp, advisory lock, session/device revocation, trial end, and audit log', async () => {
            const { service, tx } = createDeleteTestHarness({
                enrollments: [{ id: 101 }, { id: 102 }],
                parentLinks: [{ id: 201 }],
                activeTrialPeriod: { id: 301, expiresAt: new Date('2026-12-25T00:00:00.000Z') },
                revokedSessionsCount: 2,
                deactivatedDevicesCount: 1,
            });

            const res = await service.deleteStudent(
                'stu-uuid-42',
                10,
                'admin-uuid-1',
                { reason: '  خطأ في الاستيراد  ' },
            );

            expect(res.success).toBe(true);
            expect(res.tier).toBe('SAFE_DIRECT');
            expect(res.revokedSessionsCount).toBe(2);
            expect(res.unlinkedParentsCount).toBe(1);

            // Advisory lock on (schoolId, studentId)
            expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
                'SELECT pg_advisory_xact_lock($1::int4, $2::int4)',
                10,
                42,
            );

            // Unified deletedAt across User, StudentEnrollment, ParentStudent
            const userUpdateData = tx.user.update.mock.calls[0][0].data;
            const enrollmentUpdateData = tx.studentEnrollment.updateMany.mock.calls[0][0].data;
            const parentLinkUpdateData = tx.parentStudent.updateMany.mock.calls[0][0].data;

            expect(userUpdateData.isDeleted).toBe(true);
            expect(userUpdateData.isActive).toBe(false);
            expect(userUpdateData.deletedAt).toBeInstanceOf(Date);
            expect(enrollmentUpdateData.deletedAt).toEqual(userUpdateData.deletedAt);
            expect(enrollmentUpdateData.isCurrent).toBe(false);
            expect(parentLinkUpdateData.deletedAt).toEqual(userUpdateData.deletedAt);

            // Sessions revoked with ADMIN_REVOKE + exact active devices deactivated
            expect(tx.authSession.updateMany).toHaveBeenCalledWith({
                where: { userId: 42, revokedAt: null },
                data: {
                    revokedAt: userUpdateData.deletedAt,
                    revokeReason: 'ADMIN_REVOKE',
                },
            });
            expect(tx.userDevice.updateMany).toHaveBeenCalledWith({
                where: { id: { in: [700] } },
                data: { isActive: false },
            });
            // Lock-hierarchy guarantee (user_devices before auth_sessions)
            expect(tx.userDevice.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
                tx.authSession.updateMany.mock.invocationCallOrder[0],
            );

            // Active trial ended early
            expect(tx.studentAccessPeriod.updateMany).toHaveBeenCalledWith({
                where: { id: { in: [301] } },
                data: { endedEarlyAt: userUpdateData.deletedAt },
            });

            // AuditLog recorded with trimmed reason and affected IDs (including deactivatedDeviceIds)
            expect(tx.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    actorUserId: 900,
                    schoolId: 10,
                    entityType: 'STUDENT',
                    entityId: 'stu-uuid-42',
                    action: 'STUDENT_SOFT_DELETE',
                    metadata: expect.objectContaining({
                        tier: 'SAFE_DIRECT',
                        reason: 'خطأ في الاستيراد',
                        deletedEnrollmentIds: [101, 102],
                        deletedParentLinkIds: [201],
                        endedTrialPeriodIds: [301],
                        deactivatedDeviceIds: [700],
                        revokedSessionsCount: 2,
                        deactivatedDevicesCount: 1,
                    }),
                }),
            });
        });

        it('rejects deletion with 409 Conflict when student has an active PAID subscription', async () => {
            const { service, tx } = createDeleteTestHarness({
                activePaidPeriod: { id: 88, expiresAt: new Date('2027-01-01T00:00:00.000Z') },
            });

            await expect(
                service.deleteStudent('stu-uuid-42', 10, 'admin-uuid-1', {
                    confirmWithActivity: true,
                }),
            ).rejects.toThrow(ConflictException);

            expect(tx.user.update).not.toHaveBeenCalled();
            expect(tx.auditLog.create).not.toHaveBeenCalled();
        });

        it('rejects REQUIRES_CONFIRMATION student with 400 BadRequest when confirmWithActivity is not true', async () => {
            const { service, tx } = createDeleteTestHarness({
                quizResultsCount: 3,
            });

            await expect(
                service.deleteStudent('stu-uuid-42', 10, 'admin-uuid-1', {}),
            ).rejects.toThrow(BadRequestException);

            expect(tx.user.update).not.toHaveBeenCalled();
        });

        it('allows REQUIRES_CONFIRMATION student when confirmWithActivity is true', async () => {
            const { service, tx } = createDeleteTestHarness({
                quizResultsCount: 3,
                lastLoginAt: new Date('2026-11-15T08:00:00.000Z'),
            });

            const res = await service.deleteStudent('stu-uuid-42', 10, 'admin-uuid-1', {
                confirmWithActivity: true,
                reason: 'حساب مكرر',
            });

            expect(res.success).toBe(true);
            expect(res.tier).toBe('REQUIRES_CONFIRMATION');
            expect(tx.user.update).toHaveBeenCalledTimes(1);
            expect(tx.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    action: 'STUDENT_SOFT_DELETE',
                    metadata: expect.objectContaining({
                        tier: 'REQUIRES_CONFIRMATION',
                        confirmWithActivity: true,
                        reason: 'حساب مكرر',
                    }),
                }),
            });
        });

        it('throws ForbiddenException when actor is missing or belongs to another school', async () => {
            const { service } = createDeleteTestHarness({ actorFound: false });

            await expect(
                service.deleteStudent('stu-uuid-42', 10, 'other-admin-uuid', {}),
            ).rejects.toThrow(ForbiddenException);

            await expect(
                service.deleteStudent('stu-uuid-42', 10, '', {}),
            ).rejects.toThrow(ForbiddenException);
        });
    });

    describe('restoreStudent', () => {
        it('restores soft-deleted student, matching enrollments, non-deleted parent links, deactivated devices, and remaining trial period while skipping deleted sections', async () => {
            const deletedAt = new Date('2026-12-01T12:00:00.000Z');
            const { service, tx } = createDeleteTestHarness({
                deletedAt,
                parentLinks: [{ id: 501 }],
                trialPeriods: [{ id: 601 }],
                activeDevices: [{ id: 701 }],
                lastDeleteLogMetadata: { deactivatedDeviceIds: [701] },
            });

            tx.studentEnrollment.findMany.mockResolvedValue([
                {
                    id: 11,
                    status: 'ACTIVE',
                    year: { isCurrent: true, isDeleted: false },
                    grade: { isActive: true, isDeleted: false },
                    section: { isActive: true, isDeleted: false },
                },
                {
                    id: 12,
                    status: 'PROMOTED',
                    year: { isCurrent: false, isDeleted: false },
                    grade: { isActive: true, isDeleted: false },
                    section: { isActive: true, isDeleted: false },
                },
                {
                    id: 13,
                    status: 'DROPPED',
                    year: { isCurrent: true, isDeleted: false },
                    grade: { isActive: true, isDeleted: false },
                    section: { isActive: true, isDeleted: false },
                },
                {
                    id: 14,
                    status: 'ACTIVE',
                    year: { isCurrent: true, isDeleted: false },
                    grade: { isActive: true, isDeleted: false },
                    section: { isActive: false, isDeleted: true },
                },
            ]);

            const res = await service.restoreStudent('stu-uuid-42', 10, 'admin-uuid-1');

            expect(res).toEqual({
                success: true,
                uuid: 'stu-uuid-42',
                restoredEnrollmentsCount: 3,
                restoredCurrentEnrollment: true,
                needsReEnrollment: false,
                restoredParentLinksCount: 1,
                restoredDevicesCount: 1,
                restoredTrialPeriodsCount: 1,
            });

            expect(tx.user.update).toHaveBeenCalledWith({
                where: { id: 42 },
                data: { isDeleted: false, deletedAt: null, isActive: true },
            });

            expect(tx.studentEnrollment.update).toHaveBeenCalledTimes(3);
            expect(tx.studentEnrollment.update).toHaveBeenNthCalledWith(1, {
                where: { id: 11 },
                data: { isDeleted: false, deletedAt: null, isCurrent: true },
            });
            expect(tx.studentEnrollment.update).toHaveBeenNthCalledWith(2, {
                where: { id: 12 },
                data: { isDeleted: false, deletedAt: null, isCurrent: false },
            });
            expect(tx.studentEnrollment.update).toHaveBeenNthCalledWith(3, {
                where: { id: 13 },
                data: { isDeleted: false, deletedAt: null, isCurrent: false },
            });

            expect(tx.parentStudent.updateMany).toHaveBeenCalledWith({
                where: { id: { in: [501] } },
                data: { isDeleted: false, deletedAt: null },
            });

            expect(tx.userDevice.updateMany).toHaveBeenCalledWith({
                where: { id: { in: [701] } },
                data: { isActive: true },
            });

            expect(tx.studentAccessPeriod.updateMany).toHaveBeenCalledWith({
                where: { id: { in: [601] } },
                data: { endedEarlyAt: null },
            });

            expect(tx.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    actorUserId: 900,
                    schoolId: 10,
                    entityType: 'STUDENT',
                    entityId: 'stu-uuid-42',
                    action: 'STUDENT_RESTORE',
                    metadata: {
                        restoredEnrollmentIds: [11, 12, 13],
                        skippedDeletedTargetEnrollmentIds: [14],
                        restoredCurrentEnrollmentId: 11,
                        restoredParentLinkIds: [501],
                        restoredDeviceIds: [701],
                        restoredTrialPeriodIds: [601],
                    },
                }),
            });
        });

        it('throws NotFoundException when deleted student does not exist', async () => {
            const { service } = createDeleteTestHarness({ studentFound: false });

            await expect(
                service.restoreStudent('stu-uuid-42', 10, 'admin-uuid-1'),
            ).rejects.toThrow(NotFoundException);
        });

        it('preserves oldValues.isActive=false and reports needsReEnrollment when current section was deleted or deactivated', async () => {
            const deletedAt = new Date('2026-12-01T12:00:00.000Z');
            const { service, tx } = createDeleteTestHarness({
                deletedAt,
                lastDeleteLogOldValues: { isActive: false },
                lastDeleteLogMetadata: { deactivatedDeviceIds: [] },
            });

            tx.studentEnrollment.findMany.mockResolvedValue([
                {
                    id: 21,
                    status: 'ACTIVE',
                    year: { isCurrent: true, isDeleted: false },
                    grade: { isActive: true, isDeleted: false },
                    section: { isActive: false, isDeleted: false },
                },
            ]);

            const res = await service.restoreStudent('stu-uuid-42', 10, 'admin-uuid-1');

            expect(res).toEqual({
                success: true,
                uuid: 'stu-uuid-42',
                restoredEnrollmentsCount: 0,
                restoredCurrentEnrollment: false,
                needsReEnrollment: true,
                restoredParentLinksCount: 0,
                restoredDevicesCount: 0,
                restoredTrialPeriodsCount: 0,
            });

            expect(tx.user.update).toHaveBeenCalledWith({
                where: { id: 42 },
                data: { isDeleted: false, deletedAt: null, isActive: false },
            });
            expect(tx.studentEnrollment.update).not.toHaveBeenCalled();
            expect(tx.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    action: 'STUDENT_RESTORE',
                    newValues: { isDeleted: false, deletedAt: null, isActive: false },
                    metadata: expect.objectContaining({
                        skippedDeletedTargetEnrollmentIds: [21],
                        restoredCurrentEnrollmentId: null,
                    }),
                }),
            });
        });
    });

    describe('StudentSubscriptionService.activateCode TOCTOU guard', () => {
        it('rejects with NotFoundException and does not touch ActivationCode when student was soft-deleted before lock acquisition', async () => {
            const txMock: any = {
                $executeRawUnsafe: jest.fn().mockResolvedValue(1),
                user: {
                    findFirst: jest.fn().mockResolvedValue(null),
                },
                studentAccessPeriod: { findFirst: jest.fn() },
                activationCode: { findFirst: jest.fn() },
            };
            const prismaMock: any = {
                user: {
                    findFirst: jest.fn().mockResolvedValue({ id: 42, uuid: 'stu-uuid-42' }),
                },
                $transaction: jest.fn().mockImplementation(async (cb: any) => cb(txMock)),
            };

            const subService = new StudentSubscriptionService(
                prismaMock,
                {
                    computeRequestHash: jest.fn(),
                    acquireOrReturn: jest.fn().mockResolvedValue(null),
                    markCompletedTx: jest.fn(),
                    markFailedBusiness: jest.fn(),
                    markFailedTransient: jest.fn(),
                } as any,
                { computeAllVersionHashes: jest.fn() } as any,
            );

            await expect(
                subService.activateCode(10, 'stu-uuid-42', { code: 'ABCD-EFGH' }),
            ).rejects.toThrow(NotFoundException);

            expect(txMock.$executeRawUnsafe).toHaveBeenCalledWith(
                'SELECT pg_advisory_xact_lock($1::int4, $2::int4)',
                10,
                42,
            );
            expect(txMock.user.findFirst).toHaveBeenCalledWith({
                where: {
                    id: 42,
                    schoolId: 10,
                    userType: 'STUDENT',
                    isDeleted: false,
                    isActive: true,
                },
                select: { id: true },
            });
            expect(txMock.activationCode.findFirst).not.toHaveBeenCalled();
        });
    });

    describe('StudentsController delegation', () => {
        it('delegates getDeletePreview, deleteStudent, and restoreStudent with schoolContext and actor sub', async () => {
            const { controller, service } = createDeleteTestHarness();
            const previewSpy = jest
                .spyOn(service, 'getDeletePreview')
                .mockResolvedValue({ tier: 'SAFE_DIRECT' } as any);
            const deleteSpy = jest
                .spyOn(service, 'deleteStudent')
                .mockResolvedValue({ success: true } as any);
            const restoreSpy = jest
                .spyOn(service, 'restoreStudent')
                .mockResolvedValue({ success: true } as any);

            const req = { schoolContext: { id: 7 }, user: { sub: 'admin-sub-1' } };

            await controller.getDeletePreview(req, 'stu-1');
            expect(previewSpy).toHaveBeenCalledWith('stu-1', 7);

            await controller.deleteStudent(req, 'stu-1', { confirmWithActivity: true, reason: 'test' });
            expect(deleteSpy).toHaveBeenCalledWith('stu-1', 7, 'admin-sub-1', {
                confirmWithActivity: true,
                reason: 'test',
            });

            await controller.restoreStudent(req, 'stu-1');
            expect(restoreSpy).toHaveBeenCalledWith('stu-1', 7, 'admin-sub-1');
        });
    });
});
