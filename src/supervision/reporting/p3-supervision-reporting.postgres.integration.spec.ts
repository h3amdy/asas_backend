// src/supervision/reporting/p3-supervision-reporting.postgres.integration.spec.ts
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';

/**
 * اختبار تكامل حقيقي على PostgreSQL Staging (asas_dev) للمرحلة P3:
 * يثبت تنفيذياً على SQL الفعلي لكل مسار تقرير من الشاشات 1–4 و6:
 *  1) عزل نطاقات الموجه المترابطة (منع التركيبات المتقاطعة Cross-Product عبر تكليفين متباينين).
 *  2) العزل التاريخي للفترات (أكتوبر مقابل نوفمبر + عدم تأثر أكتوبر بإعادة حل أو نشر لاحق في نوفمبر).
 *  3) الدروس القرائية + NO_DUE_LESSONS / NO_RESULTS (NULL ≠ 0%) + ترتيب NULLS LAST + R-01.
 *  4) استبعاد مدرسة مفهوم + 404 Anti-Enumeration + عزل مدير المدرسة + تطبيع رقم واتساب.
 *  5) حياد meta.dataQuality.subjectDictionaryCoveragePercent تجاه فلتر المادة.
 *  6) لقطات M4 + قائمة Dirty + التطابق الرياضي الكامل بين SNAPSHOT وLIVE + تجاوز اللقطات لتكليف SELECTED_TEACHERS.
 */
