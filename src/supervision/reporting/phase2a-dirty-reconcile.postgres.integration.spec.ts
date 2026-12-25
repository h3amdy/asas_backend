// src/supervision/reporting/phase2a-dirty-reconcile.postgres.integration.spec.ts
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  PostCommitPrismaClient,
  markDirtySchoolTermBySchoolYearAfterCommit,
  markDirtySchoolTermByStudentAfterCommit,
  markDirtySchoolTermBySubjectAfterCommit,
  markDirtySchoolTermByTemplateAfterCommit,
} from './helpers/dirty-snapshot.helper';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsWorkerService } from './supervision-snapshots-worker.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';

describe('Phase 2A — Post-Commit Dirty Contract, Staleness Guard Fix & Worker Safety Reconciler', () => {
  let prisma: PrismaService;
  let snapshots: SupervisionSnapshotsService;
  let worker: SupervisionSnapshotsWorkerService;
  let reporting: SupervisionReportingService;

  const runSuffix = `p2a_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let provId: number;
  let distId: number;
  let schoolId: number;
  let schoolUuid: string;
  let yearId: number;
  let termId: number;
  let oldYearId: number;
  let oldTermId: number;
  let gradeDictId: number;
  let subjectDictId: number;
  let gradeId: number;
  let sectionAId: number;
  let sectionBId: number;
  let subjectId: number;
  let teacherUserId: number;
  let templateId: number;
  let lessonId: number;
  let student1Id: number;
  let student2Id: number;
  let directorActor: SupervisionAuthenticatedActor;

  const origPortalFlag = process.env.SUPERVISION_PORTAL_ENABLED;

  beforeAll(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    prisma = new PrismaService();
    await prisma.$connect();

    snapshots = new SupervisionSnapshotsService(prisma);
    worker = new SupervisionSnapshotsWorkerService(snapshots);
    const scopeResolver = new SupervisionScopeResolverService(prisma);
    const ctxService = new SupervisionReportingContextService(prisma, scopeResolver);
    reporting = new SupervisionReportingService(prisma, ctxService, snapshots);

    const prov = await prisma.province.create({ data: { name: `محافظة ${runSuffix}` } });
    provId = prov.id;
    const dist = await prisma.district.create({
      data: { name: `مديرية ${runSuffix}`, provinceId: provId },
    });
    distId = dist.id;

    const schoolCode = 930000 + Math.floor(Math.random() * 50000);
    const school = await prisma.school.create({
      data: {
        schoolCode,
        appType: 'PUBLIC',
        name: `مدرسة ${runSuffix}`,
        displayName: `مدرسة ${runSuffix}`,
        districtId: distId,
        sector: 'GOVERNMENT',
        isExcludedFromSupervision: false,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;

    const year = await prisma.year.create({
      data: {
        schoolId,
        name: '2026-2027',
        isCurrent: true,
      },
    });
    yearId = year.id;

    const term = await prisma.term.create({
      data: {
        yearId,
        name: 'الفصل الأول',
        orderIndex: 1,
        startDate: new Date('2026-09-01T00:00:00Z'),
        endDate: new Date('2027-01-31T00:00:00Z'),
        isCurrent: true,
      },
    });
    termId = term.id;

    const oldYear = await prisma.year.create({
      data: {
        schoolId,
        name: '2025-2026',
        isCurrent: false,
      },
    });
    oldYearId = oldYear.id;

    const oldTerm = await prisma.term.create({
      data: {
        yearId: oldYearId,
        name: 'الفصل الأول (سابق)',
        orderIndex: 1,
        startDate: new Date('2025-09-01T00:00:00Z'),
        endDate: new Date('2026-01-31T00:00:00Z'),
        isCurrent: false,
      },
    });
    oldTermId = oldTerm.id;

    const gradeDict = await prisma.gradeDictionary.create({
      data: {
        code: `p2a_gd_${runSuffix}`,
        defaultName: `صف معجمي ${runSuffix}`,
      },
    });
    gradeDictId = gradeDict.id;

    const subjectDict = await prisma.subjectDictionary.create({
      data: {
        gradeDictionaryId: gradeDictId,
        defaultName: `رياضيات معجمية ${runSuffix}`,
      },
    });
    subjectDictId = subjectDict.id;

    const grade = await prisma.schoolGrade.create({
      data: {
        schoolId,
        displayName: 'الصف السابع',
        sortOrder: 1,
      },
    });
    gradeId = grade.id;

    const secA = await prisma.section.create({
      data: { gradeId, name: 'أ', orderIndex: 1 },
    });
    const secB = await prisma.section.create({
      data: { gradeId, name: 'ب', orderIndex: 2 },
    });
    sectionAId = secA.id;
    sectionBId = secB.id;

    const subject = await prisma.subject.create({
      data: { schoolId, gradeId, displayName: 'الرياضيات' },
    });
    subjectId = subject.id;

    const tUser = await prisma.user.create({
      data: {
        schoolId,
        code: Math.floor(10000000 + Math.random() * 80000000),
        userType: 'TEACHER',
        name: 'معلم اختبار',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    teacherUserId = tUser.id;
    await prisma.teacher.create({ data: { userId: teacherUserId } });

    const tpl = await prisma.lessonTemplate.create({
      data: {
        subject: { connect: { id: subjectId } },
        title: `درس ${runSuffix}`,
        ownerType: 'SCHOOL',
        school: { connect: { id: schoolId } },
        createdByUser: { connect: { id: teacherUserId } },
        status: 'READY',
      },
    });
    templateId = tpl.id;

    const lesson = await prisma.lesson.create({
      data: {
        templateId,
        schoolId,
        teacherId: teacherUserId,
        subjectId,
        yearId,
        termId,
        status: 'PUBLISHED',
        deliveryMethod: 'OPEN',
        linkType: 'ADDITIONAL',
      },
    });
    lessonId = lesson.id;

    await prisma.lessonTarget.create({
      data: {
        lessonId,
        sectionId: sectionAId,
        publishedAt: new Date('2026-10-01T08:00:00Z'),
      },
    });

    const mkStudent = async (name: string, loggedIn: boolean) => {
      const u = await prisma.user.create({
        data: {
          schoolId,
          code: Math.floor(10000000 + Math.random() * 80000000),
          userType: 'STUDENT',
          name,
          passwordHash: 'hash',
          isActive: true,
          lastLoginAt: loggedIn ? new Date('2026-10-02T09:00:00Z') : null,
        },
      });
      await prisma.student.create({ data: { userId: u.id } });
      await prisma.studentEnrollment.create({
        data: {
          studentId: u.id,
          yearId,
          gradeId,
          sectionId: sectionAId,
          status: 'ACTIVE',
          isCurrent: true,
        },
      });
      return u.id;
    };

    student1Id = await mkStudent('طالب 1', true);
    student2Id = await mkStudent('طالب 2', false);

    // قيد تاريخي للطالب 2 في السنة السابقة لاختبار اكتشاف الانحراف التاريخي
    await prisma.studentEnrollment.create({
      data: {
        studentId: student2Id,
        yearId: oldYearId,
        gradeId,
        sectionId: sectionAId,
        status: 'ACTIVE',
        isCurrent: false,
      },
    });

    // الطالب 1 أكمل الدرس، الطالب 2 ما زال IN_PROGRESS
    await prisma.studentLessonProgress.create({
      data: {
        studentId: student1Id,
        lessonId,
        status: 'COMPLETED',
        completedAt: new Date('2026-10-03T10:00:00Z'),
        occurredAt: new Date('2026-10-03T10:00:00Z'),
        receivedAt: new Date('2026-10-03T10:00:00Z'),
        acceptedAt: new Date('2026-10-03T10:00:00Z'),
        effectiveCompletedAt: new Date('2026-10-03T10:00:00Z'),
        clockTrustStatus: 'TRUSTED',
      },
    });
    await prisma.studentLessonProgress.create({
      data: {
        studentId: student2Id,
        lessonId,
        status: 'IN_PROGRESS',
        seenContentRevision: 1,
      },
    });

    directorActor = {
      accountKind: 'OFFICIAL',
      userId: 999999,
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

  beforeEach(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;
  });

  afterAll(async () => {
    if (origPortalFlag === undefined) delete process.env.SUPERVISION_PORTAL_ENABLED;
    else process.env.SUPERVISION_PORTAL_ENABLED = origPortalFlag;

    await worker.stop();
    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;
    await prisma.$executeRaw`DELETE FROM rpt_student_subject_term_snapshots WHERE school_id = ${schoolId}`;
    await prisma.$executeRaw`DELETE FROM rpt_student_term_snapshots WHERE school_id = ${schoolId}`;
    await prisma.studentLessonResult.deleteMany({ where: { lessonId } });
    await prisma.studentLessonProgress.deleteMany({ where: { lessonId } });
    await prisma.lessonTarget.deleteMany({ where: { lessonId } });
    await prisma.lesson.deleteMany({ where: { schoolId } });
    await prisma.lessonTemplate.deleteMany({ where: { schoolId } });
    await prisma.subject.deleteMany({ where: { schoolId } });
    if (subjectDictId) {
      await prisma.subjectDictionary.deleteMany({ where: { id: subjectDictId } });
    }
    if (gradeDictId) {
      await prisma.gradeDictionary.deleteMany({ where: { id: gradeDictId } });
    }
    await prisma.studentEnrollment.deleteMany({ where: { year: { schoolId } } });
    const studentIds = [student1Id, student2Id].filter((id): id is number => typeof id === 'number');
    if (studentIds.length > 0) {
      await prisma.student.deleteMany({ where: { userId: { in: studentIds } } });
    }
    if (teacherUserId) await prisma.teacher.deleteMany({ where: { userId: teacherUserId } });
    if (schoolId) await prisma.user.deleteMany({ where: { schoolId } });
    if (gradeId) await prisma.section.deleteMany({ where: { gradeId } });
    if (schoolId) await prisma.schoolGrade.deleteMany({ where: { schoolId } });
    if (schoolId) await prisma.term.deleteMany({ where: { year: { schoolId } } });
    if (schoolId) await prisma.year.deleteMany({ where: { schoolId } });
    if (schoolId) await prisma.school.deleteMany({ where: { id: schoolId } });
    if (distId) await prisma.district.deleteMany({ where: { id: distId } });
    if (provId) await prisma.province.deleteMany({ where: { id: provId } });
    await prisma.$disconnect();
  });

  it('Post-Commit helpers reject tx at compile/runtime, enqueue current+historical student terms, tolerate executor failure, and honor portal disable flag', async () => {
    // فحص وقت الترجمة: PrismaService يُقبل بينما Prisma.TransactionClient مرفوض
    type AssertAcceptsPrisma = PrismaService extends PostCommitPrismaClient ? true : never;
    type AssertRejectsTx = Prisma.TransactionClient extends PostCommitPrismaClient ? never : true;
    const acceptsPrisma: AssertAcceptsPrisma = true;
    const rejectsTx: AssertRejectsTx = true;
    expect(acceptsPrisma && rejectsTx).toBe(true);

    // فحص وقت التشغيل: رفض أي كائن لا يحتوي على $transaction (مثل tx as any)
    const fakeTxExecuteRaw = jest.fn();
    const refusedTx = await markDirtySchoolTermBySchoolYearAfterCommit(
      { $executeRaw: fakeTxExecuteRaw } as unknown as PostCommitPrismaClient,
      schoolId,
      yearId,
      'ACCIDENTAL_TX',
    );
    expect(refusedTx).toBe(false);
    expect(fakeTxExecuteRaw).not.toHaveBeenCalled();

    const failingExecutor: PostCommitPrismaClient = {
      $executeRaw: jest.fn().mockRejectedValue(new Error('DB_TEMP_DOWN')),
      $transaction: jest.fn(),
    };
    const okAfterFailure = await markDirtySchoolTermBySchoolYearAfterCommit(
      failingExecutor,
      schoolId,
      yearId,
      'SIMULATED_FAIL',
    );
    expect(okAfterFailure).toBe(false);

    // Portal disabled => zero SQL calls
    process.env.SUPERVISION_PORTAL_ENABLED = 'false';
    const spy = jest.fn();
    expect(
      await markDirtySchoolTermByStudentAfterCommit(
        { $executeRaw: spy, $transaction: jest.fn() },
        schoolId,
        student2Id,
        'DISABLED',
      ),
    ).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    // بناء لقطة للسنة التاريخية حتى يدرجها markDirtySchoolTermByStudentAfterCommit
    await snapshots.refreshSchoolTermSnapshot(schoolId, oldYearId, oldTermId);

    expect(
      await markDirtySchoolTermBySchoolYearAfterCommit(
        prisma,
        schoolId,
        yearId,
        'STUDENT_CREATED',
      ),
    ).toBe(true);
    expect(
      await markDirtySchoolTermByStudentAfterCommit(
        prisma,
        schoolId,
        student2Id,
        'STUDENT_FIRST_LOGIN',
      ),
    ).toBe(true);

    const histDirty = await prisma.rptDirtySchoolTerm.findUnique({
      where: {
        schoolId_yearId_termId: { schoolId, yearId: oldYearId, termId: oldTermId },
      },
    });
    expect(histDirty).not.toBeNull();
    expect(histDirty!.reason).toBe('STUDENT_FIRST_LOGIN');

    expect(
      await markDirtySchoolTermByTemplateAfterCommit(prisma, templateId, 'LESSON_DELETE'),
    ).toBe(true);
    expect(
      await markDirtySchoolTermBySubjectAfterCommit(prisma, subjectId, 'SUBJECT_DELETE'),
    ).toBe(true);

    const row = await prisma.rptDirtySchoolTerm.findUnique({
      where: { schoolId_yearId_termId: { schoolId, yearId, termId } },
    });
    expect(row).not.toBeNull();
    expect(row!.reason).toBe('SUBJECT_DELETE');
  });

  it('GET uses the dirty queue and does not scan non-metric updated_at bumps', async () => {
    await snapshots.refreshSchoolTermSnapshot(schoolId, yearId, termId);
    const future = new Date(Date.now() + 5000);

    // 1) تحديث IN_PROGRESS يرفع updated_at فقط (لا يغيّر اللقطة)
    await prisma.$executeRaw`
      UPDATE student_lesson_progress
      SET seen_content_revision = 2, updated_at = ${future}
      WHERE student_id = ${student2Id} AND lesson_id = ${lessonId}
    `;
    // 2) تحديث إقرار مراجعة لدرس COMPLETED يرفع updated_at فقط دون المساس بـ accepted_at / effective_completed_at
    await prisma.$executeRaw`
      UPDATE student_lesson_progress
      SET seen_content_revision = 3, updated_at = ${future}
      WHERE student_id = ${student1Id} AND lesson_id = ${lessonId}
    `;

    const res = await reporting.getDashboardOverview(directorActor, {
      periodPreset: 'TERM',
      schoolUuid,
    });
    expect(res.meta.dataFreshnessMode).toBe('SNAPSHOT');

    const dirty = await prisma.rptDirtySchoolTerm.findUnique({
      where: { schoolId_yearId_termId: { schoolId, yearId, termId } },
    });
    expect(dirty).toBeNull();
  });

  it('Worker Safety Reconciler detects silent first-login and section-transfer drift, enqueues dirty, and refreshes snapshot to match LIVE', async () => {
    await snapshots.refreshSchoolTermSnapshot(schoolId, yearId, termId);

    // محاكاة فقدان إشارة dirty بعد COMMIT: أول دخول للطالب 2 + نقل الطالب 2 إلى شعبة ب
    await prisma.user.update({
      where: { id: student2Id },
      data: { lastLoginAt: new Date('2026-10-05T09:00:00Z') },
    });
    await prisma.studentEnrollment.updateMany({
      where: { studentId: student2Id, yearId },
      data: { sectionId: sectionBId },
    });

    // لا يوجد صف في dirty queue قبل تشغيل المصلّح
    expect(
      await prisma.rptDirtySchoolTerm.findUnique({
        where: { schoolId_yearId_termId: { schoolId, yearId, termId } },
      }),
    ).toBeNull();

    const rec = await snapshots.reconcileStaleActiveSchoolTerms(50);
    expect(rec.enqueuedPairs.some((p) => p.schoolId === schoolId && p.termId === termId)).toBe(true);

    worker.configureForTesting({
      enabled: true,
      batchSize: 15,
      pollIntervalMs: 180_000,
      reconcileIntervalMs: 0,
    });
    const cycle = await worker.runCycleNow();
    expect(cycle.executed).toBe(true);
    expect(cycle.dirtyClearedCount).toBeGreaterThanOrEqual(1);

    const snap2 = await prisma.rptStudentTermSnapshot.findUnique({
      where: {
        schoolId_yearId_termId_studentId: {
          schoolId,
          yearId,
          termId,
          studentId: student2Id,
        },
      },
    });
    expect(snap2?.hasLoggedIn).toBe(true);
    expect(snap2?.sectionId).toBe(sectionBId);
  });

  it('Reconciler detects historical non-current year drift, enforces SQL LIMIT, and repairs both current and historical snapshots', async () => {
    await snapshots.refreshSchoolTermSnapshot(schoolId, yearId, termId);
    await snapshots.refreshSchoolTermSnapshot(schoolId, oldYearId, oldTermId);
    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;

    // تعطيل الطالب 2 بصمت (يؤثر على اللقطة الحالية والتاريخية معاً) دون استدعاء markDirty
    await prisma.user.update({
      where: { id: student2Id },
      data: { isActive: false },
    });

    try {
      // اختبار احترام LIMIT=1 داخل SQL
      const limited = await snapshots.reconcileStaleActiveSchoolTerms(1);
      expect(limited.enqueuedCount).toBe(1);
      expect(limited.enqueuedPairs).toHaveLength(1);

      // الجولة التالية تلتقط الفصل المتبقي
      const remaining = await snapshots.reconcileStaleActiveSchoolTerms(50);
      expect(remaining.enqueuedCount).toBeGreaterThanOrEqual(1);

      const dirtyRows = await prisma.rptDirtySchoolTerm.findMany({
        where: { schoolId },
      });
      expect(
        dirtyRows.some((d) => d.yearId === yearId && d.termId === termId),
      ).toBe(true);
      expect(
        dirtyRows.some((d) => d.yearId === oldYearId && d.termId === oldTermId),
      ).toBe(true);

      worker.configureForTesting({
        enabled: true,
        batchSize: 15,
        pollIntervalMs: 180_000,
        reconcileIntervalMs: 0,
      });
      const cycle = await worker.runCycleNow();
      expect(cycle.executed).toBe(true);
      expect(cycle.dirtyClearedCount).toBeGreaterThanOrEqual(2);

      const [currSnapCount, histSnapCount] = await Promise.all([
        prisma.rptStudentTermSnapshot.count({ where: { schoolId, yearId, termId } }),
        prisma.rptStudentTermSnapshot.count({ where: { schoolId, yearId: oldYearId, termId: oldTermId } }),
      ]);
      expect(currSnapCount).toBe(1);
      expect(histSnapCount).toBe(0);
    } finally {
      await prisma.user.update({
        where: { id: student2Id },
        data: { isActive: true },
      });
    }
  });

  it('Reconciler detects silent Subject.dictionaryId drift, repairs snapshot, and does not re-flag in a loop', async () => {
    await snapshots.refreshSchoolTermSnapshot(schoolId, yearId, termId);
    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;

    const beforeSubSnap = await prisma.rptStudentSubjectTermSnapshot.findFirst({
      where: { schoolId, yearId, termId, subjectId },
    });
    expect(beforeSubSnap).not.toBeNull();
    expect(beforeSubSnap!.subjectDictionaryId).toBeNull();

    // تعديل dictionaryId للمادة مباشرةً في DB دون استدعاء markDirty
    await prisma.subject.update({
      where: { id: subjectId },
      data: { dictionaryId: subjectDictId },
    });

    const rec1 = await snapshots.reconcileStaleActiveSchoolTerms(50);
    expect(
      rec1.enqueuedPairs.some(
        (p) => p.schoolId === schoolId && p.yearId === yearId && p.termId === termId && p.reason === 'RECONCILE_DRIFT',
      ),
    ).toBe(true);

    worker.configureForTesting({
      enabled: true,
      batchSize: 15,
      pollIntervalMs: 180_000,
      reconcileIntervalMs: 0,
    });
    const cycle = await worker.runCycleNow();
    expect(cycle.executed).toBe(true);

    const afterSubSnap = await prisma.rptStudentSubjectTermSnapshot.findFirst({
      where: { schoolId, yearId, termId, subjectId },
    });
    expect(afterSubSnap?.subjectDictionaryId).toBe(subjectDictId);

    // إعادة تشغيل المصلّح لا يجب أن تعيد إدراج المدرسة/الفصل (لا توجد حلقة زائفة)
    const rec2 = await snapshots.reconcileStaleActiveSchoolTerms(50);
    expect(
      rec2.enqueuedPairs.some(
        (p) => p.schoolId === schoolId && p.yearId === yearId && p.termId === termId,
      ),
    ).toBe(false);
  });

  it('Reconciler detects silent soft-delete of a completed progress row (B5) and refreshes snapshot', async () => {
    await snapshots.refreshSchoolTermSnapshot(schoolId, yearId, termId);
    await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;

    const beforeSnap = await prisma.rptStudentTermSnapshot.findUnique({
      where: {
        schoolId_yearId_termId_studentId: {
          schoolId,
          yearId,
          termId,
          studentId: student1Id,
        },
      },
    });
    expect(beforeSnap?.completedDueCount).toBe(1);

    // حذف ناعم صامت لسجل التقدم المكتمل دون استدعاء markDirty
    const futureDelete = new Date(Date.now() + 5000);
    await prisma.studentLessonProgress.updateMany({
      where: { studentId: student1Id, lessonId },
      data: { isDeleted: true, deletedAt: futureDelete },
    });

    try {
      const rec = await snapshots.reconcileStaleActiveSchoolTerms(50);
      expect(
        rec.enqueuedPairs.some(
          (p) =>
            p.schoolId === schoolId &&
            p.yearId === yearId &&
            p.termId === termId &&
            p.reason === 'RECONCILE_DRIFT',
        ),
      ).toBe(true);

      await snapshots.processDirtyQueue(10);
      const afterSnap = await prisma.rptStudentTermSnapshot.findUnique({
        where: {
          schoolId_yearId_termId_studentId: {
            schoolId,
            yearId,
            termId,
            studentId: student1Id,
          },
        },
      });
      expect(afterSnap?.completedDueCount).toBe(0);
    } finally {
      await prisma.studentLessonProgress.updateMany({
        where: { studentId: student1Id, lessonId },
        data: { isDeleted: false, deletedAt: null },
      });
    }
  });
});
