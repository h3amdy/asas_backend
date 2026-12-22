// src/platform/supervision/platform-school-supervision-profile.postgres.integration.spec.ts
import 'dotenv/config';
import { BadRequestException } from '@nestjs/common';
import { AppType, SchoolSector } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UserCodeGeneratorService } from '../../common/user-code/user-code-generator.service';
import { SchoolsService } from '../../owner/schools/schools.service';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { PlatformSupervisionService } from './platform-supervision.service';

describe('Platform School Supervision Profile, Mandatory Create Audit, 100% Coverage Readiness & Supervisor Status (PostgreSQL)', () => {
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

  it('always audits school creation unconditionally (even without district/sector), blocks unaudited edits, and enforces 100% student enrollment coverage + delivery attestation', async () => {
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

    // 4) Add active principal + Year/Grade/Section + TWO active students, enroll ONLY ONE (50% coverage < 100%)
    const baseCode = 9800000 + Math.floor(Math.random() * 100000);
    await prisma.user.create({
      data: {
        schoolId: created.id,
        userType: 'ADMIN',
        code: baseCode + 1,
        name: `Principal ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    const year = await prisma.year.create({
      data: { schoolId: created.id, name: `Y_${runId}`, isCurrent: true },
    });
    const grade = await prisma.schoolGrade.create({
      data: { schoolId: created.id, displayName: 'G1', sortOrder: 1 },
    });
    const section = await prisma.section.create({
      data: { gradeId: grade.id, name: 'A', orderIndex: 1 },
    });

    const student1 = await prisma.user.create({
      data: {
        schoolId: created.id,
        userType: 'STUDENT',
        code: baseCode + 2,
        name: `Student1 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    await prisma.student.create({ data: { userId: student1.id } });
    await prisma.studentEnrollment.create({
      data: {
        studentId: student1.id,
        yearId: year.id,
        gradeId: grade.id,
        sectionId: section.id,
        status: 'ACTIVE',
        isCurrent: true,
      },
    });

    const student2 = await prisma.user.create({
      data: {
        schoolId: created.id,
        userType: 'STUDENT',
        code: baseCode + 3,
        name: `Student2 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    await prisma.student.create({ data: { userId: student2.id } });

    // Profile must report 1/2 = 50% coverage, 1 unenrolled, eligibleForApproval = false
    const halfProfile =
      await platformSupervisionService.getSchoolSupervisionProfile(created.uuid);
    expect(halfProfile.readiness.totalStudentAccounts).toBe(2);
    expect(halfProfile.readiness.activeEnrolledStudentsCount).toBe(1);
    expect(halfProfile.readiness.unenrolledStudentAccounts).toBe(1);
    expect(halfProfile.readiness.enrollmentCoveragePercent).toBe(50);
    expect(halfProfile.readiness.requiredEnrollmentCoveragePercent).toBe(100);
    expect(halfProfile.readiness.criteria.fullEnrollmentCoverage).toBe(false);
    expect(halfProfile.readiness.eligibleForApproval).toBe(false);

    // Partial coverage (50%) MUST be rejected even with confirmCredentialsDelivered=true!
    await expect(
      platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        created.uuid,
        {
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: true,
        },
        `req_fail_50pct_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    // 5) Enroll 2nd student -> 2/2 = 100% coverage! Still fails without attestation
    await prisma.studentEnrollment.create({
      data: {
        studentId: student2.id,
        yearId: year.id,
        gradeId: grade.id,
        sectionId: section.id,
        status: 'ACTIVE',
        isCurrent: true,
      },
    });
    await expect(
      platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        created.uuid,
        {
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: false,
        },
        `req_fail_no_attest_${runId}`,
      ),
    ).rejects.toThrow(BadRequestException);

    // 6) With 100% coverage + attestation -> SUCCEEDS and records 100% in audit
    const afterReady =
      await platformSupervisionService.updateSchoolSupervisionProfile(
        platformAdminUuid,
        created.uuid,
        {
          districtId: districtBId,
          sector: SchoolSector.PRIVATE,
          studentAccountsReadyAt: new Date().toISOString(),
          confirmCredentialsDelivered: true,
        },
        `req_ready_100pct_${runId}`,
      );
    expect(afterReady.readiness.enrollmentCoveragePercent).toBe(100);
    expect(afterReady.readiness.unenrolledStudentAccounts).toBe(0);
    expect(afterReady.readiness.eligibleForApproval).toBe(true);
    expect(afterReady.studentAccountsReadyAt).not.toBeNull();

    const readyAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        targetId: created.uuid,
        requestId: `req_ready_100pct_${runId}`,
        action: 'SCHOOL_SUPERVISION_PROFILE_UPDATED',
      },
    });
    expect(readyAudit).not.toBeNull();
    expect((readyAudit!.afterSafe as any)?.deliveryAttested).toBe(true);
    expect((readyAudit!.afterSafe as any)?.enrollmentCoveragePercent).toBe(100);
    expect((readyAudit!.afterSafe as any)?.verifiedEnrolledStudents).toBe(2);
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
});
