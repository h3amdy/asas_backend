import 'dotenv/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { SupervisionSnapshotsService } from '../supervision/reporting/supervision-snapshots.service';

/**
 * أداة تجهيز وتنظيف بيانات تجربة قبول Staging المحلية (P6 UAT Seed — للأدوار الستة كافة).
 * 🛡️ محمية بصرامة:
 *  - تقبل فقط PostgreSQL محلي (hostname = localhost | 127.0.0.1) وباسم قاعدة بيانات محدد حرفياً: `asas_dev`.
 *  - ترفض التشغيل إذا كان APP_ENV ليس `local`/`test` أو كان `production`/`staging`.
 *  - تنشئ بيانات اختبارية بكلمات مرور ثابتة مخصصة لـ `asas_dev` المعزولة فقط؛ يُمنع نسخ هذه القاعدة أو بياناتها لأي بيئة أخرى.
 *  - تدعم التنظيف الكامل عبر: `npx ts-node src/tools/seed-supervision-staging-uat.ts --cleanup`
 */
function assertLocalAsasDevOnly() {
  const appEnv = (process.env.APP_ENV || 'local').toLowerCase().trim();
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(dbUrl);
  } catch {
    throw new Error('REFUSED: DATABASE_URL is missing or invalid.');
  }
  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\/+/, '');
  const isLocalHost = host === 'localhost' || host === '127.0.0.1';
  const isExactAsasDev = dbName === 'asas_dev';
  const isAllowedEnv = appEnv === 'local' || appEnv === 'test';

  if (!isLocalHost || !isExactAsasDev || !isAllowedEnv) {
    throw new Error(
      `REFUSED: seed-supervision-staging-uat.ts only allows local asas_dev (host=${host}, db=${dbName}, APP_ENV=${appEnv}).`,
    );
  }
}

