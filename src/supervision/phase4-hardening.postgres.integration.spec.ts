// src/supervision/phase4-hardening.postgres.integration.spec.ts
import { BadRequestException, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { LoginLockoutService } from '../school/auth/login-lockout.service';
import { SupervisionAuditService } from './audit/supervision-audit.service';
import { SUPERVISION_AUTH_ERRORS, SUPERVISION_AUTH_JWT } from './auth/constants';
import { SupervisionJwtAuthGuard } from './auth/guards/supervision-jwt-auth.guard';
import { SupervisionAuthService } from './auth/supervision-auth.service';
import { SupervisionPdfExportService } from './exports/supervision-pdf-export.service';
import { SupervisionGuidanceService } from './guidance/supervision-guidance.service';
import { SupervisionReportingContextService } from './reporting/supervision-reporting-context.service';
import { SupervisionReportingService } from './reporting/supervision-reporting.service';
import { SupervisionSnapshotsService } from './reporting/supervision-snapshots.service';
import { SupervisionScopeResolverService } from './scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from './scope/supervision-scope.types';

function makeMockHttpContext(accessToken: string): ExecutionContext {
  const req: any = {
    headers: { authorization: `Bearer ${accessToken}` },
  };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => (() => undefined),
    getClass: () => class Dummy {},
  } as unknown as ExecutionContext;
}