describe('P3 Supervision Reporting, M4 Snapshots & Correlated Scope Isolation (PostgreSQL)', () => {
  const runSuffix = `p3_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  let prisma: PrismaService;
  let scopeResolver: SupervisionScopeResolverService;
  let snapshotsService: SupervisionSnapshotsService;
  let contextService: SupervisionReportingContextService;
  let reportingService: SupervisionReportingService;

  // IDs للتنظيف
  let provinceId: number;
  let district1Id: number;
  let district2Id: number;
  let gradeDictId: number;
  let dictMathId: number;
  let dictArabicId: number;

  let schoolAId: number;
  let schoolAUuid: string;
  let schoolBId: number;
  let schoolBUuid: string;
  let schoolCId: number;
  let schoolCUuid: string;
  let excludedSchoolId: number;
  let excludedSchoolUuid: string;

  let yearAId: number;
  let termA1Id: number;
  let yearBId: number;
  let termB1Id: number;
  let yearCId: number;
  let termC1Id: number;
  let yearEId: number;
  let termE1Id: number;

  let gradeAId: number;
  let sectionA1Id: number;
  let gradeBId: number;
  let sectionB1Id: number;
  let gradeCId: number;
  let sectionC1Id: number;
  let gradeEId: number;
  let sectionE1Id: number;

  let subjAMathId: number;
  let subjAArabicId: number;
  let subjALocalId: number;
  let subjBMathId: number;
  let subjBArabicId: number;
  let subjEMathId: number;

  let principalAUserId: number;
  let principalAUserUuid: string;
  let teacherA1Id: number;
  let teacherA1Uuid: string;
  let teacherA2Id: number;
  let teacherA2Uuid: string;
  let teacherB1Id: number;
  let teacherB1Uuid: string;
  let teacherE1Id: number;

  let studentA1Id: number;
  let studentA1Uuid: string;
  let studentA2Id: number;
  let studentA2Uuid: string;
  let studentB1Id: number;
  let studentB1Uuid: string;
  let studentC1Id: number;
  let studentC1Uuid: string;
  let studentE1Id: number;

  let lessonA1MathUuid: string;
  let lessonA1ReadingUuid: string;
  let lessonA1FutureUuid: string;
  let lessonA1ArabicUuid: string;
  let lessonA2MathUuid: string;
  let lessonB1ArabicUuid: string;
  let lessonB1MathUuid: string;

  let platformAdminId: number;
  let directorUserId: number;
  let directorUserUuid: string;
  let supervisorUserId: number;
  let supervisorUserUuid: string;
  let subjectOnlySupervisorId: number;
  let subjectOnlySupervisorUuid: string;

  let directorActor: SupervisionAuthenticatedActor;
  let supervisorActor: SupervisionAuthenticatedActor;
  let subjectOnlySupervisorActor: SupervisionAuthenticatedActor;
  let principalAActor: SupervisionAuthenticatedActor;

  const octPub = new Date('2026-10-05T08:00:00Z');
  const octComp = new Date('2026-10-10T10:00:00Z');
  const novPub = new Date('2026-11-05T08:00:00Z');
  const novRetry = new Date('2026-11-10T10:00:00Z');

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    scopeResolver = new SupervisionScopeResolverService(prisma);
    snapshotsService = new SupervisionSnapshotsService(prisma);
    contextService = new SupervisionReportingContextService(prisma, scopeResolver);
    reportingService = new SupervisionReportingService(prisma, contextService);

    // 1) الجغرافيا + القاموس
    const prov = await prisma.province.create({
      data: { name: `محافظة اختبار ${runSuffix}` },
    });
    provinceId = prov.id;

    const d1 = await prisma.district.create({
      data: { name: `مديرية 1 ${runSuffix}`, provinceId },
    });
    const d2 = await prisma.district.create({
      data: { name: `مديرية 2 ${runSuffix}`, provinceId },
    });
    district1Id = d1.id;
    district2Id = d2.id;

    const gd = await prisma.gradeDictionary.create({
      data: { code: `G7_${runSuffix}`, defaultName: 'الصف السابع' },
    });
    gradeDictId = gd.id;

    const dm = await prisma.subjectDictionary.create({
      data: {
        code: `MATH_${runSuffix}`,
        defaultName: 'الرياضيات',
        gradeDictionaryId: gradeDictId,
      },
    });
    const da = await prisma.subjectDictionary.create({
      data: {
        code: `ARAB_${runSuffix}`,
        defaultName: 'اللغة العربية',
        gradeDictionaryId: gradeDictId,
      },
    });
    dictMathId = dm.id;
    dictArabicId = da.id;

    // 2) المدارس الأربع: A, B (مديرية 1), C (مديرية 2 بلا دروس), E (مستبعدة)
    const baseSchoolCode = 900000 + Math.floor(Math.random() * 90000);
    const sA = await prisma.school.create({
      data: {
        schoolCode: baseSchoolCode + 1,
        appType: 'PUBLIC',
        name: `مدرسة أ ${runSuffix}`,
        displayName: `مدرسة أ ${runSuffix}`,
        districtId: district1Id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'),
        isExcludedFromSupervision: false,
      },
    });
    schoolAId = sA.id;
    schoolAUuid = sA.uuid;

    const sB = await prisma.school.create({
      data: {
        schoolCode: baseSchoolCode + 2,
        appType: 'PUBLIC',
        name: `مدرسة ب ${runSuffix}`,
        displayName: `مدرسة ب ${runSuffix}`,
        districtId: district1Id,
        sector: 'PRIVATE',
        studentAccountsReadyAt: new Date('2026-09-02T08:00:00Z'),
        isExcludedFromSupervision: false,
      },
    });
    schoolBId = sB.id;
    schoolBUuid = sB.uuid;

    const sC = await prisma.school.create({
      data: {
        schoolCode: baseSchoolCode + 3,
        appType: 'PUBLIC',
        name: `مدرسة ج ${runSuffix}`,
        displayName: `مدرسة ج ${runSuffix}`,
        districtId: district2Id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: null, // لم تُسلّم البيانات
        isExcludedFromSupervision: false,
      },
    });
    schoolCId = sC.id;
    schoolCUuid = sC.uuid;

    const sE = await prisma.school.create({
      data: {
        schoolCode: baseSchoolCode + 4,
        appType: 'PUBLIC',
        name: `مدرسة مفهوم المستبعدة ${runSuffix}`,
        displayName: `مدرسة مفهوم المستبعدة ${runSuffix}`,
        districtId: district1Id,
        sector: 'PRIVATE',
        studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'),
        isExcludedFromSupervision: true,
      },
    });
    excludedSchoolId = sE.id;
    excludedSchoolUuid = sE.uuid;

    // 3) السنوات والفصول والصفوف والشعب
    const setupSchoolAcademic = async (schoolId: number) => {
      const y = await prisma.year.create({
        data: { schoolId, name: '2026-2027', isCurrent: true },
      });
      const t1 = await prisma.term.create({
        data: { yearId: y.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true },
      });
      const g = await prisma.schoolGrade.create({
        data: { schoolId, displayName: 'الصف السابع', sortOrder: 1 },
      });
      const sec = await prisma.section.create({
        data: { gradeId: g.id, name: 'أ', orderIndex: 1 },
      });
      return { y, t1, g, sec };
    };

    const acA = await setupSchoolAcademic(schoolAId);
    yearAId = acA.y.id; termA1Id = acA.t1.id; gradeAId = acA.g.id; sectionA1Id = acA.sec.id;
    const secA2 = await prisma.section.create({
      data: { gradeId: gradeAId, name: 'ب', orderIndex: 2 },
    });

    const acB = await setupSchoolAcademic(schoolBId);
    yearBId = acB.y.id; termB1Id = acB.t1.id; gradeBId = acB.g.id; sectionB1Id = acB.sec.id;

    const acC = await setupSchoolAcademic(schoolCId);
    yearCId = acC.y.id; termC1Id = acC.t1.id; gradeCId = acC.g.id; sectionC1Id = acC.sec.id;

    const acE = await setupSchoolAcademic(excludedSchoolId);
    yearEId = acE.y.id; termE1Id = acE.t1.id; gradeEId = acE.g.id; sectionE1Id = acE.sec.id;

    // 4) المواد (بما فيها مادة محلية غير مرتبطة بالقاموس في مدرسة A لاختبار dataQuality)
    const subAM = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, dictionaryId: dictMathId, displayName: 'الرياضيات' },
    });
    const subAA = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, dictionaryId: dictArabicId, displayName: 'اللغة العربية' },
    });
    const subAL = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, dictionaryId: null, displayName: 'مادة محلية غير مربوطة' },
    });
    subjAMathId = subAM.id; subjAArabicId = subAA.id; subjALocalId = subAL.id;

    const subBM = await prisma.subject.create({
      data: { schoolId: schoolBId, gradeId: gradeBId, dictionaryId: dictMathId, displayName: 'الرياضيات' },
    });
    const subBA = await prisma.subject.create({
      data: { schoolId: schoolBId, gradeId: gradeBId, dictionaryId: dictArabicId, displayName: 'اللغة العربية' },
    });
    subjBMathId = subBM.id; subjBArabicId = subBA.id;

    const subEM = await prisma.subject.create({
      data: { schoolId: excludedSchoolId, gradeId: gradeEId, dictionaryId: dictMathId, displayName: 'الرياضيات' },
    });
    subjEMathId = subEM.id;

    const ssAM = await prisma.subjectSection.create({ data: { subjectId: subjAMathId, sectionId: sectionA1Id } });
    const ssAA = await prisma.subjectSection.create({ data: { subjectId: subjAArabicId, sectionId: sectionA1Id } });
    const ssAM2 = await prisma.subjectSection.create({ data: { subjectId: subjAMathId, sectionId: secA2.id } });
    const ssAA2 = await prisma.subjectSection.create({ data: { subjectId: subjAArabicId, sectionId: secA2.id } });
    const ssBM = await prisma.subjectSection.create({ data: { subjectId: subjBMathId, sectionId: sectionB1Id } });
    const ssBA = await prisma.subjectSection.create({ data: { subjectId: subjBArabicId, sectionId: sectionB1Id } });
    const ssEM = await prisma.subjectSection.create({ data: { subjectId: subjEMathId, sectionId: sectionE1Id } });

    // 5) المستخدمون: مدير مدرسة A + المعلمون + الطلاب
    let codeSeq = 8100000 + Math.floor(Math.random() * 100000);
    const nextCode = () => ++codeSeq;

    const pA = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        code: nextCode(),
        name: 'مدير مدرسة أ',
        phone: '770123456',
        userType: 'ADMIN',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    principalAUserId = pA.id;
    principalAUserUuid = pA.uuid;

    const createTeacher = async (schoolId: number, name: string) => {
      const u = await prisma.user.create({
        data: { schoolId, code: nextCode(), name, userType: 'TEACHER', passwordHash: 'hash', isActive: true },
      });
      await prisma.teacher.create({ data: { userId: u.id } });
      return u;
    };

    const tA1 = await createTeacher(schoolAId, 'أ. معلم أ1');
    const tA2 = await createTeacher(schoolAId, 'أ. معلم أ2');
    const tB1 = await createTeacher(schoolBId, 'أ. معلم ب1');
    const tE1 = await createTeacher(excludedSchoolId, 'أ. معلم مستبعد');
    teacherA1Id = tA1.id; teacherA1Uuid = tA1.uuid;
    teacherA2Id = tA2.id; teacherA2Uuid = tA2.uuid;
    teacherB1Id = tB1.id; teacherB1Uuid = tB1.uuid;
    teacherE1Id = tE1.id;

    // إسناد المعلمين للشعب والمواد
    await prisma.subjectSectionTeacher.createMany({
      data: [
        { subjectSectionId: ssAM.id, teacherId: teacherA1Id },
        { subjectSectionId: ssAA.id, teacherId: teacherA1Id },
        { subjectSectionId: ssAM2.id, teacherId: teacherA2Id },
        { subjectSectionId: ssAA2.id, teacherId: teacherA2Id },
        { subjectSectionId: ssBM.id, teacherId: teacherB1Id },
        { subjectSectionId: ssBA.id, teacherId: teacherB1Id },
        { subjectSectionId: ssEM.id, teacherId: teacherE1Id },
      ],
    });

    const createStudent = async (
      schoolId: number,
      yearId: number,
      gradeId: number,
      sectionId: number,
      name: string,
      loggedIn: boolean,
    ) => {
      const u = await prisma.user.create({
        data: {
          schoolId,
          code: nextCode(),
          name,
          userType: 'STUDENT',
          passwordHash: 'hash',
          isActive: true,
          lastLoginAt: loggedIn ? new Date('2026-10-02T09:00:00Z') : null,
        },
      });
      await prisma.student.create({ data: { userId: u.id } });
      await prisma.studentEnrollment.create({
        data: { studentId: u.id, yearId, gradeId, sectionId, status: 'ACTIVE', isCurrent: true },
      });
      return u;
    };

    const stA1 = await createStudent(schoolAId, yearAId, gradeAId, sectionA1Id, 'طالب أ1', true);
    const stA2 = await createStudent(schoolAId, yearAId, gradeAId, sectionA1Id, 'طالب أ2', false);
    const stB1 = await createStudent(schoolBId, yearBId, gradeBId, sectionB1Id, 'طالب ب1', true);
    const stC1 = await createStudent(schoolCId, yearCId, gradeCId, sectionC1Id, 'طالب ج1', true);
    const stE1 = await createStudent(excludedSchoolId, yearEId, gradeEId, sectionE1Id, 'طالب مستبعد', true);
    studentA1Id = stA1.id; studentA1Uuid = stA1.uuid;
    studentA2Id = stA2.id; studentA2Uuid = stA2.uuid;
    studentB1Id = stB1.id; studentB1Uuid = stB1.uuid;
    studentC1Id = stC1.id; studentC1Uuid = stC1.uuid;
    studentE1Id = stE1.id;

    // 6) الدروس (بعضها بأسئلة وبعضها قرائي، وبعضها فخاخ تقاطع Cross-Product، وبعضها في نوفمبر)
    const createPublishedLesson = async (params: {
      schoolId: number;
      yearId: number;
      termId: number;
      subjectId: number;
      teacherId: number;
      sectionId: number;
      title: string;
      publishedAt: Date;
      withQuestion: boolean;
      orderIndex: number;
    }) => {
      const tpl = await prisma.lessonTemplate.create({
        data: {
          subjectId: params.subjectId,
          title: params.title,
          orderIndex: params.orderIndex,
          questionsRevision: 1,
        },
      });
      if (params.withQuestion) {
        await prisma.question.create({
          data: {
            templateId: tpl.id,
            type: 'MCQ',
            questionText: `سؤال ${params.title}`,
            orderIndex: 1,
            score: 10,
          },
        });
      }
      return prisma.lesson.create({
        data: {
          schoolId: params.schoolId,
          subjectId: params.subjectId,
          templateId: tpl.id,
          yearId: params.yearId,
          termId: params.termId,
          teacherId: params.teacherId,
          status: 'PUBLISHED',
          targets: { create: { sectionId: params.sectionId, publishedAt: params.publishedAt } },
        },
      });
    };

    const lA1Math = await createPublishedLesson({
      schoolId: schoolAId, yearId: yearAId, termId: termA1Id, subjectId: subjAMathId,
      teacherId: teacherA1Id, sectionId: sectionA1Id, title: 'درس أ1 رياضيات',
      publishedAt: octPub, withQuestion: true, orderIndex: 1,
    });
    const lA1Reading = await createPublishedLesson({
      schoolId: schoolAId, yearId: yearAId, termId: termA1Id, subjectId: subjAMathId,
      teacherId: teacherA1Id, sectionId: sectionA1Id, title: 'درس أ1 قرائي رياضيات',
      publishedAt: octPub, withQuestion: false, orderIndex: 2,
    });
    const lA1Future = await createPublishedLesson({
      schoolId: schoolAId, yearId: yearAId, termId: termA1Id, subjectId: subjAMathId,
      teacherId: teacherA1Id, sectionId: sectionA1Id, title: 'درس أ1 رياضيات نوفمبر',
      publishedAt: novPub, withQuestion: true, orderIndex: 3,
    });
    // فخ التقاطع 1: مدرسة A + عربي (من تكليف 2) + معلم A1
    const lA1Arabic = await createPublishedLesson({
      schoolId: schoolAId, yearId: yearAId, termId: termA1Id, subjectId: subjAArabicId,
      teacherId: teacherA1Id, sectionId: sectionA1Id, title: 'درس أ1 عربي (غير مصرح للموجه)',
      publishedAt: octPub, withQuestion: true, orderIndex: 4,
    });
    // فخ التقاطع 2: مدرسة A + رياضيات + معلم A2 (غير مصرح في تكليف 1)
    const lA2Math = await createPublishedLesson({
      schoolId: schoolAId, yearId: yearAId, termId: termA1Id, subjectId: subjAMathId,
      teacherId: teacherA2Id, sectionId: sectionA1Id, title: 'درس أ2 رياضيات (معلم غير مصرح)',
      publishedAt: octPub, withQuestion: true, orderIndex: 5,
    });
    // تكليف 2 المسموح: مدرسة B + عربي + معلم B1
    const lB1Arabic = await createPublishedLesson({
      schoolId: schoolBId, yearId: yearBId, termId: termB1Id, subjectId: subjBArabicId,
      teacherId: teacherB1Id, sectionId: sectionB1Id, title: 'درس ب1 عربي',
      publishedAt: octPub, withQuestion: true, orderIndex: 1,
    });
    // فخ التقاطع 3: مدرسة B + رياضيات (من تكليف 1) + معلم B1
    const lB1Math = await createPublishedLesson({
      schoolId: schoolBId, yearId: yearBId, termId: termB1Id, subjectId: subjBMathId,
      teacherId: teacherB1Id, sectionId: sectionB1Id, title: 'درس ب1 رياضيات (غير مصرح للموجه)',
      publishedAt: octPub, withQuestion: true, orderIndex: 2,
    });
    // درس في المدرسة المستبعدة
    const lEMath = await createPublishedLesson({
      schoolId: excludedSchoolId, yearId: yearEId, termId: termE1Id, subjectId: subjEMathId,
      teacherId: teacherE1Id, sectionId: sectionE1Id, title: 'درس مدرسة مستبعدة',
      publishedAt: octPub, withQuestion: true, orderIndex: 1,
    });

    lessonA1MathUuid = lA1Math.uuid;
    lessonA1ReadingUuid = lA1Reading.uuid;
    lessonA1FutureUuid = lA1Future.uuid;
    lessonA1ArabicUuid = lA1Arabic.uuid;
    lessonA2MathUuid = lA2Math.uuid;
    lessonB1ArabicUuid = lB1Arabic.uuid;
    lessonB1MathUuid = lB1Math.uuid;

    // 7) إكمالات ونتائج الطلاب
    // الطالب A1: أكمل A1-Math في أكتوبر (80%) وأعاد المحاولة في نوفمبر (100%) + أكمل A1-Reading (0 نقاط)
    // وأكمل أيضاً فخاخ التقاطع (A1-Arabic 100%, A2-Math 20%) للتحقق أنها لا تلوّث أرقام الموجه!
    await prisma.studentLessonProgress.createMany({
      data: [
        {
          studentId: studentA1Id, lessonId: lA1Math.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentA1Id, lessonId: lA1Reading.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentA1Id, lessonId: lA1Arabic.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentA1Id, lessonId: lA2Math.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentB1Id, lessonId: lB1Arabic.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentB1Id, lessonId: lB1Math.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentE1Id, lessonId: lEMath.id, status: 'COMPLETED',
          completedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveCompletedAt: octComp, clockTrustStatus: 'TRUSTED',
        },
      ],
    });

    await prisma.studentLessonResult.createMany({
      data: [
        // A1-Math: محاولة أكتوبر 8/10 = 80%
        {
          studentId: studentA1Id, lessonId: lA1Math.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 8, percent: 80, gradeLabel: 'جيد جداً', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        // A1-Math: إعادة محاولة نوفمبر 10/10 = 100% (لا يجوز أن تغيّر تقرير أكتوبر!)
        {
          studentId: studentA1Id, lessonId: lA1Math.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 10, percent: 100, gradeLabel: 'ممتاز', version: 2,
          calculatedAt: novRetry, occurredAt: novRetry, receivedAt: novRetry, acceptedAt: novRetry,
          effectiveEventAt: novRetry, clockTrustStatus: 'TRUSTED',
        },
        // A1-Reading: درس قرائي بلا أسئلة (totalPoints = 0 -> يُستبعد من الفهم)
        {
          studentId: studentA1Id, lessonId: lA1Reading.id, totalQuestions: 0, correctQuestions: 0,
          totalPoints: 0, earnedPoints: 0, percent: 100, gradeLabel: 'مكتمل', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        // فخاخ التقاطع (نتائج مختلفة تماماً للتأكد من عدم تسربها لحسابات الموجه!)
        {
          studentId: studentA1Id, lessonId: lA1Arabic.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 2, percent: 20, gradeLabel: 'ضعيف', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: studentA1Id, lessonId: lA2Math.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 1, percent: 10, gradeLabel: 'ضعيف', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        // B1-Arabic (مسموح للموجه): 6/10 = 60%
        {
          studentId: studentB1Id, lessonId: lB1Arabic.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 6, percent: 60, gradeLabel: 'مقبول', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        // B1-Math (فخ تقاطع 3): 10/10 = 100%
        {
          studentId: studentB1Id, lessonId: lB1Math.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 10, percent: 100, gradeLabel: 'ممتاز', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
        // المدرسة المستبعدة
        {
          studentId: studentE1Id, lessonId: lEMath.id, totalQuestions: 1, correctQuestions: 1,
          totalPoints: 10, earnedPoints: 10, percent: 100, gradeLabel: 'ممتاز', version: 1,
          calculatedAt: octComp, occurredAt: octComp, receivedAt: octComp, acceptedAt: octComp,
          effectiveEventAt: octComp, clockTrustStatus: 'TRUSTED',
        },
      ],
    });

    // 8) حسابات الإشراف وتكليفات الموجهين
    const pAdmin = await prisma.platformUser.create({
      data: {
        username: `p3_admin_${runSuffix}`,
        email: `p3_admin_${runSuffix}@mafhooom.test`,
        passwordHash: 'hash',
        name: 'Platform Admin P3',
        role: 'PLATFORM_ADMIN',
      },
    });
    platformAdminId = pAdmin.id;

    const dirUser = await prisma.supervisionUser.create({
      data: {
        username: `p3_dir_${runSuffix}`,
        passwordHash: 'hash',
        name: 'مدير عام التربية P3',
        jobTitle: 'مدير عام مكتب التربية',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId,
        createdByPlatformId: platformAdminId,
      },
    });
    directorUserId = dirUser.id;
    directorUserUuid = dirUser.uuid;

    // موجه بتكليفين متباينين مقيدين بـ (مدرسة + مادة + معلم):
    // تكليف 1: (School A, Math, Teacher A1)
    // تكليف 2: (School B, Arabic, Teacher B1)
    const supUser = await prisma.supervisionUser.create({
      data: {
        username: `p3_sup_${runSuffix}`,
        passwordHash: 'hash',
        name: 'موجه مترابط P3',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId,
        createdByPlatformId: platformAdminId,
      },
    });
    supervisorUserId = supUser.id;
    supervisorUserUuid = supUser.uuid;

    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolAId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictMathId }] },
        teachers: { create: [{ teacherUserId: teacherA1Id }] },
      },
    });
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolBId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictArabicId }] },
        teachers: { create: [{ teacherUserId: teacherB1Id }] },
      },
    });

    // موجه ثانٍ بدون قيد معلم (ALL_TEACHERS) لاختبار مسار اللقطات المترابط على مستوى المواد!
    const supSubjOnly = await prisma.supervisionUser.create({
      data: {
        username: `p3_sup_subj_${runSuffix}`,
        passwordHash: 'hash',
        name: 'موجه مواد فقط P3',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId,
        createdByPlatformId: platformAdminId,
      },
    });
    subjectOnlySupervisorId = supSubjOnly.id;
    subjectOnlySupervisorUuid = supSubjOnly.uuid;

    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: subjectOnlySupervisorId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'ALL_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolAId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictMathId }] },
      },
    });
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: subjectOnlySupervisorId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'ALL_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolBId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictArabicId }] },
      },
    });

    directorActor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'sess-dir',
      userId: directorUserId,
      userUuid: directorUserUuid,
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      name: dirUser.name,
      jobTitle: dirUser.jobTitle,
      mustChangePassword: false,
      provinceId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };

    supervisorActor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'sess-sup',
      userId: supervisorUserId,
      userUuid: supervisorUserUuid,
      role: 'SUPERVISOR',
      name: supUser.name,
      jobTitle: supUser.jobTitle,
      mustChangePassword: false,
      provinceId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };

    subjectOnlySupervisorActor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'sess-sup-subj',
      userId: subjectOnlySupervisorId,
      userUuid: subjectOnlySupervisorUuid,
      role: 'SUPERVISOR',
      name: supSubjOnly.name,
      jobTitle: supSubjOnly.jobTitle,
      mustChangePassword: false,
      provinceId,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };

    principalAActor = {
      accountKind: 'SCHOOL_PRINCIPAL',
      sessionUuid: 'sess-principal-a',
      userId: principalAUserId,
      userUuid: principalAUserUuid,
      role: 'SCHOOL_REPORT_VIEWER',
      name: pA.name,
      jobTitle: 'مدير المدرسة',
      mustChangePassword: false,
      provinceId: null,
      districtId: district1Id,
      schoolId: schoolAId,
      schoolUuid: schoolAUuid,
      authorizationVersion: 1,
    };
  });

  afterAll(async () => {
    try {
      const sIds = [schoolAId, schoolBId, schoolCId, excludedSchoolId].filter(Boolean);
      const stuIds = [studentA1Id, studentA2Id, studentB1Id, studentC1Id, studentE1Id].filter(Boolean);
      const supIds = [directorUserId, supervisorUserId, subjectOnlySupervisorId].filter(Boolean);

      if (sIds.length > 0) {
        await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentSubjectTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
      }
      if (supIds.length > 0) {
        const assigns = await prisma.supervisorAssignment.findMany({
          where: { supervisorUserId: { in: supIds } },
          select: { id: true },
        });
        const aIds = assigns.map((a) => a.id);
        if (aIds.length > 0) {
          await prisma.supervisorAssignmentSchool.deleteMany({ where: { assignmentId: { in: aIds } } });
          await prisma.supervisorAssignmentDistrict.deleteMany({ where: { assignmentId: { in: aIds } } });
          await prisma.supervisorAssignmentSubject.deleteMany({ where: { assignmentId: { in: aIds } } });
          await prisma.supervisorAssignmentTeacher.deleteMany({ where: { assignmentId: { in: aIds } } });
          await prisma.supervisorAssignment.deleteMany({ where: { id: { in: aIds } } });
        }
        await prisma.supervisionUser.deleteMany({ where: { id: { in: supIds } } });
      }
      if (platformAdminId) {
        await prisma.platformUser.deleteMany({ where: { id: platformAdminId } });
      }
      if (stuIds.length > 0) {
        await prisma.studentLessonResult.deleteMany({ where: { studentId: { in: stuIds } } });
        await prisma.studentLessonProgress.deleteMany({ where: { studentId: { in: stuIds } } });
        await prisma.studentEnrollment.deleteMany({ where: { studentId: { in: stuIds } } });
        await prisma.student.deleteMany({ where: { userId: { in: stuIds } } });
      }
      if (sIds.length > 0) {
        const lessons = await prisma.lesson.findMany({
          where: { schoolId: { in: sIds } },
          select: { id: true, templateId: true },
        });
        const lIds = lessons.map((l) => l.id);
        const tIds = lessons.map((l) => l.templateId);
        if (lIds.length > 0) {
          await prisma.lessonTarget.deleteMany({ where: { lessonId: { in: lIds } } });
          await prisma.lesson.deleteMany({ where: { id: { in: lIds } } });
        }
        if (tIds.length > 0) {
          await prisma.question.deleteMany({ where: { templateId: { in: tIds } } });
          await prisma.lessonTemplate.deleteMany({ where: { id: { in: tIds } } });
        }
        const subjects = await prisma.subject.findMany({
          where: { schoolId: { in: sIds } },
          select: { id: true },
        });
        const subIds = subjects.map((s) => s.id);
        if (subIds.length > 0) {
          const ssecs = await prisma.subjectSection.findMany({
            where: { subjectId: { in: subIds } },
            select: { id: true },
          });
          const ssIds = ssecs.map((x) => x.id);
          if (ssIds.length > 0) {
            await prisma.subjectSectionTeacher.deleteMany({ where: { subjectSectionId: { in: ssIds } } });
            await prisma.subjectSection.deleteMany({ where: { id: { in: ssIds } } });
          }
          await prisma.subject.deleteMany({ where: { id: { in: subIds } } });
        }
        const tUserIds = [teacherA1Id, teacherA2Id, teacherB1Id, teacherE1Id].filter(Boolean);
        if (tUserIds.length > 0) {
          await prisma.teacher.deleteMany({ where: { userId: { in: tUserIds } } });
        }
        await prisma.user.deleteMany({ where: { schoolId: { in: sIds } } });
        const grades = await prisma.schoolGrade.findMany({
          where: { schoolId: { in: sIds } },
          select: { id: true },
        });
        const gIds = grades.map((g) => g.id);
        if (gIds.length > 0) {
          await prisma.section.deleteMany({ where: { gradeId: { in: gIds } } });
          await prisma.schoolGrade.deleteMany({ where: { id: { in: gIds } } });
        }
        const years = await prisma.year.findMany({
          where: { schoolId: { in: sIds } },
          select: { id: true },
        });
        const yIds = years.map((y) => y.id);
        if (yIds.length > 0) {
          await prisma.term.deleteMany({ where: { yearId: { in: yIds } } });
          await prisma.year.deleteMany({ where: { id: { in: yIds } } });
        }
        await prisma.school.deleteMany({ where: { id: { in: sIds } } });
      }
      if (dictMathId || dictArabicId) {
        await prisma.subjectDictionary.deleteMany({
          where: { id: { in: [dictMathId, dictArabicId].filter(Boolean) } },
        });
      }
      if (gradeDictId) {
        await prisma.gradeDictionary.deleteMany({ where: { id: gradeDictId } });
      }
      if (district1Id || district2Id) {
        await prisma.district.deleteMany({
          where: { id: { in: [district1Id, district2Id].filter(Boolean) } },
        });
      }
      if (provinceId) {
        await prisma.province.deleteMany({ where: { id: provinceId } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('Correlated Supervisor Scope (ALL 7 P3 Endpoints): blocks cross-assignment leakage across (School A, Math, Teacher A1) + (School B, Arabic, Teacher B1)', async () => {
    // 1) Dashboard Overview (TERM):
    //    المسموح للموجه فقط: 3 دروس في مدرسة A (A1-Math, A1-Reading, A1-Future) + 1 درس في مدرسة B (B1-Arabic) = 4 دروس منشورة!
    //    (لو تسرّبت فخاخ التقاطع A1-Arabic أو A2-Math أو B1-Math لارتفع العدد إلى 7!)
    const overview = await reportingService.getDashboardOverview(supervisorActor, {
      periodPreset: 'TERM',
    });
    expect(overview.data.breakdownLevel).toBe('SCHOOL');
    expect(overview.data.kpis.schoolsTotal).toBe(2);
    expect(overview.data.kpis.publishedLessonsCount).toBe(4);
    expect(overview.data.kpis.activeTeachersCount).toBe(2); // Teacher A1 + Teacher B1 فقط (بدون Teacher A2!)
    // الفهم المسموح: Student A1 = 100% (آخر محاولة على A1-Math)، Student B1 = 60% (B1-Arabic) -> المتوسط = 80.0%
    // (لو تسرّب A1-Arabic=20% أو A2-Math=10% أو B1-Math=100% لاختلف المتوسط تماماً!)
    expect(overview.data.kpis.studentsWithResultsCount).toBe(2);
    expect(overview.data.kpis.avgUnderstandingPercent).toBe(80.0);
    // تجاوز اللقطات إلزامياً لأن الموجه لديه SELECTED_TEACHERS
    expect(overview.meta.dataFreshnessMode).toBe('LIVE');

    // 2) Schools List & School Detail:
    const schoolsRes = await reportingService.listSchools(supervisorActor, {
      periodPreset: 'TERM',
    });
    expect(schoolsRes.data.items.map((s) => s.schoolUuid).sort()).toEqual(
      [schoolAUuid, schoolBUuid].sort(),
    );
    const schoolARow = schoolsRes.data.items.find((s) => s.schoolUuid === schoolAUuid)!;
    const schoolBRow = schoolsRes.data.items.find((s) => s.schoolUuid === schoolBUuid)!;
    expect(schoolARow.publishedLessonsCount).toBe(3);
    expect(schoolARow.avgUnderstandingPercent).toBe(100.0);
    expect(schoolBRow.publishedLessonsCount).toBe(1);
    expect(schoolBRow.avgUnderstandingPercent).toBe(60.0);

    const schoolADetail = await reportingService.getSchoolDetail(
      supervisorActor,
      schoolAUuid,
      { periodPreset: 'TERM' },
    );
    expect(schoolADetail.data.kpis.publishedLessonsCount).toBe(3);
    expect(schoolADetail.data.sectionsComparison[0].publishedLessonsCount).toBe(3);
    expect(schoolADetail.data.principalContact.whatsappAvailable).toBe(true);
    expect(schoolADetail.data.principalContact.whatsappPhoneE164).toBe('967770123456');

    // 3) Teachers List: Teacher A2 غير موجود، Teacher A1 بمادة الرياضيات فقط، Teacher B1 بمادة العربية فقط
    const teachersRes = await reportingService.listTeachers(supervisorActor, {
      periodPreset: 'TERM',
    });
    expect(teachersRes.data.items.map((t) => t.teacherUuid).sort()).toEqual(
      [teacherA1Uuid, teacherB1Uuid].sort(),
    );
    const tA1Row = teachersRes.data.items.find((t) => t.teacherUuid === teacherA1Uuid)!;
    const tB1Row = teachersRes.data.items.find((t) => t.teacherUuid === teacherB1Uuid)!;
    expect(tA1Row.subjects.map((s) => s.subjectDictionaryId)).toEqual([dictMathId]);
    expect(tA1Row.publishedLessonsCount).toBe(3);
    expect(tB1Row.subjects.map((s) => s.subjectDictionaryId)).toEqual([dictArabicId]);
    expect(tB1Row.publishedLessonsCount).toBe(1);

    // 4) Teacher Lessons Detail:
    //    - Teacher A2 خارج النطاق المترابط -> 404 RESOURCE_NOT_FOUND
    await expect(
      reportingService.getTeacherLessons(supervisorActor, teacherA2Uuid, {
        periodPreset: 'TERM',
      }),
    ).rejects.toThrow(NotFoundException);

    //    - Teacher A1 يعرض دروس الرياضيات الثلاثة فقط، ولا يظهر lessonA1ArabicUuid أبداً!
    const tA1Lessons = await reportingService.getTeacherLessons(
      supervisorActor,
      teacherA1Uuid,
      { periodPreset: 'TERM' },
    );
    const tA1LessonUuids = tA1Lessons.data.items.map((i) => i.lessonUuid);
    expect(tA1LessonUuids).toContain(lessonA1MathUuid);
    expect(tA1LessonUuids).toContain(lessonA1ReadingUuid);
    expect(tA1LessonUuids).toContain(lessonA1FutureUuid);
    expect(tA1LessonUuids).not.toContain(lessonA1ArabicUuid);
    expect(tA1LessonUuids).not.toContain(lessonA2MathUuid);
    // التحقق من عدّاد DISTINCT للطلاب ذوي النتائج (طالب واحد فقط A1) ومتوسط الفهم على مستوى الطالب (100%)
    expect(tA1Lessons.data.teacherSummary.studentsWithResultsCount).toBe(1);
    expect(tA1Lessons.data.teacherSummary.avgUnderstandingPercent).toBe(100.0);

    // R-03: طلب termOrder=2 لمدارس لم تهيّئ الفصل الثاني بعد لا ينهار ويُبقي المدارس والطلاب ظاهرين بنسب null
    const term2Schools = await reportingService.listSchools(directorActor, {
      termOrder: 2,
      periodPreset: 'TERM',
    });
    expect(term2Schools.data.items).toHaveLength(3);
    expect(term2Schools.data.items.every((s) => s.publishedLessonsCount === 0)).toBe(true);
    expect(term2Schools.data.items.every((s) => s.avgCompletionPercent === null)).toBe(true);
    expect(term2Schools.data.items.find((s) => s.schoolUuid === schoolAUuid)!.studentAccountsCreatedCount).toBe(2);

    //    - Teacher B1 يعرض B1-Arabic فقط، ولا يظهر B1-Math أبداً!
    const tB1Lessons = await reportingService.getTeacherLessons(
      supervisorActor,
      teacherB1Uuid,
      { periodPreset: 'TERM' },
    );
    expect(tB1Lessons.data.items.map((i) => i.lessonUuid)).toEqual([lessonB1ArabicUuid]);
    expect(tB1Lessons.data.items.map((i) => i.lessonUuid)).not.toContain(lessonB1MathUuid);

    // 5) Students List & Student Detail Report:
    const studentsRes = await reportingService.listStudents(supervisorActor, {
      periodPreset: 'TERM',
    });
    const stuA1Row = studentsRes.data.items.find((s) => s.studentUuid === studentA1Uuid)!;
    const stuB1Row = studentsRes.data.items.find((s) => s.studentUuid === studentB1Uuid)!;
    expect(stuA1Row.dueLessonsCount).toBe(3); // A1-Math, A1-Reading, A1-Future فقط
    expect(stuA1Row.completedDueCount).toBe(2);
    expect(stuA1Row.understandingPercent).toBe(100.0);
    expect(stuB1Row.dueLessonsCount).toBe(1); // B1-Arabic فقط
    expect(stuB1Row.understandingPercent).toBe(60.0);

    const stuA1Report = await reportingService.getStudentReport(
      supervisorActor,
      studentA1Uuid,
      { periodPreset: 'TERM' },
    );
    expect(stuA1Report.data.bySubject.map((s) => s.subjectDictionaryId)).toEqual([dictMathId]);
    const stuA1LessonUuids = stuA1Report.data.lessons.map((l) => l.lessonUuid);
    expect(stuA1LessonUuids).not.toContain(lessonA1ArabicUuid);
    expect(stuA1LessonUuids).not.toContain(lessonA2MathUuid);
    expect(stuA1Report.data.summary.understandingPercent).toBe(100.0);
  });

  it('Historical Period Isolation (CUSTOM October vs Full Term): November re-attempt & future publish do NOT mutate October metrics', async () => {
    // أكتوبر فقط (2026-10-01 .. 2026-10-31):
    // - الدروس المستحقة للطالب A1 ضمن تكليف الموجه = 2 فقط (A1-Math و A1-Reading؛ درس نوفمبر مستبعد من المقام!)
    // - إنجاز A1 في أكتوبر = 2/2 = 100.0%
    // - فهم A1 في أكتوبر = 80.0% (محاولة أكتوبر فقط، غير متأثرة بإعادة محاولة نوفمبر 100%؛ والدرس القرائي مستبعد من الفهم!)
    const octReport = await reportingService.getStudentReport(
      supervisorActor,
      studentA1Uuid,
      {
        periodPreset: 'CUSTOM',
        dateFrom: '2026-10-01',
        dateTo: '2026-10-31',
      },
    );
    expect(octReport.data.summary.dueLessonsCount).toBe(2);
    expect(octReport.data.summary.completedDueCount).toBe(2);
    expect(octReport.data.summary.completionPercent).toBe(100.0);
    expect(octReport.data.summary.evaluatedLessonsCount).toBe(1);
    expect(octReport.data.summary.understandingPercent).toBe(80.0);
    expect(octReport.data.lessons.map((l) => l.lessonUuid)).not.toContain(lessonA1FutureUuid);
    const readingRow = octReport.data.lessons.find((l) => l.lessonUuid === lessonA1ReadingUuid)!;
    expect(readingRow.isReadingOnly).toBe(true);
    expect(readingRow.isCompletedByPeriodEnd).toBe(true);
    expect(readingRow.latestAttemptInPeriod).toBeNull();
  });

  it('Excluded School, Anti-Enumeration (404), NO_DUE_LESSONS / NULLS LAST, and Principal Isolation', async () => {
    // مدير عام التربية يرى المدارس A, B, C فقط — المدرسة المستبعدة E مختفية تماماً!
    const dirSchools = await reportingService.listSchools(directorActor, {
      periodPreset: 'TERM',
      sortBy: 'avgCompletionPercent',
      sortDir: 'asc',
    });
    const uuids = dirSchools.data.items.map((s) => s.schoolUuid);
    expect(uuids).toHaveLength(3);
    expect(uuids).not.toContain(excludedSchoolUuid);

    // المدرسة C (بدون دروس مستحقة) تحمل avgCompletionPercent: null وتقع في النهاية (NULLS LAST حتى في الترتيب التصاعدي!)
    const lastSchool = dirSchools.data.items[dirSchools.data.items.length - 1];
    expect(lastSchool.schoolUuid).toBe(schoolCUuid);
    expect(lastSchool.schoolStatus).toBe('NOT_SUBMITTED');
    expect(lastSchool.teachingStarted).toBe(false);
    expect(lastSchool.avgCompletionPercent).toBeNull();
    expect(lastSchool.avgUnderstandingPercent).toBeNull();

    // الطالب C1 بلا دروس مستحقة -> NO_DUE_LESSONS + null (لا 0%)
    const dirStudents = await reportingService.listStudents(directorActor, {
      periodPreset: 'TERM',
      schoolUuid: schoolCUuid,
    });
    expect(dirStudents.data.items).toHaveLength(1);
    expect(dirStudents.data.items[0].completionStatus).toBe('NO_DUE_LESSONS');
    expect(dirStudents.data.items[0].completionPercent).toBeNull();
    expect(dirStudents.data.items[0].understandingStatus).toBe('NO_RESULTS');
    expect(dirStudents.data.items[0].understandingPercent).toBeNull();

    // Anti-Enumeration: طلب المدرسة المستبعدة -> 404
    await expect(
      reportingService.getSchoolDetail(directorActor, excludedSchoolUuid, {
        periodPreset: 'TERM',
      }),
    ).rejects.toThrow(NotFoundException);

    // مدير المدرسة A: يرى مدرسته فقط ويُرفض بـ 404 لمدرسة B
    const principalSchools = await reportingService.listSchools(principalAActor, {
      periodPreset: 'TERM',
    });
    expect(principalSchools.data.items.map((s) => s.schoolUuid)).toEqual([schoolAUuid]);

    await expect(
      reportingService.getSchoolDetail(principalAActor, schoolBUuid, {
        periodPreset: 'TERM',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('meta.dataQuality.subjectDictionaryCoveragePercent stays neutral to subjectDictionaryId filter', async () => {
    // في مدرسة A توجد 3 مواد نشطة: 2 مربوطة بالقاموس + 1 محلية غير مربوطة => 66.7%
    const unfiltered = await reportingService.getSchoolDetail(
      directorActor,
      schoolAUuid,
      { periodPreset: 'TERM' },
    );
    const filteredByMath = await reportingService.getSchoolDetail(
      directorActor,
      schoolAUuid,
      { periodPreset: 'TERM', subjectDictionaryId: dictMathId },
    );

    expect(unfiltered.meta.dataQuality).toEqual({
      totalActiveSubjectsCount: 3,
      unmappedSubjectsCount: 1,
      subjectDictionaryCoveragePercent: 66.7,
    });
    // يجب أن تظل التغطية نفسها تماماً رغم تمرير فلتر المادة (API Contracts v1.5 §1.3)
    expect(filteredByMath.meta.dataQuality).toEqual(unfiltered.meta.dataQuality);
  });

  it('M4 Snapshots & Dirty Queue: mathematical parity (SNAPSHOT === LIVE) for Province Director & subject-scoped Supervisor', async () => {
    // 1) قبل بناء اللقطات -> LIVE
    const dirLive = await reportingService.getDashboardOverview(directorActor, {
      periodPreset: 'TERM',
    });
    expect(dirLive.meta.dataFreshnessMode).toBe('LIVE');
    const schoolsLive = await reportingService.listSchools(directorActor, {
      periodPreset: 'TERM',
    });
    const studentsLive = await reportingService.listStudents(directorActor, {
      periodPreset: 'TERM',
      page: 1,
      limit: 25,
    });
    const sampleStudent = studentsLive.data.items[0];
    const nameNeedle = sampleStudent.name.split(/\s+/)[0];
    const codeNeedle = String(sampleStudent.studentCode);
    const listCases = [
      { periodPreset: 'TERM' as const, search: nameNeedle, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, search: codeNeedle, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, loginStatus: 'LOGGED_IN' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, loginStatus: 'NEVER_LOGGED_IN' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, sortBy: 'completionPercent' as const, sortDir: 'desc' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, sortBy: 'studentCode' as const, sortDir: 'asc' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, sortBy: 'loginStatus' as const, sortDir: 'asc' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, sortBy: 'loginStatus' as const, sortDir: 'desc' as const, page: 1, limit: 25 },
      { periodPreset: 'TERM' as const, sortBy: 'name' as const, sortDir: 'asc' as const, page: 1, limit: 25 },
    ];
    const liveListResults = await Promise.all(
      listCases.map((q) => reportingService.listStudents(directorActor, q)),
    );

    const supSubjLive = await reportingService.getDashboardOverview(
      subjectOnlySupervisorActor,
      { periodPreset: 'TERM' },
    );
    expect(supSubjLive.meta.dataFreshnessMode).toBe('LIVE');

    // 2) بناء اللقطات لجميع مدارس المحافظة النشطة
    await snapshotsService.refreshSchoolTermSnapshot(schoolAId, yearAId, termA1Id);
    await snapshotsService.refreshSchoolTermSnapshot(schoolBId, yearBId, termB1Id);
    await snapshotsService.refreshSchoolTermSnapshot(schoolCId, yearCId, termC1Id);

    // 3) بعد بناء اللقطات -> SNAPSHOT وبأرقام مطابقة 100% لـ LIVE!
    const dirSnap = await reportingService.getDashboardOverview(directorActor, {
      periodPreset: 'TERM',
    });
    expect(dirSnap.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(dirSnap.data.kpis).toEqual(dirLive.data.kpis);
    expect(dirSnap.data.breakdownRows).toEqual(dirLive.data.breakdownRows);

    // موجه المواد (ALL_TEACHERS) بتكليفين متباينين (School A+Math, School B+Arabic) يعمل عبر rpt_student_subject_term_snapshots
    // وبنفس الأرقام 100% بدون أي تسريب متقاطع!
    const supSubjSnap = await reportingService.getDashboardOverview(
      subjectOnlySupervisorActor,
      { periodPreset: 'TERM' },
    );
    expect(supSubjSnap.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(supSubjSnap.data.kpis).toEqual(supSubjLive.data.kpis);

    // 4) عند تسجيل مدرسة كـ dirty تعمل هذه المدرسة LIVE وتبقى المدارس النظيفة SNAPSHOT
    await snapshotsService.markDirtySchoolTerm(
      schoolAId,
      yearAId,
      termA1Id,
      'QUIZ_SUBMIT',
    );
    const dirWhileDirty = await reportingService.getDashboardOverview(directorActor, {
      periodPreset: 'TERM',
    });
    expect(dirWhileDirty.meta.dataFreshnessMode).toBe('MIXED');
    expect(dirWhileDirty.data.kpis).toEqual(dirLive.data.kpis);
    expect(dirWhileDirty.data.breakdownRows).toEqual(dirLive.data.breakdownRows);

    const schoolsWhileDirty = await reportingService.listSchools(directorActor, {
      periodPreset: 'TERM',
    });
    expect(schoolsWhileDirty.meta.dataFreshnessMode).toBe('MIXED');
    expect(schoolsWhileDirty.data.items).toEqual(schoolsLive.data.items);

    const studentsWhileDirty = await reportingService.listStudents(directorActor, {
      periodPreset: 'TERM',
      page: 1,
      limit: 25,
    });
    expect(studentsWhileDirty.meta.dataFreshnessMode).toBe('MIXED');
    expect(studentsWhileDirty.data.items).toEqual(studentsLive.data.items);
    // التحقق من أن asOf في وضع MIXED يعكس أقدم لقطة نظيفة فعلياً (لا يتغير عند اتساخ مدرسة أخرى)
    expect(dirWhileDirty.meta.asOf).toBe(dirSnap.meta.asOf);
    expect(Number.isNaN(Date.parse(dirWhileDirty.meta.asOf))).toBe(false);

    // 4ب) تطابق listStudents (SNAPSHOT === MIXED === LIVE) للبحث والفلترة والفرز والصفحات الخارجة عن النطاق
    for (let i = 0; i < listCases.length; i++) {
      const mixedRes = await reportingService.listStudents(directorActor, listCases[i]);
      expect(mixedRes.meta.dataFreshnessMode).toBe('MIXED');
      expect(mixedRes.data.items).toEqual(liveListResults[i].data.items);
      expect(mixedRes.meta.pagination?.total).toBe(liveListResults[i].meta.pagination?.total);
    }

    const outOfRangeMixed = await reportingService.listStudents(directorActor, {
      periodPreset: 'TERM',
      page: 99,
      limit: 25,
    });
    expect(outOfRangeMixed.meta.dataFreshnessMode).toBe('MIXED');
    expect(outOfRangeMixed.data.items).toEqual([]);
    expect(outOfRangeMixed.meta.pagination?.total).toBe(studentsLive.data.items.length);

    await snapshotsService.processDirtyQueue(10);
    const dirAfterQueue = await reportingService.getDashboardOverview(directorActor, {
      periodPreset: 'TERM',
    });
    expect(dirAfterQueue.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(dirAfterQueue.data.kpis).toEqual(dirLive.data.kpis);

    // بعد معالجة الطابور: مقارنة SNAPSHOT === LIVE لجميع حالات البحث والفلترة والفرز
    for (let i = 0; i < listCases.length; i++) {
      const snapRes = await reportingService.listStudents(directorActor, listCases[i]);
      expect(snapRes.meta.dataFreshnessMode).toBe('SNAPSHOT');
      expect(snapRes.data.items).toEqual(liveListResults[i].data.items);
      expect(snapRes.meta.pagination?.total).toBe(liveListResults[i].meta.pagination?.total);
    }
    const outOfRangeSnap = await reportingService.listStudents(directorActor, {
      periodPreset: 'TERM',
      page: 99,
      limit: 25,
    });
    expect(outOfRangeSnap.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(outOfRangeSnap.data.items).toEqual([]);
    expect(outOfRangeSnap.meta.pagination?.total).toBe(studentsLive.data.items.length);
  });
});
