// src/school/auth/school-web-security-hardening.spec.ts
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import type { Request, Response } from 'express';
import { SCHOOL_AUTH_ERRORS, SCHOOL_WEB_AUTH } from './constants';
import { ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY } from './decorators/allow-when-password-change-required.decorator';
import { SchoolJwtAuthGuard } from './guards/school-jwt-auth.guard';
import { SchoolWebAuthController } from './school-web-auth.controller';
import { SchoolWebAuthService } from './school-web-auth.service';
import { SchoolJwtStrategy } from './strategies/school-jwt.strategy';
import {
  assertSchoolWebCsrfAndOrigin,
  resolveSchoolWebTenantFromHost,
} from './utils/school-web-cookie-csrf.util';

function makeExecutionContext(user: Record<string, unknown>, handler = () => {}, cls = class {}) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
    getHandler: () => handler,
    getClass: () => cls,
  } as unknown as ExecutionContext;
}

describe('School Web Security Hardening (Findings #1, #2, #3, #5 & Flutter compatibility)', () => {
  const prevJwtSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = 'unit-test-secret-school-web-hardening';
  });

  afterAll(() => {
    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;
  });

  describe('1. Finding #1: mustChangePassword enforced for WEB only (Flutter 100% compatible)', () => {
    it('SchoolJwtStrategy returns mustChangePassword and deviceType while keeping 1-arg validate()', async () => {
      const prismaMock = {
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            uuid: 'sid-1',
            expiresAt: new Date(Date.now() + 60_000),
            revokedAt: null,
            user: {
              uuid: 'u-1',
              isActive: true,
              isDeleted: false,
              mustChangePassword: true,
            },
            school: { uuid: 'sch-1', isActive: true, isDeleted: false },
            device: { isActive: true, deviceType: 'WEB' },
          }),
        },
      };

      const strategy = new SchoolJwtStrategy(prismaMock as any);
      const res = await strategy.validate({
        sub: 'u-1',
        ut: 'STUDENT',
        sc: 'sch-1',
        sid: 'sid-1',
      });

      expect(res).toEqual({
        sub: 'u-1',
        ut: 'STUDENT',
        sc: 'sch-1',
        sid: 'sid-1',
        mustChangePassword: true,
        deviceType: 'WEB',
      });
    });

    it('blocks WEB session with mustChangePassword=true on regular routes, allows decorated routes', async () => {
      const reflector = new Reflector();
      const guard = new SchoolJwtAuthGuard(reflector);
      const baseProto = Object.getPrototypeOf(SchoolJwtAuthGuard.prototype);
      const superSpy = jest.spyOn(baseProto, 'canActivate').mockResolvedValue(true);

      const webUser = {
        sub: 'u-1',
        ut: 'STUDENT',
        sc: 'sch-1',
        sid: 'sid-1',
        mustChangePassword: true,
        deviceType: 'WEB',
      };

      // Regular route -> 403 PASSWORD_CHANGE_REQUIRED
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValueOnce(false);
      await expect(guard.canActivate(makeExecutionContext(webUser))).rejects.toMatchObject({
        response: expect.objectContaining({
          errorCode: SCHOOL_AUTH_ERRORS.PASSWORD_CHANGE_REQUIRED,
        }),
      });

      // Decorated route (change-password / logout) -> allowed
      const allowSpy = jest.spyOn(reflector, 'getAllAndOverride').mockReturnValueOnce(true);
      await expect(guard.canActivate(makeExecutionContext(webUser))).resolves.toBe(true);
      expect(allowSpy).toHaveBeenCalledWith(
        ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY,
        expect.any(Array),
      );

      superSpy.mockRestore();
    });

    it('allows Flutter ANDROID and IOS sessions with mustChangePassword=true on regular routes', async () => {
      const reflector = new Reflector();
      const guard = new SchoolJwtAuthGuard(reflector);
      const baseProto = Object.getPrototypeOf(SchoolJwtAuthGuard.prototype);
      const superSpy = jest.spyOn(baseProto, 'canActivate').mockResolvedValue(true);

      for (const deviceType of ['ANDROID', 'IOS'] as const) {
        await expect(
          guard.canActivate(
            makeExecutionContext({
              sub: 'u-mob',
              ut: 'STUDENT',
              sc: 'sch-1',
              sid: 'sid-mob',
              mustChangePassword: true,
              deviceType,
            }),
          ),
        ).resolves.toBe(true);
      }

      superSpy.mockRestore();
    });
  });

  describe('2. Finding #2: resolveSchoolWebTenantFromHost', () => {
    it('classifies general, school, and invalid hosts accurately', () => {
      expect(resolveSchoolWebTenantFromHost('app.mafhooom.com')).toEqual({
        mode: 'general',
        slug: null,
      });
      expect(resolveSchoolWebTenantFromHost('staging.mafhooom.com')).toEqual({
        mode: 'general',
        slug: null,
      });
      expect(resolveSchoolWebTenantFromHost('localhost:5175')).toEqual({
        mode: 'general',
        slug: null,
      });
      expect(resolveSchoolWebTenantFromHost('alnoor-stg.mafhooom.com')).toEqual({
        mode: 'school',
        slug: 'alnoor-stg',
      });
      expect(resolveSchoolWebTenantFromHost('alsaeed.localhost:5175')).toEqual({
        mode: 'school',
        slug: 'alsaeed',
      });
      expect(resolveSchoolWebTenantFromHost('api.mafhooom.com')).toEqual({
        mode: 'invalid',
        slug: 'api',
      });
      expect(resolveSchoolWebTenantFromHost('a.b.mafhooom.com')).toEqual({
        mode: 'invalid',
        slug: 'a.b',
      });
    });
  });

  describe('3. Finding #5: assertSchoolWebCsrfAndOrigin rejects same-site & cross-subdomain host mismatch', () => {
    const validCsrf = 'a'.repeat(64);

    function makeReq(headers: Record<string, string>) {
      return { headers } as unknown as Request;
    }

    it('rejects Sec-Fetch-Site: same-site', () => {
      const req = makeReq({
        'sec-fetch-site': 'same-site',
        origin: 'https://alnoor-stg.mafhooom.com',
        host: 'alnoor-stg.mafhooom.com',
        'x-csrf-token': validCsrf,
        cookie: `__Host-sch_csrf=${validCsrf}`,
      });
      expect(() => assertSchoolWebCsrfAndOrigin(req, true)).toThrow(ForbiddenException);
    });

    it('rejects Origin host mismatch against Host header', () => {
      const req = makeReq({
        'sec-fetch-site': 'same-origin',
        origin: 'https://staging.mafhooom.com',
        host: 'alnoor-stg.mafhooom.com',
        'x-csrf-token': validCsrf,
        cookie: `__Host-sch_csrf=${validCsrf}`,
      });
      expect(() => assertSchoolWebCsrfAndOrigin(req, true)).toThrow(ForbiddenException);
    });

    it('accepts matching Origin, Host, Sec-Fetch-Site: same-origin, and valid __Host-sch_csrf', () => {
      const req = makeReq({
        'sec-fetch-site': 'same-origin',
        origin: 'https://alnoor-stg.mafhooom.com',
        host: 'alnoor-stg.mafhooom.com:443',
        'x-csrf-token': validCsrf,
        cookie: `__Host-sch_csrf=${validCsrf}`,
      });
      expect(() => assertSchoolWebCsrfAndOrigin(req, true)).not.toThrow();
    });
  });

  describe('4. Finding #3: refresh clears cookies ONLY on 401/403, not on transient errors', () => {
    const validCsrf = 'b'.repeat(64);
    const makeRefreshReq = () =>
      ({
        headers: {
          host: 'alnoor-stg.mafhooom.com',
          origin: 'https://alnoor-stg.mafhooom.com',
          'sec-fetch-site': 'same-origin',
          'x-forwarded-proto': 'https',
          'x-csrf-token': validCsrf,
          cookie: `__Host-sch_csrf=${validCsrf}; sch_rt=sid-1.token-1`,
        },
      }) as unknown as Request;

    it('clears cookies when webAuth.refresh throws ForbiddenException', async () => {
      const webAuthMock = {
        refresh: jest.fn().mockRejectedValue(new ForbiddenException('SESSION_REVOKED')),
      };
      const controller = new SchoolWebAuthController(webAuthMock as any);
      const setHeader = jest.fn();
      const res = { setHeader } as unknown as Response;

      await expect(controller.refresh(makeRefreshReq(), res)).rejects.toThrow(
        ForbiddenException,
      );
      expect(setHeader).toHaveBeenCalledWith(
        'Set-Cookie',
        expect.arrayContaining([expect.stringMatching(/Max-Age=0/i)]),
      );
    });

    it('does NOT clear cookies when webAuth.refresh throws transient DB/500 Error', async () => {
      const webAuthMock = {
        refresh: jest.fn().mockRejectedValue(new Error('DB connection reset')),
      };
      const controller = new SchoolWebAuthController(webAuthMock as any);
      const setHeader = jest.fn();
      const res = { setHeader } as unknown as Response;

      await expect(controller.refresh(makeRefreshReq(), res)).rejects.toThrow(
        'DB connection reset',
      );
      expect(setHeader).not.toHaveBeenCalled();
    });
  });

  describe('5. Finding #2: SchoolWebAuthService enforces Host subdomain binding on login & refresh', () => {
    it('rejects cross-school login on subdomain Host even when dto.schoolUuid is omitted', async () => {
      const passwordHash = await bcrypt.hash('Pass123!', 4);
      const prismaMock = {
        school: {
          findFirst: jest.fn().mockResolvedValue({
            uuid: 'school-alnoor-uuid',
            isActive: true,
          }),
        },
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 10,
            uuid: 'student-other',
            userType: 'STUDENT',
            code: 2500301,
            displayName: 'Other Student',
            name: 'Other Student',
            passwordHash,
            mustChangePassword: false,
            isActive: true,
            lastLoginAt: null,
            school: { uuid: 'school-alamal-uuid', isDeleted: false, isActive: true },
          }),
        },
      };
      const lockoutMock = {
        assertNotLocked: jest.fn().mockResolvedValue(undefined),
        recordFailedAttempt: jest.fn().mockResolvedValue(undefined),
        clearOnSuccess: jest.fn().mockResolvedValue(undefined),
      };
      const service = new SchoolWebAuthService(
        prismaMock as any,
        {} as any,
        {} as any,
        lockoutMock as any,
      );

      await expect(
        service.login(
          { identifier: '2500301', password: 'Pass123!' },
          { clientIp: '127.0.0.1', hostHeader: 'alnoor-stg.mafhooom.com' },
        ),
      ).rejects.toMatchObject({ status: 401, message: SCHOOL_AUTH_ERRORS.INVALID_CREDENTIALS });

      expect(lockoutMock.recordFailedAttempt).toHaveBeenCalledWith(2500301, '127.0.0.1');
    });

    it('passes expectedSchoolId into validateAndRotateRefresh on school subdomain Host', async () => {
      const prismaMock = {
        school: {
          findFirst: jest.fn().mockResolvedValue({
            id: 42,
            isActive: true,
          }),
        },
      };
      const sessionsMock = {
        validateAndRotateRefresh: jest.fn().mockRejectedValue(
          new ForbiddenException({
            errorCode: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
            message: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
          }),
        ),
      };
      const service = new SchoolWebAuthService(
        prismaMock as any,
        {} as any,
        sessionsMock as any,
        {} as any,
      );

      await expect(
        service.refresh(
          { sessionUuid: 'sid-x', refreshTokenPlain: 'rt-x' },
          { hostHeader: 'alnoor-stg.mafhooom.com' },
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          errorCode: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
        }),
      });

      expect(sessionsMock.validateAndRotateRefresh).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedSchoolId: 42,
          deviceFingerprint: SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
        }),
      );
    });
  });
});
