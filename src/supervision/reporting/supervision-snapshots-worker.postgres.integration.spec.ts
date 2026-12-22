// src/supervision/reporting/supervision-snapshots-worker.postgres.integration.spec.ts
import 'dotenv/config';
import { AppType, SchoolSector, UserType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';
import {
  SupervisionSnapshotsWorkerService,
  resolveSnapshotWorkerConfig,
} from './supervision-snapshots-worker.service';

describe('Supervision Snapshots Worker: Dirty-Queue Race Safety, Cross-Worker Lock, Overlap Guard, LIVE<->SNAPSHOT, Shutdown & Flag Guard (PostgreSQL)', () => {
  const runId = `snapw_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  let prisma: PrismaService;
  let scopeResolver: SupervisionScopeResolverService;
  let snapshots: SupervisionSnapshotsService;
  let contextService: SupervisionReportingContextService;
  let reportingService: SupervisionReportingService;
  let worker: SupervisionSnapshotsWorkerService;

  let provinceId: number;
  let districtId: number;
  let schoolId: number;
  let schoolUuid: string;
  let yearId: number;
  let termId: number;
  let gradeId: number;
  let sectionId: number;
  let subjectId: number;
  let teacherId: number;
  let student1Id: number;
  let student2Id: number;
  let lesson1Id: number;
  let lesson2Id: number;
  let directorId: number;
  let directorActor: SupervisionAuthenticatedActor;

  const originalPortalFlag = process.env.SUPERVISION_PORTAL_ENABLED;

  beforeAll(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    prisma = new PrismaService();
    await prisma.$connect();

    scopeResolver = new SupervisionScopeResolverService(prisma);
    snapshots = new SupervisionSnapshotsService(prisma);
    contextService = new SupervisionReportingContextService(prisma, scopeResolver);
    reportingService = new SupervisionReportingService(prisma, contextService);
    worker = new SupervisionSnapshotsWorkerService(snapshots);

    const prov = await prisma.province.create({
      data: { name: `محافظة لقطات ${runId}` },
    });
    provinceId = prov.id;

    const dist = await prisma.district.create({
      data: { name: `مديرية لقطات ${runId}`, provinceId },
    });
    districtId = dist.id;

    const schoolCode = 950000 + Math.floor(Math.random() * 40000);
    const school = await prisma.school.create({
      data: {
        schoolCode,
        name: `مدرسة لقطات ${runId}`,
        appType: AppType.PUBLIC,
        districtId,
        sector: SchoolSector.GOVERNMENT,
        isActive: true,
        isDeleted: false,
        isExcludedFromSupervision: false,
        studentAccountsReadyAt: new Date(Date.now() - 86_400_000),
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;

    const year = await prisma.year.create({
      data: {
        schoolId,
        name: `سنة ${runId}`,
        isCurrent: true,
      },
    });
    yearId = year.id;

    const term = await prisma.term.create({
      data: {
        yearId,
        name: 'الفصل الأول',
        orderIndex: 1,
        isCurrent: true,
        startDate: new Date('2026-09-01T00:00:00Z'),
        endDate: new Date('2027-01-31T00:00:00Z'),
      },
    });
    termId = term.id;

    const grade = await prisma.schoolGrade.create({
      data: { schoolId, displayName: 'الصف الثامن', sortOrder: 1 },
    });
    gradeId = grade.id;

    const section = await prisma.section.create({
      data: { gradeId, name: 'أ', orderIndex: 1 },
    });
    sectionId = section.id;

    const subject = await prisma.subject.create({
      data: { schoolId, displayName: `رياضيات ${runId}`, gradeId },
    });
    subjectId = subject.id;

    const baseCode = 9600000 + Math.floor(Math.random() * 100000);
    const teacherUser = await prisma.user.create({
      data: {
        schoolId,
        userType: UserType.TEACHER,
        code: baseCode + 1,
        name: `معلم ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
      },
    });
    await prisma.teacher.create({ data: { userId: teacherUser.id } });
    teacherId = teacherUser.id;

    const s1 = await prisma.user.create({
      data: {
        schoolId,
        userType: UserType.STUDENT,
        code: baseCode + 2,
        name: `طالب 1 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
        lastLoginAt: new Date(Date.now() - 3600_000),
      },
    });
    await prisma.student.create({ data: { userId: s1.id } });
    await prisma.studentEnrollment.create({
      data: {
        studentId: s1.id,
        yearId,
        gradeId,
        sectionId,
        status: 'ACTIVE',
        isCurrent: true,
      },
    });
    student1Id = s1.id;

    const s2 = await prisma.user.create({
      data: {
        schoolId,
        userType: UserType.STUDENT,
        code: baseCode + 3,
        name: `طالب 2 ${runId}`,
        passwordHash: 'hash',
        isActive: true,
        isDeleted: false,
        lastLoginAt: new Date(Date.now() - 3600_000),
      },
    });
    await prisma.student.create({ data: { userId: s2.id } });
    await prisma.studentEnrollment.create({
      data: {
        studentId: s2.id,
        yearId,
        gradeId,
        sectionId,
        status: 'ACTIVE',
        isCurrent: true,
      },
    });
    student2Id = s2.id;

    const pubTime = new Date(Date.now() - 7200_000);
    const tpl1 = await prisma.lessonTemplate.create({
      data: {
        subjectId,
        title: `درس 1 ${runId}`,
        orderIndex: 1,
        questionsRevision: 1,
      },
    });
    const l1 = await prisma.lesson.create({
      data: {
        schoolId,
        yearId,
        termId,
        subjectId,
        templateId: tpl1.id,
        teacherId,
        status: 'PUBLISHED',
        isActive: true,
        targets: { create: { sectionId, publishedAt: pubTime } },
      },
    });
    lesson1Id = l1.id;

    const tpl2 = await prisma.lessonTemplate.create({
      data: {
        subjectId,
        title: `درس 2 ${runId}`,
        orderIndex: 2,
        questionsRevision: 1,
      },
    });
    const l2 = await prisma.lesson.create({
      data: {
        schoolId,
        yearId,
        termId,
        subjectId,
        templateId: tpl2.id,
        teacherId,
        status: 'PUBLISHED',
        isActive: true,
        targets: { create: { sectionId, publishedAt: pubTime } },
      },
    });
    lesson2Id = l2.id;

    const compTime = new Date(Date.now() - 3600_000);
    await prisma.studentLessonProgress.create({
      data: {
        studentId: student1Id,
        lessonId: lesson1Id,
        status: 'COMPLETED',
        completedAt: compTime,
        receivedAt: compTime,
        effectiveCompletedAt: compTime,
        clockTrustStatus: 'TRUSTED',
      },
    });
    await prisma.studentLessonResult.create({
      data: {
        studentId: student1Id,
        lessonId: lesson1Id,
        totalQuestions: 1,
        correctQuestions: 1,
        earnedPoints: 8,
        totalPoints: 10,
        percent: 80,
        gradeLabel: 'جيد جداً',
        calculatedAt: compTime,
        receivedAt: compTime,
        acceptedAt: compTime,
        effectiveEventAt: compTime,
        clockTrustStatus: 'TRUSTED',
      },
    });

    const dir = await prisma.supervisionUser.create({
      data: {
        username: `dir_${runId}`,
        name: `مدير ${runId}`,
        jobTitle: 'مدير عام التربية',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId,
        passwordHash: 'hash',
        isActive: true,
      },
    });
    directorId = dir.id;
    directorActor = {
      accountKind: 'OFFICIAL',
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      userId: dir.id,
      userUuid: dir.uuid,
      name: dir.name,
      jobTitle: dir.jobTitle,
      provinceId,
      districtId: null,
      schoolId: null,
      mustChangePassword: false,
      sessionUuid: `sess_${runId}`,
    };
  }, 30000);

  afterEach(async () => {
    await worker.stop();
    worker = new SupervisionSnapshotsWorkerService(snapshots);
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
  });

  afterAll(async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = originalPortalFlag;
    try {
      await worker.stop();
      if (schoolId) {
        await prisma.$executeRaw`DELETE FROM rpt_dirty_school_terms WHERE school_id = ${schoolId}`;
        await prisma.$executeRaw`DELETE FROM rpt_student_subject_term_snapshots WHERE school_id = ${schoolId}`;
        await prisma.$executeRaw`DELETE FROM rpt_student_term_snapshots WHERE school_id = ${schoolId}`;
        await prisma.studentLessonResult.deleteMany({
          where: { lesson: { schoolId } },
        });
        await prisma.studentLessonProgress.deleteMany({
          where: { lesson: { schoolId } },
        });
        await prisma.lessonTarget.deleteMany({
          where: { lesson: { schoolId } },
        });
        await prisma.lesson.deleteMany({ where: { schoolId } });
        if (subjectId) {
          await prisma.lessonTemplate.deleteMany({ where: { subjectId } });
        }
        await prisma.subject.deleteMany({ where: { schoolId } });
        await prisma.studentEnrollment.deleteMany({
          where: { year: { schoolId } },
        });
        await prisma.student.deleteMany({ where: { user: { schoolId } } });
        await prisma.teacher.deleteMany({ where: { user: { schoolId } } });
        await prisma.user.deleteMany({ where: { schoolId } });
        await prisma.section.deleteMany({ where: { grade: { schoolId } } });
        await prisma.schoolGrade.deleteMany({ where: { schoolId } });
        await prisma.term.deleteMany({ where: { year: { schoolId } } });
        await prisma.year.deleteMany({ where: { schoolId } });
        await prisma.school.deleteMany({ where: { id: schoolId } });
      }
      if (directorId) {
        await prisma.supervisionUser.deleteMany({ where: { id: directorId } });
      }
      if (districtId) {
        await prisma.district.deleteMany({ where: { id: districtId } });
      }
      if (provinceId) {
        await prisma.province.deleteMany({ where: { id: provinceId } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('1) preserves a new dirty signal that arrives mid-refresh (no lost updates) and processes it on the next cycle', async () => {
    await snapshots.markDirtySchoolTerm(schoolId, yearId, termId, 'INITIAL_MARK');

    let concurrentMarkInjected = false;
    const firstRefresh = await snapshots.refreshSchoolTermSnapshot(
      schoolId,
      yearId,
      termId,
      undefined,
      {
        onBeforeDirtyDelete: async () => {
          // محاكاة وصول نتيجة طالب + إشارة تغيير جديدة أثناء تنفيذ إعادة الحساب قبل الحذف المشروط
          const midTime = new Date();
          await prisma.studentLessonProgress.create({
            data: {
              studentId: student2Id,
              lessonId: lesson2Id,
              status: 'COMPLETED',
              completedAt: midTime,
              receivedAt: midTime,
              effectiveCompletedAt: midTime,
              clockTrustStatus: 'TRUSTED',
            },
          });
          await prisma.studentLessonResult.create({
            data: {
              studentId: student2Id,
              lessonId: lesson2Id,
              totalQuestions: 1,
              correctQuestions: 1,
              earnedPoints: 10,
              totalPoints: 10,
              percent: 100,
              gradeLabel: 'ممتاز',
              calculatedAt: midTime,
              receivedAt: midTime,
              acceptedAt: midTime,
              effectiveEventAt: midTime,
              clockTrustStatus: 'TRUSTED',
            },
          });
          await snapshots.markDirtySchoolTerm(
            schoolId,
            yearId,
            termId,
            'MID_REFRESH_SYNC',
          );
          concurrentMarkInjected = true;
        },
      },
    );

    expect(concurrentMarkInjected).toBe(true);
    expect(firstRefresh.skippedLocked).toBe(false);
    // لم يُحذف الصف لأن علامة MID_REFRESH_SYNC أحدث من observedLastMarkedAt!
    expect(firstRefresh.dirtyCleared).toBe(false);

    const remainingDirty = await prisma.rptDirtySchoolTerm.findUnique({
      where: {
        schoolId_yearId_termId: { schoolId, yearId, termId },
      },
    });
    expect(remainingDirty).not.toBeNull();
    expect(remainingDirty!.reason).toBe('MID_REFRESH_SYNC');

    // الدورة التالية تلتقط الإشارة الجديدة وتضمّن نتيجة الطالب 2 وتمسح الصف بنجاح
    const secondRefresh = await snapshots.refreshSchoolTermSnapshot(
      schoolId,
      yearId,
      termId,
    );
    expect(secondRefresh.skippedLocked).toBe(false);
    expect(secondRefresh.dirtyCleared).toBe(true);

    const dirtyAfterSecond = await prisma.rptDirtySchoolTerm.findUnique({
      where: {
        schoolId_yearId_termId: { schoolId, yearId, termId },
      },
    });
    expect(dirtyAfterSecond).toBeNull();

    const snapStu2 = await prisma.rptStudentTermSnapshot.findUnique({
      where: {
        schoolId_yearId_termId_studentId: {
          schoolId,
          yearId,
          termId,
          studentId: student2Id,
        },
      },
    });
    expect(snapStu2).not.toBeNull();
    expect(snapStu2!.completedDueCount).toBe(1);
    expect(Number(snapStu2!.understandingPercent)).toBe(100);
  });

  it('2) prevents two concurrent workers from refreshing the same (school, year, term) via pg_try_advisory_xact_lock', async () => {
    await snapshots.markDirtySchoolTerm(schoolId, yearId, termId, 'LOCK_TEST');

    let releaseWorker1!: () => void;
    const worker1Entered = new Promise<void>((resolve) => {
      void (async () => {
        // سيُستدعى resolve داخل الخطاف
      })();
      resolve();
    });
    void worker1Entered;

    let notifyWorker1Locked!: () => void;
    const worker1Locked = new Promise<void>((res) => {
      notifyWorker1Locked = res;
    });
    const gate = new Promise<void>((res) => {
      releaseWorker1 = res;
    });

    const p1 = snapshots.refreshSchoolTermSnapshot(
      schoolId,
      yearId,
      termId,
      undefined,
      {
        onBeforeDirtyDelete: async () => {
          notifyWorker1Locked();
          await gate;
        },
      },
    );

    // ننتظر حتى يمسك العامل الأول القفل فعلياً داخل PostgreSQL
    await worker1Locked;

    // العامل الثاني يحاول تحديث نفس المدرسة والفصل بالتوازي -> يُتخطى فوراً دون حجب أو ازدواجية
    const res2 = await snapshots.refreshSchoolTermSnapshot(
      schoolId,
      yearId,
      termId,
    );
    expect(res2.skippedLocked).toBe(true);
    expect(res2.dirtyCleared).toBe(false);
    expect(res2.studentTermRows).toBe(0);

    // تحرير العامل الأول ليكمل بنجاح
    releaseWorker1();
    const res1 = await p1;
    expect(res1.skippedLocked).toBe(false);
    expect(res1.dirtyCleared).toBe(true);
    expect(res1.studentTermRows).toBe(2);
  });

  it('3) prevents overlapping cycles inside the same worker instance via inFlight guard', async () => {
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((res) => {
      releaseBatch = res;
    });
    let notifyStarted!: () => void;
    const batchStarted = new Promise<void>((res) => {
      notifyStarted = res;
    });

    const spy = jest
      .spyOn(snapshots, 'processDirtyQueue')
      .mockImplementationOnce(async () => {
        notifyStarted();
        await batchGate;
        return [];
      });

    try {
      const cycle1Promise = worker.runCycleNow();
      await batchStarted;
      expect(worker.hasInFlightCycle()).toBe(true);

      const cycle2 = await worker.runCycleNow();
      expect(cycle2.executed).toBe(false);
      expect(cycle2.skippedReason).toBe('OVERLAPPING_CYCLE');
      expect(spy).toHaveBeenCalledTimes(1);

      releaseBatch();
      const cycle1 = await cycle1Promise;
      expect(cycle1.executed).toBe(true);
      expect(worker.hasInFlightCycle()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('4) supports graceful shutdown: awaits in-flight cycle, clears timer, and blocks subsequent runs', async () => {
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((res) => {
      releaseBatch = res;
    });
    let notifyStarted!: () => void;
    const batchStarted = new Promise<void>((res) => {
      notifyStarted = res;
    });
    let cycleFinished = false;

    const spy = jest
      .spyOn(snapshots, 'processDirtyQueue')
      .mockImplementationOnce(async () => {
        notifyStarted();
        await batchGate;
        cycleFinished = true;
        return [];
      });

    try {
      worker.configureForTesting({ pollIntervalMs: 60_000, batchSize: 15, enabled: true });
      expect(worker.start()).toBe(true);
      expect(worker.isRunning()).toBe(true);

      const cyclePromise = worker.runCycleNow();
      await batchStarted;

      const stopPromise = worker.stop();
      expect(worker.isRunning()).toBe(false);
      expect(cycleFinished).toBe(false);

      releaseBatch();
      await Promise.all([cyclePromise, stopPromise]);
      expect(cycleFinished).toBe(true);
      expect(worker.hasInFlightCycle()).toBe(false);

      const afterStop = await worker.runCycleNow();
      expect(afterStop.executed).toBe(false);
      expect(afterStop.skippedReason).toBe('STOPPED');
    } finally {
      spy.mockRestore();
    }
  });

  it('5) disables scheduling and issues ZERO rpt_* queries when SUPERVISION_PORTAL_ENABLED=false', async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'false';
    const spy = jest.spyOn(snapshots, 'processDirtyQueue');
    try {
      expect(worker.start()).toBe(false);
      expect(worker.isRunning()).toBe(false);

      const res = await worker.runCycleNow();
      expect(res.executed).toBe(false);
      expect(res.skippedReason).toBe('PORTAL_DISABLED');
      expect(spy).not.toHaveBeenCalled();

      // التحقق من القيم الافتراضية القابلة للضبط (3 دقائق، 15 صفاً)
      const defaults = resolveSnapshotWorkerConfig({});
      expect(defaults.pollIntervalMs).toBe(180_000);
      expect(defaults.batchSize).toBe(15);
      expect(defaults.enabled).toBe(true);
    } finally {
      spy.mockRestore();
      process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    }
  });

  it('6) transitions seamlessly LIVE -> SNAPSHOT -> LIVE with exact KPI parity after worker cycle', async () => {
    // مسح اللقطات + وضع علامة dirty للتأكد من البدء في وضع LIVE
    await prisma.$executeRaw`DELETE FROM rpt_student_subject_term_snapshots WHERE school_id = ${schoolId}`;
    await prisma.$executeRaw`DELETE FROM rpt_student_term_snapshots WHERE school_id = ${schoolId}`;
    await snapshots.markDirtySchoolTerm(schoolId, yearId, termId, 'PARITY_TEST');

    const liveOverview = await reportingService.getDashboardOverview(
      directorActor,
      { periodPreset: 'TERM', termOrder: 1 },
    );
    expect(liveOverview.meta.dataFreshnessMode).toBe('LIVE');

    // تشغيل دورة العامل -> يجب أن تعالج صف مدرستنا وتنظف dirty
    const cycle = await worker.runCycleNow();
    expect(cycle.executed).toBe(true);
    const schoolRefresh = cycle.results.find(
      (r) => r.schoolId === schoolId && r.yearId === yearId && r.termId === termId,
    );
    // إذا كانت هناك صفوف dirty أقدم في asas_dev (أكثر من 15)، نحدّث مدرستنا صراحةً للتحقق من التحول
    if (!schoolRefresh) {
      const direct = await snapshots.refreshSchoolTermSnapshot(
        schoolId,
        yearId,
        termId,
      );
      expect(direct.dirtyCleared).toBe(true);
    } else {
      expect(schoolRefresh.dirtyCleared).toBe(true);
    }

    const snapOverview = await reportingService.getDashboardOverview(
      directorActor,
      { periodPreset: 'TERM', termOrder: 1 },
    );
    expect(snapOverview.meta.dataFreshnessMode).toBe('SNAPSHOT');

    // تطابق رياضي كامل بين LIVE و SNAPSHOT لجميع المؤشرات والتفصيلات
    expect(snapOverview.data.kpis).toEqual(liveOverview.data.kpis);
    expect(snapOverview.data.breakdownRows).toEqual(
      liveOverview.data.breakdownRows,
    );

    // عند وصول تغيير جديد (dirty) -> يعود التقرير تلقائياً إلى LIVE حتى الدورة التالية
    await snapshots.markDirtySchoolTerm(schoolId, yearId, termId, 'NEW_EVENT');
    const backToLive = await reportingService.getDashboardOverview(
      directorActor,
      { periodPreset: 'TERM', termOrder: 1 },
    );
    expect(backToLive.meta.dataFreshnessMode).toBe('LIVE');
  });
});
