// src/supervision/p1-supervision-auth-scope-audit.postgres.integration.spec.ts
import 'dotenv/config';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { LoginLockoutService } from '../school/auth/login-lockout.service';
import {
  sanitizeAuditPayload,
  SupervisionAuditService,
} from './audit/supervision-audit.service';
import { SupervisionScopeResolverService } from './scope/supervision-scope-resolver.service';
import { SupervisionAuthService } from './auth/supervision-auth.service';
import { SupervisionJwtAuthGuard } from './auth/guards/supervision-jwt-auth.guard';
import { SUPERVISION_AUTH_JWT } from './auth/constants';
import {
  assertSupervisionCsrfAndOrigin,
  setSupervisionAuthCookies,
} from './auth/utils/cookie-csrf.util';
import { PlatformSupervisionService } from '../platform/supervision/platform-supervision.service';

describe('P1 Supervision — PostgreSQL Constraints, Triggers, Auth, CSRF, Scope & Audit', () => {
  let prisma: PrismaService;
  let jwtService: JwtService;
  let auditService: SupervisionAuditService;
  let scopeResolver: SupervisionScopeResolverService;
  let authService: SupervisionAuthService;
  let jwtGuard: SupervisionJwtAuthGuard;
  let platformSupervision: PlatformSupervisionService;

  const runSuffix = `p1_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let provAId: number;
  let provBId: number;
  let distA1Id: number;
  let distB1Id: number;
  let schoolAId: number;
  let schoolAUuid: string;
  let schoolA2Id: number;
  let schoolBId: number;
  let schoolBUuid: string;
  let excludedSchoolId: number;
  let excludedSchoolUuid: string;
  let adminAId: number;
  let adminACode: number;
  let adminBId: number;
  let teacherAId: number;
  let teacherACode: number;
  let teacherA2Id: number;
  let gradeDictId: number;
  let mathDictId: number;
  let arabicDictId: number;
  let excludedAdminId: number;
  let excludedAdminCode: number;
  let platformAdminId: number;
  let platformAdminUuid: string;
  let officialDirId: number;
  let officialDirUsername: string;
  let supervisorId: number;
  let createdAssignmentIds: number[] = [];
  let createdSessionIds: number[] = [];

  const getPgErrorCode = (err: any): string | undefined =>
    err?.meta?.code || err?.code || err?.cause?.code;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    const secret =
      process.env.SUPERVISION_JWT_SECRET ||
      process.env.JWT_SECRET ||
      'SUPER_SECRET_ASAS';
    jwtService = new JwtService({
      secret,
      signOptions: {
        issuer: SUPERVISION_AUTH_JWT.issuer,
        audience: SUPERVISION_AUTH_JWT.audience,
        expiresIn: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      },
    });

    auditService = new SupervisionAuditService(prisma);
    scopeResolver = new SupervisionScopeResolverService(prisma);
    const lockout = new LoginLockoutService(prisma);
    authService = new SupervisionAuthService(
      prisma,
      jwtService,
      lockout,
      scopeResolver,
    );
    jwtGuard = new SupervisionJwtAuthGuard(jwtService, prisma, new Reflector());
    platformSupervision = new PlatformSupervisionService(prisma, auditService);

    // Seed isolated test provinces & districts
    const provA = await prisma.province.create({
      data: { name: `ProvA_${runSuffix}` },
    });
    const provB = await prisma.province.create({
      data: { name: `ProvB_${runSuffix}` },
    });
    provAId = provA.id;
    provBId = provB.id;

    const distA1 = await prisma.district.create({
      data: { provinceId: provAId, name: `DistA1_${runSuffix}` },
    });
    const distB1 = await prisma.district.create({
      data: { provinceId: provBId, name: `DistB1_${runSuffix}` },
    });
    distA1Id = distA1.id;
    distB1Id = distB1.id;

    const baseCode = 8800000 + Math.floor(Math.random() * 100000);
    const schoolA = await prisma.school.create({
      data: {
        name: `SchoolA_${runSuffix}`,
        schoolCode: baseCode + 1,
        appType: 'PUBLIC',
        districtId: distA1Id,
        sector: 'GOVERNMENT',
        isActive: true,
        isDeleted: false,
        isExcludedFromSupervision: false,
      },
    });
    const schoolB = await prisma.school.create({
      data: {
        name: `SchoolB_${runSuffix}`,
        schoolCode: baseCode + 2,
        appType: 'PUBLIC',
        districtId: distB1Id,
        sector: 'PRIVATE',
        isActive: true,
        isDeleted: false,
        isExcludedFromSupervision: false,
      },
    });
    const excludedSchool = await prisma.school.create({
      data: {
        name: `Excluded_${runSuffix}`,
        schoolCode: baseCode + 3,
        appType: 'PUBLIC',
        districtId: distA1Id,
        sector: 'PRIVATE',
        isActive: true,
        isDeleted: false,
        isExcludedFromSupervision: true,
      },
    });
    const schoolA2 = await prisma.school.create({
      data: {
        name: `SchoolA2_${runSuffix}`,
        schoolCode: baseCode + 4,
        appType: 'PUBLIC',
        districtId: distA1Id,
        sector: 'GOVERNMENT',
        isActive: true,
        isDeleted: false,
        isExcludedFromSupervision: false,
      },
    });
    schoolAId = schoolA.id;
    schoolAUuid = schoolA.uuid;
    schoolA2Id = schoolA2.id;
    schoolBId = schoolB.id;
    schoolBUuid = schoolB.uuid;
    excludedSchoolId = excludedSchool.id;
    excludedSchoolUuid = excludedSchool.uuid;

    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    adminACode = baseCode + 11;
    const adminA = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'ADMIN',
        code: adminACode,
        name: 'Principal A',
        passwordHash: pwdHash,
        isActive: true,
        isDeleted: false,
        mustChangePassword: false,
      },
    });
    adminAId = adminA.id;

    const adminB = await prisma.user.create({
      data: {
        schoolId: schoolBId,
        userType: 'ADMIN',
        code: baseCode + 12,
        name: 'Principal B',
        passwordHash: pwdHash,
        isActive: true,
        isDeleted: false,
      },
    });
    adminBId = adminB.id;

    teacherACode = baseCode + 13;
    const teacherA = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'TEACHER',
        code: teacherACode,
        name: 'Teacher A',
        passwordHash: pwdHash,
        isActive: true,
        isDeleted: false,
      },
    });
    teacherAId = teacherA.id;
    await prisma.teacher.create({ data: { userId: teacherAId } });

    const teacherA2 = await prisma.user.create({
      data: {
        schoolId: schoolA2Id,
        userType: 'TEACHER',
        code: baseCode + 15,
        name: 'Teacher A2',
        passwordHash: pwdHash,
        isActive: true,
        isDeleted: false,
      },
    });
    teacherA2Id = teacherA2.id;
    await prisma.teacher.create({ data: { userId: teacherA2Id } });

    const gradeDict = await prisma.gradeDictionary.create({
      data: { code: `GD_${runSuffix}`, defaultName: `Grade_${runSuffix}` },
    });
    gradeDictId = gradeDict.id;
    const mathDict = await prisma.subjectDictionary.create({
      data: { gradeDictionaryId: gradeDictId, defaultName: `Math_${runSuffix}` },
    });
    const arabicDict = await prisma.subjectDictionary.create({
      data: { gradeDictionaryId: gradeDictId, defaultName: `Arabic_${runSuffix}` },
    });
    mathDictId = mathDict.id;
    arabicDictId = arabicDict.id;

    excludedAdminCode = baseCode + 14;
    const excludedAdmin = await prisma.user.create({
      data: {
        schoolId: excludedSchoolId,
        userType: 'ADMIN',
        code: excludedAdminCode,
        name: 'Excluded Principal',
        passwordHash: pwdHash,
        isActive: true,
        isDeleted: false,
      },
    });
    excludedAdminId = excludedAdmin.id;

    const platAdmin = await prisma.platformUser.create({
      data: {
        username: `plat_${runSuffix}`,
        name: 'Platform Admin Test',
        passwordHash: pwdHash,
        role: 'PLATFORM_ADMIN',
        isActive: true,
      },
    });
    platformAdminId = platAdmin.id;
    platformAdminUuid = platAdmin.uuid;

    officialDirUsername = `dir_${runSuffix}`;
    const createdOfficial = await platformSupervision.createUser(
      platformAdminUuid,
      {
        username: officialDirUsername,
        name: 'Province Director A',
        jobTitle: 'مدير عام مكتب التربية',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId: provAId,
        initialPassword: 'InitPass123!',
      },
      `req_${runSuffix}`,
    );
    const officialRow = await prisma.supervisionUser.findUniqueOrThrow({
      where: { uuid: createdOfficial.user.uuid },
    });
    officialDirId = officialRow.id;

    const supUser = await prisma.supervisionUser.create({
      data: {
        username: `sup_${runSuffix}`,
        name: 'Supervisor A',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId: provAId,
        passwordHash: pwdHash,
        mustChangePassword: false,
        createdByPlatformId: platformAdminId,
      },
    });
    supervisorId = supUser.id;
  }, 30000);

  afterAll(async () => {
    // Cleanup non-audit rows in reverse FK order (audit table is append-only by design)
    try {
      if (createdAssignmentIds.length > 0) {
        await prisma.supervisorAssignmentSchool.deleteMany({
          where: { assignmentId: { in: createdAssignmentIds } },
        });
        await prisma.supervisorAssignmentSubject.deleteMany({
          where: { assignmentId: { in: createdAssignmentIds } },
        });
        await prisma.supervisorAssignmentTeacher.deleteMany({
          where: { assignmentId: { in: createdAssignmentIds } },
        });
        await prisma.supervisorAssignment.deleteMany({
          where: { id: { in: createdAssignmentIds } },
        });
      }
      await prisma.supervisionAuthSession.deleteMany({
        where: {
          OR: [
            { supervisionUserId: { in: [officialDirId, supervisorId].filter(Boolean) } },
            { schoolUserId: { in: [adminAId, adminBId, excludedAdminId].filter(Boolean) } },
            ...(createdSessionIds.length > 0 ? [{ id: { in: createdSessionIds } }] : []),
          ],
        },
      });
      await prisma.authSession.deleteMany({
        where: { userId: { in: [adminAId, adminBId, teacherAId, teacherA2Id, excludedAdminId].filter(Boolean) } },
      });
      await prisma.supervisionUser.deleteMany({
        where: { id: { in: [officialDirId, supervisorId].filter(Boolean) } },
      });
      await prisma.teacher.deleteMany({
        where: { userId: { in: [teacherAId, teacherA2Id].filter(Boolean) } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: [adminAId, adminBId, teacherAId, teacherA2Id, excludedAdminId].filter(Boolean) } },
      });
      await prisma.subjectDictionary.deleteMany({
        where: { id: { in: [mathDictId, arabicDictId].filter(Boolean) } },
      });
      await prisma.gradeDictionary.deleteMany({
        where: { id: gradeDictId },
      });
      await prisma.school.deleteMany({
        where: { id: { in: [schoolAId, schoolA2Id, schoolBId, excludedSchoolId].filter(Boolean) } },
      });
      await prisma.district.deleteMany({
        where: { id: { in: [distA1Id, distB1Id].filter(Boolean) } },
      });
      await prisma.province.deleteMany({
        where: { id: { in: [provAId, provBId].filter(Boolean) } },
      });
      await prisma.platformUser.deleteMany({
        where: { id: platformAdminId },
      });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('D-01: enforces Append-Only on supervision_audit_events against UPDATE, DELETE, and TRUNCATE (SQLSTATE 55000)', async () => {
    const evt = await auditService.record({
      actorType: 'PLATFORM_ADMIN',
      actorId: platformAdminId,
      action: 'TEST_IMMUTABILITY',
      targetType: 'TEST',
      targetId: runSuffix,
      result: 'SUCCESS',
      afterSafe: { ok: true, password: 'MUST_BE_STRIPPED', token: 'SECRET' },
    });

    // Zero-Secret check
    expect((evt.afterSafe as any)?.ok).toBe(true);
    expect((evt.afterSafe as any)?.password).toBeUndefined();
    expect((evt.afterSafe as any)?.token).toBeUndefined();

    // UPDATE must fail with 55000
    await expect(
      prisma.$executeRaw`UPDATE supervision_audit_events SET result = 'FAILED' WHERE id = ${evt.id}`,
    ).rejects.toMatchObject({ meta: { code: '55000' } });

    // DELETE must fail with 55000
    await expect(
      prisma.$executeRaw`DELETE FROM supervision_audit_events WHERE id = ${evt.id}`,
    ).rejects.toMatchObject({ meta: { code: '55000' } });

    // TRUNCATE must fail with 55000
    await expect(
      prisma.$executeRawUnsafe(`TRUNCATE TABLE supervision_audit_events`),
    ).rejects.toMatchObject({ meta: { code: '55000' } });
  });

  it('rejects SCHOOL_PRINCIPAL session with user from School A and schoolId of School B (Composite FK 23503)', async () => {
    let caught: any;
    try {
      await prisma.$executeRaw`
        INSERT INTO supervision_auth_sessions (uuid, account_kind, school_user_id, school_id, refresh_token_hash, expires_at)
        VALUES (${`bad_bind_${runSuffix}`}, 'SCHOOL_PRINCIPAL', ${adminAId}, ${schoolBId}, ${`hash_bad_${runSuffix}`}, NOW() + INTERVAL '1 day')
      `;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(getPgErrorCode(caught)).toBe('23503');
  });

  it('enforces supervision_auth_sessions XOR check (23514) and supervision_users geo/role checks (23503/23514)', async () => {
    // Both official & school user non-null -> 23514
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervision_auth_sessions (uuid, account_kind, supervision_user_id, school_user_id, school_id, refresh_token_hash, expires_at)
        VALUES (${`bad_xor_${runSuffix}`}, 'OFFICIAL', ${officialDirId}, ${adminAId}, ${schoolAId}, ${`hash_xor_${runSuffix}`}, NOW() + INTERVAL '1 day')
      `,
    ).rejects.toMatchObject({ meta: { code: '23514' } });

    // Cross-province district_id in supervision_users -> 23503
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervision_users (uuid, username, name, job_title, role, province_id, district_id, password_hash, updated_at)
        VALUES (${`bad_geo_${runSuffix}`}, ${`bad_geo_${runSuffix}`}, 'Bad Geo', 'Title', 'DISTRICT_REPORT_VIEWER', ${provAId}, ${distB1Id}, 'hash', NOW())
      `,
    ).rejects.toMatchObject({ meta: { code: '23503' } });

    // DISTRICT_REPORT_VIEWER with NULL district_id -> 23514
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervision_users (uuid, username, name, job_title, role, province_id, district_id, password_hash, updated_at)
        VALUES (${`bad_role_${runSuffix}`}, ${`bad_role_${runSuffix}`}, 'Bad Role', 'Title', 'DISTRICT_REPORT_VIEWER', ${provAId}, NULL, 'hash', NOW())
      `,
    ).rejects.toMatchObject({ meta: { code: '23514' } });
  });

  it('enforces supervisor_assignments_creator_xor_chk (23514) for both-null and both-non-null', async () => {
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervisor_assignments (uuid, supervisor_user_id, province_id, geo_scope_mode, subject_scope_mode, teacher_scope_mode, created_by_supervision_id, created_by_platform_id, updated_at)
        VALUES (${`bad_cr1_${runSuffix}`}, ${supervisorId}, ${provAId}, 'SELECTED_SCHOOLS', 'ALL_SUBJECTS', 'ALL_TEACHERS', ${officialDirId}, ${platformAdminId}, NOW())
      `,
    ).rejects.toMatchObject({ meta: { code: '23514' } });

    await expect(
      prisma.$executeRaw`
        INSERT INTO supervisor_assignments (uuid, supervisor_user_id, province_id, geo_scope_mode, subject_scope_mode, teacher_scope_mode, created_by_supervision_id, created_by_platform_id, updated_at)
        VALUES (${`bad_cr2_${runSuffix}`}, ${supervisorId}, ${provAId}, 'SELECTED_SCHOOLS', 'ALL_SUBJECTS', 'ALL_TEACHERS', NULL, NULL, NOW())
      `,
    ).rejects.toMatchObject({ meta: { code: '23514' } });
  });

  it('D-02 / A-03: rejects inserting a second non-deleted ADMIN for the same school (23505)', async () => {
    await expect(
      prisma.user.create({
        data: {
          schoolId: schoolAId,
          userType: 'ADMIN',
          code: adminACode + 999,
          name: 'Duplicate Admin A',
          passwordHash: 'hash',
          isActive: true,
          isDeleted: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('C-04: sets host-only cookies (no Domain) and enforces CSRF + Origin + Sec-Fetch-Site strictly', () => {
    const headers: Record<string, any> = {};
    const mockRes: any = { setHeader: (k: string, v: any) => (headers[k] = v) };
    setSupervisionAuthCookies(
      mockRes,
      'rt_val',
      'csrf_val_1234',
      new Date(Date.now() + 60000),
      true,
    );
    const setCookies: string[] = headers['Set-Cookie'];
    expect(Array.isArray(setCookies)).toBe(true);
    expect(setCookies.length).toBe(2);
    for (const c of setCookies) {
      expect(c.toLowerCase()).not.toContain('domain=');
      expect(c).toContain('SameSite=Lax');
      expect(c).toContain('Secure');
    }
    expect(setCookies[0]).toContain('HttpOnly');
    expect(setCookies[0]).toContain('Path=/api/v1/supervision/auth');

    const allowed = ['https://reports.mafhooom.com'];

    // Valid same-origin request passes
    expect(() =>
      assertSupervisionCsrfAndOrigin(
        {
          headers: {
            origin: 'https://reports.mafhooom.com',
            'sec-fetch-site': 'same-origin',
            cookie: 'sup_csrf=csrf_val_1234',
            'x-csrf-token': 'csrf_val_1234',
          },
        } as any,
        allowed,
      ),
    ).not.toThrow();

    // cross-site rejected
    expect(() =>
      assertSupervisionCsrfAndOrigin(
        {
          headers: {
            origin: 'https://reports.mafhooom.com',
            'sec-fetch-site': 'cross-site',
            cookie: 'sup_csrf=csrf_val_1234',
            'x-csrf-token': 'csrf_val_1234',
          },
        } as any,
        allowed,
      ),
    ).toThrow(ForbiddenException);

    // wrong origin rejected
    expect(() =>
      assertSupervisionCsrfAndOrigin(
        {
          headers: {
            origin: 'https://evil.example.com',
            'sec-fetch-site': 'same-origin',
            cookie: 'sup_csrf=csrf_val_1234',
            'x-csrf-token': 'csrf_val_1234',
          },
        } as any,
        allowed,
      ),
    ).toThrow(ForbiddenException);

    // missing/mismatched X-CSRF-Token rejected
    expect(() =>
      assertSupervisionCsrfAndOrigin(
        {
          headers: {
            origin: 'https://reports.mafhooom.com',
            'sec-fetch-site': 'same-origin',
            cookie: 'sup_csrf=csrf_val_1234',
            'x-csrf-token': 'wrong_token',
          },
        } as any,
        allowed,
      ),
    ).toThrow(ForbiddenException);
  });

  it('rejects non-ADMIN user and excluded school principal logins, and enforces C-02 dual session revocation on changePassword', async () => {
    // Non-ADMIN teacher cannot log in as SCHOOL_PRINCIPAL
    await expect(
      authService.login(
        {
          accountKind: 'SCHOOL_PRINCIPAL',
          schoolCode: teacherACode,
          password: 'TestPass123!',
        },
        { clientIp: '127.0.0.1' },
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Excluded school principal rejected
    await expect(
      authService.login(
        {
          accountKind: 'SCHOOL_PRINCIPAL',
          schoolCode: excludedAdminCode,
          password: 'TestPass123!',
        },
        { clientIp: '127.0.0.1' },
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Create an active School App session + two Supervision Portal sessions for Principal A
    const schoolAppSession = await prisma.authSession.create({
      data: {
        schoolId: schoolAId,
        userId: adminAId,
        refreshTokenHash: `app_rt_${runSuffix}`,
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    const login1 = await authService.login(
      {
        accountKind: 'SCHOOL_PRINCIPAL',
        schoolCode: adminACode,
        password: 'TestPass123!',
      },
      { clientIp: '127.0.0.1' },
    );
    const login2 = await authService.login(
      {
        accountKind: 'SCHOOL_PRINCIPAL',
        schoolCode: adminACode,
        password: 'TestPass123!',
      },
      { clientIp: '127.0.0.1' },
    );

    // Principal changes password via Supervision Portal (C-02 أ)
    const changed = await authService.changePassword(
      {
        accountKind: 'SCHOOL_PRINCIPAL',
        sessionUuid: login1.sessionUuid,
        userId: adminAId,
        userUuid: login1.actor.uuid,
        role: 'SCHOOL_REPORT_VIEWER',
        name: 'Principal A',
        jobTitle: 'مدير المدرسة',
        mustChangePassword: false,
        provinceId: null,
        districtId: distA1Id,
        schoolId: schoolAId,
        schoolUuid: schoolAUuid,
        authorizationVersion: 1,
      },
      {
        currentPassword: 'TestPass123!',
        newPassword: 'NewStrongPass456!',
      },
    );

    expect(changed.revokedSchoolSessionsCount).toBeGreaterThanOrEqual(1);
    expect(changed.revokedSupervisionSessionsCount).toBeGreaterThanOrEqual(1);

    const appSessionAfter = await prisma.authSession.findUniqueOrThrow({
      where: { id: schoolAppSession.id },
    });
    expect(appSessionAfter.revokedAt).not.toBeNull();
    expect(appSessionAfter.revokeReason).toBe('PASSWORD_CHANGED');

    const supSession2After = await prisma.supervisionAuthSession.findUniqueOrThrow({
      where: { uuid: login2.sessionUuid },
    });
    expect(supSession2After.revokedAt).not.toBeNull();
  });

  it('enforces JWT audience isolation, mustChangePassword guard, and scope anti-enumeration (404)', async () => {
    // School/Platform audience JWT must fail on SupervisionJwtAuthGuard
    const foreignToken = jwtService.sign(
      { sub: 'u1', sid: 's1', kind: 'OFFICIAL', role: 'PROVINCE_REPORT_VIEWER', authVer: 1 },
      { audience: 'asas-platform', issuer: 'asas-backend' },
    );
    await expect(
      jwtGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization: `Bearer ${foreignToken}` } }),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any),
    ).rejects.toThrow(UnauthorizedException);

    // Official with mustChangePassword=true blocked with 403 PASSWORD_CHANGE_REQUIRED on normal routes
    const dirLogin = await authService.login(
      {
        accountKind: 'OFFICIAL',
        username: officialDirUsername,
        password: 'InitPass123!',
      },
      { clientIp: '127.0.0.1' },
    );
    expect(dirLogin.mustChangePassword).toBe(true);

    await expect(
      jwtGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: `Bearer ${dirLogin.accessToken}` },
          }),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any),
    ).rejects.toThrow(ForbiddenException);

    // Scope isolation: Province A Director sees School A, gets 404 for School B and Excluded School
    const scope = await scopeResolver.resolveScope({
      accountKind: 'OFFICIAL',
      sessionUuid: dirLogin.sessionUuid,
      userId: officialDirId,
      userUuid: dirLogin.actor.uuid,
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      name: 'Province Director A',
      jobTitle: 'مدير عام',
      mustChangePassword: false,
      provinceId: provAId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    });
    expect(scope.allowedSchoolIds).toContain(schoolAId);
    expect(scope.allowedSchoolIds).not.toContain(schoolBId);
    expect(scope.allowedSchoolIds).not.toContain(excludedSchoolId);

    await expect(
      scopeResolver.assertSchoolInScope(scope, schoolBUuid),
    ).rejects.toThrow(NotFoundException);
    await expect(
      scopeResolver.assertSchoolInScope(scope, excludedSchoolUuid),
    ).rejects.toThrow(NotFoundException);

    // Supervisor multi-assignment correlated scope isolation (prevents cross-product leakage!)
    // Assignment 1: School A + Math + Teacher A
    // Assignment 2: School A2 + Arabic + Teacher A2
    const assignment1 = await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supervisorId,
        provinceId: provAId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolAId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: mathDictId }] },
        teachers: { create: [{ teacherUserId: teacherAId }] },
      },
    });
    const assignment2 = await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supervisorId,
        provinceId: provAId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolA2Id }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: arabicDictId }] },
        teachers: { create: [{ teacherUserId: teacherA2Id }] },
      },
    });
    createdAssignmentIds.push(assignment1.id, assignment2.id);

    const supScope = await scopeResolver.resolveScope({
      accountKind: 'OFFICIAL',
      sessionUuid: 's_sup',
      userId: supervisorId,
      userUuid: 'u_sup',
      role: 'SUPERVISOR',
      name: 'Supervisor A',
      jobTitle: 'موجه',
      mustChangePassword: false,
      provinceId: provAId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    });

    expect(new Set(supScope.allowedSchoolIds)).toEqual(
      new Set([schoolAId, schoolA2Id]),
    );
    expect(supScope.supervisorAssignments).toHaveLength(2);

    // Exact authorized tuples MUST pass
    expect(
      scopeResolver.isTupleInScope(supScope, {
        schoolId: schoolAId,
        subjectDictionaryId: mathDictId,
        teacherUserId: teacherAId,
      }),
    ).toBe(true);
    expect(
      scopeResolver.isTupleInScope(supScope, {
        schoolId: schoolA2Id,
        subjectDictionaryId: arabicDictId,
        teacherUserId: teacherA2Id,
      }),
    ).toBe(true);

    // Cross-combinations across Assignment 1 & Assignment 2 MUST be rejected (false & 404)!
    const forbiddenCrossTuples = [
      { schoolId: schoolAId, subjectDictionaryId: arabicDictId, teacherUserId: teacherAId },
      { schoolId: schoolA2Id, subjectDictionaryId: mathDictId, teacherUserId: teacherA2Id },
      { schoolId: schoolAId, subjectDictionaryId: mathDictId, teacherUserId: teacherA2Id },
      { schoolId: schoolA2Id, subjectDictionaryId: arabicDictId, teacherUserId: teacherAId },
    ];
    for (const tuple of forbiddenCrossTuples) {
      expect(scopeResolver.isTupleInScope(supScope, tuple)).toBe(false);
      expect(() => scopeResolver.assertTupleInScope(supScope, tuple)).toThrow(
        NotFoundException,
      );
    }

    // Verify buildLessonScopeWhere produces correlated per-assignment OR clauses (zero cross-product)
    const lessonWhere = scopeResolver.buildLessonScopeWhere(supScope);
    expect(Array.isArray(lessonWhere.OR)).toBe(true);
    expect(lessonWhere.OR).toHaveLength(2);
    expect(lessonWhere.OR).toEqual(
      expect.arrayContaining([
        {
          schoolId: { in: [schoolAId] },
          subject: { dictionaryId: { in: [mathDictId] } },
          teacherId: { in: [teacherAId] },
        },
        {
          schoolId: { in: [schoolA2Id] },
          subject: { dictionaryId: { in: [arabicDictId] } },
          teacherId: { in: [teacherA2Id] },
        },
      ]),
    );
  });

  it('sanitizeAuditPayload strips nested secrets recursively', () => {
    const cleaned = sanitizeAuditPayload({
      name: 'Safe Name',
      password: 'plain',
      nested: {
        passwordHash: 'hash',
        refreshToken: 'tok',
        role: 'SUPERVISOR',
      },
    }) as any;
    expect(cleaned).toEqual({
      name: 'Safe Name',
      nested: { role: 'SUPERVISOR' },
    });
  });
});