async function cleanupUatData(prisma: PrismaService, tag: string) {
  const uatSchools = await prisma.school.findMany({
    where: { schoolCode: { in: [900101, 900102, 900103, 900104, 900105] } },
    select: { id: true, districtId: true },
  });
  const schoolIds = uatSchools.map((s) => s.id);
  const uatProvinces = await prisma.province.findMany({
    where: { name: { in: ['أمانة العاصمة (UAT)', 'عدن (UAT معزولة)'] } },
    select: { id: true },
  });
  const provinceIds = uatProvinces.map((p) => p.id);
  const uatSupUsers = await prisma.supervisionUser.findMany({
    where: { username: { startsWith: `${tag}_` } },
    select: { id: true },
  });
  const supUserIds = uatSupUsers.map((u) => u.id);

  if (supUserIds.length > 0) {
    await prisma.supervisionPdfExportJob.deleteMany({
      where: { ownerAccountKind: 'OFFICIAL', ownerUserId: { in: supUserIds } },
    });
    await prisma.supervisionAuthSession.deleteMany({
      where: { supervisionUserId: { in: supUserIds } },
    });
  }
  if (schoolIds.length > 0) {
    await prisma.supervisionAuthSession.deleteMany({
      where: { schoolId: { in: schoolIds } },
    });
  }
  if (provinceIds.length > 0) {
    await prisma.supervisorAssignmentSchool.deleteMany({
      where: { assignment: { provinceId: { in: provinceIds } } },
    });
    await prisma.supervisorAssignmentSubject.deleteMany({
      where: { assignment: { provinceId: { in: provinceIds } } },
    });
    await prisma.supervisorAssignmentTeacher.deleteMany({
      where: { assignment: { provinceId: { in: provinceIds } } },
    });
    await prisma.supervisorAssignmentDistrict.deleteMany({
      where: { assignment: { provinceId: { in: provinceIds } } },
    });
    await prisma.supervisorAssignment.deleteMany({
      where: { provinceId: { in: provinceIds } },
    });
    await prisma.supervisionUser.deleteMany({
      where: { provinceId: { in: provinceIds } },
    });
  }
  if (schoolIds.length > 0) {
    await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.rptStudentSubjectTermSnapshot.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.rptStudentTermSnapshot.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.studentLessonResult.deleteMany({ where: { lesson: { schoolId: { in: schoolIds } } } });
    await prisma.studentLessonProgress.deleteMany({ where: { lesson: { schoolId: { in: schoolIds } } } });
    await prisma.lessonTarget.deleteMany({ where: { lesson: { schoolId: { in: schoolIds } } } });
    await prisma.lesson.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.questionOption.deleteMany({ where: { question: { template: { subject: { schoolId: { in: schoolIds } } } } } });
    await prisma.question.deleteMany({ where: { template: { subject: { schoolId: { in: schoolIds } } } } });
    await prisma.lessonBlockItem.deleteMany({ where: { block: { template: { subject: { schoolId: { in: schoolIds } } } } } });
    await prisma.lessonContentBlock.deleteMany({ where: { template: { subject: { schoolId: { in: schoolIds } } } } });
    await prisma.lessonTemplate.deleteMany({ where: { subject: { schoolId: { in: schoolIds } } } });
    await prisma.subjectSectionTeacher.deleteMany({ where: { subjectSection: { subject: { schoolId: { in: schoolIds } } } } });
    await prisma.subjectSection.deleteMany({ where: { subject: { schoolId: { in: schoolIds } } } });
    await prisma.studentEnrollment.deleteMany({ where: { year: { schoolId: { in: schoolIds } } } });
    await prisma.student.deleteMany({ where: { user: { schoolId: { in: schoolIds } } } });
    await prisma.teacher.deleteMany({ where: { user: { schoolId: { in: schoolIds } } } });
    await prisma.user.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.subject.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.section.deleteMany({ where: { grade: { schoolId: { in: schoolIds } } } });
    await prisma.schoolGrade.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.term.deleteMany({ where: { year: { schoolId: { in: schoolIds } } } });
    await prisma.year.deleteMany({ where: { schoolId: { in: schoolIds } } });
    await prisma.school.deleteMany({ where: { id: { in: schoolIds } } });
  }
  await prisma.subjectDictionary.deleteMany({
    where: { code: { in: [`${tag.toUpperCase()}_MATH`, `${tag.toUpperCase()}_ARABIC`] } },
  });
  await prisma.gradeDictionary.deleteMany({
    where: { code: `${tag.toUpperCase()}_G7` },
  });
  if (provinceIds.length > 0) {
    await prisma.district.deleteMany({ where: { provinceId: { in: provinceIds } } });
    await prisma.province.deleteMany({ where: { id: { in: provinceIds } } });
  }
  await prisma.platformUser.deleteMany({
    where: { username: `${tag}_platform_admin` },
  });
}

