// src/school/auth/multi-account-phase1.spec.ts
import { ForbiddenException } from '@nestjs/common';
import { UserType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { SchoolAuthService } from './school-auth.service';
import { SCHOOL_AUTH_ERRORS } from './constants';
import { safeTimingEqualHex, sha256 } from './utils/crypto.util';
import { LogoutByRefreshDto } from './dto/logout-by-refresh.dto';
import { ProfileService } from '../profile/profile.service';
import { ProfileController } from '../profile/profile.controller';
import { ChangeMyPasswordDto } from '../profile/dto/change-password.dto';
import { CompleteRegistrationDto } from '../../public/student-registration/dto/complete-registration.dto';
import { CompleteWithoutOtpDto } from '../../public/student-registration/dto/complete-without-otp.dto';
import { StudentRegistrationService } from '../../public/student-registration/student-registration.service';

describe('MULTI-ACCOUNT-ARCH-001 Phase 1 (Backend BE-1 .. BE-4 & BE-REV-001..003)', () => {
  // ─── BE-REV-002: safeTimingEqualHex ───────────────────────────────────────
  describe('BE-REV-002: safeTimingEqualHex', () => {
    it('returns true for identical 64-char sha256 hex hashes', () => {
      const h1 = sha256('token-alpha-123');
      const h2 = sha256('token-alpha-123');
      expect(safeTimingEqualHex(h1, h2)).toBe(true);
    });

    it('returns false for different hashes of same length without throwing', () => {
      const h1 = sha256('token-alpha-123');
      const h2 = sha256('token-beta-456');
      expect(safeTimingEqualHex(h1, h2)).toBe(false);
    });

    it('returns false without throwing RangeError when lengths differ or inputs are empty', () => {
      expect(safeTimingEqualHex('short', sha256('token'))).toBe(false);
      expect(safeTimingEqualHex('', '')).toBe(false);
      expect(safeTimingEqualHex(sha256('x'), '')).toBe(false);
    });
  });

  // ─── BE-1: Student Self-Registration deviceFingerprint / deviceType ───────
  describe('BE-1: Student Self-Registration deviceFingerprint & DTOs', () => {
    it('accepts optional deviceFingerprint, deviceType, and pushToken on CompleteRegistrationDto and CompleteWithoutOtpDto', async () => {
      const dto1 = plainToInstance(CompleteRegistrationDto, {
        registrationToken: 'reg-tok',
        name: 'أحمد الطالب',
        gender: 'MALE',
        provinceId: 1,
        districtId: 2,
        gradeId: 3,
        password: 'Password123',
        deviceFingerprint: '  phone-fp-001  ',
        deviceType: 'ios',
        pushToken: '  fcm-token-1  ',
      });
      const errors1 = await validate(dto1);
      expect(errors1).toHaveLength(0);
      expect(dto1.deviceFingerprint).toBe('phone-fp-001');
      expect(dto1.deviceType).toBe('IOS');
      expect(dto1.pushToken).toBe('fcm-token-1');

      const dto2 = plainToInstance(CompleteWithoutOtpDto, {
        phone: '+967712345678',
        name: 'أحمد الطالب',
        gender: 'MALE',
        provinceId: 1,
        districtId: 2,
        gradeId: 3,
        password: 'Password123',
        deviceFingerprint: 'phone-fp-002',
        deviceType: 'android',
      });
      const errors2 = await validate(dto2);
      expect(errors2).toHaveLength(0);
      expect(dto2.deviceFingerprint).toBe('phone-fp-002');
      expect(dto2.deviceType).toBe('ANDROID');
    });

    it('normalizes empty/whitespace pushToken and deviceFingerprint to undefined (P1-5)', async () => {
      const dto = plainToInstance(CompleteRegistrationDto, {
        registrationToken: 'reg-tok',
        name: 'أحمد الطالب',
        gender: 'MALE',
        provinceId: 1,
        districtId: 2,
        gradeId: 3,
        password: 'Password123',
        deviceFingerprint: '   ',
        pushToken: '   ',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.deviceFingerprint).toBeUndefined();
      expect(dto.pushToken).toBeUndefined();
    });

    it('passes real deviceFingerprint and deviceType to sessions.upsertDeviceAndCreateSession (with backward-compatible fallback)', async () => {
      const upsertDeviceAndCreateSession = jest.fn().mockResolvedValue({
        device: { id: 10 },
        session: { uuid: 'sess-reg-1', expiresAt: new Date(Date.now() + 86400000) },
      });
      const jwtMock = { sign: jest.fn().mockReturnValue('signed-jwt') };
      const service = new StudentRegistrationService(
        {} as any,
        {} as any,
        { upsertDeviceAndCreateSession } as any,
        jwtMock as any,
        {} as any,
        {} as any,
      );

      const txResult = {
        userId: 77,
        userUuid: 'user-uuid-77',
        code: 2261431,
        displayName: 'أحمد',
        schoolId: 1,
        schoolUuid: 'school-uuid-1',
        schoolDisplayName: 'مفهوم',
        schoolCode: 1000,
      };

      // With real device fingerprint
      const res1 = await (service as any).buildRegistrationResponse(txResult, {
        deviceFingerprint: 'real-phone-uuid-abc',
        deviceType: 'IOS',
        pushToken: 'fcm-123',
      });
      expect(res1.autoLoginSuccess).toBe(true);
      expect(upsertDeviceAndCreateSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: 77,
          schoolId: 1,
          deviceFingerprint: 'real-phone-uuid-abc',
          deviceType: 'IOS',
          pushToken: 'fcm-123',
        }),
      );

      // Backward-compatible fallback when omitted
      await (service as any).buildRegistrationResponse(txResult, {});
      expect(upsertDeviceAndCreateSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          deviceFingerprint: 'self-reg-user-uuid-77',
          deviceType: 'ANDROID',
        }),
      );
    });
  });

  // ─── BE-2 & BE-REV-001: Logout-by-Refresh + PushToken Isolation ───────────
  describe('BE-2 & BE-REV-001: revokeSessionByRefresh & pushToken cleanup', () => {
    const validSessionId = '11111111-1111-4111-8111-111111111111';
    const validRefresh = 'valid-refresh-plain-secret-token';
    const validHash = sha256(validRefresh);
    const phoneFp = 'shared-phone-fp-1';

    it('validates LogoutByRefreshDto correctly and enforces @MaxLength bounds (P1-6)', async () => {
      const dto = plainToInstance(LogoutByRefreshDto, {
        sessionId: validSessionId,
        refreshToken: '  tok-123  ',
        deviceFingerprint: '  fp-123  ',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.refreshToken).toBe('tok-123');
      expect(dto.deviceFingerprint).toBe('fp-123');

      const oversized = plainToInstance(LogoutByRefreshDto, {
        sessionId: validSessionId,
        refreshToken: 'a'.repeat(300),
        deviceFingerprint: 'b'.repeat(300),
      });
      const oversizedErrors = await validate(oversized);
      expect(oversizedErrors.length).toBeGreaterThanOrEqual(2);
    });

    it('revokes active session, clears pushToken when no active sessions remain on that device, and is idempotent on retry', async () => {
      let revokedAt: Date | null = null;
      const userDeviceUpdate = jest.fn().mockResolvedValue({});
      const authSessionUpdate = jest.fn().mockImplementation(async ({ data }) => {
        revokedAt = data.revokedAt;
        return {};
      });

      const prismaMock = {
        authSession: {
          findUnique: jest.fn().mockImplementation(async () => ({
            uuid: validSessionId,
            deviceId: 50,
            refreshTokenHash: validHash,
            revokedAt,
            device: { id: 50, deviceFingerprint: phoneFp },
          })),
          update: authSessionUpdate,
          count: jest.fn().mockResolvedValue(0),
        },
        userDevice: {
          update: userDeviceUpdate,
        },
      };

      const sessionsService = new SessionsService(prismaMock as unknown as PrismaService);

      // 1st call: revokes active session & clears pushToken on deviceId=50 only
      const first = await sessionsService.revokeSessionByRefresh({
        sessionUuid: validSessionId,
        refreshTokenPlain: validRefresh,
        deviceFingerprint: phoneFp,
      });
      expect(first).toEqual({ success: true });
      expect(authSessionUpdate).toHaveBeenCalledTimes(1);
      expect(authSessionUpdate).toHaveBeenCalledWith({
        where: { uuid: validSessionId },
        data: { revokedAt: expect.any(Date), revokeReason: 'LOGOUT' },
      });
      expect(userDeviceUpdate).toHaveBeenCalledWith({
        where: { id: 50 },
        data: { pushToken: null },
      });

      // 2nd call (retry after already revoked): idempotent 200 without re-updating authSession
      const second = await sessionsService.revokeSessionByRefresh({
        sessionUuid: validSessionId,
        refreshTokenPlain: validRefresh,
        deviceFingerprint: phoneFp,
      });
      expect(second).toEqual({ success: true });
      expect(authSessionUpdate).toHaveBeenCalledTimes(1);
    });

    it('keeps pushToken when another active session still exists on the same UserDevice', async () => {
      const userDeviceUpdate = jest.fn();
      const prismaMock = {
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            uuid: validSessionId,
            deviceId: 50,
            refreshTokenHash: validHash,
            revokedAt: null,
            device: { id: 50, deviceFingerprint: phoneFp },
          }),
          update: jest.fn().mockResolvedValue({}),
          count: jest.fn().mockResolvedValue(1),
        },
        userDevice: { update: userDeviceUpdate },
      };

      const sessionsService = new SessionsService(prismaMock as unknown as PrismaService);
      await sessionsService.revokeSessionByRefresh({
        sessionUuid: validSessionId,
        refreshTokenPlain: validRefresh,
        deviceFingerprint: phoneFp,
      });
      expect(userDeviceUpdate).not.toHaveBeenCalled();
    });

    it('rejects missing session, wrong refreshToken, and wrong deviceFingerprint with uniform 403 REFRESH_TOKEN_INVALID (No Enumeration)', async () => {
      // Missing session
      const missingPrisma = {
        authSession: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      const svcMissing = new SessionsService(missingPrisma as unknown as PrismaService);
      await expect(
        svcMissing.revokeSessionByRefresh({
          sessionUuid: validSessionId,
          refreshTokenPlain: validRefresh,
          deviceFingerprint: phoneFp,
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID));

      // Wrong hash & wrong device
      const existingPrisma = {
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            uuid: validSessionId,
            deviceId: 50,
            refreshTokenHash: validHash,
            revokedAt: null,
            device: { id: 50, deviceFingerprint: phoneFp },
          }),
          update: jest.fn(),
        },
      };
      const svcExisting = new SessionsService(existingPrisma as unknown as PrismaService);

      await expect(
        svcExisting.revokeSessionByRefresh({
          sessionUuid: validSessionId,
          refreshTokenPlain: 'wrong-token',
          deviceFingerprint: phoneFp,
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID));

      await expect(
        svcExisting.revokeSessionByRefresh({
          sessionUuid: validSessionId,
          refreshTokenPlain: validRefresh,
          deviceFingerprint: 'other-phone-fp',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID));

      expect(existingPrisma.authSession.update).not.toHaveBeenCalled();
    });

    it('SchoolAuthService.logoutByRefresh delegates to SessionsService.revokeSessionByRefresh', async () => {
      const revokeSessionByRefresh = jest.fn().mockResolvedValue({ success: true });
      const authService = new SchoolAuthService(
        {} as any,
        {} as any,
        { revokeSessionByRefresh } as any,
        {} as any,
      );

      const res = await authService.logoutByRefresh({
        sessionId: validSessionId,
        refreshToken: validRefresh,
        deviceFingerprint: phoneFp,
      });
      expect(res).toEqual({ success: true });
      expect(revokeSessionByRefresh).toHaveBeenCalledWith({
        sessionUuid: validSessionId,
        refreshTokenPlain: validRefresh,
        deviceFingerprint: phoneFp,
      });
    });
  });

  // ─── BE-3: Refresh Check-Before-Rotate ────────────────────────────────────
  describe('BE-3: validateAndRotateRefresh validates user & school BEFORE rotating refreshTokenHash', () => {
    const refreshPlain = 'active-rt-secret';
    const refreshHash = sha256(refreshPlain);

    function buildRefreshPrismaMock(opts: {
      userActive?: boolean;
      userSchoolId?: number;
      schoolActive?: boolean;
      schoolDeleted?: boolean;
    }) {
      const authSessionUpdate = jest.fn().mockResolvedValue({});
      const userDeviceUpdate = jest.fn().mockResolvedValue({});
      const prismaMock = {
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 1,
            uuid: 'sess-1',
            userId: 10,
            schoolId: 2,
            deviceId: 20,
            refreshTokenHash: refreshHash,
            expiresAt: new Date(Date.now() + 86400000),
            revokedAt: null,
          }),
          update: authSessionUpdate,
        },
        userDevice: {
          findUnique: jest.fn().mockResolvedValue({
            deviceFingerprint: 'phone-fp',
            isActive: true,
          }),
          update: userDeviceUpdate,
        },
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 10,
            isActive: opts.userActive ?? true,
            schoolId: opts.userSchoolId ?? 2,
          }),
        },
        school: {
          findFirst: jest.fn().mockResolvedValue({
            id: 2,
            isActive: opts.schoolActive ?? true,
            isDeleted: opts.schoolDeleted ?? false,
          }),
        },
      };
      return { prismaMock, authSessionUpdate, userDeviceUpdate };
    }

    it('rejects inactive user with USER_INACTIVE WITHOUT rotating refreshTokenHash or updating device', async () => {
      const { prismaMock, authSessionUpdate, userDeviceUpdate } = buildRefreshPrismaMock({
        userActive: false,
      });
      const svc = new SessionsService(prismaMock as unknown as PrismaService);

      await expect(
        svc.validateAndRotateRefresh({
          sessionUuid: 'sess-1',
          refreshTokenPlain: refreshPlain,
          deviceFingerprint: 'phone-fp',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE));

      expect(authSessionUpdate).not.toHaveBeenCalled();
      expect(userDeviceUpdate).not.toHaveBeenCalled();
    });

    it('rejects inactive school with SCHOOL_INACTIVE WITHOUT rotating refreshTokenHash', async () => {
      const { prismaMock, authSessionUpdate, userDeviceUpdate } = buildRefreshPrismaMock({
        schoolActive: false,
      });
      const svc = new SessionsService(prismaMock as unknown as PrismaService);

      await expect(
        svc.validateAndRotateRefresh({
          sessionUuid: 'sess-1',
          refreshTokenPlain: refreshPlain,
          deviceFingerprint: 'phone-fp',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE));

      expect(authSessionUpdate).not.toHaveBeenCalled();
      expect(userDeviceUpdate).not.toHaveBeenCalled();
    });

    it('rejects school mismatch with INVALID_SESSION WITHOUT rotating refreshTokenHash', async () => {
      const { prismaMock, authSessionUpdate } = buildRefreshPrismaMock({
        userSchoolId: 999,
      });
      const svc = new SessionsService(prismaMock as unknown as PrismaService);

      await expect(
        svc.validateAndRotateRefresh({
          sessionUuid: 'sess-1',
          refreshTokenPlain: refreshPlain,
          deviceFingerprint: 'phone-fp',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION));

      expect(authSessionUpdate).not.toHaveBeenCalled();
    });

    it('rotates refreshTokenHash and updates device when all checks pass', async () => {
      const { prismaMock, authSessionUpdate, userDeviceUpdate } = buildRefreshPrismaMock({});
      const svc = new SessionsService(prismaMock as unknown as PrismaService);

      const rotated = await svc.validateAndRotateRefresh({
        sessionUuid: 'sess-1',
        refreshTokenPlain: refreshPlain,
        deviceFingerprint: 'phone-fp',
        deviceType: 'ANDROID',
      });

      expect(rotated.sessionUuid).toBe('sess-1');
      expect(rotated.refreshToken).not.toBe(refreshPlain);
      expect(userDeviceUpdate).toHaveBeenCalledTimes(1);
      expect(authSessionUpdate).toHaveBeenCalledTimes(1);
    });
  });

  // ─── BE-4 & BE-REV-003: ProfileService.changePassword revokes other sessions ───
  describe('BE-4 & BE-REV-003: changePassword keeps current JWT sid and revokes other sessions for same user only', () => {
    it('passes verified JWT user.sid from ProfileController and revokes only other active sessions of that user atomically', async () => {
      const oldHash = await bcrypt.hash('48291753', 10);
      const userUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
      const authSessionUpdateMany = jest.fn().mockResolvedValue({ count: 2 });
      const userDeviceUpdateMany = jest.fn().mockResolvedValue({ count: 1 });

      const txMock = {
        user: { updateMany: userUpdateMany },
        authSession: { updateMany: authSessionUpdateMany },
        userDevice: { updateMany: userDeviceUpdateMany },
      };

      const prismaMock = {
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 42,
            userType: UserType.TEACHER,
            code: 2261431,
            phone: '771234567',
            passwordHash: oldHash,
          }),
        },
        $transaction: jest.fn().mockImplementation(async (cb) => cb(txMock)),
      };

      const profileService = new ProfileService(prismaMock as unknown as PrismaService);
      const controller = new ProfileController(profileService);

      const res = await controller.changePassword(
        {
          sub: 'teacher-uuid-42',
          ut: 'TEACHER',
          sc: 'school-uuid-1',
          sid: 'current-jwt-session-uuid',
          uc: 2261431,
        },
        {
          oldPassword: '48291753',
          newPassword: '91827364',
        },
      );

      expect(res).toEqual({ success: true });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(userUpdateMany).toHaveBeenCalledWith({
        where: {
          id: 42,
          isDeleted: false,
          isActive: true,
          passwordHash: oldHash,
        },
        data: {
          passwordHash: expect.stringMatching(/^\$2[aby]\$/),
          mustChangePassword: false,
          passwordChangedAt: expect.any(Date),
        },
      });
      expect(authSessionUpdateMany).toHaveBeenCalledWith({
        where: {
          userId: 42,
          revokedAt: null,
          uuid: { not: 'current-jwt-session-uuid' },
        },
        data: {
          revokedAt: expect.any(Date),
          revokeReason: 'PASSWORD_CHANGED',
        },
      });
      expect(userDeviceUpdateMany).toHaveBeenCalledWith({
        where: {
          userId: 42,
          pushToken: { not: null },
          sessions: {
            none: {
              revokedAt: null,
              expiresAt: { gt: expect.any(Date) },
            },
          },
        },
        data: { pushToken: null },
      });
    });
  });

  // ─── Red-Team Production Audit Fixes (H-01, H-02, H-03) ───────────────────
  describe('Production Audit Fixes (H-01, H-02, H-03)', () => {
    it('H-01: validateAndRotateRefresh returns uniform 403 REFRESH_TOKEN_INVALID on missing session or wrong token on revoked session (no 404 / no enumeration)', async () => {
      const missingPrisma = {
        authSession: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      const svcMissing = new SessionsService(missingPrisma as unknown as PrismaService);
      await expect(
        svcMissing.validateAndRotateRefresh({
          sessionUuid: 'missing-sess',
          refreshTokenPlain: 'any-token',
          deviceFingerprint: 'fp-1',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID));

      const revokedPrisma = {
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 1,
            uuid: 'revoked-sess',
            userId: 10,
            schoolId: 1,
            deviceId: 5,
            refreshTokenHash: sha256('real-rt'),
            expiresAt: new Date(Date.now() + 60_000),
            revokedAt: new Date(),
          }),
        },
      };
      const svcRevoked = new SessionsService(revokedPrisma as unknown as PrismaService);
      // Wrong refresh token must NOT reveal SESSION_REVOKED
      await expect(
        svcRevoked.validateAndRotateRefresh({
          sessionUuid: 'revoked-sess',
          refreshTokenPlain: 'wrong-rt',
          deviceFingerprint: 'fp-1',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID));
      // Valid refresh token on revoked session returns SESSION_REVOKED
      await expect(
        svcRevoked.validateAndRotateRefresh({
          sessionUuid: 'revoked-sess',
          refreshTokenPlain: 'real-rt',
          deviceFingerprint: 'fp-1',
          deviceType: 'ANDROID',
        }),
      ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.SESSION_REVOKED));
    });

    it('H-02: ChangeMyPasswordDto allows 4-char oldPassword and rejects >72 UTF-8 byte newPassword', async () => {
      const valid = plainToInstance(ChangeMyPasswordDto, {
        oldPassword: '١٢٣٤',
        newPassword: 'Password123',
      });
      expect(valid.oldPassword).toBe('1234');
      expect(await validate(valid)).toHaveLength(0);

      const tooLongArabic = plainToInstance(ChangeMyPasswordDto, {
        oldPassword: '1234',
        newPassword: 'أ'.repeat(40), // 80 UTF-8 bytes > 72
      });
      const errs = await validate(tooLongArabic);
      expect(errs.some((e) => e.property === 'newPassword')).toBe(true);
    });

    it('H-03: CompleteRegistrationDto & CompleteWithoutOtpDto normalize Arabic digits and enforce 72-byte bcrypt limit', async () => {
      const reg = plainToInstance(CompleteRegistrationDto, {
        registrationToken: 'tok-1',
        name: 'أحمد',
        gender: 'MALE',
        provinceId: 1,
        districtId: 2,
        gradeId: 3,
        password: '  ١٢٣٤٥٦  ',
      });
      expect(reg.password).toBe('123456');
      expect(await validate(reg)).toHaveLength(0);

      const regTooLong = plainToInstance(CompleteWithoutOtpDto, {
        phone: '+967712345678',
        name: 'أحمد',
        gender: 'MALE',
        provinceId: 1,
        districtId: 2,
        gradeId: 3,
        password: 'أ'.repeat(40),
      });
      const errs = await validate(regTooLong);
      expect(errs.some((e) => e.property === 'password')).toBe(true);
    });
  });
});