describe('Phase 4 Hardening — TZ published_at, Zero-Result Freshness, PDF Truncation (M3), Session Security (M2), Password Whitespace (L1) & Assignment TX (L5)', () => {
  let prisma: PrismaService;
  let jwtService: JwtService;
  let auditService: SupervisionAuditService;
  let authService: SupervisionAuthService;
  let jwtGuard: SupervisionJwtAuthGuard;
  let reporting: SupervisionReportingService;
  let snapshots: SupervisionSnapshotsService;
  let pdfService: SupervisionPdfExportService;
  let guidanceService: SupervisionGuidanceService;

  const runSuffix = `p4h_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let provId: number;
  let dist1Id: number;
  let dist2Id: number;
  let school1Id: number;
  let school1Uuid: string;
  let school1Code: number;
  let school2Id: number;
  let year1Id: number;
  let year2Id: number;
  let term1Id: number;
  let term2Id: number;
  let grade1Id: number;
  let grade2Id: number;
  let sec1Id: number;
  let sec2Id: number;
  let sub1Id: number;
  let sub2Id: number;
  let teacher1Id: number;
  let teacher1Uuid: string;
  let teacher2Id: number;
  let principal1Id: number;
  let principal1Code: number;
  const studentIds: number[] = [];
  const tplIds: number[] = [];
  const lessonIds: number[] = [];
  let officialDirectorId: number;
  let officialGuidanceId: number;
  let supervisorId: number;
  let supervisorUuid: string;
  let directorActor: SupervisionAuthenticatedActor;
  let guidanceActor: SupervisionAuthenticatedActor;

  const origPortalFlag = process.env.SUPERVISION_PORTAL_ENABLED;
  const origSummaryMax = process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS;
  const origHardMax = process.env.SUPERVISION_PDF_HARD_MAX_ROWS;
  const origAbsTtl = process.env.SUPERVISION_SESSION_ABSOLUTE_TTL_DAYS;
  const origGraceMs = process.env.SUPERVISION_REFRESH_REUSE_GRACE_MS;

  beforeAll(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    process.env.SUPERVISION_META_CACHE_TTL_MS = '0';
    process.env.SUPERVISION_ACTIVITY_TREND_CACHE_TTL_MS = '0';

    prisma = new PrismaService();
    await prisma.$connect();

    jwtService = new JwtService({
      secret: `test-phase4-secret-${runSuffix}`,
      signOptions: {
        issuer: SUPERVISION_AUTH_JWT.issuer,
        audience: SUPERVISION_AUTH_JWT.audience,
        expiresIn: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      },
    });
    auditService = new SupervisionAuditService(prisma);
    const scopeResolver = new SupervisionScopeResolverService(prisma);
    const ctxService = new SupervisionReportingContextService(prisma, scopeResolver);
    const lockout = new LoginLockoutService(prisma);
    authService = new SupervisionAuthService(
      prisma,
      jwtService,
      lockout,
      scopeResolver,
      auditService,
    );
    jwtGuard = new SupervisionJwtAuthGuard(jwtService, prisma, new Reflector());
    reporting = new SupervisionReportingService(prisma, ctxService);
    snapshots = new SupervisionSnapshotsService(prisma);
    pdfService = new SupervisionPdfExportService(prisma, reporting);
    guidanceService = new SupervisionGuidanceService(prisma, auditService);

    const prov = await prisma.province.create({
      data: { name: `محافظة ${runSuffix}` },
    });
    provId = prov.id;
    const d1 = await prisma.district.create({
      data: { name: `مديرية1 ${runSuffix}`, provinceId: provId },
    });
    const d2 = await prisma.district.create({
      data: { name: `مديرية2 ${runSuffix}`, provinceId: provId },
    });
    dist1Id = d1.id;
    dist2Id = d2.id;

    const baseCode = 960000 + Math.floor(Math.random() * 20000);
    const mkSchool = async (name: string, distId: number, offset: number) => {
      const s = await prisma.school.create({
        data: {
          schoolCode: baseCode + offset,
          appType: 'PUBLIC',
          name,
          displayName: name,
          districtId: distId,
          sector: 'GOVERNMENT',
          isExcludedFromSupervision: false,
        },
      });
      const y = await prisma.year.create({
        data: { schoolId: s.id, name: '2026-2027', isCurrent: true },
      });
      const t = await prisma.term.create({
        data: {
          yearId: y.id,
          name: 'الفصل الأول',
          orderIndex: 1,
          startDate: new Date('2026-09-01T00:00:00Z'),
          endDate: new Date('2027-01-31T00:00:00Z'),
          isCurrent: true,
        },
      });
      const g = await prisma.schoolGrade.create({
        data: { schoolId: s.id, displayName: 'الصف الثامن', sortOrder: 1 },
      });
      const sec = await prisma.section.create({
        data: { gradeId: g.id, name: 'أ', orderIndex: 1 },
      });
      const sub = await prisma.subject.create({
        data: { schoolId: s.id, gradeId: g.id, displayName: 'العلوم' },
      });
      const ss = await prisma.subjectSection.create({
        data: { subjectId: sub.id, sectionId: sec.id },
      });
      return { s, y, t, g, sec, sub, ss };
    };

    const m1 = await mkSchool(`مدرسة أ ${runSuffix}`, dist1Id, 1);
    const m2 = await mkSchool(`مدرسة ب ${runSuffix}`, dist2Id, 2);
    school1Id = m1.s.id;
    school1Uuid = m1.s.uuid;
    school1Code = m1.s.schoolCode;
    school2Id = m2.s.id;
    year1Id = m1.y.id;
    year2Id = m2.y.id;
    term1Id = m1.t.id;
    term2Id = m2.t.id;
    grade1Id = m1.g.id;
    grade2Id = m2.g.id;
    sec1Id = m1.sec.id;
    sec2Id = m2.sec.id;
    sub1Id = m1.sub.id;
    sub2Id = m2.sub.id;

    const passHash = await bcrypt.hash('InitialPass123', 10);

    const dirUser = await prisma.supervisionUser.create({
      data: {
        username: `dir_${runSuffix}`,
        name: 'مدير التربية اختبار',
        jobTitle: 'مدير مكتب التربية',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId: provId,
        passwordHash: passHash,
        mustChangePassword: false,
        isActive: true,
      },
    });
    officialDirectorId = dirUser.id;

    const guiUser = await prisma.supervisionUser.create({
      data: {
        username: `gui_${runSuffix}`,
        name: 'مدير التوجيه اختبار',
        jobTitle: 'مدير التوجيه',
        role: 'PROVINCE_GUIDANCE_DIRECTOR',
        provinceId: provId,
        passwordHash: passHash,
        mustChangePassword: false,
        isActive: true,
      },
    });
    officialGuidanceId = guiUser.id;

    const supUser = await prisma.supervisionUser.create({
      data: {
        username: `sup_${runSuffix}`,
        name: 'موجه اختبار',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId: provId,
        passwordHash: passHash,
        mustChangePassword: false,
        isActive: true,
      },
    });
    supervisorId = supUser.id;
    supervisorUuid = supUser.uuid;

    directorActor = {
      accountKind: 'OFFICIAL',
      userId: dirUser.id,
      userUuid: dirUser.uuid,
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      provinceId: provId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      name: dirUser.name,
      jobTitle: dirUser.jobTitle,
      mustChangePassword: false,
      sessionId: 0,
      sessionUuid: `dir-sess-${runSuffix}`,
    };
    guidanceActor = {
      accountKind: 'OFFICIAL',
      userId: guiUser.id,
      userUuid: guiUser.uuid,
      role: 'PROVINCE_GUIDANCE_DIRECTOR',
      provinceId: provId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      name: guiUser.name,
      jobTitle: guiUser.jobTitle,
      mustChangePassword: false,
      sessionId: 0,
      sessionUuid: `gui-sess-${runSuffix}`,
    };

    principal1Code = 84000000 + Math.floor(Math.random() * 500000);
    const pUser = await prisma.user.create({
      data: {
        schoolId: school1Id,
        code: principal1Code,
        userType: 'ADMIN',
        name: 'مدير مدرسة اختبار',
        passwordHash: passHash,
        mustChangePassword: false,
        isActive: true,
      },
    });
    principal1Id = pUser.id;

    const mkTeacher = async (
      schoolId: number,
      ssId: number,
      name: string,
      offset: number,
    ) => {
      const u = await prisma.user.create({
        data: {
          schoolId,
          code: 85000000 + Math.floor(Math.random() * 500000) + offset * 13,
          userType: 'TEACHER',
          name,
          passwordHash: passHash,
          isActive: true,
        },
      });
      await prisma.teacher.create({ data: { userId: u.id } });
      await prisma.subjectSectionTeacher.create({
        data: { subjectSectionId: ssId, teacherId: u.id, isActive: true },
      });
      return u;
    };

    const t1 = await mkTeacher(school1Id, m1.ss.id, 'أحمد معلم ناشر', 1);
    const t2 = await mkTeacher(school2Id, m2.ss.id, 'خالد معلم غير ناشر', 2);
    teacher1Id = t1.id;
    teacher1Uuid = t1.uuid;
    teacher2Id = t2.id;

    const mkLesson = async (
      schoolId: number,
      teacherId: number,
      subjectId: number,
      yearId: number,
      termId: number,
      sectionId: number,
      title: string,
      publishedAt: Date,
    ) => {
      const tpl = await prisma.lessonTemplate.create({
        data: {
          subject: { connect: { id: subjectId } },
          title,
          ownerType: 'SCHOOL',
          school: { connect: { id: schoolId } },
          createdByUser: { connect: { id: teacherId } },
          status: 'READY',
        },
      });
      tplIds.push(tpl.id);
      const lesson = await prisma.lesson.create({
        data: {
          templateId: tpl.id,
          schoolId,
          teacherId,
          subjectId,
          yearId,
          termId,
          status: 'PUBLISHED',
          deliveryMethod: 'OPEN',
          linkType: 'ADDITIONAL',
        },
      });
      lessonIds.push(lesson.id);
      await prisma.lessonTarget.create({
        data: { lessonId: lesson.id, sectionId, publishedAt },
      });
      return lesson;
    };

    // 3 lessons by teacher1: one published at 2026-12-10T22:30:00Z (= 2026-12-11 01:30 Asia/Aden!)
    await mkLesson(
      school1Id,
      teacher1Id,
      sub1Id,
      year1Id,
      term1Id,
      sec1Id,
      `درس منتصف الليل ${runSuffix}`,
      new Date('2026-12-10T22:30:00.000Z'),
    );
    await mkLesson(
      school1Id,
      teacher1Id,
      sub1Id,
      year1Id,
      term1Id,
      sec1Id,
      `درس ثاني ${runSuffix}`,
      new Date('2026-12-12T10:00:00.000Z'),
    );
    await mkLesson(
      school1Id,
      teacher1Id,
      sub1Id,
      year1Id,
      term1Id,
      sec1Id,
      `درس ثالث ${runSuffix}`,
      new Date('2026-12-13T10:00:00.000Z'),
    );

    // 4 students in school1
    for (let i = 1; i <= 4; i++) {
      const u = await prisma.user.create({
        data: {
          schoolId: school1Id,
          code: 86000000 + Math.floor(Math.random() * 500000) + i * 29,
          userType: 'STUDENT',
          name: `طالب ${i} ${runSuffix}`,
          passwordHash: passHash,
          isActive: true,
        },
      });
      studentIds.push(u.id);
      await prisma.student.create({ data: { userId: u.id } });
      await prisma.studentEnrollment.create({
        data: {
          studentId: u.id,
          yearId: year1Id,
          gradeId: grade1Id,
          sectionId: sec1Id,
          status: 'ACTIVE',
          isCurrent: true,
        },
      });
    }

    // Build clean snapshots for both schools
    await snapshots.refreshSchoolTermSnapshot(school1Id, year1Id, term1Id);
    await snapshots.refreshSchoolTermSnapshot(school2Id, year2Id, term2Id);
  });

  afterAll(async () => {
    const restoreEnv = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restoreEnv('SUPERVISION_PORTAL_ENABLED', origPortalFlag);
    restoreEnv('SUPERVISION_PDF_SUMMARY_MAX_ROWS', origSummaryMax);
    restoreEnv('SUPERVISION_PDF_HARD_MAX_ROWS', origHardMax);
    restoreEnv('SUPERVISION_SESSION_ABSOLUTE_TTL_DAYS', origAbsTtl);
    restoreEnv('SUPERVISION_REFRESH_REUSE_GRACE_MS', origGraceMs);

    const sIds = [school1Id, school2Id].filter((id): id is number => typeof id === 'number');
    const supUserIds = [officialDirectorId, officialGuidanceId, supervisorId].filter(
      (id): id is number => typeof id === 'number',
    );
    if (provId) {
      const assignments = await prisma.supervisorAssignment.findMany({
        where: { provinceId: provId },
        select: { id: true },
      });
      const aIds = assignments.map((a) => a.id);
      if (aIds.length > 0) {
        await prisma.supervisorAssignmentDistrict.deleteMany({ where: { assignmentId: { in: aIds } } });
        await prisma.supervisorAssignmentSchool.deleteMany({ where: { assignmentId: { in: aIds } } });
        await prisma.supervisorAssignmentSubject.deleteMany({ where: { assignmentId: { in: aIds } } });
        await prisma.supervisorAssignmentTeacher.deleteMany({ where: { assignmentId: { in: aIds } } });
        await prisma.supervisorAssignment.deleteMany({ where: { id: { in: aIds } } });
      }
    }
    if (supUserIds.length > 0) {
      await prisma.supervisionAuthSession.deleteMany({
        where: { supervisionUserId: { in: supUserIds } },
      });
    }
    if (sIds.length > 0) {
      await prisma.supervisionAuthSession.deleteMany({
        where: { schoolId: { in: sIds } },
      });
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_dirty_school_terms WHERE school_id = ANY($1::int[])`, sIds);
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_student_subject_term_snapshots WHERE school_id = ANY($1::int[])`, sIds);
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_student_term_snapshots WHERE school_id = ANY($1::int[])`, sIds);
    }
    if (lessonIds.length > 0) {
      await prisma.studentLessonProgress.deleteMany({ where: { lessonId: { in: lessonIds } } });
      await prisma.lessonTarget.deleteMany({ where: { lessonId: { in: lessonIds } } });
      await prisma.lesson.deleteMany({ where: { id: { in: lessonIds } } });
    }
    if (tplIds.length > 0) {
      await prisma.lessonTemplate.deleteMany({ where: { id: { in: tplIds } } });
    }
    if (studentIds.length > 0) {
      await prisma.studentEnrollment.deleteMany({ where: { studentId: { in: studentIds } } });
      await prisma.student.deleteMany({ where: { userId: { in: studentIds } } });
    }
    const tIds = [teacher1Id, teacher2Id].filter((id): id is number => typeof id === 'number');
    if (tIds.length > 0) {
      await prisma.subjectSectionTeacher.deleteMany({ where: { teacherId: { in: tIds } } });
      await prisma.teacher.deleteMany({ where: { userId: { in: tIds } } });
    }
    const subIds = [sub1Id, sub2Id].filter((id): id is number => typeof id === 'number');
    if (subIds.length > 0) {
      await prisma.subjectSection.deleteMany({ where: { subjectId: { in: subIds } } });
      await prisma.subject.deleteMany({ where: { id: { in: subIds } } });
    }
    const secIds = [sec1Id, sec2Id].filter((id): id is number => typeof id === 'number');
    if (secIds.length > 0) {
      await prisma.section.deleteMany({ where: { id: { in: secIds } } });
    }
    const gIds = [grade1Id, grade2Id].filter((id): id is number => typeof id === 'number');
    if (gIds.length > 0) {
      await prisma.schoolGrade.deleteMany({ where: { id: { in: gIds } } });
    }
    const termIds = [term1Id, term2Id].filter((id): id is number => typeof id === 'number');
    if (termIds.length > 0) {
      await prisma.term.deleteMany({ where: { id: { in: termIds } } });
    }
    const yIds = [year1Id, year2Id].filter((id): id is number => typeof id === 'number');
    if (yIds.length > 0) {
      await prisma.year.deleteMany({ where: { id: { in: yIds } } });
    }
    const uIds = [...studentIds, ...tIds, principal1Id].filter(
      (id): id is number => typeof id === 'number',
    );
    if (uIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: uIds } } });
    }
    if (sIds.length > 0) {
      await prisma.school.deleteMany({ where: { id: { in: sIds } } });
    }
    if (supUserIds.length > 0) {
      await prisma.supervisionUser.deleteMany({ where: { id: { in: supUserIds } } });
    }
    const dIds = [dist1Id, dist2Id].filter((id): id is number => typeof id === 'number');
    if (dIds.length > 0) {
      await prisma.district.deleteMany({ where: { id: { in: dIds } } });
    }
    if (provId) {
      await prisma.province.deleteMany({ where: { id: provId } });
    }
    await prisma.$disconnect();
  });

  it('TZ Fix 1: buckets a lesson published at 2026-12-10T22:30Z into 2026-12-11 (Asia/Aden) in activityTrend', async () => {
    const overview = await reporting.getDashboardOverview(directorActor, {
      periodPreset: 'CUSTOM',
      dateFrom: '2026-12-10',
      dateTo: '2026-12-11',
    });
    const trend = overview.data.activityTrend;
    const dec10 = trend.find((d: any) => (d.bucketDate ?? d.date) === '2026-12-10');
    const dec11 = trend.find((d: any) => (d.bucketDate ?? d.date) === '2026-12-11');
    expect(dec10?.publishedLessonsCount ?? 0).toBe(0);
    expect(dec11?.publishedLessonsCount).toBe(1);
  });

  it('TZ Fix 1 (B5): reconciler detects a lesson published 1 hour after snapshot aggregated_at even in Asia/Aden', async () => {
    // Backdate snapshot aggregated_at so the lesson published at 2026-12-13T10:00Z is 1h newer
    // (under naive UTC vs +03 comparisons, 1h newer would be missed inside the 3h blind spot!)
    await prisma.$executeRawUnsafe(
      `UPDATE rpt_student_term_snapshots SET aggregated_at = '2026-12-13T09:00:00Z' WHERE school_id = $1 AND year_id = $2 AND term_id = $3`,
      school1Id,
      year1Id,
      term1Id,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE rpt_student_subject_term_snapshots SET aggregated_at = '2026-12-13T09:00:00Z' WHERE school_id = $1 AND year_id = $2 AND term_id = $3`,
      school1Id,
      year1Id,
      term1Id,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM rpt_dirty_school_terms WHERE school_id = $1`,
      school1Id,
    );

    const enqueued = await snapshots.reconcileStaleActiveSchoolTerms(20);
    expect(enqueued.enqueuedCount).toBeGreaterThanOrEqual(1);

    const dirtyRow = await prisma.rptDirtySchoolTerm.findUnique({
      where: {
        schoolId_yearId_termId: { schoolId: school1Id, yearId: year1Id, termId: term1Id },
      },
    });
    expect(dirtyRow).not.toBeNull();

    // Rebuild so snapshots are clean again for subsequent zero-result freshness test
    await snapshots.refreshSchoolTermSnapshot(school1Id, year1Id, term1Id);
    await prisma.$executeRawUnsafe(
      `DELETE FROM rpt_dirty_school_terms WHERE school_id = $1`,
      school1Id,
    );
  });

  it('Zero-result freshness & listTeachers fast path (name + publishingStatus)', async () => {
    const emptySchools = await reporting.listSchools(directorActor, {
      search: '__no_such_school_phase4__',
      periodPreset: 'TERM',
    });
    expect(emptySchools.data.items).toHaveLength(0);
    expect(emptySchools.meta.dataFreshnessMode).toBe('SNAPSHOT');

    const emptyTeachers = await reporting.listTeachers(directorActor, {
      search: '__no_such_teacher_phase4__',
      periodPreset: 'TERM',
    });
    expect(emptyTeachers.data.items).toHaveLength(0);
    expect(emptyTeachers.meta.dataFreshnessMode).toBe('SNAPSHOT');

    const publishedTeachers = await reporting.listTeachers(directorActor, {
      sortBy: 'name',
      sortDir: 'asc',
      publishingStatus: 'PUBLISHED',
      periodPreset: 'TERM',
    });
    expect(publishedTeachers.data.items).toHaveLength(1);
    expect(publishedTeachers.data.items[0].teacherUuid).toBe(teacher1Uuid);
  });

  it('M3: PDF export respects SUMMARY/DETAILED row limits and renders truncation notice across all 4 list reports', async () => {
    process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS = '2';
    process.env.SUPERVISION_PDF_HARD_MAX_ROWS = '3';
    try {
      // STUDENTS_REPORT SUMMARY (2 of 4)
      const stuSum = await pdfService.buildReportHtml(directorActor, {
        reportType: 'STUDENTS_REPORT',
        mode: 'SUMMARY',
        periodPreset: 'TERM',
      });
      expect(stuSum.rowCount).toBe(2);
      expect(stuSum.totalCount).toBe(4);
      expect(stuSum.truncated).toBe(true);
      expect(stuSum.html).toContain('class="truncation-notice"');
      expect(stuSum.html).toContain('عُرض أول 2 سجل من أصل 4');

      // STUDENTS_REPORT DETAILED (3 of 4 — larger than SUMMARY)
      const stuDet = await pdfService.buildReportHtml(directorActor, {
        reportType: 'STUDENTS_REPORT',
        mode: 'DETAILED',
        periodPreset: 'TERM',
      });
      expect(stuDet.rowCount).toBe(3);
      expect(stuDet.totalCount).toBe(4);
      expect(stuDet.truncated).toBe(true);
      expect(stuDet.html).toContain('عُرض أول 3 سجل من أصل 4');

      // No truncation notice when limit covers all rows
      process.env.SUPERVISION_PDF_HARD_MAX_ROWS = '10';
      const stuAll = await pdfService.buildReportHtml(directorActor, {
        reportType: 'STUDENTS_REPORT',
        mode: 'DETAILED',
        periodPreset: 'TERM',
      });
      expect(stuAll.rowCount).toBe(4);
      expect(stuAll.totalCount).toBe(4);
      expect(stuAll.truncated).toBe(false);
      expect(stuAll.html).not.toContain('عُرض أول');

      // SCHOOLS_COMPARISON, TEACHERS_REPORT, TEACHER_LESSONS with limit=1
      process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS = '1';
      const schPdf = await pdfService.buildReportHtml(directorActor, {
        reportType: 'SCHOOLS_COMPARISON',
        mode: 'SUMMARY',
        periodPreset: 'TERM',
      });
      expect(schPdf.rowCount).toBe(1);
      expect(schPdf.totalCount).toBe(2);
      expect(schPdf.truncated).toBe(true);
      expect(schPdf.html).toContain('عُرض أول 1 سجل من أصل 2');

      const tchPdf = await pdfService.buildReportHtml(directorActor, {
        reportType: 'TEACHERS_REPORT',
        mode: 'SUMMARY',
        periodPreset: 'TERM',
      });
      expect(tchPdf.rowCount).toBe(1);
      expect(tchPdf.totalCount).toBe(2);
      expect(tchPdf.truncated).toBe(true);
      expect(tchPdf.html).toContain('عُرض أول 1 سجل من أصل 2');

      const lesPdf = await pdfService.buildReportHtml(directorActor, {
        reportType: 'TEACHER_LESSONS',
        mode: 'SUMMARY',
        teacherUuid: teacher1Uuid,
        periodPreset: 'TERM',
      });
      expect(lesPdf.rowCount).toBe(1);
      expect(lesPdf.totalCount).toBe(3);
      expect(lesPdf.truncated).toBe(true);
      expect(lesPdf.html).toContain('عُرض أول 1 سجل من أصل 3');
    } finally {
      if (origSummaryMax === undefined) delete process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS;
      else process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS = origSummaryMax;
      if (origHardMax === undefined) delete process.env.SUPERVISION_PDF_HARD_MAX_ROWS;
      else process.env.SUPERVISION_PDF_HARD_MAX_ROWS = origHardMax;
    }
  });

  it('M2: enforces absoluteExpiresAt on refresh() and JWT guard (including legacy null absoluteExpiresAt)', async () => {
    const loginRes = await authService.login({
      accountKind: 'OFFICIAL',
      username: `dir_${runSuffix}`,
      password: 'InitialPass123',
    });

    // 1) Explicit expired absoluteExpiresAt blocks both JWT guard and refresh()
    await prisma.supervisionAuthSession.update({
      where: { uuid: loginRes.sessionUuid },
      data: {
        absoluteExpiresAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    await expect(
      jwtGuard.canActivate(makeMockHttpContext(loginRes.accessToken)),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      authService.refresh(loginRes._cookies.refreshToken),
    ).rejects.toMatchObject({
      response: { errorCode: SUPERVISION_AUTH_ERRORS.SESSION_EXPIRED },
    });

    // 2) Legacy row (absoluteExpiresAt = null) older than 30 days is also rejected
    process.env.SUPERVISION_SESSION_ABSOLUTE_TTL_DAYS = '30';
    await prisma.supervisionAuthSession.update({
      where: { uuid: loginRes.sessionUuid },
      data: {
        absoluteExpiresAt: null,
        createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    await expect(
      jwtGuard.canActivate(makeMockHttpContext(loginRes.accessToken)),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      authService.refresh(loginRes._cookies.refreshToken),
    ).rejects.toMatchObject({
      response: { errorCode: SUPERVISION_AUTH_ERRORS.SESSION_EXPIRED },
    });
  });

  it('M2: grace window prevents revoking concurrent tab rotation, while reuse after grace revokes and audits (OFFICIAL & SCHOOL_PRINCIPAL)', async () => {
    process.env.SUPERVISION_REFRESH_REUSE_GRACE_MS = '10000';

    // --- OFFICIAL ---
    const offLogin = await authService.login({
      accountKind: 'OFFICIAL',
      username: `dir_${runSuffix}`,
      password: 'InitialPass123',
    });
    const offRt1 = offLogin._cookies.refreshToken;
    const offRot1 = await authService.refresh(offRt1);
    const offRt2 = offRot1._cookies.refreshToken;

    // Within grace window: reusing rt1 rejects with SESSION_REVOKED but does NOT revoke session
    await expect(authService.refresh(offRt1)).rejects.toMatchObject({
      response: { errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED },
    });
    const sessionStillActive = await prisma.supervisionAuthSession.findUnique({
      where: { uuid: offLogin.sessionUuid },
    });
    expect(sessionStillActive?.revokedAt).toBeNull();

    // Legitimate tab with rt2 still works!
    const offRot2 = await authService.refresh(offRt2);
    const offRt3 = offRot2._cookies.refreshToken;

    // Move rotatedAt outside grace window (20s ago) and replay rt2 -> confirmed theft!
    await prisma.supervisionAuthSession.update({
      where: { uuid: offLogin.sessionUuid },
      data: { rotatedAt: new Date(Date.now() - 20_000) },
    });
    await expect(authService.refresh(offRt2)).rejects.toMatchObject({
      response: { errorCode: SUPERVISION_AUTH_ERRORS.REFRESH_TOKEN_REUSE_DETECTED },
    });

    const offRevoked = await prisma.supervisionAuthSession.findUnique({
      where: { uuid: offLogin.sessionUuid },
    });
    expect(offRevoked?.revokedAt).not.toBeNull();
    expect(offRevoked?.revokeReason).toBe('TOKEN_REUSE_DETECTED');

    // rt3 and active accessToken are now rejected
    await expect(authService.refresh(offRt3)).rejects.toThrow(UnauthorizedException);
    await expect(
      jwtGuard.canActivate(makeMockHttpContext(offRot2.accessToken)),
    ).rejects.toThrow(UnauthorizedException);

    const offAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        action: 'REFRESH_TOKEN_REUSE_DETECTED',
        targetId: offLogin.sessionUuid,
      },
    });
    expect(offAudit).not.toBeNull();
    expect(offAudit?.actorType).toBe('SUPERVISION_USER');
    expect(JSON.stringify(offAudit?.afterSafe ?? {})).not.toContain(offRt2);
    expect(JSON.stringify(offAudit?.afterSafe ?? {})).not.toContain(offRt3);

    // --- SCHOOL_PRINCIPAL ---
    const prinLogin = await authService.login({
      accountKind: 'SCHOOL_PRINCIPAL',
      schoolCode: principal1Code,
      password: 'InitialPass123',
    });
    const prinRot1 = await authService.refresh(prinLogin._cookies.refreshToken);
    await prisma.supervisionAuthSession.update({
      where: { uuid: prinLogin.sessionUuid },
      data: { rotatedAt: new Date(Date.now() - 20_000) },
    });
    await expect(
      authService.refresh(prinLogin._cookies.refreshToken),
    ).rejects.toMatchObject({
      response: { errorCode: SUPERVISION_AUTH_ERRORS.REFRESH_TOKEN_REUSE_DETECTED },
    });
    await expect(
      authService.refresh(prinRot1._cookies.refreshToken),
    ).rejects.toThrow(UnauthorizedException);

    const prinAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        action: 'REFRESH_TOKEN_REUSE_DETECTED',
        targetId: prinLogin.sessionUuid,
      },
    });
    expect(prinAudit).not.toBeNull();
    expect(prinAudit?.actorType).toBe('SCHOOL_PRINCIPAL');
    expect(prinAudit?.schoolId).toBe(school1Id);
  });

  it('L1: changePassword rejects leading/trailing whitespace instead of silently trimming', async () => {
    const loginRes = await authService.login({
      accountKind: 'OFFICIAL',
      username: `gui_${runSuffix}`,
      password: 'InitialPass123',
    });
    const guiSessionActor: SupervisionAuthenticatedActor = {
      ...guidanceActor,
      sessionUuid: loginRes.sessionUuid,
    };

    await expect(
      authService.changePassword(guiSessionActor, {
        currentPassword: 'InitialPass123',
        newPassword: '  ValidPass123',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      authService.changePassword(guiSessionActor, {
        currentPassword: 'InitialPass123',
        newPassword: 'ValidPass123  ',
      }),
    ).rejects.toThrow(BadRequestException);

    const unchanged = await prisma.supervisionUser.findUnique({
      where: { id: officialGuidanceId },
    });
    expect(await bcrypt.compare('InitialPass123', unchanged!.passwordHash)).toBe(true);

    // Exact password without outer spaces succeeds
    await authService.changePassword(guiSessionActor, {
      currentPassword: 'InitialPass123',
      newPassword: 'ValidPass456',
    });
    const changed = await prisma.supervisionUser.findUnique({
      where: { id: officialGuidanceId },
    });
    expect(await bcrypt.compare('ValidPass456', changed!.passwordHash)).toBe(true);
  });

  it('L5: updateAssignment locks row inside transaction and refuses mutating a revoked assignment (including concurrent race)', async () => {
    const created = await guidanceService.createAssignment(guidanceActor, supervisorUuid, {
      geoScopeMode: 'SELECTED_DISTRICTS',
      districtIds: [dist1Id],
      schoolUuids: [],
      subjectScopeMode: 'ALL_SUBJECTS',
      subjectDictionaryIds: [],
      teacherScopeMode: 'ALL_TEACHERS',
      teacherUuids: [],
      effectiveFrom: new Date().toISOString(),
      notes: 'initial',
    });
    const aUuid = created.data.assignmentUuid;

    const outcomes = await Promise.allSettled([
      guidanceService.revokeAssignment(guidanceActor, aUuid),
      guidanceService.updateAssignment(guidanceActor, aUuid, {
        geoScopeMode: 'SELECTED_SCHOOLS',
        schoolUuids: [school1Uuid],
        districtIds: [],
        notes: 'race-update',
      }),
    ]);

    expect(outcomes[0].status).toBe('fulfilled');

    const finalAssignment = await prisma.supervisorAssignment.findUnique({
      where: { uuid: aUuid },
      include: { districts: true, schools: true },
    });
    expect(finalAssignment?.status).toBe('REVOKED');
    if (outcomes[1].status === 'rejected') {
      // update ran after revoke -> rejected with ASSIGNMENT_NOT_ACTIVE and original scope intact
      expect(finalAssignment?.notes).toBe('initial');
      expect(finalAssignment?.districts.map((d) => d.districtId)).toEqual([dist1Id]);
      expect(finalAssignment?.schools).toHaveLength(0);
    } else {
      // update committed cleanly BEFORE revoke -> valid post-update scope, still revoked
      expect(finalAssignment?.notes).toBe('race-update');
      expect(finalAssignment?.schools.map((s) => s.schoolId)).toEqual([school1Id]);
    }

    // Calling updateAssignment on an already-revoked assignment always fails with ASSIGNMENT_NOT_ACTIVE
    await expect(
      guidanceService.updateAssignment(guidanceActor, aUuid, {
        notes: 'after-revoke',
      }),
    ).rejects.toMatchObject({
      response: { errorCode: 'ASSIGNMENT_NOT_ACTIVE' },
    });

    const untouched = await prisma.supervisorAssignment.findUnique({
      where: { uuid: aUuid },
    });
    expect(untouched?.notes).not.toBe('after-revoke');
  });
});
