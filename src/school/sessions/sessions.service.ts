// src/school/sessions/sessions.service.ts



import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { sha256, randomToken, safeTimingEqualHex } from '../auth/utils/crypto.util';
import { SCHOOL_AUTH_JWT, SCHOOL_AUTH_ERRORS } from '../auth/constants';
import { SCHOOL_PAYLOAD_SELECT, SchoolPayloadRow } from '../auth/school-payload.util';

type DeviceUpsertInput = {
    userId: number;
    deviceFingerprint: string;
    deviceType: 'ANDROID' | 'IOS' | 'WEB';
    pushToken?: string;
};

type LockedDeviceRow = {
    id: number;
    uuid: string;
    userId: number;
    deviceFingerprint: string;
    isActive: boolean;
};

@Injectable()
export class SessionsService {
    constructor(private readonly prisma: PrismaService) { }

    async upsertDevice(
        input: DeviceUpsertInput,
        tx?: Prisma.TransactionClient,
    ) {
        const now = new Date();
        // Audit L-01: تطبيع السلاسل الفارغة إلى undefined لمنع كتابة "" في push_token
        const normalizedPushToken =
            typeof input.pushToken === 'string'
                ? input.pushToken.trim() || undefined
                : input.pushToken;
        const runner = async (db: Prisma.TransactionClient | PrismaService) => {
            // المسار الحقيقي على PostgreSQL: إدراج آمن عند الغياب + قفل FOR UPDATE قبل أي فحص أو تحديث
            if (typeof db.$queryRaw === 'function') {
                const insertedUuid = randomUUID();
                await db.$queryRaw`
                    INSERT INTO user_devices (
                        uuid,
                        user_id,
                        device_fingerprint,
                        device_type,
                        push_token,
                        last_seen_at,
                        is_active
                    )
                    VALUES (
                        ${insertedUuid},
                        ${input.userId},
                        ${input.deviceFingerprint},
                        ${input.deviceType}::"DeviceType",
                        ${normalizedPushToken ?? null},
                        ${now},
                        true
                    )
                    ON CONFLICT (user_id, device_fingerprint) DO NOTHING
                `;

                const rows = await db.$queryRaw<LockedDeviceRow[]>`
                    SELECT
                        id,
                        uuid,
                        user_id AS "userId",
                        device_fingerprint AS "deviceFingerprint",
                        is_active AS "isActive"
                    FROM user_devices
                    WHERE user_id = ${input.userId}
                      AND device_fingerprint = ${input.deviceFingerprint}
                    FOR UPDATE
                `;

                const locked = rows[0];
                // SEC-AUTH-06: لا تلمس lastSeenAt أو pushToken ولا تُعد تفعيل جهاز معطّل إدارياً
                if (!locked || !locked.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
                }

                await db.userDevice.update({
                    where: { id: locked.id },
                    data: {
                        deviceType: input.deviceType as any,
                        ...(normalizedPushToken !== undefined
                            ? { pushToken: normalizedPushToken }
                            : {}),
                        lastSeenAt: now,
                    },
                });

                return {
                    id: locked.id,
                    uuid: locked.uuid,
                    userId: locked.userId,
                    deviceFingerprint: locked.deviceFingerprint,
                };
            }

            // مسار اختبارات الوحدة البسيطة بدون $queryRaw: فحص ثم تحديث مشروط بـ isActive: true
            const existing = await db.userDevice.findUnique({
                where: {
                    userId_deviceFingerprint: {
                        userId: input.userId,
                        deviceFingerprint: input.deviceFingerprint,
                    },
                },
                select: {
                    id: true,
                    uuid: true,
                    userId: true,
                    deviceFingerprint: true,
                    isActive: true,
                },
            });

            if (existing) {
                if (!existing.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
                }
                if (typeof db.userDevice.updateMany === 'function') {
                    const updated = await db.userDevice.updateMany({
                        where: { id: existing.id, isActive: true },
                        data: {
                            deviceType: input.deviceType as any,
                            ...(input.pushToken !== undefined
                                ? { pushToken: input.pushToken }
                                : {}),
                            lastSeenAt: now,
                        },
                    });
                    if (updated.count !== 1) {
                        throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
                    }
                    return {
                        id: existing.id,
                        uuid: existing.uuid,
                        userId: existing.userId,
                        deviceFingerprint: existing.deviceFingerprint,
                    };
                }
            }

            const device = await db.userDevice.upsert({
                where: {
                    userId_deviceFingerprint: {
                        userId: input.userId,
                        deviceFingerprint: input.deviceFingerprint,
                    },
                },
                create: {
                    userId: input.userId,
                    deviceFingerprint: input.deviceFingerprint,
                    deviceType: input.deviceType as any,
                    pushToken: normalizedPushToken ?? null,
                    lastSeenAt: now,
                    isActive: true,
                },
                update: {
                    deviceType: input.deviceType as any,
                    ...(normalizedPushToken !== undefined
                        ? { pushToken: normalizedPushToken }
                        : {}),
                    lastSeenAt: now,
                },
                select: {
                    id: true,
                    uuid: true,
                    userId: true,
                    deviceFingerprint: true,
                    isActive: true,
                },
            });

            if (!device.isActive) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
            }

            return {
                id: device.id,
                uuid: device.uuid,
                userId: device.userId,
                deviceFingerprint: device.deviceFingerprint,
            };
        };