async function main() {
  assertLocalAsasDevOnly();

  const prisma = new PrismaService();
  await prisma.$connect();
  const snapshots = new SupervisionSnapshotsService(prisma);

  try {
    const tag = 'uat_p6';
    if (process.argv.includes('--cleanup')) {
      await cleanupUatData(prisma, tag);
      console.log(JSON.stringify({ status: 'CLEANED_UP_OK', tag }, null, 2));
      return;
    }
    const existingPlatform = await prisma.platformUser.findFirst({
      where: { username: `${tag}_platform_admin` },
    });

    if (existingPlatform) {
      await prisma.supervisionUser.updateMany({
        where: {
          username: {
            in: [
              `${tag}_director`,
              `${tag}_elearning`,
              `${tag}_guidance`,
              `${tag}_district`,
              `${tag}_supervisor`,
            ],
          },
        },
        data: { mustChangePassword: false },
      });
      const director = await prisma.supervisionUser.findFirst({
        where: { username: `${tag}_director` },
      });
      const school1 = await prisma.school.findFirst({
        where: { schoolCode: 900101 },
      });
      const principal1 = await prisma.user.findFirst({
        where: { code: 9001 },
      });
      console.log(
        JSON.stringify(
          {
            status: 'ALREADY_SEEDED',
            directorUsername: director?.username,
            principalCode: principal1?.code,
            school1Uuid: school1?.uuid,
          },
          null,
          2,
        ),
      );
      return;
    }

    const passHash = await bcrypt.hash('Supervision123!', 10);
    const principalHash = await bcrypt.hash('Principal123!', 10);

    // 1) محافظتان ومديريات
    const provMain = await prisma.province.create({
      data: { name: 'أمانة العاصمة (UAT)' },
    });
    const provOther = await prisma.province.create({
      data: { name: 'عدن (UAT معزولة)' },
    });
    const distSabeen = await prisma.district.create({
      data: { name: 'مديرية السبعين (UAT)', provinceId: provMain.id, sortOrder: 1 },
    });
    const distTahrir = await prisma.district.create({
      data: { name: 'مديرية التحرير (UAT)', provinceId: provMain.id, sortOrder: 2 },
    });
    const distAden = await prisma.district.create({
      data: { name: 'مديرية صيرة (UAT)', provinceId: provOther.id, sortOrder: 1 },
    });

    // 2) القاموس الموحد
    const gDict = await prisma.gradeDictionary.create({
      data: { code: `${tag.toUpperCase()}_G7`, defaultName: 'الصف السابع' },
    });
    const dictMath = await prisma.subjectDictionary.create({
      data: {
        code: `${tag.toUpperCase()}_MATH`,
        defaultName: 'الرياضيات (موحد)',
        gradeDictionaryId: gDict.id,
        sortOrder: 1,
      },
    });
    const dictArabic = await prisma.subjectDictionary.create({
      data: {
        code: `${tag.toUpperCase()}_ARABIC`,
        defaultName: 'اللغة العربية (موحد)',
        gradeDictionaryId: gDict.id,
        sortOrder: 2,
      },
    });

    // 3) المدارس (حكومي، أهلي، لم تُسلَّم البيانات، مدرسة مفهوم المستبعدة، مدرسة محافظة أخرى)
    const readyAt = new Date('2026-09-05T08:00:00Z');
    const schoolNoor = await prisma.school.create({
      data: {
        schoolCode: 900101,
        appType: 'PUBLIC',
        name: 'مدرسة النور النموذجية (UAT)',
        displayName: 'مدرسة النور النموذجية',
        districtId: distSabeen.id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: readyAt,
        isExcludedFromSupervision: false,
      },
    });
    const schoolAmal = await prisma.school.create({
      data: {
        schoolCode: 900102,
        appType: 'PRIVATE',
        name: 'مدرسة الأمل الأهلية (UAT)',
        displayName: 'مدرسة الأمل الأهلية',
        districtId: distTahrir.id,
        sector: 'PRIVATE',
        studentAccountsReadyAt: readyAt,
        isExcludedFromSupervision: false,
      },
    });
    const schoolPending = await prisma.school.create({
      data: {
        schoolCode: 900103,
        appType: 'PUBLIC',
        name: 'مدرسة المستقبل (UAT)',
        displayName: 'مدرسة المستقبل',
        districtId: distSabeen.id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: null,
        isExcludedFromSupervision: false,
      },
    });
    await prisma.school.create({
      data: {
        schoolCode: 900104,
        appType: 'PUBLIC',
        name: 'مدرسة مفهوم التجريبية (مستبعدة)',
        displayName: 'مدرسة مفهوم التجريبية',
        districtId: distSabeen.id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: readyAt,
        isExcludedFromSupervision: true,
      },
    });
    await prisma.school.create({
      data: {
        schoolCode: 900105,
        appType: 'PUBLIC',
        name: 'مدرسة عدن المعزولة (UAT)',
        displayName: 'مدرسة عدن المعزولة',
        districtId: distAden.id,
        sector: 'GOVERNMENT',
        studentAccountsReadyAt: readyAt,
        isExcludedFromSupervision: false,
      },
    });

    // 4) السنوات والفصول والصفوف والشعب
    const yNoor = await prisma.year.create({
      data: { schoolId: schoolNoor.id, name: '2026-2027', isCurrent: true },
    });
    const tNoor1 = await prisma.term.create({
      data: { yearId: yNoor.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true },
    });
    const gNoor7 = await prisma.schoolGrade.create({
      data: { schoolId: schoolNoor.id, displayName: 'الصف السابع', sortOrder: 1 },
    });
    const secNoorA = await prisma.section.create({
      data: { gradeId: gNoor7.id, name: 'أ', orderIndex: 1 },
    });
    const secNoorB = await prisma.section.create({
      data: { gradeId: gNoor7.id, name: 'ب', orderIndex: 2 },
    });

    const yAmal = await prisma.year.create({
      data: { schoolId: schoolAmal.id, name: '2026-2027', isCurrent: true },
    });
    const tAmal1 = await prisma.term.create({
      data: { yearId: yAmal.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true },
    });
    const gAmal7 = await prisma.schoolGrade.create({
      data: { schoolId: schoolAmal.id, displayName: 'الصف السابع', sortOrder: 1 },
    });
    const secAmalA = await prisma.section.create({
      data: { gradeId: gAmal7.id, name: 'أ', orderIndex: 1 },
    });

    // 5) المواد + إسناد المعلمين للشعب
    const subNoorMath = await prisma.subject.create({
      data: {
        schoolId: schoolNoor.id,
        gradeId: gNoor7.id,
        dictionaryId: dictMath.id,
        displayName: 'الرياضيات',
      },
    });
    const subNoorArabic = await prisma.subject.create({
      data: {
        schoolId: schoolNoor.id,
        gradeId: gNoor7.id,
        dictionaryId: dictArabic.id,
        displayName: 'اللغة العربية',
      },
    });
    const subAmalArabic = await prisma.subject.create({
      data: {
        schoolId: schoolAmal.id,
        gradeId: gAmal7.id,
        dictionaryId: dictArabic.id,
        displayName: 'اللغة العربية',
      },
    });

    // 6) مدير المدرسة + المعلمون + الطلاب
    const principalNoor = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9001,
        name: 'أ. عبد الله الحداد (مدير النور)',
        phone: '777111222',
        userType: 'ADMIN',
        passwordHash: principalHash,
        isActive: true,
      },
    });
    const teacherKhaled = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9011,
        name: 'أ. خالد الحذيفي',
        phone: '771234567',
        userType: 'TEACHER',
        passwordHash: principalHash,
        isActive: true,
      },
    });
    await prisma.teacher.create({ data: { userId: teacherKhaled.id } });

    const teacherSara = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9012,
        name: 'أ. سارة العامري',
        phone: '772345678',
        userType: 'TEACHER',
        passwordHash: principalHash,
        isActive: true,
      },
    });
    await prisma.teacher.create({ data: { userId: teacherSara.id } });

    const teacherFahd = await prisma.user.create({
      data: {
        schoolId: schoolAmal.id,
        code: 9021,
        name: 'أ. فهد المنصور',
        phone: '773456789',
        userType: 'TEACHER',
        passwordHash: principalHash,
        isActive: true,
      },
    });
    await prisma.teacher.create({ data: { userId: teacherFahd.id } });

    // ربط subject_sections + subject_section_teachers
    const ssNoorMathA = await prisma.subjectSection.create({
      data: { subjectId: subNoorMath.id, sectionId: secNoorA.id },
    });
    const ssNoorMathB = await prisma.subjectSection.create({
      data: { subjectId: subNoorMath.id, sectionId: secNoorB.id },
    });
    const ssNoorArabA = await prisma.subjectSection.create({
      data: { subjectId: subNoorArabic.id, sectionId: secNoorA.id },
    });
    const ssAmalArabA = await prisma.subjectSection.create({
      data: { subjectId: subAmalArabic.id, sectionId: secAmalA.id },
    });

    await prisma.subjectSectionTeacher.createMany({
      data: [
        { subjectSectionId: ssNoorMathA.id, teacherId: teacherKhaled.id },
        { subjectSectionId: ssNoorMathB.id, teacherId: teacherKhaled.id },
        { subjectSectionId: ssNoorArabA.id, teacherId: teacherSara.id },
        { subjectSectionId: ssAmalArabA.id, teacherId: teacherFahd.id },
      ],
    });

    // طلاب مدرسة النور (2 دخلوا المنصة + 1 لم يدخل) وطالبان في الأمل
    const st1 = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9101,
        name: 'محمد علي السالمي',
        userType: 'STUDENT',
        passwordHash: principalHash,
        isActive: true,
        lastLoginAt: new Date('2026-10-03T09:00:00Z'),
      },
    });
    const st2 = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9102,
        name: 'فاطمة حسن الزبيدي',
        userType: 'STUDENT',
        passwordHash: principalHash,
        isActive: true,
        lastLoginAt: new Date('2026-10-04T09:00:00Z'),
      },
    });
    const st3 = await prisma.user.create({
      data: {
        schoolId: schoolNoor.id,
        code: 9103,
        name: 'يوسف صادق الحميري',
        userType: 'STUDENT',
        passwordHash: principalHash,
        isActive: true,
        lastLoginAt: null,
      },
    });
    const stAmal1 = await prisma.user.create({
      data: {
        schoolId: schoolAmal.id,
        code: 9201,
        name: 'سلمى ناصر المقطري',
        userType: 'STUDENT',
        passwordHash: principalHash,
        isActive: true,
        lastLoginAt: new Date('2026-10-04T10:00:00Z'),
      },
    });

    await prisma.student.createMany({
      data: [
        { userId: st1.id },
        { userId: st2.id },
        { userId: st3.id },
        { userId: stAmal1.id },
      ],
    });
    await prisma.studentEnrollment.createMany({
      data: [
        { studentId: st1.id, yearId: yNoor.id, gradeId: gNoor7.id, sectionId: secNoorA.id, status: 'ACTIVE', isCurrent: true },
        { studentId: st2.id, yearId: yNoor.id, gradeId: gNoor7.id, sectionId: secNoorB.id, status: 'ACTIVE', isCurrent: true },
        { studentId: st3.id, yearId: yNoor.id, gradeId: gNoor7.id, sectionId: secNoorA.id, status: 'ACTIVE', isCurrent: true },
        { studentId: stAmal1.id, yearId: yAmal.id, gradeId: gAmal7.id, sectionId: secAmalA.id, status: 'ACTIVE', isCurrent: true },
      ],
    });

    // 7) دروس منشورة (شرح + أسئلة) وإنجاز ونتائج
    const pubDate = new Date('2026-10-05T07:00:00Z');
    const ansDate = new Date('2026-10-06T12:00:00Z');

    const tplMath = await prisma.lessonTemplate.create({
      data: {
        subjectId: subNoorMath.id,
        title: 'الأعداد النسبية والعمليات عليها',
        orderIndex: 1,
      },
    });
    const blkMath = await prisma.lessonContentBlock.create({
      data: { templateId: tplMath.id, title: 'مفهوم العدد النسبي', orderIndex: 1 },
    });
    await prisma.lessonBlockItem.create({
      data: {
        blockId: blkMath.id,
        itemType: 'TEXT',
        orderIndex: 1,
        textContent: 'العدد النسبي هو كل عدد يمكن كتابته على صورة كسر أ/ب حيث ب لا يساوي الصفر.',
      },
    });
    await prisma.question.create({
      data: {
        templateId: tplMath.id,
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'أي الأعداد التالية يُعد عدداً نسبياً؟',
        score: 10,
        explanationText: 'كل كسر مقامه غير صفري هو عدد نسبي.',
        options: {
          create: [
            { optionText: '3/4', isCorrect: true, orderIndex: 1 },
            { optionText: '5/0', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
    });
    const lessonNoorMath = await prisma.lesson.create({
      data: {
        schoolId: schoolNoor.id,
        subjectId: subNoorMath.id,
        templateId: tplMath.id,
        yearId: yNoor.id,
        termId: tNoor1.id,
        teacherId: teacherKhaled.id,
        status: 'PUBLISHED',
        targets: {
          create: [
            { sectionId: secNoorA.id, publishedAt: pubDate },
            { sectionId: secNoorB.id, publishedAt: pubDate },
          ],
        },
      },
    });

    const tplNoorArab = await prisma.lessonTemplate.create({
      data: {
        subjectId: subNoorArabic.id,
        title: 'المبتدأ والخبر وأنواعهما',
        orderIndex: 1,
      },
    });
    const lessonNoorArab = await prisma.lesson.create({
      data: {
        schoolId: schoolNoor.id,
        subjectId: subNoorArabic.id,
        templateId: tplNoorArab.id,
        yearId: yNoor.id,
        termId: tNoor1.id,
        teacherId: teacherSara.id,
        status: 'PUBLISHED',
        targets: { create: [{ sectionId: secNoorA.id, publishedAt: pubDate }] },
      },
    });

    const tplAmalArab = await prisma.lessonTemplate.create({
      data: {
        subjectId: subAmalArabic.id,
        title: 'كان وأخواتها',
        orderIndex: 1,
      },
    });
    const lessonAmalArab = await prisma.lesson.create({
      data: {
        schoolId: schoolAmal.id,
        subjectId: subAmalArabic.id,
        templateId: tplAmalArab.id,
        yearId: yAmal.id,
        termId: tAmal1.id,
        teacherId: teacherFahd.id,
        status: 'PUBLISHED',
        targets: { create: [{ sectionId: secAmalA.id, publishedAt: pubDate }] },
      },
    });

    await prisma.studentLessonProgress.createMany({
      data: [
        {
          studentId: st1.id,
          lessonId: lessonNoorMath.id,
          status: 'COMPLETED',
          completedAt: ansDate,
          occurredAt: ansDate,
          receivedAt: ansDate,
          acceptedAt: ansDate,
          effectiveCompletedAt: ansDate,
          clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: st2.id,
          lessonId: lessonNoorMath.id,
          status: 'COMPLETED',
          completedAt: ansDate,
          occurredAt: ansDate,
          receivedAt: ansDate,
          acceptedAt: ansDate,
          effectiveCompletedAt: ansDate,
          clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: stAmal1.id,
          lessonId: lessonAmalArab.id,
          status: 'COMPLETED',
          completedAt: ansDate,
          occurredAt: ansDate,
          receivedAt: ansDate,
          acceptedAt: ansDate,
          effectiveCompletedAt: ansDate,
          clockTrustStatus: 'TRUSTED',
        },
      ],
    });
    await prisma.studentLessonResult.createMany({
      data: [
        {
          studentId: st1.id,
          lessonId: lessonNoorMath.id,
          totalQuestions: 1,
          correctQuestions: 1,
          totalPoints: 10,
          earnedPoints: 9,
          percent: 90,
          gradeLabel: 'ممتاز',
          version: 1,
          calculatedAt: ansDate,
          occurredAt: ansDate,
          receivedAt: ansDate,
          acceptedAt: ansDate,
          effectiveEventAt: ansDate,
          clockTrustStatus: 'TRUSTED',
        },
        {
          studentId: st2.id,
          lessonId: lessonNoorMath.id,
          totalQuestions: 1,
          correctQuestions: 1,
          totalPoints: 10,
          earnedPoints: 7,
          percent: 70,
          gradeLabel: 'جيد',
          version: 1,
          calculatedAt: ansDate,
          occurredAt: ansDate,
          receivedAt: ansDate,
          acceptedAt: ansDate,
          effectiveEventAt: ansDate,
          clockTrustStatus: 'TRUSTED',
        },
      ],
    });

    // 8) حسابات الإشراف للأدوار الستة + حساب mustChangePassword
    const pAdmin = await prisma.platformUser.create({
      data: {
        username: `${tag}_platform_admin`,
        email: `${tag}_platform@mafhooom.test`,
        passwordHash: passHash,
        name: 'مدير منصة مفهوم (UAT)',
        role: 'PLATFORM_ADMIN',
      },
    });

    await prisma.supervisionUser.create({
      data: {
        username: `${tag}_director`,
        passwordHash: passHash,
        name: 'أ. عبد الرحمن الشامي',
        jobTitle: 'مدير عام مكتب التربية والتعليم بالمحافظة',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        provinceId: provMain.id,
        mustChangePassword: false,
        createdByPlatformId: pAdmin.id,
      },
    });
    await prisma.supervisionUser.create({
      data: {
        username: `${tag}_elearning`,
        passwordHash: passHash,
        name: 'م. طارق الأهدل',
        jobTitle: 'مدير إدارة التعليم الإلكتروني',
        role: 'PROVINCE_REPORT_VIEWER',
        provinceId: provMain.id,
        mustChangePassword: false,
        createdByPlatformId: pAdmin.id,
      },
    });
    await prisma.supervisionUser.create({
      data: {
        username: `${tag}_guidance`,
        passwordHash: passHash,
        name: 'أ. يحيى المعمري',
        jobTitle: 'مدير إدارة التوجيه التربوي',
        role: 'PROVINCE_GUIDANCE_DIRECTOR',
        provinceId: provMain.id,
        mustChangePassword: false,
        createdByPlatformId: pAdmin.id,
      },
    });
    await prisma.supervisionUser.create({
      data: {
        username: `${tag}_district`,
        passwordHash: passHash,
        name: 'أ. نبيل الكحلاني',
        jobTitle: 'مدير مكتب التربية بمديرية السبعين',
        role: 'DISTRICT_REPORT_VIEWER',
        provinceId: provMain.id,
        districtId: distSabeen.id,
        mustChangePassword: false,
        createdByPlatformId: pAdmin.id,
      },
    });
    const supUser = await prisma.supervisionUser.create({
      data: {
        username: `${tag}_supervisor`,
        passwordHash: passHash,
        name: 'أ. سامي العولقي',
        jobTitle: 'موجّه تربوي',
        role: 'SUPERVISOR',
        provinceId: provMain.id,
        mustChangePassword: false,
        createdByPlatformId: pAdmin.id,
      },
    });
    await prisma.supervisionUser.create({
      data: {
        username: `${tag}_force_pwd`,
        passwordHash: passHash,
        name: 'أ. حساب مؤقت للتجربة',
        jobTitle: 'مدير إدارة التخطيط',
        role: 'PROVINCE_REPORT_VIEWER',
        provinceId: provMain.id,
        mustChangePassword: true,
        createdByPlatformId: pAdmin.id,
      },
    });

    // تكليفان مترابطان للموجه:
    // التكليف 1: مدرسة النور + الرياضيات + أ. خالد
    // التكليف 2: مدرسة الأمل + اللغة العربية + أ. فهد
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supUser.id,
        provinceId: provMain.id,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        status: 'ACTIVE',
        createdByPlatformId: pAdmin.id,
        schools: { create: [{ schoolId: schoolNoor.id }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictMath.id }] },
        teachers: { create: [{ teacherUserId: teacherKhaled.id }] },
      },
    });
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: supUser.id,
        provinceId: provMain.id,
        geoScopeMode: 'SELECTED_SCHOOLS',
        subjectScopeMode: 'SELECTED_SUBJECTS',
        teacherScopeMode: 'SELECTED_TEACHERS',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'),
        status: 'ACTIVE',
        createdByPlatformId: pAdmin.id,
        schools: { create: [{ schoolId: schoolAmal.id }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictArabic.id }] },
        teachers: { create: [{ teacherUserId: teacherFahd.id }] },
      },
    });

    // بناء لقطات التقارير
    await snapshots.refreshSchoolTermSnapshot(schoolNoor.id, yNoor.id, tNoor1.id);
    await snapshots.refreshSchoolTermSnapshot(schoolAmal.id, yAmal.id, tAmal1.id);

    console.log(
      JSON.stringify(
        {
          status: 'SEEDED_OK',
          credentials: {
            officialPassword: 'Supervision123!',
            principalPassword: 'Principal123!',
            accounts: {
              director: `${tag}_director`,
              elearning: `${tag}_elearning`,
              guidance: `${tag}_guidance`,
              district: `${tag}_district`,
              supervisor: `${tag}_supervisor`,
              forcePasswordChange: `${tag}_force_pwd`,
              principalSchoolCode: principalNoor.code,
            },
          },
          entities: {
            schoolNoorUuid: schoolNoor.uuid,
            schoolAmalUuid: schoolAmal.uuid,
            schoolPendingUuid: schoolPending.uuid,
            lessonNoorMathUuid: lessonNoorMath.uuid,
            lessonNoorArabUuid: lessonNoorArab.uuid,
            lessonAmalArabUuid: lessonAmalArab.uuid,
            teacherKhaledUuid: teacherKhaled.uuid,
            student1Uuid: st1.uuid,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
