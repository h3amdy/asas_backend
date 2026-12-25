// src/supervision/p4-supervision-preview-admin-pdf.postgres.integration.spec.ts
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { MediaService } from '../school/media/media.service';
import { StorageService } from '../shared/media/storage.service';
import { SupervisionAdminService } from './admin/supervision-admin.service';
import { SupervisionAuditService } from './audit/supervision-audit.service';
import { SupervisionPdfExportService } from './exports/supervision-pdf-export.service';
import { SupervisionGuidanceService } from './guidance/supervision-guidance.service';
import { resolveSafeMediaResponseHeaders } from './preview/supervision-lesson-preview.controller';
import { SupervisionLessonPreviewService } from './preview/supervision-lesson-preview.service';
import { SupervisionReportingContextService } from './reporting/supervision-reporting-context.service';
import { SupervisionReportingService } from './reporting/supervision-reporting.service';
import { SupervisionSnapshotsService } from './reporting/supervision-snapshots.service';
import { SupervisionScopeResolverService } from './scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from './scope/supervision-scope.types';

/**
 * اختبار تكامل حقيقي على PostgreSQL Staging (asas_dev) للمرحلة P4:
 *  1) كشف الانحراف الصامت عبر المصلح الدوري (Reconciler + Dirty Queue).
 *  2) معاينة الدرس قراءة فقط + التحقق الثلاثي للوسائط + عزل نطاق الموجه المترابط (منع Cross-Product ومنع أصول درس آخر في نفس المدرسة).
 *  3) إدارة مدير التوجيه (تعديل اسم، إنشاء/تعديل/إنهاء/سحب تكليف + إبطال جلسات الموجه عند صفر تكليفات نشطة + سجل التدقيق).
 *  4) إدارة مدير عام التربية (A-02: تعديل بيانات، إعادة تعيين كلمة المرور مع إبطال الجلسات وZero-Secret ومنع النفس ومدير المدرسة).
 *  5) تصدير PDF عربي RTL حقيقي (التحقق من بايتات %PDF- والمحتوى الإلزامي وعزل المالك).
 */