        if (tx) {
            return runner(tx);
        }
        if (
            typeof this.prisma.$transaction === 'function' &&
            typeof this.prisma.$queryRaw === 'function'
        ) {
            return this.prisma.$transaction((innerTx) => runner(innerTx));
        }
        return runner(this.prisma);
    }

    async createSession(
        params: {
            userId: number;
            schoolId: number | null;
            deviceId: number | null;
            refreshTokenPlain: string;
            refreshTokenTtlSec?: number;
        },
        tx?: Prisma.TransactionClient,
    ) {
        const db = tx ?? this.prisma;
        const now = new Date();
        const ttlSec = params.refreshTokenTtlSec ?? SCHOOL_AUTH_JWT.refreshTokenTtlSec;
        const expiresAt = new Date(now.getTime() + ttlSec * 1000);

        const refreshTokenHash = sha256(params.refreshTokenPlain);

        const session = await db.authSession.create({
            data: {
                userId: params.userId,
                schoolId: params.schoolId,
                deviceId: params.deviceId,
                refreshTokenHash,
                createdAt: now,
                lastSeenAt: now,
                expiresAt,
                revokedAt: null,
                revokeReason: null,
            },
            select: {
                uuid: true,
                expiresAt: true,
            },
        });

        return session;
    }

    /**
     * SEC-AUTH-06: تنفيذ التحقق وقفل الجهاز (FOR UPDATE) وإصدار الجلسة داخل معاملة ذرية واحدة
     * لمنع إصدار جلسة لجهاز عُطّل إدارياً أثناء تسجيل الدخول.
     */
    async upsertDeviceAndCreateSession(params: {
        userId: number;
        schoolId: number | null;
        deviceFingerprint: string;
        deviceType: 'ANDROID' | 'IOS' | 'WEB';
        pushToken?: string;
        refreshTokenPlain: string;
        expectedPasswordHash?: string;
    }) {
        const runInTx = async (tx?: Prisma.TransactionClient) => {
            const db = tx ?? this.prisma;
            if (typeof db.user?.findFirst === 'function') {
                const freshUser = await db.user.findFirst({
                    where: { id: params.userId, isDeleted: false },
                    select: { id: true, isActive: true },
                });
                if (!freshUser) {
                    throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.INVALID_CREDENTIALS);
                }
                if (!freshUser.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
                }
            }

            const device = await this.upsertDevice(
                {
                    userId: params.userId,
                    deviceFingerprint: params.deviceFingerprint,
                    deviceType: params.deviceType,
                    pushToken: params.pushToken,
                },
                tx,
            );

            // Audit M-04: التحقق من عدم تغيّر passwordHash أثناء معاملة إنشاء الجلسة (منع سباق login vs changePassword)
            if (params.expectedPasswordHash && db.user && typeof db.user.findUnique === 'function') {
                const currentUser = await db.user.findUnique({
                    where: { id: params.userId },
                    select: { passwordHash: true, isActive: true },
                });
                if (
                    !currentUser ||
                    !currentUser.isActive ||
                    currentUser.passwordHash !== params.expectedPasswordHash
                ) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION);
                }
            }

            const session = await this.createSession(
                {
                    userId: params.userId,
                    schoolId: params.schoolId,
                    deviceId: device.id,
                    refreshTokenPlain: params.refreshTokenPlain,
                },
                tx,
            );
            return { device, session };
        };

        if (typeof this.prisma.$transaction === 'function') {
            return this.prisma.$transaction((tx) => runInTx(tx));
        }
        return runInTx(undefined);
    }

    /**
     * SRS-WEB-001 v1.2 §3.3 (T-BE-05 / T-BE-06):
     * إنشاء جلسة ويب على الجهاز الافتراضي الوحيد (`web:portal`, `deviceType='WEB'`)
     * مع فرض سقف الجلسات النشطة المتزامنة للويب فقط (`CONCURRENT_SESSION_LIMIT`).
     *
     * ترتيب الأقفال خالٍ من الجمود (Deadlock-Free) ومطابق لـ `validateAndRotateRefresh`:
     *   1. `user_devices` (`web:portal`) `FOR UPDATE` (يعمل كقفل تسلسلي لكل عمليات دخول الويب لنفس المستخدم)
     *   2. `auth_sessions` الخاصة بهذا الجهاز `FOR UPDATE`
     * لا يمس أي جلسة من نوع `ANDROID` أو `IOS`.
     */
    async createWebSessionWithCap(params: {
        userId: number;
        schoolId: number;
        canonicalDeviceFingerprint: string;
        refreshTokenPlain: string;
        refreshTokenTtlSec: number;
        maxConcurrentSessions: number;
        expectedPasswordHash?: string;
    }) {
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            const freshUser = await tx.user.findFirst({
                where: { id: params.userId, isDeleted: false },
                select: { id: true, isActive: true, passwordHash: true },
            });
            if (!freshUser) {
                throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.INVALID_CREDENTIALS);
            }
            if (!freshUser.isActive) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
            }

            // 1) إدراج آمن + قفل صف `web:portal` أولاً لمنع السباق والجمود
            const insertedUuid = randomUUID();
            await tx.$queryRaw`
                INSERT INTO user_devices (
                    uuid,
                    user_id,
                    device_fingerprint,
                    device_type,
                    push_token,
                    last_seen_at,
                    is_active
                )
                VALUES (
                    ${insertedUuid},
                    ${params.userId},
                    ${params.canonicalDeviceFingerprint},
                    'WEB'::"DeviceType",
                    NULL,
                    ${now},
                    true
                )
                ON CONFLICT (user_id, device_fingerprint) DO NOTHING
            `;

            const lockedRows = await tx.$queryRaw<LockedDeviceRow[]>`
                SELECT
                    id,
                    uuid,
                    user_id AS "userId",
                    device_fingerprint AS "deviceFingerprint",
                    is_active AS "isActive"
                FROM user_devices
                WHERE user_id = ${params.userId}
                  AND device_fingerprint = ${params.canonicalDeviceFingerprint}
                FOR UPDATE
            `;
            const lockedDevice = lockedRows[0];
            if (!lockedDevice || !lockedDevice.isActive) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
            }

            // التحقق من عدم تغيّر passwordHash أثناء المعاملة (Audit M-04)
            if (
                params.expectedPasswordHash &&
                freshUser.passwordHash !== params.expectedPasswordHash
            ) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION);
            }

            await tx.userDevice.update({
                where: { id: lockedDevice.id },
                data: {
                    deviceType: 'WEB' as any,
                    lastSeenAt: now,
                },
            });

            // 2) إنشاء الجلسة الجديدة
            const session = await this.createSession(
                {
                    userId: params.userId,
                    schoolId: params.schoolId,
                    deviceId: lockedDevice.id,
                    refreshTokenPlain: params.refreshTokenPlain,
                    refreshTokenTtlSec: params.refreshTokenTtlSec,
                },
                tx,
            );

            // 3) قفل وجلب جلسات الويب النشطة لهذا الجهاز مرتبة من الأحدث للأقدم
            const activeWebSessions = await tx.$queryRaw<Array<{ id: number; uuid: string }>>`
                SELECT id, uuid
                FROM auth_sessions
                WHERE user_id = ${params.userId}
                  AND device_id = ${lockedDevice.id}
                  AND revoked_at IS NULL
                  AND expires_at > ${now}
                ORDER BY COALESCE(last_seen_at, created_at) DESC, id DESC
                FOR UPDATE
            `;

            const cap = Math.max(1, params.maxConcurrentSessions);
            const toRevokeIds = activeWebSessions.slice(cap).map((r) => r.id);

            if (toRevokeIds.length > 0) {
                await tx.authSession.updateMany({
                    where: {
                        id: { in: toRevokeIds },
                        revokedAt: null,
                    },
                    data: {
                        revokedAt: now,
                        revokeReason: 'CONCURRENT_SESSION_LIMIT' as any,
                    },
                });
            }

            return {
                device: {
                    id: lockedDevice.id,
                    uuid: lockedDevice.uuid,
                    userId: lockedDevice.userId,
                    deviceFingerprint: lockedDevice.deviceFingerprint,
                },
                session,
                evictedCount: toRevokeIds.length,
            };
        });
    }

    async listActiveWebSessions(
        userId: number,
        canonicalDeviceFingerprint: string,
        currentSessionUuid: string,
    ) {
        const now = new Date();
        const rows = await this.prisma.authSession.findMany({
            where: {
                userId,
                revokedAt: null,
                expiresAt: { gt: now },
                device: {
                    deviceFingerprint: canonicalDeviceFingerprint,
                    deviceType: 'WEB' as any,
                },
            },
            orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
            select: {
                uuid: true,
                createdAt: true,
                lastSeenAt: true,
                expiresAt: true,
            },
        });

        return rows.map((r) => ({
            uuid: r.uuid,
            createdAt: r.createdAt,
            lastSeenAt: r.lastSeenAt,
            expiresAt: r.expiresAt,
            isCurrent: r.uuid === currentSessionUuid,
        }));
    }

    async revokeWebSessionByUuid(
        userId: number,
        canonicalDeviceFingerprint: string,
        sessionUuid: string,
    ) {
        const session = await this.prisma.authSession.findFirst({
            where: {
                uuid: sessionUuid,
                userId,
                device: {
                    deviceFingerprint: canonicalDeviceFingerprint,
                    deviceType: 'WEB' as any,
                },
            },
            select: { uuid: true },
        });
        if (!session) {
            throw new NotFoundException(SCHOOL_AUTH_ERRORS.SESSION_NOT_FOUND);
        }
        return this.revokeSession({ sessionUuid: session.uuid, reason: 'LOGOUT' });
    }

    async revokeAllWebSessions(
        userId: number,
        schoolId: number | null,
        canonicalDeviceFingerprint: string,
        reason: 'LOGOUT' | 'PASSWORD_CHANGED' | 'ADMIN_REVOKE' = 'LOGOUT',
    ) {
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            const devRows = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT id
                FROM user_devices
                WHERE user_id = ${userId}
                  AND device_fingerprint = ${canonicalDeviceFingerprint}
                FOR UPDATE
            `;
            if (devRows.length === 0) {
                return { success: true, revokedCount: 0 };
            }
            const res = await tx.authSession.updateMany({
                where: {
                    userId,
                    deviceId: devRows[0].id,
                    ...(schoolId !== null ? { schoolId } : {}),
                    revokedAt: null,
                },
                data: {
                    revokedAt: now,
                    revokeReason: reason as any,
                },
            });
            return { success: true, revokedCount: res.count };
        });
    }

    async validateAndRotateRefresh(params: {
        sessionUuid: string;
        refreshTokenPlain: string;
        deviceFingerprint: string;
        deviceType: 'ANDROID' | 'IOS' | 'WEB';
        pushToken?: string;
        refreshTokenTtlSec?: number;
        includeRevokeReason?: boolean;
        expectedSchoolId?: number;
    }) {
        const runInTx = async (db: Prisma.TransactionClient | PrismaService) => {
            type LockedSessionRow = {
                id: number;
                uuid: string;
                userId: number;
                schoolId: number | null;
                deviceId: number | null;
                refreshTokenHash: string;
                expiresAt: Date;
                revokedAt: Date | null;
                revokeReason?: string | null;
            };
            type LockedDeviceState = {
                id?: number;
                deviceFingerprint: string;
                isActive: boolean;
            };

            let session: LockedSessionRow | null = null;
            let preLockedDevice: LockedDeviceState | null = null;

            if (typeof db.$queryRaw === 'function') {
                // ترتيب قفل صارم خالٍ من الجمود (Deadlock-Free): user_devices أولاً ثم auth_sessions
                // MULTI-ACCOUNT-ARCH-001 (P1-3): حتى لو كانت deviceId == null نقفل صف user_devices المطابق (إن وُجد) قبل auth_sessions
                const initialSession = await db.authSession.findUnique({
                    where: { uuid: params.sessionUuid },
                    select: { userId: true, deviceId: true },
                });
                if (!initialSession) {
                    // Audit H-01: استجابة موحّدة 403 دون 404 ودون كشف وجود الجلسة
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
                }

                if (initialSession.deviceId != null) {
                    const preDeviceRows = await db.$queryRaw<
                        Array<{ id: number; deviceFingerprint: string; isActive: boolean }>
                    >`
                        SELECT
                            id,
                            device_fingerprint AS "deviceFingerprint",
                            is_active AS "isActive"
                        FROM user_devices
                        WHERE id = ${initialSession.deviceId}
                        FOR UPDATE
                    `;
                    preLockedDevice = preDeviceRows[0] ?? null;
                } else {
                    const preDeviceRows = await db.$queryRaw<
                        Array<{ id: number; deviceFingerprint: string; isActive: boolean }>
                    >`
                        SELECT
                            id,
                            device_fingerprint AS "deviceFingerprint",
                            is_active AS "isActive"
                        FROM user_devices
                        WHERE user_id = ${initialSession.userId}
                          AND device_fingerprint = ${params.deviceFingerprint}
                        FOR UPDATE
                    `;
                    preLockedDevice = preDeviceRows[0] ?? null;
                }

                const lockedSessions = await db.$queryRaw<LockedSessionRow[]>`
                    SELECT
                        id,
                        uuid,
                        user_id AS "userId",
                        school_id AS "schoolId",
                        device_id AS "deviceId",
                        refresh_token_hash AS "refreshTokenHash",
                        expires_at AS "expiresAt",
                        revoked_at AS "revokedAt",
                        revoke_reason AS "revokeReason"
                    FROM auth_sessions
                    WHERE uuid = ${params.sessionUuid}
                    FOR UPDATE
                `;
                session = lockedSessions[0] ?? null;
            } else {
                session = await db.authSession.findUnique({
                    where: { uuid: params.sessionUuid },
                    select: {
                        id: true,
                        uuid: true,
                        userId: true,
                        schoolId: true,
                        deviceId: true,
                        refreshTokenHash: true,
                        expiresAt: true,
                        revokedAt: true,
                        revokeReason: true,
                    },
                });
            }

            // Audit H-01: فحص refreshTokenHash قبل كشف SESSION_REVOKED/SESSION_EXPIRED
            // لمنع استكشاف حالة الجلسة بدون refreshToken صالح، وعدم إرجاع 404.
            if (!session) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
            }
            const incomingHash = sha256(params.refreshTokenPlain);
            if (!safeTimingEqualHex(incomingHash, session.refreshTokenHash)) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
            }
            if (session.revokedAt) {
                if (params.includeRevokeReason) {
                    throw new ForbiddenException({
                        message: SCHOOL_AUTH_ERRORS.SESSION_REVOKED,
                        errorCode: SCHOOL_AUTH_ERRORS.SESSION_REVOKED,
                        revokeReason: session.revokeReason ?? null,
                    });
                }
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SESSION_REVOKED);
            }
            if (new Date(session.expiresAt).getTime() <= Date.now()) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SESSION_EXPIRED);
            }

            // MULTI-ACCOUNT-ARCH-001 (BE-3 / P1-3 / P1-4):
            // فحص نشاط المستخدم والمدرسة وتطابق النطاق داخل نفس المعاملة *قبل* أي كتابة على user_devices أو auth_sessions
            // وإرجاع البيانات الكاملة لـ SchoolAuthService.refresh لمنع الاستعلام المزدوج ونافذة TOCTOU بعد الالتزام.
            let validatedUser: {
                uuid: string;
                userType: string;
                code: number;
                displayName: string | null;
                name: string;
                schoolId: number | null;
                mustChangePassword: boolean;
            } | null = null;
            let validatedSchool: SchoolPayloadRow | null = null;

            if (
                db.user &&
                typeof db.user.findFirst === 'function' &&
                db.school &&
                typeof db.school.findFirst === 'function'
            ) {
                const [user, school] = await Promise.all([
                    db.user.findFirst({
                        where: { id: session.userId, isDeleted: false },
                        select: {
                            id: true,
                            uuid: true,
                            userType: true,
                            code: true,
                            displayName: true,
                            name: true,
                            schoolId: true,
                            mustChangePassword: true,
                            isActive: true,
                        },
                    }),
                    session.schoolId
                        ? db.school.findFirst({
                              where: { id: session.schoolId },
                              select: SCHOOL_PAYLOAD_SELECT,
                          })
                        : null,
                ]);

                if (!user || !user.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
                }
                if (!school || school.isDeleted) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_NOT_FOUND);
                }
                if (!school.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
                }
                if (user.schoolId !== session.schoolId) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION);
                }
                if (
                    params.expectedSchoolId !== undefined &&
                    session.schoolId !== params.expectedSchoolId
                ) {
                    throw new ForbiddenException({
                        errorCode: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
                        message: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
                    });
                }

                validatedUser = user;
                validatedSchool = school;
            }

            const normalizedPushToken = params.pushToken?.trim() || undefined;
            let deviceId = session.deviceId;

            // إذا ما في جهاز مربوط (حالة قديمة/مهاجرة) نعمل upsert ونربط (بعد نجاح كافة الفحوصات)
            if (!deviceId) {
                if (preLockedDevice && preLockedDevice.id != null) {
                    if (!preLockedDevice.isActive) {
                        throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
                    }
                    deviceId = preLockedDevice.id;
                    await db.userDevice.update({
                        where: { id: deviceId },
                        data: {
                            lastSeenAt: new Date(),
                            pushToken: normalizedPushToken,
                            deviceType: params.deviceType as any,
                        },
                    });
                } else {
                    const device = await this.upsertDevice(
                        {
                            userId: session.userId,
                            deviceFingerprint: params.deviceFingerprint,
                            deviceType: params.deviceType,
                            pushToken: normalizedPushToken,
                        },
                        db === this.prisma ? undefined : (db as Prisma.TransactionClient),
                    );
                    deviceId = device.id;
                }

                await db.authSession.update({
                    where: { uuid: session.uuid },
                    data: { deviceId },
                });
            } else {
                // ✅ التحقق من تطابق الجهاز وحالته تحت قفل FOR UPDATE لمنع سباق تعطيل الجهاز
                let existingDevice: LockedDeviceState | null = null;
                if (typeof db.$queryRaw === 'function') {
                    if (preLockedDevice && preLockedDevice.id === deviceId) {
                        existingDevice = preLockedDevice;
                    } else {
                        const lockedRows = await db.$queryRaw<
                            Array<{ id: number; deviceFingerprint: string; isActive: boolean }>
                        >`
                            SELECT
                                id,
                                device_fingerprint AS "deviceFingerprint",
                                is_active AS "isActive"
                            FROM user_devices
                            WHERE id = ${deviceId}
                            FOR UPDATE
                        `;
                        existingDevice = lockedRows[0] ?? null;
                    }
                } else {
                    existingDevice = await db.userDevice.findUnique({
                        where: { id: deviceId },
                        select: { deviceFingerprint: true, isActive: true },
                    });
                }

                if (!existingDevice) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_NOT_FOUND);
                }
                if (!existingDevice.isActive) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_INACTIVE);
                }
                if (existingDevice.deviceFingerprint !== params.deviceFingerprint) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.DEVICE_MISMATCH);
                }

                // تحديث معلومات الجهاز الحالي فقط بعد اجتياز كافة الفحوصات
                await db.userDevice.update({
                    where: { id: deviceId },
                    data: {
                        lastSeenAt: new Date(),
                        pushToken: normalizedPushToken,
                        deviceType: params.deviceType as any,
                    },
                });
            }

            const now = new Date();
            const newRefreshPlain = randomToken(48);
            const newRefreshHash = sha256(newRefreshPlain);
            const ttlSec = params.refreshTokenTtlSec ?? SCHOOL_AUTH_JWT.refreshTokenTtlSec;
            const newExpiresAt = new Date(now.getTime() + ttlSec * 1000);

            await db.authSession.update({
                where: { uuid: session.uuid },
                data: {
                    refreshTokenHash: newRefreshHash,
                    expiresAt: newExpiresAt,
                    lastSeenAt: now,
                },
            });

            return {
                sessionUuid: session.uuid,
                userId: session.userId,
                schoolId: session.schoolId,
                refreshToken: newRefreshPlain,
                refreshExpiresAt: newExpiresAt,
                user: validatedUser,
                school: validatedSchool,
            };
        };

        if (
            typeof this.prisma.$transaction === 'function' &&
            typeof this.prisma.$queryRaw === 'function'
        ) {
            return this.prisma.$transaction((tx) => runInTx(tx));
        }
        return runInTx(this.prisma);
    }

    private async clearDevicePushTokenIfNoActiveSessions(
        db: Prisma.TransactionClient | PrismaService,
        deviceId: number | null | undefined,
    ) {
        if (
            !deviceId ||
            !db.userDevice ||
            typeof db.userDevice.update !== 'function' ||
            !db.authSession ||
            typeof db.authSession.count !== 'function'
        ) {
            return;
        }

        const remainingActive = await db.authSession.count({
            where: {
                deviceId,
                revokedAt: null,
                expiresAt: { gt: new Date() },
            },
        });

        if (remainingActive === 0) {
            await db.userDevice.update({
                where: { id: deviceId },
                data: { pushToken: null },
            });
        }
    }

    async revokeSession(params: { sessionUuid: string; reason: 'LOGOUT' | 'PASSWORD_CHANGED' | 'ADMIN_REVOKE' }) {
        const runInTx = async (db: Prisma.TransactionClient | PrismaService) => {
            if (typeof db.$queryRaw === 'function') {
                // MULTI-ACCOUNT-ARCH-001 (P1-1): قفل صارم خالٍ من الجمود: user_devices أولاً ثم auth_sessions
                const peek = await db.authSession.findUnique({
                    where: { uuid: params.sessionUuid },
                    select: { deviceId: true },
                });
                if (!peek) throw new NotFoundException(SCHOOL_AUTH_ERRORS.SESSION_NOT_FOUND);

                let lockedDevice: { id: number; pushToken: string | null } | null = null;
                if (peek.deviceId != null) {
                    const devRows = await db.$queryRaw<Array<{ id: number; pushToken: string | null }>>`
                        SELECT id, push_token AS "pushToken"
                        FROM user_devices
                        WHERE id = ${peek.deviceId}
                        FOR UPDATE
                    `;
                    lockedDevice = devRows[0] ?? null;
                }

                const sessRows = await db.$queryRaw<
                    Array<{ uuid: string; deviceId: number | null; revokedAt: Date | null }>
                >`
                    SELECT uuid, device_id AS "deviceId", revoked_at AS "revokedAt"
                    FROM auth_sessions
                    WHERE uuid = ${params.sessionUuid}
                    FOR UPDATE
                `;
                const lockedSession = sessRows[0] ?? null;
                if (!lockedSession) throw new NotFoundException(SCHOOL_AUTH_ERRORS.SESSION_NOT_FOUND);

                // عدم الكتابة فوق revokeReason السابق أبداً عند الإلغاء المتزامن (P1-1)
                if (!lockedSession.revokedAt) {
                    await db.authSession.update({
                        where: { uuid: lockedSession.uuid },
                        data: {
                            revokedAt: new Date(),
                            revokeReason: params.reason as any,
                        },
                    });
                }

                // تصفير pushToken أثناء الاحتفاظ بقفل FOR UPDATE على user_devices (يمنع سباق login)
                const effectiveDeviceId = lockedSession.deviceId;
                if (effectiveDeviceId != null && lockedDevice?.id === effectiveDeviceId && lockedDevice.pushToken !== null) {
                    await this.clearDevicePushTokenIfNoActiveSessions(db, effectiveDeviceId);
                }

                return { success: true };
            }

            const session = await db.authSession.findUnique({
                where: { uuid: params.sessionUuid },
                select: { uuid: true, deviceId: true, revokedAt: true },
            });

            if (!session) throw new NotFoundException(SCHOOL_AUTH_ERRORS.SESSION_NOT_FOUND);

            if (!session.revokedAt) {
                await db.authSession.update({
                    where: { uuid: params.sessionUuid },
                    data: {
                        revokedAt: new Date(),
                        revokeReason: params.reason as any,
                    },
                });
            }

            await this.clearDevicePushTokenIfNoActiveSessions(db, session.deviceId);

            return { success: true };
        };

        if (typeof this.prisma.$transaction === 'function') {
            return this.prisma.$transaction((tx) => runInTx(tx));
        }
        return runInTx(this.prisma);
    }

    /**
     * MULTI-ACCOUNT-ARCH-001 (BE-2 / BE-REV-001 / BE-REV-002 / P1-1):
     * إلغاء جلسة باستخدام (sessionId + refreshToken + deviceFingerprint) تحت قفل صارم
     * (`user_devices` أولاً ثم `auth_sessions` `FOR UPDATE`) لمنع Deadlock وسباق التدوير ومسح `pushToken`.
     * - Idempotent: إذا كانت الجلسة ملغاة مسبقاً وتطابق الـ Hash والجهاز ← يرجع { success: true } دون تعديل `revokeReason`.
     * - No Enumeration: عند غياب الجلسة أو عدم تطابق الـ Hash أو الجهاز ← يرمي 403 REFRESH_TOKEN_INVALID موحّداً.
     */
    async revokeSessionByRefresh(params: {
        sessionUuid: string;
        refreshTokenPlain: string;
        deviceFingerprint: string;
    }) {
        const runInTx = async (db: Prisma.TransactionClient | PrismaService) => {
            if (typeof db.$queryRaw === 'function') {
                const peek = await db.authSession.findUnique({
                    where: { uuid: params.sessionUuid },
                    select: { deviceId: true },
                });
                if (!peek) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
                }

                let lockedDevice: { id: number; deviceFingerprint: string; pushToken: string | null } | null = null;
                if (peek.deviceId != null) {
                    const devRows = await db.$queryRaw<
                        Array<{ id: number; deviceFingerprint: string; pushToken: string | null }>
                    >`
                        SELECT
                            id,
                            device_fingerprint AS "deviceFingerprint",
                            push_token AS "pushToken"
                        FROM user_devices
                        WHERE id = ${peek.deviceId}
                        FOR UPDATE
                    `;
                    lockedDevice = devRows[0] ?? null;
                }

                const sessRows = await db.$queryRaw<
                    Array<{
                        uuid: string;
                        deviceId: number | null;
                        refreshTokenHash: string;
                        revokedAt: Date | null;
                    }>
                >`
                    SELECT
                        uuid,
                        device_id AS "deviceId",
                        refresh_token_hash AS "refreshTokenHash",
                        revoked_at AS "revokedAt"
                    FROM auth_sessions
                    WHERE uuid = ${params.sessionUuid}
                    FOR UPDATE
                `;
                const lockedSession = sessRows[0] ?? null;
                if (!lockedSession) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
                }

                // التحقق من الـ Hash والبصمة على الصفوف المقفولة (يمنع قتل جلسة دوّرها refresh متزامن!)
                const incomingHash = sha256(params.refreshTokenPlain);
                if (!safeTimingEqualHex(incomingHash, lockedSession.refreshTokenHash)) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
                }

                if (lockedDevice && lockedDevice.deviceFingerprint !== params.deviceFingerprint) {
                    throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
                }

                if (!lockedSession.revokedAt) {
                    await db.authSession.update({
                        where: { uuid: lockedSession.uuid },
                        data: {
                            revokedAt: new Date(),
                            revokeReason: 'LOGOUT',
                        },
                    });
                }

                const effectiveDeviceId = lockedSession.deviceId;
                if (effectiveDeviceId != null && lockedDevice?.id === effectiveDeviceId && lockedDevice.pushToken !== null) {
                    await this.clearDevicePushTokenIfNoActiveSessions(db, effectiveDeviceId);
                }

                return { success: true };
            }

            const session = await db.authSession.findUnique({
                where: { uuid: params.sessionUuid },
                select: {
                    uuid: true,
                    deviceId: true,
                    refreshTokenHash: true,
                    revokedAt: true,
                    device: {
                        select: {
                            id: true,
                            deviceFingerprint: true,
                        },
                    },
                },
            });

            if (!session) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
            }

            const incomingHash = sha256(params.refreshTokenPlain);
            if (!safeTimingEqualHex(incomingHash, session.refreshTokenHash)) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
            }

            if (session.device && session.device.deviceFingerprint !== params.deviceFingerprint) {
                throw new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID);
            }

            if (!session.revokedAt) {
                await db.authSession.update({
                    where: { uuid: session.uuid },
                    data: {
                        revokedAt: new Date(),
                        revokeReason: 'LOGOUT',
                    },
                });
            }

            await this.clearDevicePushTokenIfNoActiveSessions(db, session.deviceId);

            return { success: true };
        };

        if (typeof this.prisma.$transaction === 'function') {
            return this.prisma.$transaction((tx) => runInTx(tx));
        }
        return runInTx(this.prisma);
    }

    async revokeAllUserSessions(
        params: {
            userId: number;
            schoolId: number | null;
            reason: 'LOGOUT' | 'PASSWORD_CHANGED' | 'ADMIN_REVOKE';
        },
        tx?: Prisma.TransactionClient,
    ) {
        const runInTx = async (db: Prisma.TransactionClient | PrismaService) => {
            const now = new Date();
            let lockedDeviceIds: number[] | null = null;

            // MULTI-ACCOUNT-ARCH-001 (P1-1): قفل أجهزة المستخدم أولاً بترتيب id تصاعدي لمنع Deadlock وسباق login
            if (typeof db.$queryRaw === 'function') {
                const devRows = await db.$queryRaw<Array<{ id: number }>>`
                    SELECT id
                    FROM user_devices
                    WHERE user_id = ${params.userId}
                    ORDER BY id ASC
                    FOR UPDATE
                `;
                lockedDeviceIds = devRows.map((r) => r.id);
            }

            await db.authSession.updateMany({
                where: {
                    userId: params.userId,
                    ...(params.schoolId !== null ? { schoolId: params.schoolId } : {}),
                    revokedAt: null,
                },
                data: {
                    revokedAt: now,
                    revokeReason: params.reason as any,
                },
            });

            // تصفير pushToken لأجهزة هذا المستخدم فقط التي لم تعد لها جلسات نشطة (تحت القفل)
            if (db.userDevice && typeof db.userDevice.updateMany === 'function') {
                if (lockedDeviceIds === null || lockedDeviceIds.length > 0) {
                    await db.userDevice.updateMany({
                        where: {
                            ...(lockedDeviceIds !== null
                                ? { id: { in: lockedDeviceIds } }
                                : { userId: params.userId }),
                            pushToken: { not: null },
                            sessions: {
                                none: {
                                    revokedAt: null,
                                    expiresAt: { gt: now },
                                },
                            },
                        },
                        data: { pushToken: null },
                    });
                }
            }

            return { success: true };
        };

        if (tx) {
            return runInTx(tx);
        }
        if (typeof this.prisma.$transaction === 'function') {
            return this.prisma.$transaction((innerTx) => runInTx(innerTx));
        }
        return runInTx(this.prisma);
    }
}
