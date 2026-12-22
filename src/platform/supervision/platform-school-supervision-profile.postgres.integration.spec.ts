// src/platform/supervision/platform-school-supervision-profile.postgres.integration.spec.ts
import 'dotenv/config';
import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AppType, SchoolSector } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UserCodeGeneratorService } from '../../common/user-code/user-code-generator.service';
import { SchoolsService } from '../../owner/schools/schools.service';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { PlatformSupervisionService } from './platform-supervision.service';

describe('Platform School Supervision Profile, Mandatory Create Audit, Decoupled Delivery Approval & Supervisor Status (PostgreSQL)', () => {
  let prisma: PrismaService;
  let schoolsService: SchoolsService;
  let platformSupervisionService: PlatformSupervisionService;

  const runId = `psp_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let platformAdminId: number;
  let platformAdminUuid: string;
  let provinceId: number;
  let districtAId: number;
  let districtBId: number;
  const createdSchoolIds: number[] = [];
  const createdSupervisionUserUuids: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    const userCodeGen = new UserCodeGeneratorService(prisma);
    const audit = new SupervisionAuditService(prisma);
    schoolsService = new SchoolsService(prisma, userCodeGen, audit);
    platformSupervisionService = new PlatformSupervisionService(prisma, audit);

    const admin = await prisma.platformUser.create({
      data: {
        name: `Admin ${runId}`,
        username: `adm_${runId}`,
        passwordHash: 'hash',
        role: 'PLATFORM_ADMIN',
        isActive: true,
      },
    });
    platformAdminId = admin.id;
    platformAdminUuid = admin.uuid;

    const province = await prisma.province.findFirst({
      where: { districts: { some: {} } },
      include: {
        districts: { take: 2, orderBy: { id: 'asc' } },
      },
    });
    if (!province || province.districts.length < 2) {
      throw new Error('Expected at least 1 province with 2 districts');
    }
    provinceId = province.id;
    districtAId = province.districts[0].id;
    districtBId = province.districts[1].id;
  }, 30000);

  afterAll(async () => {
    try {
      for (const supUuid of createdSupervisionUserUuids) {
        if (!supUuid) continue;
        await prisma.supervisionAuthSession.deleteMany({
          where: { supervisionUser: { uuid: supUuid } },
        });
        await prisma.supervisionUser.deleteMany({ where: { uuid: supUuid } });
      }
      for (const sid of createdSchoolIds) {
        await prisma.studentEnrollment.deleteMany({
          where: { year: { schoolId: sid } },
        });
        await prisma.student.deleteMany({ where: { user: { schoolId: sid } } });
        await prisma.user.deleteMany({ where: { schoolId: sid } });
        await prisma.section.deleteMany({ where: { grade: { schoolId: sid } } });
        await prisma.schoolGrade.deleteMany({ where: { schoolId: sid } });
        await prisma.year.deleteMany({ where: { schoolId: sid } });
        await prisma.school.deleteMany({ where: { id: sid } });
      }
      if (platformAdminId) {
        await prisma.platformUser.deleteMany({ where: { id: platformAdminId } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rejects school creation when platform admin actor is missing or invalid (mandatory audit — never creates silently)', async () => {
    const blockedName = `BlockedNoAudit_${runId}`;
    await expect(
      schoolsService.create(
        { name: blockedName, appType: AppType.PUBLIC },
        '',
        `req_no_actor_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      schoolsService.create(
        { name: blockedName, appType: AppType.PUBLIC },
        '00000000-0000-0000-0000-000000000000',
        `req_bad_actor_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    const leaked = await prisma.school.findFirst({ where: { name: blockedName } });
    expect(leaked).toBeNull();
  });

  it('always audits school creation unconditionally, blocks unaudited edits, blocks delivery approval with 0 students, and allows delivery approval at partial coverage without district/sector while recording coverage metrics in audit', async () => {
    // 1) Create school WITHOUT district/sector -> still creates SCHOOL_CREATED audit unconditionally
    const bare = await schoolsService.create(
      { name: `BareSchool_${runId}`, appType: AppType.PUBLIC },
      platformAdminUuid,
      `req_bare_${runId}`,
    );
    createdSchoolIds.push(bare.id);
    const bareAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        targetId: bare.uuid,
        requestId: `req_bare_${runId}`,
        action: 'SCHOOL_CREATED',
      },
    });
    expect(bareAudit).not.toBeNull();

    // 1b) With 0 active student accounts -> eligibleForApproval=false and approval MUST be rejected
    const zeroProfile =
      await platformSupervisionService.getSchoolSupervisionProfile(bare.uuid);
    expect(zeroProfile.readiness.totalStudentAccounts).toBe(0);
    expect(zeroProfile.readiness.eligibleForApproval).toBe(false);
    await expect(
      platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        bare.uuid,
        {
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: true,
        },
        `req_fail_zero_students_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    // 1c) Add TWO active students to bare school (NO district, NO sector, NO principal) and enroll ONLY ONE (50% coverage)
    const bareBaseCode = 9700000 + Math.floor(Math.random() * 100000);
    const bareYear = await prisma.year.create({
      data: { schoolId: bare.id, name: `YB_${runId}`, isCurrent: true },
    });
    const bareGrade = await prisma.schoolGrade.create({
      data: { schoolId: bare.id, displayName: 'GB1', sortOrder: 1 },
    });
    const bareSection = await prisma.section.create({
      data: { gradeId: bareGrade.id, name: 'A', orderIndex: 1 },
    });
    const bareStudent1 = await prisma.user.create({
      data: {
        schoolId: bare.id,
        userType: 'STUDENT',
        code: bareBaseCode + 1,
        name: `BareStudent1 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    await prisma.student.create({ data: { userId: bareStudent1.id } });
    await prisma.studentEnrollment.create({
      data: {
        studentId: bareStudent1.id,
        yearId: bareYear.id,
        gradeId: bareGrade.id,
        sectionId: bareSection.id,
        status: 'ACTIVE',
        isCurrent: true,
      },
    });
    const bareStudent2 = await prisma.user.create({
      data: {
        schoolId: bare.id,
        userType: 'STUDENT',
        code: bareBaseCode + 2,
        name: `BareStudent2 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    await prisma.student.create({ data: { userId: bareStudent2.id } });

    // Profile shows partial 50% coverage warning + independent profile indicators false, yet eligibleForApproval=true
    const partialProfile =
      await platformSupervisionService.getSchoolSupervisionProfile(bare.uuid);
    expect(partialProfile.readiness.totalStudentAccounts).toBe(2);
    expect(partialProfile.readiness.activeEnrolledStudentsCount).toBe(1);
    expect(partialProfile.readiness.unenrolledStudentAccounts).toBe(1);
    expect(partialProfile.readiness.enrollmentCoveragePercent).toBe(50);
    expect(partialProfile.readiness.requiredEnrollmentCoveragePercent).toBeNull();
    expect(partialProfile.readiness.criteria.districtLinked).toBe(false);
    expect(partialProfile.readiness.criteria.sectorSet).toBe(false);
    expect(partialProfile.readiness.criteria.fullEnrollmentCoverage).toBe(false);
    expect(partialProfile.readiness.warnings.length).toBeGreaterThan(0);
    expect(partialProfile.readiness.eligibleForApproval).toBe(true);

    // Still rejected if delivery attestation is missing/false
    await expect(
      platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        bare.uuid,
        {
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: false,
        },
        `req_fail_no_attest_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    // SUCCEEDS at 50% coverage WITHOUT district/sector when confirmCredentialsDelivered=true, and records counts + % in audit
    const partialApproved =
      await platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        bare.uuid,
        {
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: true,
        },
        `req_ready_50pct_${runId}`,
      );
    expect(partialApproved.studentAccountsReadyAt).not.toBeNull();
    expect(partialApproved.readiness.enrollmentCoveragePercent).toBe(50);
    expect(partialApproved.readiness.unenrolledStudentAccounts).toBe(1);

    const partialAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        targetId: bare.uuid,
        requestId: `req_ready_50pct_${runId}`,
        action: 'SCHOOL_SUPERVISION_PROFILE_UPDATED',
      },
    });
    expect(partialAudit).not.toBeNull();
    expect((partialAudit!.afterSafe as any)?.deliveryAttested).toBe(true);
    expect((partialAudit!.afterSafe as any)?.enrollmentCoveragePercent).toBe(50);
    expect((partialAudit!.afterSafe as any)?.verifiedStudentAccounts).toBe(2);
    expect((partialAudit!.afterSafe as any)?.verifiedEnrolledStudents).toBe(1);
    expect((partialAudit!.afterSafe as any)?.verifiedUnenrolledStudents).toBe(1);
    expect((partialAudit!.afterSafe as any)?.districtLinkedAtApproval).toBe(false);
    expect((partialAudit!.afterSafe as any)?.sectorSetAtApproval).toBe(false);

    // 2) Create school with حكومي -> GOVERNMENT + districtAId
    const created = await schoolsService.create(
      {
        name: `GovSchool_${runId}`,
        appType: AppType.PUBLIC,
        educationType: 'حكومي',
        districtId: districtAId,
      },
      platformAdminUuid,
      `req_create_${runId}`,
    );
    createdSchoolIds.push(created.id);
    expect(created.sector).toBe(SchoolSector.GOVERNMENT);
    expect(created.districtId).toBe(districtAId);

    const createAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        targetId: created.uuid,
        requestId: `req_create_${runId}`,
        action: 'SCHOOL_CREATED',
      },
    });
    expect(createAudit).not.toBeNull();
    expect((createAudit!.afterSafe as any)?.sector).toBe('GOVERNMENT');

    // 3) Regular update must NOT overwrite sector, districtId, or exclusion
    await platformSupervisionService.updateSchoolSupervisionProfile(
      platformAdminUuid,
      created.uuid,
      { isExcludedFromSupervision: true },
      `req_excl_${runId}`,
    );
    const afterRegularUpdate = await schoolsService.update(created.uuid, {
      name: `GovSchoolUpdated_${runId}`,
      educationType: 'أهلي',
    });
    expect(afterRegularUpdate.sector).toBe(SchoolSector.GOVERNMENT);
    expect(afterRegularUpdate.districtId).toBe(districtAId);
    expect(afterRegularUpdate.isExcludedFromSupervision).toBe(true);

    // 4) Update district + sector via audited endpoint cleanly
    const afterGeoUpdate =
      await platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        created.uuid,
        {
          districtId: districtBId,
          sector: SchoolSector.PRIVATE,
        },
        `req_geo_update_${runId}`,
      );
    expect(afterGeoUpdate.district?.id).toBe(districtBId);
    expect(afterGeoUpdate.sector).toBe(SchoolSector.PRIVATE);
  });

  it('marks newly created SUPERVISOR accounts as AWAITING_ASSIGNMENT in listUsers', async () => {
    const sup = await platformSupervisionService.createUser(
      platformAdminUuid,
      {
        username: `sup_await_${runId}`,
        name: 'موجه اختبار',
        jobTitle: 'موجه رياضيات',
        role: 'SUPERVISOR',
        provinceId,
      },
      `req_sup_${runId}`,
    );
    createdSupervisionUserUuids.push(sup.user.uuid);

    const listed = await platformSupervisionService.listUsers({
      provinceId,
      role: 'SUPERVISOR',
      search: `sup_await_${runId}`,
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].activeAssignmentsCount).toBe(0);
    expect(listed.items[0].assignmentStatus).toBe('AWAITING_ASSIGNMENT');
  });

  it('resets a supervision user password, revokes active sessions, forces password change, and audits without storing any password/hash', async () => {
    const created = await platformSupervisionService.createUser(
      platformAdminUuid,
      {
        username: `dir_reset_${runId}`,
        name: 'مدير تجربة إعادة التعيين',
        jobTitle: 'مدير عام التربية',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId,
      },
      `req_dir_create_${runId}`,
    );
    createdSupervisionUserUuids.push(created.user.uuid);

    const dbUserBefore = await prisma.supervisionUser.findUniqueOrThrow({
      where: { uuid: created.user.uuid },
    });
    const session = await prisma.supervisionAuthSession.create({
      data: {
        accountKind: 'OFFICIAL',
        supervisionUser: { connect: { id: dbUserBefore.id } },
        refreshTokenHash: `rt_hash_${runId}`,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const resetRes = await platformSupervisionService.resetUserPassword(
      platformAdminUuid,
      created.user.uuid,
      {},
      `req_dir_reset_${runId}`,
    );
    expect(resetRes.temporaryPassword).toBeTruthy();
    expect(resetRes.temporaryPassword).not.toBe(created.temporaryPassword);
    expect(resetRes.mustChangePassword).toBe(true);
    expect(resetRes.sessionsRevokedCount).toBe(1);

    const dbUserAfter = await prisma.supervisionUser.findUniqueOrThrow({
      where: { uuid: created.user.uuid },
    });
    expect(dbUserAfter.mustChangePassword).toBe(true);
    expect(dbUserAfter.authorizationVersion).toBe(
      dbUserBefore.authorizationVersion + 1,
    );
    expect(
      await bcrypt.compare(resetRes.temporaryPassword, dbUserAfter.passwordHash),
    ).toBe(true);
    expect(
      await bcrypt.compare(created.temporaryPassword, dbUserAfter.passwordHash),
    ).toBe(false);

    const sessionAfter = await prisma.supervisionAuthSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    expect(sessionAfter.revokedAt).not.toBeNull();
    expect(sessionAfter.revokeReason).toBe('PASSWORD_CHANGED');

    const auditEv = await prisma.supervisionAuditEvent.findFirst({
      where: {
        targetId: created.user.uuid,
        requestId: `req_dir_reset_${runId}`,
        action: 'SUPERVISION_USER_PASSWORD_RESET',
      },
    });
    expect(auditEv).not.toBeNull();
    const serializedAudit = JSON.stringify(auditEv, (_k, v) =>
      typeof v === 'bigint' ? v.toString() : v,
    );
    expect(serializedAudit).not.toContain(resetRes.temporaryPassword);
    expect(serializedAudit).not.toContain(dbUserAfter.passwordHash);
    expect((auditEv!.afterSafe as any)?.sessionsRevokedCount).toBe(1);
    expect((auditEv!.afterSafe as any)?.generatedAutomatically).toBe(true);
  });
});