describe('P4 Lesson Preview, Media Isolation, Guidance/Admin Management, PDF Export & Snapshot Reconciler (PostgreSQL)', () => {
  const runSuffix = `p4_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  let prisma: PrismaService;
  let scopeResolver: SupervisionScopeResolverService;
  let auditService: SupervisionAuditService;
  let snapshotsService: SupervisionSnapshotsService;
  let reportingService: SupervisionReportingService;
  let previewService: SupervisionLessonPreviewService;
  let guidanceService: SupervisionGuidanceService;
  let adminService: SupervisionAdminService;
  let pdfService: SupervisionPdfExportService;

  let province1Id: number;
  let province2Id: number;
  let district1Id: number;
  let district2Id: number;
  let gradeDictId: number;
  let dictMathId: number;
  let dictArabicId: number;

  let schoolAId: number;
  let schoolAUuid: string;
  let schoolBId: number;
  let schoolBUuid: string;

  let yearAId: number;
  let termA1Id: number;
  let gradeAId: number;
  let sectionA1Id: number;
  let yearBId: number;
  let termB1Id: number;
  let gradeBId: number;
  let sectionB1Id: number;

  let subjAMathId: number;
  let subjAArabicId: number;
  let subjBArabicId: number;

  let principalAUserId: number;
  let principalAUserUuid: string;
  let teacherA1Id: number;
  let teacherA1Uuid: string;
  let teacherB1Id: number;
  let teacherB1Uuid: string;
  let studentA1Id: number;

  let assetMathId: number;
  let assetMathUuid: string;
  let assetArabicId: number;
  let assetArabicUuid: string;

  let lessonA1MathId: number;
  let lessonA1MathUuid: string;
  let lessonA1ArabicUuid: string;
  let draftLessonUuid: string;

  let platformAdminId: number;
  let director1Id: number;
  let director1Uuid: string;
  let guidance1Id: number;
  let guidance1Uuid: string;
  let supervisor1Id: number;
  let supervisor1Uuid: string;
  let otherProvOfficialId: number;
  let otherProvOfficialUuid: string;

  let director1Actor: SupervisionAuthenticatedActor;
  let guidance1Actor: SupervisionAuthenticatedActor;
  let supervisor1Actor: SupervisionAuthenticatedActor;

  const octPub = new Date('2026-10-05T08:00:00Z');

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    scopeResolver = new SupervisionScopeResolverService(prisma);
    auditService = new SupervisionAuditService(prisma);
    snapshotsService = new SupervisionSnapshotsService(prisma);
    const contextService = new SupervisionReportingContextService(prisma, scopeResolver);
    reportingService = new SupervisionReportingService(prisma, contextService);
    const mediaService = new MediaService(prisma, new StorageService());
    previewService = new SupervisionLessonPreviewService(
      prisma,
      scopeResolver,
      mediaService,
    );
    guidanceService = new SupervisionGuidanceService(prisma, auditService);
    adminService = new SupervisionAdminService(prisma, auditService);
    pdfService = new SupervisionPdfExportService(prisma, reportingService);

    const p1 = await prisma.province.create({ data: { name: `محافظة 1 ${runSuffix}` } });
    const p2 = await prisma.province.create({ data: { name: `محافظة 2 ${runSuffix}` } });
    province1Id = p1.id;
    province2Id = p2.id;

    const d1 = await prisma.district.create({ data: { name: `مديرية 1 ${runSuffix}`, provinceId: province1Id } });
    const d2 = await prisma.district.create({ data: { name: `مديرية 2 ${runSuffix}`, provinceId: province2Id } });
    district1Id = d1.id;
    district2Id = d2.id;

    const gd = await prisma.gradeDictionary.create({
      data: { code: `G7_${runSuffix}`, defaultName: 'الصف السابع' },
    });
    gradeDictId = gd.id;
    const dm = await prisma.subjectDictionary.create({
      data: { code: `MATH_${runSuffix}`, defaultName: 'الرياضيات', gradeDictionaryId: gradeDictId },
    });
    const da = await prisma.subjectDictionary.create({
      data: { code: `ARAB_${runSuffix}`, defaultName: 'اللغة العربية', gradeDictionaryId: gradeDictId },
    });
    dictMathId = dm.id;
    dictArabicId = da.id;

    const baseSchoolCode = 800000 + Math.floor(Math.random() * 90000);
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
        studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'),
        isExcludedFromSupervision: false,
      },
    });
    schoolBId = sB.id;
    schoolBUuid = sB.uuid;

    const yA = await prisma.year.create({ data: { schoolId: schoolAId, name: '2026-2027', isCurrent: true } });
    const tA = await prisma.term.create({ data: { yearId: yA.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    const gA = await prisma.schoolGrade.create({ data: { schoolId: schoolAId, displayName: 'الصف السابع', sortOrder: 1 } });
    const secA = await prisma.section.create({ data: { gradeId: gA.id, name: 'أ', orderIndex: 1 } });
    yearAId = yA.id; termA1Id = tA.id; gradeAId = gA.id; sectionA1Id = secA.id;

    const yB = await prisma.year.create({ data: { schoolId: schoolBId, name: '2026-2027', isCurrent: true } });
    const tB = await prisma.term.create({ data: { yearId: yB.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    const gB = await prisma.schoolGrade.create({ data: { schoolId: schoolBId, displayName: 'الصف السابع', sortOrder: 1 } });
    const secB = await prisma.section.create({ data: { gradeId: gB.id, name: 'أ', orderIndex: 1 } });
    yearBId = yB.id; termB1Id = tB.id; gradeBId = gB.id; sectionB1Id = secB.id;

    const subAM = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, dictionaryId: dictMathId, displayName: 'الرياضيات' },
    });
    const subAA = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, dictionaryId: dictArabicId, displayName: 'اللغة العربية' },
    });
    const subBA = await prisma.subject.create({
      data: { schoolId: schoolBId, gradeId: gradeBId, dictionaryId: dictArabicId, displayName: 'اللغة العربية' },
    });
    subjAMathId = subAM.id; subjAArabicId = subAA.id; subjBArabicId = subBA.id;

    let codeSeq = 7100000 + Math.floor(Math.random() * 100000);
    const nextCode = () => ++codeSeq;

    const pA = await prisma.user.create({
      data: { schoolId: schoolAId, code: nextCode(), name: 'مدير مدرسة أ', userType: 'ADMIN', passwordHash: 'hash', isActive: true },
    });
    principalAUserId = pA.id; principalAUserUuid = pA.uuid;

    const tA1 = await prisma.user.create({
      data: { schoolId: schoolAId, code: nextCode(), name: 'خالد العلي', phone: '771112223', userType: 'TEACHER', passwordHash: 'hash', isActive: true },
    });
    await prisma.teacher.create({ data: { userId: tA1.id } });
    teacherA1Id = tA1.id; teacherA1Uuid = tA1.uuid;

    const tB1 = await prisma.user.create({
      data: { schoolId: schoolBId, code: nextCode(), name: 'سالم النجار', phone: '772223334', userType: 'TEACHER', passwordHash: 'hash', isActive: true },
    });
    await prisma.teacher.create({ data: { userId: tB1.id } });
    teacherB1Id = tB1.id; teacherB1Uuid = tB1.uuid;

    const stA1 = await prisma.user.create({
      data: { schoolId: schoolAId, code: nextCode(), name: 'طالب أ1', userType: 'STUDENT', passwordHash: 'hash', isActive: true, lastLoginAt: new Date('2026-10-02T09:00:00Z') },
    });
    await prisma.student.create({ data: { userId: stA1.id } });
    await prisma.studentEnrollment.create({
      data: { studentId: stA1.id, yearId: yearAId, gradeId: gradeAId, sectionId: sectionA1Id, status: 'ACTIVE', isCurrent: true },
    });
    studentA1Id = stA1.id;

    // أصول وسائط في نفس المدرسة A (أصل لدرس الرياضيات، وأصل مختلف لدرس العربي!)
    const aMath = await prisma.mediaAsset.create({
      data: {
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: 'IMAGE',
        contentType: 'image/png',
        sizeBytes: 12345,
        sha256: `sha_math_${runSuffix}`,
        storageProvider: 'LOCAL',
        processingStatus: 'DONE',
        variantsJson: JSON.stringify({
          medium: { key: `k_math_${runSuffix}`, contentType: 'image/png', sizeBytes: 12345 },
        }),
      },
    });
    const aArabic = await prisma.mediaAsset.create({
      data: {
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: 'IMAGE',
        contentType: 'image/png',
        sizeBytes: 23456,
        sha256: `sha_arab_${runSuffix}`,
        storageProvider: 'LOCAL',
        processingStatus: 'DONE',
        variantsJson: JSON.stringify({
          medium: { key: `k_arab_${runSuffix}`, contentType: 'image/png', sizeBytes: 23456 },
        }),
      },
    });
    assetMathId = aMath.id; assetMathUuid = aMath.uuid;
    assetArabicId = aArabic.id; assetArabicUuid = aArabic.uuid;

    // درس أ1 رياضيات (مسموح للموجه) + فقرة + عنصر وسائط + سؤال
    const tplMath = await prisma.lessonTemplate.create({
      data: {
        subjectId: subjAMathId,
        title: 'الكسور العشرية',
        orderIndex: 1,
        coverMediaAssetId: assetMathId,
      },
    });
    const blkMath = await prisma.lessonContentBlock.create({
      data: { templateId: tplMath.id, title: 'الشرح الأول', orderIndex: 1 },
    });
    await prisma.lessonBlockItem.create({
      data: { blockId: blkMath.id, itemType: 'IMAGE', orderIndex: 1, mediaAssetId: assetMathId, caption: 'صورة الشرح' },
    });
    const qMath = await prisma.question.create({
      data: {
        templateId: tplMath.id,
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'ما ناتج 0.5 + 0.5؟',
        score: 10,
        options: {
          create: [
            { optionText: '1', isCorrect: true, orderIndex: 1 },
            { optionText: '2', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
    });
    const lMath = await prisma.lesson.create({
      data: {
        schoolId: schoolAId, subjectId: subjAMathId, templateId: tplMath.id,
        yearId: yearAId, termId: termA1Id, teacherId: teacherA1Id, status: 'PUBLISHED',
        targets: { create: { sectionId: sectionA1Id, publishedAt: octPub } },
      },
    });
    lessonA1MathId = lMath.id;
    lessonA1MathUuid = lMath.uuid;

    // درس أ1 عربي (فخ تقاطع Cross-Product + يحمل assetArabicId في نفس المدرسة A!)
    const tplArab = await prisma.lessonTemplate.create({
      data: {
        subjectId: subjAArabicId,
        title: 'الجملة الاسمية',
        orderIndex: 2,
        coverMediaAssetId: assetArabicId,
      },
    });
    const lArab = await prisma.lesson.create({
      data: {
        schoolId: schoolAId, subjectId: subjAArabicId, templateId: tplArab.id,
        yearId: yearAId, termId: termA1Id, teacherId: teacherA1Id, status: 'PUBLISHED',
        targets: { create: { sectionId: sectionA1Id, publishedAt: octPub } },
      },
    });
    lessonA1ArabicUuid = lArab.uuid;

    // درس مسودة غير منشور (لا يجوز معاينته -> 404)
    const tplDraft = await prisma.lessonTemplate.create({
      data: { subjectId: subjAMathId, title: 'درس غير منشور', orderIndex: 3 },
    });
    const lDraft = await prisma.lesson.create({
      data: {
        schoolId: schoolAId, subjectId: subjAMathId, templateId: tplDraft.id,
        yearId: yearAId, termId: termA1Id, teacherId: teacherA1Id, status: 'DRAFT',
      },
    });
    draftLessonUuid = lDraft.uuid;

    // إكمال أولي ونتيجة للطالب أ1 على درس الرياضيات
    const tOct = new Date('2026-10-10T10:00:00Z');
    await prisma.studentLessonProgress.create({
      data: {
        studentId: studentA1Id, lessonId: lMath.id, status: 'COMPLETED',
        completedAt: tOct, occurredAt: tOct, receivedAt: tOct, acceptedAt: tOct,
        effectiveCompletedAt: tOct, clockTrustStatus: 'TRUSTED',
      },
    });
    await prisma.studentLessonResult.create({
      data: {
        studentId: studentA1Id, lessonId: lMath.id, totalQuestions: 1, correctQuestions: 1,
        totalPoints: 10, earnedPoints: 6, percent: 60, gradeLabel: 'مقبول', version: 1,
        calculatedAt: tOct, occurredAt: tOct, receivedAt: tOct, acceptedAt: tOct,
        effectiveEventAt: tOct, clockTrustStatus: 'TRUSTED',
      },
    });

    // حسابات الإشراف
    const pAdmin = await prisma.platformUser.create({
      data: {
        username: `p4_admin_${runSuffix}`,
        email: `p4_admin_${runSuffix}@mafhooom.test`,
        passwordHash: 'hash',
        name: 'Platform Admin P4',
        role: 'PLATFORM_ADMIN',
      },
    });
    platformAdminId = pAdmin.id;

    const dir1 = await prisma.supervisionUser.create({
      data: {
        username: `p4_dir1_${runSuffix}`,
        passwordHash: await bcrypt.hash('InitPass#123', 10),
        name: 'مدير عام التربية P4',
        jobTitle: 'مدير عام مكتب التربية والتعليم',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId: province1Id,
        createdByPlatformId: platformAdminId,
      },
    });
    director1Id = dir1.id; director1Uuid = dir1.uuid;

    const guid1 = await prisma.supervisionUser.create({
      data: {
        username: `p4_guid1_${runSuffix}`,
        passwordHash: await bcrypt.hash('InitPass#123', 10),
        name: 'مدير التوجيه P4',
        jobTitle: 'مدير إدارة التوجيه',
        role: 'PROVINCE_GUIDANCE_DIRECTOR',
        provinceId: province1Id,
        createdByPlatformId: platformAdminId,
      },
    });
    guidance1Id = guid1.id; guidance1Uuid = guid1.uuid;

    const sup1 = await prisma.supervisionUser.create({
      data: {
        username: `p4_sup1_${runSuffix}`,
        passwordHash: await bcrypt.hash('InitPass#123', 10),
        name: 'الموجه الأول P4',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId: province1Id,
        createdByPlatformId: platformAdminId,
      },
    });
    supervisor1Id = sup1.id; supervisor1Uuid = sup1.uuid;

    const otherProv = await prisma.supervisionUser.create({
      data: {
        username: `p4_other_${runSuffix}`,
        passwordHash: await bcrypt.hash('InitPass#123', 10),
        name: 'مسؤول محافظة أخرى P4',
        jobTitle: 'موجه تربوي',
        role: 'SUPERVISOR',
        provinceId: province2Id,
        createdByPlatformId: platformAdminId,
      },
    });
    otherProvOfficialId = otherProv.id; otherProvOfficialUuid = otherProv.uuid;

    // تكليفان متباينان للموجه: (School A, Math, Teacher A1) + (School B, Arabic, Teacher B1)
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supervisor1Id,
        provinceId: province1Id,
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
        supervisorUserId: supervisor1Id,
        provinceId: province1Id,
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

    director1Actor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'p4-sess-dir',
      userId: director1Id,
      userUuid: director1Uuid,
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      name: dir1.name,
      jobTitle: dir1.jobTitle,
      mustChangePassword: false,
      provinceId: province1Id,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };
    guidance1Actor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'p4-sess-guid',
      userId: guidance1Id,
      userUuid: guidance1Uuid,
      role: 'PROVINCE_GUIDANCE_DIRECTOR',
      name: guid1.name,
      jobTitle: guid1.jobTitle,
      mustChangePassword: false,
      provinceId: province1Id,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };
    supervisor1Actor = {
      accountKind: 'OFFICIAL',
      sessionUuid: 'p4-sess-sup',
      userId: supervisor1Id,
      userUuid: supervisor1Uuid,
      role: 'SUPERVISOR',
      name: sup1.name,
      jobTitle: sup1.jobTitle,
      mustChangePassword: false,
      provinceId: province1Id,
      districtId: null,
      schoolId: null,
      schoolUuid: null,
      authorizationVersion: 1,
    };

    void qMath;
  });

  afterAll(async () => {
    try {
      const sIds = [schoolAId, schoolBId].filter(Boolean);
      const supIds = [director1Id, guidance1Id, supervisor1Id, otherProvOfficialId].filter(Boolean);

      if (sIds.length > 0) {
        await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentSubjectTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
      }
      if (supIds.length > 0) {
        await prisma.supervisionAuthSession.deleteMany({
          where: { supervisionUserId: { in: supIds } },
        });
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
      if (studentA1Id) {
        await prisma.studentLessonResult.deleteMany({ where: { studentId: studentA1Id } });
        await prisma.studentLessonProgress.deleteMany({ where: { studentId: studentA1Id } });
        await prisma.studentEnrollment.deleteMany({ where: { studentId: studentA1Id } });
        await prisma.student.deleteMany({ where: { userId: studentA1Id } });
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
          const blocks = await prisma.lessonContentBlock.findMany({
            where: { templateId: { in: tIds } },
            select: { id: true },
          });
          if (blocks.length > 0) {
            await prisma.lessonBlockItem.deleteMany({
              where: { blockId: { in: blocks.map((b) => b.id) } },
            });
            await prisma.lessonContentBlock.deleteMany({
              where: { id: { in: blocks.map((b) => b.id) } },
            });
          }
          const qs = await prisma.question.findMany({
            where: { templateId: { in: tIds } },
            select: { id: true },
          });
          if (qs.length > 0) {
            await prisma.questionOption.deleteMany({
              where: { questionId: { in: qs.map((q) => q.id) } },
            });
            await prisma.question.deleteMany({
              where: { id: { in: qs.map((q) => q.id) } },
            });
          }
          await prisma.lessonTemplate.deleteMany({ where: { id: { in: tIds } } });
        }
        await prisma.mediaAsset.deleteMany({
          where: { id: { in: [assetMathId, assetArabicId].filter(Boolean) } },
        });
        await prisma.subject.deleteMany({ where: { schoolId: { in: sIds } } });
        const tUserIds = [teacherA1Id, teacherB1Id].filter(Boolean);
        if (tUserIds.length > 0) {
          await prisma.teacher.deleteMany({ where: { userId: { in: tUserIds } } });
        }
        await prisma.user.deleteMany({ where: { schoolId: { in: sIds } } });
        const grades = await prisma.schoolGrade.findMany({ where: { schoolId: { in: sIds } }, select: { id: true } });
        if (grades.length > 0) {
          await prisma.section.deleteMany({ where: { gradeId: { in: grades.map((g) => g.id) } } });
          await prisma.schoolGrade.deleteMany({ where: { id: { in: grades.map((g) => g.id) } } });
        }
        const years = await prisma.year.findMany({ where: { schoolId: { in: sIds } }, select: { id: true } });
        if (years.length > 0) {
          await prisma.term.deleteMany({ where: { yearId: { in: years.map((y) => y.id) } } });
          await prisma.year.deleteMany({ where: { id: { in: years.map((y) => y.id) } } });
        }
        await prisma.school.deleteMany({ where: { id: { in: sIds } } });
      }
      if (dictMathId || dictArabicId) {
        await prisma.subjectDictionary.deleteMany({ where: { id: { in: [dictMathId, dictArabicId].filter(Boolean) } } });
      }
      if (gradeDictId) {
        await prisma.gradeDictionary.deleteMany({ where: { id: gradeDictId } });
      }
      if (district1Id || district2Id) {
        await prisma.district.deleteMany({ where: { id: { in: [district1Id, district2Id].filter(Boolean) } } });
      }
      if (province1Id || province2Id) {
        await prisma.province.deleteMany({ where: { id: { in: [province1Id, province2Id].filter(Boolean) } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('Snapshot reconciler: detects a silent student result write and routes only that school through LIVE', async () => {
    await snapshotsService.refreshSchoolTermSnapshot(schoolAId, yearAId, termA1Id);
    const snapBefore = await reportingService.getDashboardOverview(director1Actor, {
      periodPreset: 'TERM',
      schoolUuid: schoolAUuid,
    });
    expect(snapBefore.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(snapBefore.data.kpis.avgUnderstandingPercent).toBe(60.0);

    // محاكاة كتابة صامتة بعد اللقطة بدون تسجيل rpt_dirty_school_terms (مثلاً فشل تسجيل dirty)
    const futureResAt = new Date(Date.now() + 2000);
    await prisma.studentLessonResult.create({
      data: {
        studentId: studentA1Id,
        lessonId: lessonA1MathId,
        totalQuestions: 1,
        correctQuestions: 1,
        totalPoints: 10,
        earnedPoints: 10,
        percent: 100,
        gradeLabel: 'ممتاز',
        version: 2,
        calculatedAt: futureResAt,
        occurredAt: new Date('2026-10-12T10:00:00Z'),
        receivedAt: futureResAt,
        acceptedAt: futureResAt,
        effectiveEventAt: new Date('2026-10-12T10:00:00Z'),
        clockTrustStatus: 'TRUSTED',
      },
    });

    // GET لا يفحص progress/results لكل طلب؛ يظل على اللقطة إلى أن يدرجها المصلح في dirty queue.
    const afterSilentWrite = await reportingService.getDashboardOverview(
      director1Actor,
      { periodPreset: 'TERM', schoolUuid: schoolAUuid },
    );
    expect(afterSilentWrite.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(afterSilentWrite.data.kpis.avgUnderstandingPercent).toBe(60.0);

    const reconcile = await snapshotsService.reconcileStaleActiveSchoolTerms();
    expect(
      reconcile.enqueuedPairs.some(
        (pair) =>
          pair.schoolId === schoolAId &&
          pair.yearId === yearAId &&
          pair.termId === termA1Id &&
          pair.reason === 'RECONCILE_DRIFT',
      ),
    ).toBe(true);

    const afterReconcile = await reportingService.getDashboardOverview(
      director1Actor,
      { periodPreset: 'TERM', schoolUuid: schoolAUuid },
    );
    expect(afterReconcile.meta.dataFreshnessMode).toBe('LIVE');
    expect(afterReconcile.data.kpis.avgUnderstandingPercent).toBe(100.0);

    const dirtyRow = await prisma.rptDirtySchoolTerm.findUnique({
      where: {
        schoolId_yearId_termId: { schoolId: schoolAId, yearId: yearAId, termId: termA1Id },
      },
    });
    expect(dirtyRow).not.toBeNull();
    expect(dirtyRow!.reason).toBe('RECONCILE_DRIFT');
  });

  it('Screen 5 Lesson Preview & Triple-Checked Media: enforces correlated supervisor scope, read-only guarantee, and rejects same-school foreign lesson asset (404)', async () => {
    const progressBefore = await prisma.studentLessonProgress.count({
      where: { lessonId: lessonA1MathId },
    });

    // 1) معاينة الدرس المسموح للموجه (School A, Math, Teacher A1)
    const preview = await previewService.getLessonPreview(
      supervisor1Actor,
      lessonA1MathUuid,
    );
    expect(preview.data.lesson.title).toBe('الكسور العشرية');
    expect(preview.data.lesson.totalScore).toBe(10);
    expect(preview.data.lesson.questionsCount).toBe(1);
    expect(preview.data.lesson.blocksCount).toBe(1);
    expect(preview.data.lesson.mediaCount).toBe(1);
    expect(preview.data.lesson.coverAsset?.kind).toBe('IMAGE');
    expect(preview.data.lesson.coverAsset?.mimeType).toBe('image/png');
    expect(preview.data.lesson.coverAsset?.contentType).toBe('image/png');
    expect(preview.data.lesson.coverAsset?.availableVariants).toEqual(['medium']);
    expect(preview.data.blocks).toHaveLength(1);
    expect(preview.data.questions).toHaveLength(1);
    expect(preview.data.questions[0].options).toHaveLength(2);
    expect(preview.data.teacherContact.whatsappAvailable).toBe(true);
    expect(preview.data.teacherContact.whatsappPhoneE164).toBe('967771112223');
    expect(preview.data.teacherContact.prefilledMessage).toContain('الكسور العشرية');

    // 1.5) تحقق manifest الفيديو (schema_version: 1) + بديل lesson_contents للدروس القديمة
    const legacyVideo = await prisma.mediaAsset.create({
      data: {
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: 'VIDEO',
        contentType: 'video/mp4',
        sizeBytes: 54321,
        sha256: `sha_vid_${runSuffix}`,
        storageProvider: 'R2',
        processingStatus: 'DONE',
        variantsJson: JSON.stringify({
          schema_version: 1,
          quality_ladder: [360, 480],
          preferred_variant: '480p',
          thumb: { status: 'VERIFIED', storage_key: `t_${runSuffix}.jpg` },
          variants: {
            '360p': { status: 'VERIFIED', storage_key: `v360_${runSuffix}.mp4` },
            '480p': { status: 'VERIFIED', storage_key: `v480_${runSuffix}.mp4` },
            '720p': { status: 'PENDING', storage_key: `v720_${runSuffix}.mp4` },
          },
        }),
      },
    });
    const tplLegacy = await prisma.lessonTemplate.create({
      data: {
        subjectId: subjAMathId,
        title: 'درس قديم بالفيديو',
        orderIndex: 99,
      },
    });
    await prisma.lessonContent.create({
      data: {
        templateId: tplLegacy.id,
        type: 'VIDEO',
        title: 'مقطع شرح قديم',
        contentText: 'شرح إضافي للدرس القديم',
        mediaAssetId: legacyVideo.id,
        orderIndex: 1,
      },
    });
    const lLegacy = await prisma.lesson.create({
      data: {
        schoolId: schoolAId,
        subjectId: subjAMathId,
        templateId: tplLegacy.id,
        yearId: yearAId,
        termId: termA1Id,
        teacherId: teacherA1Id,
        status: 'PUBLISHED',
        targets: { create: { sectionId: sectionA1Id, publishedAt: octPub } },
      },
    });
    const legacyPreview = await previewService.getLessonPreview(
      supervisor1Actor,
      lLegacy.uuid,
    );
    expect(legacyPreview.data.blocks).toHaveLength(1);
    expect(legacyPreview.data.blocks[0].title).toBe('مقطع شرح قديم');
    expect(legacyPreview.data.blocks[0].items[0].textContent).toBe('شرح إضافي للدرس القديم');
    const vidRef = legacyPreview.data.blocks[0].items[0].media;
    expect(vidRef?.kind).toBe('VIDEO');
    expect(vidRef?.mimeType).toBe('video/mp4');
    expect(vidRef?.contentType).toBe('video/mp4');
    expect(vidRef?.availableVariants).toEqual(['360p', '480p']);
    expect(vidRef?.preferredVariant).toBe('480p');
    expect(vidRef?.hasThumb).toBe(true);
    expect(legacyPreview.data.lesson.mediaCount).toBe(1);

    // تنظيف فوري لسجلات الدرس القديم المؤقتة داخل الاختبار نفسه
    await prisma.lessonTarget.deleteMany({ where: { lessonId: lLegacy.id } });
    await prisma.lesson.delete({ where: { id: lLegacy.id } });
    await prisma.lessonContent.deleteMany({ where: { templateId: tplLegacy.id } });
    await prisma.lessonTemplate.delete({ where: { id: tplLegacy.id } });
    await prisma.mediaAsset.delete({ where: { id: legacyVideo.id } });

    // صفر كتابة في student_lesson_progress
    const progressAfter = await prisma.studentLessonProgress.count({
      where: { lessonId: lessonA1MathId },
    });
    expect(progressAfter).toBe(progressBefore);

    // 2) فخ التقاطع (School A + Arabic) للموجه -> 404
    await expect(
      previewService.getLessonPreview(supervisor1Actor, lessonA1ArabicUuid),
    ).rejects.toThrow(NotFoundException);

    // 3) درس مسودة غير منشور -> 404 حتى لمدير عام التربية!
    await expect(
      previewService.getLessonPreview(director1Actor, draftLessonUuid),
    ).rejects.toThrow(NotFoundException);

    // 4) وسائط الدرس نفسه -> نجاح
    const metaOk = await previewService.getLessonMediaMeta(
      supervisor1Actor,
      lessonA1MathUuid,
      assetMathUuid,
    );
    expect(metaOk.asset_uuid).toBe(assetMathUuid);

    // 5) أصل وسائط تابع لدرس آخر (في نفس المدرسة A!) عبر مسار درس الرياضيات -> 404 RESOURCE_NOT_FOUND!
    await expect(
      previewService.getLessonMediaMeta(
        director1Actor,
        lessonA1MathUuid,
        assetArabicUuid,
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('Screen 7A Guidance Director: name update, assignment validation/lifecycle, session revocation when 0 active assignments remain, and audit trail', async () => {
    // 1) تعديل اسم الموجه
    const renamed = await guidanceService.updateSupervisorName(
      guidance1Actor,
      supervisor1Uuid,
      { name: 'الموجه الأول المعدّل' },
    );
    expect(renamed.data.name).toBe('الموجه الأول المعدّل');

    // 2) رفض معلم خارج النطاق الجغرافي للتكليف (Teacher B1 داخل تكليف مدرسة A فقط)
    await expect(
      guidanceService.createAssignment(guidance1Actor, supervisor1Uuid, {
        geoScopeMode: 'SELECTED_SCHOOLS',
        schoolUuids: [schoolAUuid],
        subjectScopeMode: 'ALL_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        teacherUuids: [teacherB1Uuid],
        effectiveFrom: '2026-10-01T00:00:00Z',
      }),
    ).rejects.toThrow(BadRequestException);

    // 3) إنشاء تكليف جديد صالح + تعديله + إنهاؤه
    const created = await guidanceService.createAssignment(
      guidance1Actor,
      supervisor1Uuid,
      {
        geoScopeMode: 'SELECTED_SCHOOLS',
        schoolUuids: [schoolAUuid],
        subjectScopeMode: 'SELECTED_SUBJECTS',
        subjectDictionaryIds: [dictMathId],
        teacherScopeMode: 'ALL_TEACHERS',
        effectiveFrom: '2026-10-01T00:00:00Z',
        notes: 'تكليف اختباري',
      },
    );
    const createdUuid = created.data.assignmentUuid;
    expect(created.data.status).toBe('ACTIVE');

    const updated = await guidanceService.updateAssignment(
      guidance1Actor,
      createdUuid,
      { notes: 'ملاحظة محدثة' },
    );
    expect(updated.data.notes).toBe('ملاحظة محدثة');

    const ended = await guidanceService.endAssignment(guidance1Actor, createdUuid);
    expect(ended.data.status).toBe('ENDED');

    // 4) إنشاء جلسة نشطة للموجه ثم سحب كل تكليفاته النشطة المتبقية -> يجب إبطال جلسته فور بلوغ 0 تكليفات نشطة!
    await prisma.supervisionAuthSession.create({
      data: {
        accountKind: 'OFFICIAL',
        supervisionUserId: supervisor1Id,
        refreshTokenHash: `rt_sup_${runSuffix}`,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const allAssigns = await guidanceService.listSupervisorAssignments(
      guidance1Actor,
      supervisor1Uuid,
    );
    const activeAssigns = allAssigns.data.items.filter((a: any) => a.status === 'ACTIVE');
    expect(activeAssigns.length).toBe(2);

    // سحب التكليف الأول (لا يزال هناك 1 نشط -> لا تُبطل الجلسة بعد)
    const rev1 = await guidanceService.revokeAssignment(
      guidance1Actor,
      activeAssigns[0].assignmentUuid,
    );
    expect(rev1.data.remainingActiveAssignmentsCount).toBe(1);
    expect(rev1.data.sessionsRevokedCount).toBe(0);

    // سحب التكليف الثاني والأخير (0 نشط -> تُبطل الجلسة فوراً!)
    const rev2 = await guidanceService.revokeAssignment(
      guidance1Actor,
      activeAssigns[1].assignmentUuid,
    );
    expect(rev2.data.remainingActiveAssignmentsCount).toBe(0);
    expect(rev2.data.sessionsRevokedCount).toBe(1);

    // 5) سجل التدقيق يحتوي أحداث التوجيه
    const auditRes = await guidanceService.listGuidanceAuditEvents(guidance1Actor, {});
    const actions = auditRes.data.items.map((e) => e.action);
    expect(actions).toContain('SUPERVISOR_NAME_UPDATED');
    expect(actions).toContain('ASSIGNMENT_CREATED');
    expect(actions).toContain('ASSIGNMENT_UPDATED');
    expect(actions).toContain('ASSIGNMENT_ENDED');
    expect(actions).toContain('ASSIGNMENT_REVOKED');
  });

  it('Screen 7B Province Director (A-02): updates own-province official, resets password with Zero-Secret & session revocation, blocks self/cross-province/school-principal', async () => {
    // 1) قائمة مسؤولي المحافظة تستثني مسؤول المحافظة الأخرى ومدير المدرسة ولا تحتوي passwordHash
    const listRes = await adminService.listProvinceOfficials(director1Actor, {});
    const officialUuids = listRes.data.items.map((o) => o.officialUuid);
    expect(officialUuids).toContain(guidance1Uuid);
    expect(officialUuids).toContain(supervisor1Uuid);
    expect(officialUuids).not.toContain(otherProvOfficialUuid);
    expect(officialUuids).not.toContain(principalAUserUuid);
    expect((listRes.data.items[0] as any).passwordHash).toBeUndefined();

    // 2) تعديل البيانات الأساسية لمسؤول في المحافظة
    const profRes = await adminService.updateOfficialProfile(
      director1Actor,
      guidance1Uuid,
      { name: 'مدير التوجيه المحدث', phone: '770998877', jobTitle: 'مدير إدارة التوجيه التربوي' },
    );
    expect(profRes.data.name).toBe('مدير التوجيه المحدث');
    expect(profRes.data.phone).toBe('770998877');

    // 3) منع تعديل مسؤول محافظة أخرى (404)
    await expect(
      adminService.updateOfficialProfile(director1Actor, otherProvOfficialUuid, {
        name: 'محاولة غير مصرحة',
      }),
    ).rejects.toThrow(NotFoundException);

    // 4) منع إعادة تعيين كلمة مرور النفس (403) ومدير المدرسة (404)
    await expect(
      adminService.resetOfficialPassword(director1Actor, director1Uuid),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      adminService.resetOfficialPassword(director1Actor, principalAUserUuid),
    ).rejects.toThrow(NotFoundException);

    // 5) إعادة تعيين كلمة مرور مدير التوجيه: إبطال جلساته + mustChangePassword + Zero-Secret في التدقيق
    await prisma.supervisionAuthSession.create({
      data: {
        accountKind: 'OFFICIAL',
        supervisionUserId: guidance1Id,
        refreshTokenHash: `rt_guid_${runSuffix}`,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const resetRes = await adminService.resetOfficialPassword(
      director1Actor,
      guidance1Uuid,
    );
    expect(resetRes.data.temporaryPassword.length).toBeGreaterThanOrEqual(12);
    expect(resetRes.data.mustChangePassword).toBe(true);
    expect(resetRes.data.sessionsRevokedCount).toBe(1);

    const dbUser = await prisma.supervisionUser.findUniqueOrThrow({
      where: { id: guidance1Id },
    });
    expect(dbUser.mustChangePassword).toBe(true);
    expect(
      await bcrypt.compare(resetRes.data.temporaryPassword, dbUser.passwordHash),
    ).toBe(true);

    // التحقق الصارم من Zero-Secret في سجل التدقيق
    const resetAudit = await prisma.supervisionAuditEvent.findFirst({
      where: {
        action: 'OFFICIAL_PASSWORD_RESET',
        targetId: guidance1Uuid,
      },
      orderBy: { id: 'desc' },
    });
    expect(resetAudit).not.toBeNull();
    const auditSerialized = JSON.stringify(resetAudit, (_k, v) =>
      typeof v === 'bigint' ? v.toString() : v,
    );
    expect(auditSerialized).not.toContain(resetRes.data.temporaryPassword);
    expect(auditSerialized).not.toContain(dbUser.passwordHash);
  });

  it('PDF Export (C-03): renders valid Arabic RTL PDF (%PDF-) with mandatory metadata and enforces owner-only job access', async () => {
    const built = await pdfService.buildReportHtml(director1Actor, {
      reportType: 'DASHBOARD_OVERVIEW',
      mode: 'SUMMARY',
      periodPreset: 'TERM',
    });
    expect(built.html).toContain('dir="rtl"');
    expect(built.html).toContain(director1Actor.jobTitle);
    expect(built.html).toContain('آخر مزامنة للطلاب');
    expect(built.html).toContain('تغطية ربط القاموس الموحد');
    expect(built.html).not.toContain('passwordHash');

    const exported = await pdfService.requestPdfExport(director1Actor, {
      reportType: 'DASHBOARD_OVERVIEW',
      mode: 'SUMMARY',
      periodPreset: 'TERM',
    });
    expect(exported.mode).toBe('SYNC');
    if (exported.mode === 'SYNC') {
      expect(exported.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      expect(exported.buffer.length).toBeGreaterThan(4000);
    }

    // مالك غير مصرح لا يمكنه الوصول لمهمة غير موجودة (404)
    await expect(
      pdfService.getJobStatus(guidance1Actor, '00000000-0000-4000-8000-000000000001'),
    ).rejects.toThrow(NotFoundException);

    // اختبار المسار غير المتزامن (C-03 ASYNC) + عزل المالك + بقاء المهمة بعد إعادة تشغيل الخادم (PostgreSQL!)
    const prevLimit = process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
    process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = '0';
    try {
      const asyncRes = await pdfService.requestPdfExport(director1Actor, {
        reportType: 'SCHOOLS_COMPARISON',
        mode: 'DETAILED',
        periodPreset: 'TERM',
      });
      expect(asyncRes.mode).toBe('ASYNC');
      if (asyncRes.mode === 'ASYNC') {
        // مسؤول آخر (مدير التوجيه) لا يمكنه رؤية حالة أو تحميل مهمة مملوكة لمدير التربية -> 404!
        await expect(
          pdfService.getJobStatus(guidance1Actor, asyncRes.jobUuid),
        ).rejects.toThrow(NotFoundException);
        await expect(
          pdfService.getJobDownload(guidance1Actor, asyncRes.jobUuid),
        ).rejects.toThrow(NotFoundException);

        // انتظار اكتمال المهمة من نفس المالك
        let status = (
          await pdfService.getJobStatus(director1Actor, asyncRes.jobUuid)
        ).data.status;
        for (let i = 0; i < 40 && (status === 'PENDING' || status === 'RUNNING'); i++) {
          await new Promise((r) => setTimeout(r, 150));
          status = (
            await pdfService.getJobStatus(director1Actor, asyncRes.jobUuid)
          ).data.status;
        }
        expect(status).toBe('READY');

        // محاكاة إعادة تشغيل الخادم بالكامل (نسخة خدمة جديدة تماماً بلا ذاكرة سابقة!)
        const restartedPdfService = new SupervisionPdfExportService(
          prisma,
          reportingService,
        );
        try {
          const postRestartStatus = await restartedPdfService.getJobStatus(
            director1Actor,
            asyncRes.jobUuid,
          );
          expect(postRestartStatus.data.status).toBe('READY');

          const dl = await restartedPdfService.getJobDownload(
            director1Actor,
            asyncRes.jobUuid,
          );
          expect(dl.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
          expect(dl.buffer.length).toBeGreaterThan(4000);
        } finally {
          restartedPdfService.onModuleDestroy();
          await prisma.supervisionPdfExportJob
            .deleteMany({ where: { jobUuid: asyncRes.jobUuid } })
            .catch(() => undefined);
        }
      }
    } finally {
      if (prevLimit === undefined) delete process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
      else process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = prevLimit;
    }
  });

  it('P4 Hardening: blocks unsafe inline media MIME (SVG/HTML) with attachment+sandbox and enforces PDF queue cap (503 PDF_QUEUE_FULL)', async () => {
    const svgHeaders = resolveSafeMediaResponseHeaders('image/svg+xml; charset=utf-8', 'asset-svg-1');
    expect(svgHeaders.contentType).toBe('application/octet-stream');
    expect(svgHeaders.contentDisposition).toContain('attachment');
    expect(svgHeaders.csp).toContain('sandbox');

    const htmlHeaders = resolveSafeMediaResponseHeaders('text/html', 'asset-html-1');
    expect(htmlHeaders.contentType).toBe('application/octet-stream');
    expect(htmlHeaders.contentDisposition).toContain('attachment');

    const pngHeaders = resolveSafeMediaResponseHeaders('image/png', 'asset-png-1');
    expect(pngHeaders.contentType).toBe('image/png');
    expect(pngHeaders.contentDisposition).toBe('inline');
    expect(pngHeaders.csp).toContain('sandbox');

    const opusHeaders = resolveSafeMediaResponseHeaders('audio/opus', 'asset-opus-1');
    expect(opusHeaders.contentType).toBe('audio/opus');
    expect(opusHeaders.contentDisposition).toBe('inline');
    expect(opusHeaders.csp).toContain('sandbox');

    // محاكاة امتلاء طابور PDF + إثبات الذرّية عند التزامن (pg_advisory_xact_lock -> يقبل طلباً واحداً ويرفض الثاني بـ 503!)
    const prevMaxQueue = process.env.SUPERVISION_PDF_MAX_QUEUE;
    const prevSyncLimit = process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
    process.env.SUPERVISION_PDF_MAX_QUEUE = '1';
    process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = '0';
    const createdJobs: string[] = [];
    try {
      const [r1, r2] = await Promise.allSettled([
        pdfService.requestPdfExport(director1Actor, {
          reportType: 'SCHOOLS_COMPARISON',
          mode: 'DETAILED',
          periodPreset: 'TERM',
        }),
        pdfService.requestPdfExport(director1Actor, {
          reportType: 'SCHOOLS_COMPARISON',
          mode: 'DETAILED',
          periodPreset: 'TERM',
        }),
      ]);
      const fulfilled = [r1, r2].filter(
        (r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled',
      );
      const rejected = [r1, r2].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0].reason).toBeInstanceOf(ServiceUnavailableException);
      if (fulfilled[0].value?.mode === 'ASYNC') {
        const jId = fulfilled[0].value.jobUuid;
        createdJobs.push(jId);
        // انتظار انتهاء المهمة الخلفية قبل تنظيف السجل
        let st = (await pdfService.getJobStatus(director1Actor, jId)).data.status;
        for (let i = 0; i < 40 && (st === 'PENDING' || st === 'RUNNING'); i++) {
          await new Promise((r) => setTimeout(r, 150));
          st = (await pdfService.getJobStatus(director1Actor, jId)).data.status;
        }
      }
    } finally {
      if (createdJobs.length > 0) {
        await prisma.supervisionPdfExportJob
          .deleteMany({ where: { jobUuid: { in: createdJobs } } })
          .catch(() => undefined);
      }
      if (prevMaxQueue === undefined) delete process.env.SUPERVISION_PDF_MAX_QUEUE;
      else process.env.SUPERVISION_PDF_MAX_QUEUE = prevMaxQueue;
      if (prevSyncLimit === undefined) delete process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
      else process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = prevSyncLimit;
    }
  });
});
