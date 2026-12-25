// src/supervision/reporting/phase3-collation-search-perf.postgres.integration.spec.ts
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';

describe('Phase 3 — Arabic ICU Collation Pagination (B1), Normalized Search (M5) & Fast Paths (B3)', () => {
  let prisma: PrismaService;
  let reporting: SupervisionReportingService;
  let snapshots: SupervisionSnapshotsService;

  const runSuffix = `p3_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let provId: number;
  let distId: number;
  let school1Id: number;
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
  let teacher2Id: number;
  let tpl1Id: number;
  let tpl2Id: number;
  let lesson1Id: number;
  let lesson2Id: number;
  const studentIds: number[] = [];
  let actor: SupervisionAuthenticatedActor;

  const origPortalFlag = process.env.SUPERVISION_PORTAL_ENABLED;

  beforeAll(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    prisma = new PrismaService();
    await prisma.$connect();

    const scopeResolver = new SupervisionScopeResolverService(prisma);
    const ctxService = new SupervisionReportingContextService(prisma, scopeResolver);
    reporting = new SupervisionReportingService(prisma, ctxService);
    snapshots = new SupervisionSnapshotsService(prisma);

    const prov = await prisma.province.create({
      data: { name: `محافظة ${runSuffix}` },
    });
    provId = prov.id;
    const dist = await prisma.district.create({
      data: { name: `مديرية ${runSuffix}`, provinceId: provId },
    });
    distId = dist.id;

    const baseCode = 950000 + Math.floor(Math.random() * 30000);
    const mkSchool = async (name: string, codeOffset: number) => {
      const s = await prisma.school.create({
        data: {
          schoolCode: baseCode + codeOffset,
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
        data: { schoolId: s.id, displayName: 'الصف السابع', sortOrder: 1 },
      });
      const sec = await prisma.section.create({
        data: { gradeId: g.id, name: 'أ', orderIndex: 1 },
      });
      const sub = await prisma.subject.create({
        data: { schoolId: s.id, gradeId: g.id, displayName: 'الرياضيات' },
      });
      const ss = await prisma.subjectSection.create({
        data: { subjectId: sub.id, sectionId: sec.id },
      });
      return { s, y, t, g, sec, sub, ss };
    };

    const m1 = await mkSchool(`مدرسة الثورة ${runSuffix}`, 1);
    const m2 = await mkSchool(`مدارس الأمل ${runSuffix}`, 2);
    school1Id = m1.s.id;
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

    const mkTeacher = async (
      schoolId: number,
      ssId: number,
      name: string,
      codeOffset: number,
    ) => {
      const u = await prisma.user.create({
        data: {
          schoolId,
          code: 81000000 + Math.floor(Math.random() * 1000000) + codeOffset,
          userType: 'TEACHER',
          name,
          passwordHash: 'hash',
          isActive: true,
        },
      });
      await prisma.teacher.create({ data: { userId: u.id } });
      await prisma.subjectSectionTeacher.create({
        data: { subjectSectionId: ssId, teacherId: u.id, isActive: true },
      });
      return u.id;
    };

    teacher1Id = await mkTeacher(school1Id, m1.ss.id, 'أحمد مصطفى علي', 1);
    teacher2Id = await mkTeacher(school2Id, m2.ss.id, 'خالد سعيد عمر', 2);

    const mkLesson = async (
      schoolId: number,
      teacherId: number,
      subjectId: number,
      yearId: number,
      termId: number,
      sectionId: number,
      publishedAt: Date,
    ) => {
      const tpl = await prisma.lessonTemplate.create({
        data: {
          subject: { connect: { id: subjectId } },
          title: `درس ${runSuffix}`,
          ownerType: 'SCHOOL',
          school: { connect: { id: schoolId } },
          createdByUser: { connect: { id: teacherId } },
          status: 'READY',
        },
      });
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
      await prisma.lessonTarget.create({
        data: { lessonId: lesson.id, sectionId, publishedAt },
      });
      return { tpl, lesson };
    };

    const recentPub = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const l1 = await mkLesson(school1Id, teacher1Id, sub1Id, year1Id, term1Id, sec1Id, recentPub);
    const l2 = await mkLesson(school2Id, teacher2Id, sub2Id, year2Id, term2Id, sec2Id, recentPub);
    tpl1Id = l1.tpl.id;
    tpl2Id = l2.tpl.id;
    lesson1Id = l1.lesson.id;
    lesson2Id = l2.lesson.id;

    // 4 طلاب بنفس نسبة الإنجاز (100%) وبأسماء همزات متباينة موزّعة بين مدرستين
    const stuSpecs = [
      { schoolId: school1Id, yearId: year1Id, gradeId: grade1Id, sectionId: sec1Id, lessonId: lesson1Id, name: 'أنس' },
      { schoolId: school2Id, yearId: year2Id, gradeId: grade2Id, sectionId: sec2Id, lessonId: lesson2Id, name: 'ابراهيم' },
      { schoolId: school1Id, yearId: year1Id, gradeId: grade1Id, sectionId: sec1Id, lessonId: lesson1Id, name: 'آدم' },
      { schoolId: school2Id, yearId: year2Id, gradeId: grade2Id, sectionId: sec2Id, lessonId: lesson2Id, name: 'إسماعيل' },
    ];
    for (let i = 0; i < stuSpecs.length; i++) {
      const sp = stuSpecs[i];
      const u = await prisma.user.create({
        data: {
          schoolId: sp.schoolId,
          code: 82000000 + Math.floor(Math.random() * 1000000) + i * 17,
          userType: 'STUDENT',
          name: sp.name,
          passwordHash: 'hash',
          isActive: true,
          lastLoginAt: recentPub,
        },
      });
      studentIds.push(u.id);
      await prisma.student.create({ data: { userId: u.id } });
      await prisma.studentEnrollment.create({
        data: {
          studentId: u.id,
          yearId: sp.yearId,
          gradeId: sp.gradeId,
          sectionId: sp.sectionId,
          status: 'ACTIVE',
          isCurrent: true,
        },
      });
      const completedAt = new Date(recentPub.getTime() + 60_000);
      await prisma.studentLessonProgress.create({
        data: {
          studentId: u.id,
          lessonId: sp.lessonId,
          status: 'COMPLETED',
          completedAt,
          occurredAt: completedAt,
          receivedAt: completedAt,
          acceptedAt: completedAt,
          effectiveCompletedAt: completedAt,
          clockTrustStatus: 'TRUSTED',
        },
      });
    }

    actor = {
      accountKind: 'OFFICIAL',
      userId: 888888,
      userUuid: `dir-${runSuffix}`,
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      provinceId: provId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      name: 'مدير اختبار',
      jobTitle: 'مدير عام',
      mustChangePassword: false,
      sessionId: 1,
      sessionUuid: `sess-${runSuffix}`,
    };
  });

  afterAll(async () => {
    if (origPortalFlag === undefined) delete process.env.SUPERVISION_PORTAL_ENABLED;
    else process.env.SUPERVISION_PORTAL_ENABLED = origPortalFlag;

    const sIds = [school1Id, school2Id].filter((id): id is number => typeof id === 'number');
    const lIds = [lesson1Id, lesson2Id].filter((id): id is number => typeof id === 'number');
    if (sIds.length > 0) {
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_dirty_school_terms WHERE school_id = ANY($1::int[])`, sIds);
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_student_subject_term_snapshots WHERE school_id = ANY($1::int[])`, sIds);
      await prisma.$executeRawUnsafe(`DELETE FROM rpt_student_term_snapshots WHERE school_id = ANY($1::int[])`, sIds);
    }
    if (lIds.length > 0) {
      await prisma.studentLessonResult.deleteMany({ where: { lessonId: { in: lIds } } });
      await prisma.studentLessonProgress.deleteMany({ where: { lessonId: { in: lIds } } });
      await prisma.lessonTarget.deleteMany({ where: { lessonId: { in: lIds } } });
    }
    if (sIds.length > 0) {
      await prisma.lesson.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.lessonTemplate.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.subjectSectionTeacher.deleteMany({
        where: { teacherId: { in: [teacher1Id, teacher2Id].filter(Boolean) } },
      });
      await prisma.subjectSection.deleteMany({
        where: { subjectId: { in: [sub1Id, sub2Id].filter(Boolean) } },
      });
      await prisma.subject.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.studentEnrollment.deleteMany({
        where: { yearId: { in: [year1Id, year2Id].filter(Boolean) } },
      });
      if (studentIds.length > 0) {
        await prisma.student.deleteMany({ where: { userId: { in: studentIds } } });
      }
      await prisma.teacher.deleteMany({
        where: { userId: { in: [teacher1Id, teacher2Id].filter(Boolean) } },
      });
      await prisma.user.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.section.deleteMany({
        where: { gradeId: { in: [grade1Id, grade2Id].filter(Boolean) } },
      });
      await prisma.schoolGrade.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.term.deleteMany({
        where: { yearId: { in: [year1Id, year2Id].filter(Boolean) } },
      });
      await prisma.year.deleteMany({ where: { schoolId: { in: sIds } } });
      await prisma.school.deleteMany({ where: { id: { in: sIds } } });
    }
    if (distId) await prisma.district.deleteMany({ where: { id: distId } });
    if (provId) await prisma.province.deleteMany({ where: { id: provId } });
    await prisma.$disconnect();
  });

  it('B1: preserves exact Arabic ICU collation order across pages with zero duplicates/drops in LIVE, SNAPSHOT, and MIXED', async () => {
    const expectedAll = ['آدم', 'ابراهيم', 'إسماعيل', 'أنس'];

    const fetchPages = async () => {
      const p1 = await reporting.listStudents(actor, {
        periodPreset: 'TERM',
        sortBy: 'completionPercent',
        sortDir: 'desc',
        page: 1,
        limit: 2,
      });
      const p2 = await reporting.listStudents(actor, {
        periodPreset: 'TERM',
        sortBy: 'completionPercent',
        sortDir: 'desc',
        page: 2,
        limit: 2,
      });
      return {
        mode: p1.meta.dataFreshnessMode,
        p1Names: p1.data.items.map((x) => x.name),
        p2Names: p2.data.items.map((x) => x.name),
        combined: [...p1.data.items, ...p2.data.items].map((x) => x.name),
      };
    };

    const liveRes = await fetchPages();
    expect(liveRes.mode).toBe('LIVE');
    expect(liveRes.combined).toEqual(expectedAll);

    await snapshots.refreshSchoolTermSnapshot(school1Id, year1Id, term1Id);
    await snapshots.refreshSchoolTermSnapshot(school2Id, year2Id, term2Id);
    const snapRes = await fetchPages();
    expect(snapRes.mode).toBe('SNAPSHOT');
    expect(snapRes.combined).toEqual(expectedAll);

    await snapshots.markDirtySchoolTerm(school1Id, year1Id, term1Id, 'B1_TEST');
    const mixedRes = await fetchPages();
    expect(mixedRes.mode).toBe('MIXED');
    expect(mixedRes.combined).toEqual(expectedAll);
    expect(mixedRes.p1Names).toEqual(liveRes.p1Names);
    expect(mixedRes.p2Names).toEqual(liveRes.p2Names);

    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${school1Id}`;
  });

  it('M5 & B3: supports Arabic-normalized search, wildcard escaping, early school filtering, and fast teacher sorting including THIS_MONTH', async () => {
    // طلاب: "إسماعيل" يُعثر عليه بالبحث "اسماعيل"، و"%" لا يُطابق الجميع
    const stuNorm = await reporting.listStudents(actor, {
      periodPreset: 'TERM',
      search: 'اسماعيل',
      page: 1,
      limit: 25,
    });
    expect(stuNorm.data.items.map((x) => x.name)).toEqual(['إسماعيل']);

    const stuWildcard = await reporting.listStudents(actor, {
      periodPreset: 'TERM',
      search: '%',
      page: 1,
      limit: 25,
    });
    expect(stuWildcard.data.items).toEqual([]);

    // مدارس: "مدرسه الثوره" تجد "مدرسة الثورة ..." حتى في وضع LIVE (THIS_MONTH)
    const schoolNorm = await reporting.listSchools(actor, {
      periodPreset: 'THIS_MONTH',
      search: 'مدرسه الثوره',
      page: 1,
      limit: 25,
    });
    expect(schoolNorm.data.items).toHaveLength(1);
    expect(schoolNorm.data.items[0].name).toContain('الثورة');

    const schoolEmpty = await reporting.listSchools(actor, {
      periodPreset: 'THIS_MONTH',
      search: 'مدرسة غير موجودة إطلاقاً',
      page: 1,
      limit: 25,
    });
    expect(schoolEmpty.data.items).toEqual([]);
    expect(schoolEmpty.meta.pagination?.total).toBe(0);

    // معلمون: "احمد مصطفي" يجد "أحمد مصطفى علي"، و"%" لا يطابق الجميع، وTHIS_MONTH يعمل بعد إصلاح published_at
    const tNorm = await reporting.listTeachers(actor, {
      periodPreset: 'THIS_MONTH',
      search: 'احمد مصطفي',
      sortBy: 'name',
      sortDir: 'asc',
      page: 1,
      limit: 25,
    });
    expect(tNorm.data.items.map((x) => x.name)).toEqual(['أحمد مصطفى علي']);
    expect(tNorm.data.items[0].publishedLessonsCount).toBe(1);

    const tWildcard = await reporting.listTeachers(actor, {
      periodPreset: 'TERM',
      search: '___',
      page: 1,
      limit: 25,
    });
    expect(tWildcard.data.items).toEqual([]);

    const tDefault = await reporting.listTeachers(actor, {
      periodPreset: 'THIS_MONTH',
      sortBy: 'publishedLessonsCount',
      sortDir: 'desc',
      publishingStatus: 'PUBLISHED',
      page: 1,
      limit: 1,
    });
    expect(tDefault.meta.pagination?.total).toBe(2);
    expect(tDefault.data.items).toHaveLength(1);
    expect(tDefault.data.items[0].name).toBe('أحمد مصطفى علي');

    const tLastPub = await reporting.listTeachers(actor, {
      periodPreset: 'TERM',
      sortBy: 'lastPublishedAt',
      sortDir: 'desc',
      page: 1,
      limit: 25,
    });
    expect(tLastPub.meta.pagination?.total).toBe(2);
    expect(tLastPub.data.items).toHaveLength(2);
  });
});
