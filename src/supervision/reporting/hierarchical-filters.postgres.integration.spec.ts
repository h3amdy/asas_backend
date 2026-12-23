// src/supervision/reporting/hierarchical-filters.postgres.integration.spec.ts
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionPdfExportService } from '../exports/supervision-pdf-export.service';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';

describe('Hierarchical Cascading Filters — Students & Teachers (PostgreSQL)', () => {
  const tag = `hf_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  let prisma: PrismaService;
  let scopeResolver: SupervisionScopeResolverService;
  let ctxService: SupervisionReportingContextService;
  let reporting: SupervisionReportingService;
  let snapshots: SupervisionSnapshotsService;
  let pdfService: SupervisionPdfExportService;

  let provinceId: number;
  let district1Id: number;
  let district2Id: number;
  let gradeDict7Id: number;
  let gradeDict8Id: number;
  let dictMath7Id: number;
  let dictArabic7Id: number;
  let dictScience8Id: number;

  let schoolGovId: number;
  let schoolGovUuid: string;
  let schoolPrivId: number;
  let schoolPrivUuid: string;
  let schoolOtherProvId: number;
  let schoolOtherProvUuid: string;
  let otherProvinceId: number;
  let otherDistrictId: number;

  let yearGovId: number;
  let termGovId: number;
  let yearPrivId: number;
  let termPrivId: number;

  let grade7GovId: number;
  let grade8GovId: number;
  let grade7PrivId: number;
  let sec7AId: number;
  let sec7BId: number;
  let sec8AId: number;
  let sec7PrivAId: number;

  let subMath7GovId: number;
  let subArabic7GovId: number;
  let subSci8GovId: number;
  let subArabic7PrivId: number;

  let teacherMultiId: number;
  let teacherMultiUuid: string;
  let teacherArabicOnlyId: number;
  let student7AId: number;
  let student7BId: number;
  let student8AId: number;
  let principalGovUserId: number;
  let principalGovUuid: string;
  let platformAdminId: number;
  let directorId: number;
  let directorUuid: string;
  let supervisorId: number;
  let supervisorUuid: string;
  let assignmentIds: number[] = [];

  const mkDirector = (): SupervisionAuthenticatedActor => ({
    accountKind: 'OFFICIAL',
    userId: directorId,
    userUuid: directorUuid,
    name: 'مدير محافظة اختبار',
    jobTitle: 'مدير التربية',
    role: 'PROVINCE_EDUCATION_DIRECTOR',
    mustChangePassword: false,
    provinceId,
    districtId: null,
    schoolId: null,
    schoolUuid: null,
    sessionId: 0,
    sessionUuid: '00000000-0000-4000-8000-000000000001',
    authVersion: 1,
  });

  const mkPrincipal = (): SupervisionAuthenticatedActor => ({
    accountKind: 'SCHOOL_PRINCIPAL',
    userId: principalGovUserId,
    userUuid: principalGovUuid,
    name: 'مدير المدرسة الحكومية',
    jobTitle: 'مدير مدرسة',
    role: 'SCHOOL_REPORT_VIEWER',
    mustChangePassword: false,
    provinceId,
    districtId: district1Id,
    schoolId: schoolGovId,
    schoolUuid: schoolGovUuid,
    sessionId: 0,
    sessionUuid: '00000000-0000-4000-8000-000000000002',
    authVersion: 1,
  });

  const mkSupervisor = (): SupervisionAuthenticatedActor => ({
    accountKind: 'OFFICIAL',
    userId: supervisorId,
    userUuid: supervisorUuid,
    name: 'موجه مترابط',
    jobTitle: 'موجه',
    role: 'SUPERVISOR',
    mustChangePassword: false,
    provinceId,
    districtId: null,
    schoolId: null,
    schoolUuid: null,
    sessionId: 0,
    sessionUuid: '00000000-0000-4000-8000-000000000003',
    authVersion: 1,
  });

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    scopeResolver = new SupervisionScopeResolverService(prisma);
    ctxService = new SupervisionReportingContextService(prisma, scopeResolver);
    reporting = new SupervisionReportingService(prisma, ctxService);
    snapshots = new SupervisionSnapshotsService(prisma);
    pdfService = new SupervisionPdfExportService(prisma, reporting);

    const prov = await prisma.province.create({ data: { name: `محافظة_${tag}` } });
    provinceId = prov.id;
    const otherProv = await prisma.province.create({ data: { name: `محافظة_أخرى_${tag}` } });
    otherProvinceId = otherProv.id;

    const d1 = await prisma.district.create({ data: { provinceId, name: `مديرية1_${tag}`, sortOrder: 1 } });
    const d2 = await prisma.district.create({ data: { provinceId, name: `مديرية2_${tag}`, sortOrder: 2 } });
    const dOther = await prisma.district.create({ data: { provinceId: otherProvinceId, name: `مديرية_أخرى_${tag}` } });
    district1Id = d1.id;
    district2Id = d2.id;
    otherDistrictId = dOther.id;

    const gd7 = await prisma.gradeDictionary.create({ data: { code: `${tag}_G7`, defaultName: 'السابع الموحد', sortOrder: 7 } });
    const gd8 = await prisma.gradeDictionary.create({ data: { code: `${tag}_G8`, defaultName: 'الثامن الموحد', sortOrder: 8 } });
    gradeDict7Id = gd7.id;
    gradeDict8Id = gd8.id;

    const dm7 = await prisma.subjectDictionary.create({ data: { code: `${tag}_M7`, defaultName: 'رياضيات', gradeDictionaryId: gradeDict7Id, sortOrder: 1 } });
    const da7 = await prisma.subjectDictionary.create({ data: { code: `${tag}_A7`, defaultName: 'عربي', gradeDictionaryId: gradeDict7Id, sortOrder: 2 } });
    const ds8 = await prisma.subjectDictionary.create({ data: { code: `${tag}_S8`, defaultName: 'علوم', gradeDictionaryId: gradeDict8Id, sortOrder: 1 } });
    dictMath7Id = dm7.id;
    dictArabic7Id = da7.id;
    dictScience8Id = ds8.id;

    const baseCode = Math.floor(800000 + Math.random() * 50000);
    const sGov = await prisma.school.create({
      data: { name: `حكومية_${tag}`, schoolCode: baseCode, districtId: district1Id, sector: 'GOVERNMENT', appType: 'PUBLIC', isActive: true, isDeleted: false, isExcludedFromSupervision: false },
    });
    const sPriv = await prisma.school.create({
      data: { name: `أهلية_${tag}`, schoolCode: baseCode + 1, districtId: district2Id, sector: 'PRIVATE', appType: 'PRIVATE', isActive: true, isDeleted: false, isExcludedFromSupervision: false },
    });
    const sOther = await prisma.school.create({
      data: { name: `خارجية_${tag}`, schoolCode: baseCode + 2, districtId: otherDistrictId, sector: 'GOVERNMENT', appType: 'PUBLIC', isActive: true, isDeleted: false, isExcludedFromSupervision: false },
    });
    schoolGovId = sGov.id;
    schoolGovUuid = sGov.uuid;
    schoolPrivId = sPriv.id;
    schoolPrivUuid = sPriv.uuid;
    schoolOtherProvId = sOther.id;
    schoolOtherProvUuid = sOther.uuid;

    const yGov = await prisma.year.create({ data: { schoolId: schoolGovId, name: '2026-2027', isCurrent: true } });
    yearGovId = yGov.id;
    const tGov = await prisma.term.create({ data: { yearId: yearGovId, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    termGovId = tGov.id;

    const yPriv = await prisma.year.create({ data: { schoolId: schoolPrivId, name: '2026-2027', isCurrent: true } });
    yearPrivId = yPriv.id;
    const tPriv = await prisma.term.create({ data: { yearId: yearPrivId, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    termPrivId = tPriv.id;

    // ملاحظة مقصودة: صف 7 حكومي بدون dictionaryId لاختبار fallback عبر subject_dictionary.grade_dictionary_id!
    const g7Gov = await prisma.schoolGrade.create({ data: { schoolId: schoolGovId, displayName: 'الصف السابع', sortOrder: 1, dictionaryId: null } });
    const g8Gov = await prisma.schoolGrade.create({ data: { schoolId: schoolGovId, displayName: 'الصف الثامن', sortOrder: 2, dictionaryId: gradeDict8Id } });
    const g7Priv = await prisma.schoolGrade.create({ data: { schoolId: schoolPrivId, displayName: 'الصف السابع', sortOrder: 1, dictionaryId: gradeDict7Id } });
    grade7GovId = g7Gov.id;
    grade8GovId = g8Gov.id;
    grade7PrivId = g7Priv.id;

    const sec7A = await prisma.section.create({ data: { gradeId: grade7GovId, name: 'أ', orderIndex: 1 } });
    const sec7B = await prisma.section.create({ data: { gradeId: grade7GovId, name: 'ب', orderIndex: 2 } });
    const sec8A = await prisma.section.create({ data: { gradeId: grade8GovId, name: 'أ', orderIndex: 1 } });
    const sec7PA = await prisma.section.create({ data: { gradeId: grade7PrivId, name: 'أ', orderIndex: 1 } });
    sec7AId = sec7A.id;
    sec7BId = sec7B.id;
    sec8AId = sec8A.id;
    sec7PrivAId = sec7PA.id;

    const subM7 = await prisma.subject.create({ data: { schoolId: schoolGovId, gradeId: grade7GovId, dictionaryId: dictMath7Id, displayName: 'الرياضيات 7' } });
    const subA7 = await prisma.subject.create({ data: { schoolId: schoolGovId, gradeId: grade7GovId, dictionaryId: dictArabic7Id, displayName: 'العربية 7' } });
    const subS8 = await prisma.subject.create({ data: { schoolId: schoolGovId, gradeId: grade8GovId, dictionaryId: dictScience8Id, displayName: 'العلوم 8' } });
    const subA7P = await prisma.subject.create({ data: { schoolId: schoolPrivId, gradeId: grade7PrivId, dictionaryId: dictArabic7Id, displayName: 'العربية أهلية 7' } });
    subMath7GovId = subM7.id;
    subArabic7GovId = subA7.id;
    subSci8GovId = subS8.id;
    subArabic7PrivId = subA7P.id;

    const ssM7A = await prisma.subjectSection.create({ data: { subjectId: subMath7GovId, sectionId: sec7AId } });
    const ssM7B = await prisma.subjectSection.create({ data: { subjectId: subMath7GovId, sectionId: sec7BId } });
    const ssA7A = await prisma.subjectSection.create({ data: { subjectId: subArabic7GovId, sectionId: sec7AId } });
    const ssS8A = await prisma.subjectSection.create({ data: { subjectId: subSci8GovId, sectionId: sec8AId } });
    const ssA7PA = await prisma.subjectSection.create({ data: { subjectId: subArabic7PrivId, sectionId: sec7PrivAId } });

    const mkUser = async (schoolId: number, code: number, name: string, userType: 'ADMIN' | 'TEACHER' | 'STUDENT') =>
      prisma.user.create({
        data: { schoolId, code, name, passwordHash: 'x', userType, isActive: true, isDeleted: false },
      });

    const pGov = await mkUser(schoolGovId, 991, `مدير_${tag}`, 'ADMIN');
    principalGovUserId = pGov.id;
    principalGovUuid = pGov.uuid;

    const tMulti = await mkUser(schoolGovId, 101, `معلم_متعدد_${tag}`, 'TEACHER');
    await prisma.teacher.create({ data: { userId: tMulti.id } });
    teacherMultiId = tMulti.id;
    teacherMultiUuid = tMulti.uuid;

    const tAr = await mkUser(schoolGovId, 102, `معلم_عربي_${tag}`, 'TEACHER');
    await prisma.teacher.create({ data: { userId: tAr.id } });
    teacherArabicOnlyId = tAr.id;

    const teacherPriv = await mkUser(schoolPrivId, 103, `معلم_أهلي_${tag}`, 'TEACHER');
    await prisma.teacher.create({ data: { userId: teacherPriv.id } });

    // إسناد: معلم متعدد يدرس رياضيات 7أ و7ب، وعلوم 8أ! معلم عربي يدرس عربي 7أ فقط.
    await prisma.subjectSectionTeacher.createMany({
      data: [
        { subjectSectionId: ssM7A.id, teacherId: teacherMultiId, isActive: true },
        { subjectSectionId: ssM7B.id, teacherId: teacherMultiId, isActive: true },
        { subjectSectionId: ssS8A.id, teacherId: teacherMultiId, isActive: true },
        { subjectSectionId: ssA7A.id, teacherId: teacherArabicOnlyId, isActive: true },
        { subjectSectionId: ssA7PA.id, teacherId: teacherPriv.id, isActive: true },
      ],
    });

    const st7A = await mkUser(schoolGovId, 201, `طالب_7أ_${tag}`, 'STUDENT');
    const st7B = await mkUser(schoolGovId, 202, `طالب_7ب_${tag}`, 'STUDENT');
    const st8A = await mkUser(schoolGovId, 203, `طالب_8أ_${tag}`, 'STUDENT');
    student7AId = st7A.id;
    student7BId = st7B.id;
    student8AId = st8A.id;

    for (const [sid, gid, secid] of [
      [student7AId, grade7GovId, sec7AId],
      [student7BId, grade7GovId, sec7BId],
      [student8AId, grade8GovId, sec8AId],
    ]) {
      await prisma.student.create({ data: { userId: sid } });
      await prisma.studentEnrollment.create({
        data: { yearId: yearGovId, studentId: sid, gradeId: gid, sectionId: secid, status: 'ACTIVE', isCurrent: true },
      });
    }

    const publishedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const completedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    const makeLessonWithResult = async (params: {
      schoolId: number;
      yearId: number;
      termId: number;
      subjectId: number;
      teacherId: number;
      sectionId: number;
      studentId: number;
      title: string;
      completed: boolean;
      earned: number;
      total: number;
    }) => {
      const tpl = await prisma.lessonTemplate.create({
        data: {
          subjectId: params.subjectId,
          title: params.title,
          orderIndex: 1,
          questionsRevision: 1,
        },
      });
      await prisma.question.create({
        data: {
          templateId: tpl.id,
          type: 'MCQ',
          questionText: `سؤال ${params.title}`,
          orderIndex: 1,
          score: params.total,
        },
      });
      const lesson = await prisma.lesson.create({
        data: {
          schoolId: params.schoolId,
          yearId: params.yearId,
          termId: params.termId,
          subjectId: params.subjectId,
          teacherId: params.teacherId,
          templateId: tpl.id,
          status: 'PUBLISHED',
          targets: { create: { sectionId: params.sectionId, publishedAt } },
        },
      });
      if (params.completed) {
        await prisma.studentLessonProgress.create({
          data: {
            studentId: params.studentId,
            lessonId: lesson.id,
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
      await prisma.studentLessonResult.create({
        data: {
          studentId: params.studentId,
          lessonId: lesson.id,
          totalQuestions: 1,
          correctQuestions: 1,
          earnedPoints: params.earned,
          totalPoints: params.total,
          percent: Math.round((params.earned / params.total) * 100),
          gradeLabel: 'جيد',
          version: 1,
          calculatedAt: completedAt,
          occurredAt: completedAt,
          effectiveEventAt: completedAt,
          acceptedAt: completedAt,
          receivedAt: completedAt,
          clockTrustStatus: 'TRUSTED',
        },
      });
    };

    // معلم متعدد:
    //  - درس رياضيات 7أ (طالب 7أ أنجزه 100% وفهمه 90%)
    //  - درس رياضيات 7ب (طالب 7ب لم ينجزه 0% وفهمه 40%)
    //  - درس علوم 8أ (طالب 8أ أنجزه 100% وفهمه 50%)
    await makeLessonWithResult({
      schoolId: schoolGovId, yearId: yearGovId, termId: termGovId, subjectId: subMath7GovId,
      teacherId: teacherMultiId, sectionId: sec7AId, studentId: student7AId, title: `درس_7أ_${tag}`,
      completed: true, earned: 9, total: 10,
    });
    await makeLessonWithResult({
      schoolId: schoolGovId, yearId: yearGovId, termId: termGovId, subjectId: subMath7GovId,
      teacherId: teacherMultiId, sectionId: sec7BId, studentId: student7BId, title: `درس_7ب_${tag}`,
      completed: false, earned: 4, total: 10,
    });
    await makeLessonWithResult({
      schoolId: schoolGovId, yearId: yearGovId, termId: termGovId, subjectId: subSci8GovId,
      teacherId: teacherMultiId, sectionId: sec8AId, studentId: student8AId, title: `درس_8أ_${tag}`,
      completed: true, earned: 5, total: 10,
    });
    // معلم عربي 7أ: درس عربي 7أ (طالب 7أ أنجزه 100% وفهمه 70%)
    await makeLessonWithResult({
      schoolId: schoolGovId, yearId: yearGovId, termId: termGovId, subjectId: subArabic7GovId,
      teacherId: teacherArabicOnlyId, sectionId: sec7AId, studentId: student7AId, title: `عربي_7أ_${tag}`,
      completed: true, earned: 7, total: 10,
    });

    // بناء لقطة مدرسة حكومية للتحقق من تطابق SNAPSHOT === LIVE
    await snapshots.refreshSchoolTermSnapshot(
      schoolGovId,
      yearGovId,
      termGovId,
    );

    const pa = await prisma.platformUser.create({
      data: { username: `pa_${tag}`, email: `pa_${tag}@t.invalid`, passwordHash: 'x', name: 'PA', role: 'PLATFORM_ADMIN', isActive: true },
    });
    platformAdminId = pa.id;

    const dir = await prisma.supervisionUser.create({
      data: { username: `dir_${tag}`, passwordHash: 'x', name: 'مدير محافظة', jobTitle: 'مدير', role: 'PROVINCE_EDUCATION_DIRECTOR', provinceId, createdByPlatformId: platformAdminId, isActive: true, mustChangePassword: false },
    });
    directorId = dir.id;
    directorUuid = dir.uuid;

    const sup = await prisma.supervisionUser.create({
      data: { username: `sup_${tag}`, passwordHash: 'x', name: 'موجه', jobTitle: 'موجه', role: 'SUPERVISOR', provinceId, createdByPlatformId: platformAdminId, isActive: true, mustChangePassword: false },
    });
    supervisorId = sup.id;
    supervisorUuid = sup.uuid;

    // تكليفان متباينان لمنع Cross-Product:
    //  1) المدرسة الحكومية × رياضيات 7 فقط (معلم متعدد فقط)
    //  2) المدرسة الأهلية × عربي 7 فقط
    const a1 = await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supervisorId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolGovId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictMath7Id }] },
        teachers: { create: [{ teacherUserId: teacherMultiId }] },
      },
    });
    const a2 = await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supervisorId,
        provinceId,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'ALL_TEACHERS',
        status: 'ACTIVE',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: schoolPrivId }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictArabic7Id }] },
      },
    });
    assignmentIds = [a1.id, a2.id];
  });

  afterAll(async () => {
    try {
      const sIds = [schoolGovId, schoolPrivId, schoolOtherProvId].filter(Boolean);
      if (assignmentIds.length) {
        await prisma.supervisorAssignmentSchool.deleteMany({ where: { assignmentId: { in: assignmentIds } } });
        await prisma.supervisorAssignmentSubject.deleteMany({ where: { assignmentId: { in: assignmentIds } } });
        await prisma.supervisorAssignmentTeacher.deleteMany({ where: { assignmentId: { in: assignmentIds } } });
        await prisma.supervisorAssignment.deleteMany({ where: { id: { in: assignmentIds } } });
      }
      if (supervisorId || directorId) {
        await prisma.supervisionUser.deleteMany({ where: { id: { in: [supervisorId, directorId].filter(Boolean) } } });
      }
      if (platformAdminId) {
        await prisma.platformUser.deleteMany({ where: { id: platformAdminId } });
      }
      if (sIds.length) {
        await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentSubjectTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.rptStudentTermSnapshot.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.studentLessonResult.deleteMany({ where: { lesson: { schoolId: { in: sIds } } } });
        await prisma.studentLessonProgress.deleteMany({ where: { lesson: { schoolId: { in: sIds } } } });
        await prisma.lessonTarget.deleteMany({ where: { lesson: { schoolId: { in: sIds } } } });
        await prisma.question.deleteMany({ where: { template: { subject: { schoolId: { in: sIds } } } } });
        await prisma.lesson.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.lessonTemplate.deleteMany({ where: { subject: { schoolId: { in: sIds } } } });
        await prisma.subjectSectionTeacher.deleteMany({ where: { subjectSection: { subject: { schoolId: { in: sIds } } } } });
        await prisma.subjectSection.deleteMany({ where: { subject: { schoolId: { in: sIds } } } });
        await prisma.studentEnrollment.deleteMany({ where: { year: { schoolId: { in: sIds } } } });
        await prisma.student.deleteMany({ where: { user: { schoolId: { in: sIds } } } });
        await prisma.teacher.deleteMany({ where: { user: { schoolId: { in: sIds } } } });
        await prisma.user.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.subject.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.section.deleteMany({ where: { grade: { schoolId: { in: sIds } } } });
        await prisma.schoolGrade.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.term.deleteMany({ where: { year: { schoolId: { in: sIds } } } });
        await prisma.year.deleteMany({ where: { schoolId: { in: sIds } } });
        await prisma.school.deleteMany({ where: { id: { in: sIds } } });
      }
      await prisma.subjectDictionary.deleteMany({ where: { id: { in: [dictMath7Id, dictArabic7Id, dictScience8Id].filter(Boolean) } } });
      await prisma.gradeDictionary.deleteMany({ where: { id: { in: [gradeDict7Id, gradeDict8Id].filter(Boolean) } } });
      await prisma.district.deleteMany({ where: { id: { in: [district1Id, district2Id, otherDistrictId].filter(Boolean) } } });
      await prisma.province.deleteMany({ where: { id: { in: [provinceId, otherProvinceId].filter(Boolean) } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('MULTI_SCHOOL mode: filters schools by district/sector and resolves unified grades even when school_grades.dictionary_id is null', async () => {
    const all = await reporting.getFilterOptions(mkDirector(), {});
    expect(all.mode).toBe('MULTI_SCHOOL');
    expect(all.schools.map((s) => s.schoolUuid).sort()).toEqual([schoolGovUuid, schoolPrivUuid].sort());
    expect(all.gradeDictionaries.map((g) => g.id).sort()).toEqual([gradeDict7Id, gradeDict8Id].sort());

    const privOnly = await reporting.getFilterOptions(mkDirector(), { sector: 'PRIVATE' });
    expect(privOnly.schools.map((s) => s.schoolUuid)).toEqual([schoolPrivUuid]);
    expect(privOnly.subjectDictionaries.map((s) => s.id)).toEqual([dictArabic7Id]);

    const grade8Only = await reporting.getFilterOptions(mkDirector(), { gradeDictionaryId: gradeDict8Id });
    expect(grade8Only.subjectDictionaries.map((s) => s.id)).toEqual([dictScience8Id]);
  });

  it('SCHOOL mode & Principal fixed scope: returns actual grades, sections for grade, and subjects for grade/section', async () => {
    const dirSchool = await reporting.getFilterOptions(mkDirector(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7BId,
    });
    expect(dirSchool.mode).toBe('SCHOOL');
    expect(dirSchool.grades.map((g) => g.id).sort()).toEqual([grade7GovId, grade8GovId].sort());
    expect(dirSchool.sections.map((s) => s.id).sort()).toEqual([sec7AId, sec7BId].sort());
    // الشعبة ب مسند لها رياضيات فقط (وليس عربية)
    expect(dirSchool.subjects.map((s) => s.id)).toEqual([subMath7GovId]);

    const principalOpts = await reporting.getFilterOptions(mkPrincipal(), { gradeId: grade7GovId });
    expect(principalOpts.mode).toBe('SCHOOL');
    expect(principalOpts.fixedSchool?.schoolUuid).toBe(schoolGovUuid);
    expect(principalOpts.districts).toEqual([]);
    expect(principalOpts.schools).toEqual([]);
    expect(principalOpts.sections.map((s) => s.id).sort()).toEqual([sec7AId, sec7BId].sort());
  });

  it('SUPERVISOR correlated scope isolation on /filter-options & 404 anti-enumeration', async () => {
    const govSupOpts = await reporting.getFilterOptions(mkSupervisor(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
    });
    // في المدرسة الحكومية: يجب أن يرى الموجه الرياضيات فقط (ولا يتسرب عربي 7 من تكليف المدرسة الأهلية ولا علوم 8!)
    expect(govSupOpts.grades.map((g) => g.id)).toEqual([grade7GovId]);
    expect(govSupOpts.subjects.map((s) => s.id)).toEqual([subMath7GovId]);

    // 404 Anti-Enumeration لأي مورد خارج النطاق
    await expect(
      reporting.getFilterOptions(mkDirector(), { schoolUuid: schoolOtherProvUuid }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      reporting.listStudents(mkPrincipal(), { subjectId: subArabic7PrivId }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      reporting.listTeachers(mkPrincipal(), { gradeId: grade7PrivId }),
    ).rejects.toThrow(NotFoundException);
  });

  it('listTeachers: gradeId, sectionId, and subjectId strictly filter BOTH included teachers AND lesson/student metrics', async () => {
    // 1) بدون تصفية: المعلم المتعدد يظهر بـ 3 دروس و3 شعب ومع كل مادة الصف وعدد الشعب
    const full = await reporting.listTeachers(mkDirector(), { schoolUuid: schoolGovUuid });
    const fullMulti = full.data.items.find((t) => t.teacherUuid === teacherMultiUuid)!;
    expect(fullMulti.publishedLessonsCount).toBe(3);
    expect(fullMulti.assignedSectionsCount).toBe(3);
    const math7Subj = fullMulti.subjects.find((s) => s.subjectId === subMath7GovId)!;
    const sci8Subj = fullMulti.subjects.find((s) => s.subjectId === subSci8GovId)!;
    expect(math7Subj.gradeName).toBe('الصف السابع');
    expect(math7Subj.sectionsCount).toBe(2);
    expect(sci8Subj.gradeName).toBe('الصف الثامن');
    expect(sci8Subj.sectionsCount).toBe(1);

    // 2) تصفية بالصف السابع + شعبة أ + رياضيات: يظهر المعلم المتعدد فقط بمؤشرات درس 7أ وحده (1 درس، 100% إنجاز، 90% فهم)
    const filtered7AMath = await reporting.listTeachers(mkDirector(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7AId,
      subjectId: subMath7GovId,
    });
    expect(filtered7AMath.data.items.map((t) => t.teacherUuid)).toEqual([teacherMultiUuid]);
    const t7A = filtered7AMath.data.items[0];
    expect(t7A.publishedLessonsCount).toBe(1);
    expect(t7A.assignedSectionsCount).toBe(1);
    expect(t7A.avgCompletionPercent).toBe(100);
    expect(t7A.avgUnderstandingPercent).toBe(90);

    // 3) تصفية بالصف السابع + شعبة ب: تظهر نتائج 7ب وحدها (0% إنجاز، 40% فهم)
    const filtered7B = await reporting.listTeachers(mkDirector(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7BId,
    });
    expect(filtered7B.data.items.map((t) => t.teacherUuid)).toEqual([teacherMultiUuid]);
    expect(filtered7B.data.items[0].publishedLessonsCount).toBe(1);
    expect(filtered7B.data.items[0].avgCompletionPercent).toBe(0);
    expect(filtered7B.data.items[0].avgUnderstandingPercent).toBe(40);

    // 4) تصفية بالصف الثامن الموحد عبر وضع متعدد المدارس (gradeDictionaryId)
    const filteredG8 = await reporting.listTeachers(mkDirector(), {
      gradeDictionaryId: gradeDict8Id,
    });
    expect(filteredG8.data.items.map((t) => t.teacherUuid)).toEqual([teacherMultiUuid]);
    expect(filteredG8.data.items[0].publishedLessonsCount).toBe(1);
    expect(filteredG8.data.items[0].avgUnderstandingPercent).toBe(50);
  });

  it('listStudents: gradeDictionaryId (with null fallback) and subjectId maintain exact SNAPSHOT === LIVE parity', async () => {
    // 1) gradeDictionaryId = السابع الموحد (رغم أن school_grades.dictionary_id = null في المدرسة الحكومية!)
    const snapG7 = await reporting.listStudents(mkDirector(), {
      gradeDictionaryId: gradeDict7Id,
    });
    const liveG7 = await reporting.listStudents(mkDirector(), {
      gradeDictionaryId: gradeDict7Id,
      periodPreset: 'THIS_MONTH',
    });
    expect(snapG7.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(liveG7.meta.dataFreshnessMode).toBe('LIVE');
    expect(snapG7.data.items.length).toBe(2);
    expect(liveG7.data.items.length).toBe(2);

    // 2) subjectId = الرياضيات 7 في شعبة أ -> نتيجة الرياضيات فقط (90%) دون خلط مع العربية (70%)
    const snapMath = await reporting.listStudents(mkDirector(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7AId,
      subjectId: subMath7GovId,
    });
    const liveMath = await reporting.listStudents(mkDirector(), {
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7AId,
      subjectId: subMath7GovId,
      periodPreset: 'THIS_MONTH',
    });
    expect(snapMath.meta.dataFreshnessMode).toBe('SNAPSHOT');
    expect(liveMath.meta.dataFreshnessMode).toBe('LIVE');
    expect(snapMath.data.items[0].understandingPercent).toBe(90);
    expect(liveMath.data.items[0].understandingPercent).toBe(90);
  });

  it('PDF export passes hierarchical filters and includes Arabic scope metadata', async () => {
    const builtTeachers = await pdfService.buildReportHtml(mkDirector(), {
      reportType: 'TEACHERS_REPORT',
      mode: 'DETAILED',
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7AId,
      subjectId: subMath7GovId,
    });
    expect(builtTeachers.rowCount).toBe(1);
    expect(builtTeachers.html).toContain('الصف السابع');
    expect(builtTeachers.html).toContain('الرياضيات 7');
    expect(builtTeachers.html).toContain('الشعبة:');

    const builtStudents = await pdfService.buildReportHtml(mkDirector(), {
      reportType: 'STUDENTS_REPORT',
      mode: 'DETAILED',
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      sectionId: sec7AId,
      subjectId: subMath7GovId,
    });
    expect(builtStudents.rowCount).toBe(1);
    expect(builtStudents.html).toContain('الرياضيات 7');
  });

  it('getTeacherLessons: returns assignedSubjects separated by grade, filters by subjectId/sectionId, and isolates SUPERVISOR scope', async () => {
    const allRes = await reporting.getTeacherLessons(mkDirector(), teacherMultiUuid, {});
    expect(allRes.data.assignedSubjects.length).toBe(2);
    const mathSub = allRes.data.assignedSubjects.find((s) => s.subjectId === subMath7GovId)!;
    const sciSub = allRes.data.assignedSubjects.find((s) => s.subjectId === subSci8GovId)!;
    expect(mathSub).toBeDefined();
    expect(mathSub.gradeId).toBe(grade7GovId);
    expect(mathSub.sections.length).toBe(2);
    expect(mathSub.publishedLessonsCount).toBe(2);
    expect(sciSub).toBeDefined();
    expect(sciSub.gradeId).toBe(grade8GovId);
    expect(sciSub.sections.length).toBe(1);
    expect(sciSub.publishedLessonsCount).toBe(1);

    // تصفية حسب subjectId فقط (الرياضيات 7)
    const mathOnly = await reporting.getTeacherLessons(mkDirector(), teacherMultiUuid, {
      subjectId: subMath7GovId,
    });
    expect(mathOnly.data.assignedSubjects.length).toBe(2);
    expect(mathOnly.data.items.length).toBe(2);
    expect(mathOnly.data.teacherSummary.publishedLessonsCount).toBe(2);

    // تصفية حسب subjectId + sectionId (الرياضيات 7 - شعبة أ)
    const mathSecA = await reporting.getTeacherLessons(mkDirector(), teacherMultiUuid, {
      subjectId: subMath7GovId,
      sectionId: sec7AId,
    });
    expect(mathSecA.data.items.length).toBe(1);
    expect(mathSecA.data.items[0].sectionId).toBe(sec7AId);
    expect(mathSecA.data.teacherSummary.avgUnderstandingPercent).toBe(90);

    // عزل نطاق الموجه: يرى الرياضيات 7 فقط ولا يرى العلوم 8
    const supRes = await reporting.getTeacherLessons(mkSupervisor(), teacherMultiUuid, {});
    expect(supRes.data.assignedSubjects.map((s) => s.subjectId)).toEqual([subMath7GovId]);
    expect(supRes.data.items.every((i) => i.subject.subjectId === subMath7GovId)).toBe(true);

    // الموجه لا يستطيع الاستعلام بمادة خارج نطاقه (404 Anti-Enumeration)
    await expect(
      reporting.getTeacherLessons(mkSupervisor(), teacherMultiUuid, {
        subjectId: subSci8GovId,
      }),
    ).rejects.toThrow(NotFoundException);

    // PDF export يحترم subjectId وsectionId ويعرض اسم المادة مع الصف
    const builtTeacherPdf = await pdfService.buildReportHtml(mkDirector(), {
      reportType: 'TEACHER_LESSONS',
      mode: 'DETAILED',
      teacherUuid: teacherMultiUuid,
      schoolUuid: schoolGovUuid,
      gradeId: grade7GovId,
      subjectId: subMath7GovId,
      sectionId: sec7AId,
    });
    expect(builtTeacherPdf.rowCount).toBe(1);
    expect(builtTeacherPdf.html).toContain('الصف السابع');
  });
});
