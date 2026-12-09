/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
// src/school/teacher/lesson-targeting/multi-teacher-publishing.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════════════════════
// 🐘 DEC-027 — Real PostgreSQL Integration Tests
// يتحقق من:
//   1. قابلية إعادة تشغيل الترحيل (Idempotency) + وجود الفهارس والـ Triggers
//   2. سلامة الترحيل على بيانات مكررة (Fail-Fast للبيانات المنشورة + أرشفة لقطات READY)
//   3. منع تعارض (template_id, section_id) عند طلبين متزامنين + فرض PostgreSQL 23505
//   4. مسار تعدد المعلمين المستقل + تحرير الشعبة تلقائياً عند الأرشفة
//   5. Idempotency + تزامن publishLesson دون تكرار سجلات التوصيل
//   6. تحقق الصلاحيات على الخادم (schoolId / teacherId / سحب إسناد الشعبة)
//   7. شفافية التعديل المشترك المقيدة بالمراجعة + تحديثات المنصة
// ═══════════════════════════════════════════════════════════════════════════════

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AppType, DeliveryPolicy, UserType } from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../../prisma/prisma.service';
import { bumpContentRevision } from '../../common/helpers/lesson-revision.helper';
import { LessonDeliveryService } from './lesson-delivery.service';
import { TeacherLessonTargetingService } from './teacher-lesson-targeting.service';
import { TeacherLessonsService } from '../lessons/teacher-lessons.service';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');
const MIGRATION_PATH = path.join(
  PROJECT_ROOT,
  'prisma/migrations/20261209000001_multi_teacher_lesson_publishing/migration.sql',
);

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_dec027_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: unexpected test DB name "${dbName}"`);
  }
  const lower = dbName.toLowerCase();
  if (
    lower.includes('prod') ||
    lower.includes('staging') ||
    lower.includes('dev')
  ) {
    throw new Error(`SAFETY: "${dbName}" matches protected DB keyword`);
  }
}

describe('DEC-027 — Real PostgreSQL Multi-Teacher Publishing Integration', () => {
  jest.setTimeout(120_000);

  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;

  let prismaA: PrismaService;
  let prismaB: PrismaService;
  let targetingA: TeacherLessonTargetingService;
  let targetingB: TeacherLessonTargetingService;
  let deliveryA: LessonDeliveryService;
  let deliveryB: LessonDeliveryService;
  let lessonsA: TeacherLessonsService;
  let lessonsB: TeacherLessonsService;

  let school1Id: number;
  let school2Id: number;
  let subject1Id: number;
  let subject1Uuid: string;
  let unit1Id: number;
  let sectionAId: number;
  let sectionAUuid: string;
  let sectionBId: number;
  let sectionBUuid: string;
  let teacherAUserId: number;
  let teacherAUuid: string;
  let teacherBUserId: number;
  let teacherBUuid: string;
  let teacherOtherSchoolUuid: string;
  let yearId: number;
  let termId: number;

  async function createReadyTemplate(title: string): Promise<{
    id: number;
    uuid: string;
  }> {
    const agg = await prismaA.lessonTemplate.aggregate({
      where: { unitId: unit1Id, isDeleted: false },
      _max: { orderIndex: true },
    });
    const orderIndex = (agg._max.orderIndex ?? 0) + 1;

    const tpl = await prismaA.lessonTemplate.create({
      data: {
        ownerType: 'SCHOOL',
        schoolId: school1Id,
        subjectId: subject1Id,
        unitId: unit1Id,
        orderIndex,
        title,
        status: 'READY',
        createdByUserId: teacherAUserId,
      },
    });

    await prismaA.lessonContentBlock.create({
      data: {
        templateId: tpl.id,
        title: 'فقرة 1',
        orderIndex: 1,
        items: {
          create: {
            itemType: 'TEXT',
            orderIndex: 1,
            textContent: 'محتوى تجريبي',
          },
        },
      },
    });

    for (let i = 1; i <= 5; i++) {
      await prismaA.question.create({
        data: {
          templateId: tpl.id,
          type: 'MCQ',
          orderIndex: i,
          questionText: `سؤال ${i}`,
          options: {
            create: [
              { optionText: 'صح', isCorrect: true, orderIndex: 1 },
              { optionText: 'خطأ', isCorrect: false, orderIndex: 2 },
            ],
          },
        },
      });
    }

    return { id: tpl.id, uuid: tpl.uuid };
  }

  beforeAll(async () => {
    tempDbName = `asas_dec027_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    assertSafeTestDb(tempDbName);
    const dbUser = process.env.PGUSER || process.env.USER || 'postgres';
    tempDbUrl = `postgresql://${dbUser}@localhost:5432/${tempDbName}`;

    await execFileAsync('createdb', [
      '-h',
      'localhost',
      '-p',
      '5432',
      tempDbName,
    ]);
    dbCreated = true;

    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl },
    });

    prismaA = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    prismaB = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    await prismaA.$connect();
    await prismaB.$connect();

    const rows: Array<{ db: string }> = await prismaA.$queryRawUnsafe(
      'SELECT current_database() AS db',
    );
    if (rows[0]?.db !== tempDbName) {
      throw new Error(`ISOLATION FAILURE: connected to "${rows[0]?.db}"`);
    }

    deliveryA = new LessonDeliveryService(prismaA);
    deliveryB = new LessonDeliveryService(prismaB);
    targetingA = new TeacherLessonTargetingService(prismaA, deliveryA);
    targetingB = new TeacherLessonTargetingService(prismaB, deliveryB);
    lessonsA = new TeacherLessonsService(prismaA);
    lessonsB = new TeacherLessonsService(prismaB);

    const school1 = await prismaA.school.create({
      data: {
        name: 'مدرسة الاختبار 1',
        schoolCode: 99701,
        appType: AppType.PUBLIC,
        deliveryPolicy: DeliveryPolicy.OPEN,
      },
    });
    const school2 = await prismaA.school.create({
      data: {
        name: 'مدرسة الاختبار 2',
        schoolCode: 99702,
        appType: AppType.PUBLIC,
        deliveryPolicy: DeliveryPolicy.OPEN,
      },
    });
    school1Id = school1.id;
    school2Id = school2.id;

    const year = await prismaA.year.create({
      data: {
        schoolId: school1Id,
        name: '2026-2027',
        isCurrent: true,
      },
    });
    yearId = year.id;

    const term = await prismaA.term.create({
      data: {
        yearId,
        name: 'الفصل الأول',
        orderIndex: 1,
        isCurrent: true,
        startDate: new Date('2026-09-01T00:00:00.000Z'),
        endDate: new Date('2027-01-31T00:00:00.000Z'),
      },
    });
    termId = term.id;

    const grade = await prismaA.schoolGrade.create({
      data: {
        schoolId: school1Id,
        displayName: 'الأول',
        sortOrder: 1,
      },
    });

    const secA = await prismaA.section.create({
      data: { gradeId: grade.id, name: 'أ', orderIndex: 1 },
    });
    const secB = await prismaA.section.create({
      data: { gradeId: grade.id, name: 'ب', orderIndex: 2 },
    });
    sectionAId = secA.id;
    sectionAUuid = secA.uuid;
    sectionBId = secB.id;
    sectionBUuid = secB.uuid;

    const subject = await prismaA.subject.create({
      data: {
        schoolId: school1Id,
        gradeId: grade.id,
        displayName: 'الرياضيات',
      },
    });
    subject1Id = subject.id;
    subject1Uuid = subject.uuid;

    const unit = await prismaA.unit.create({
      data: {
        subjectId: subject1Id,
        schoolId: school1Id,
        title: 'الوحدة الأولى',
        orderIndex: 1,
      },
    });
    unit1Id = unit.id;

    const ssA = await prismaA.subjectSection.create({
      data: { subjectId: subject1Id, sectionId: sectionAId },
    });
    const ssB = await prismaA.subjectSection.create({
      data: { subjectId: subject1Id, sectionId: sectionBId },
    });

    const uA = await prismaA.user.create({
      data: {
        schoolId: school1Id,
        userType: UserType.TEACHER,
        code: 2299001,
        name: 'أحمد',
        displayName: 'أ. أحمد',
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });
    const uB = await prismaA.user.create({
      data: {
        schoolId: school1Id,
        userType: UserType.TEACHER,
        code: 2299002,
        name: 'سارة',
        displayName: 'أ. سارة',
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });
    const uOther = await prismaA.user.create({
      data: {
        schoolId: school2Id,
        userType: UserType.TEACHER,
        code: 2299003,
        name: 'معلم مدرسة أخرى',
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });

    teacherAUserId = uA.id;
    teacherAUuid = uA.uuid;
    teacherBUserId = uB.id;
    teacherBUuid = uB.uuid;
    teacherOtherSchoolUuid = uOther.uuid;

    await prismaA.subjectSectionTeacher.create({
      data: { subjectSectionId: ssA.id, teacherId: teacherAUserId },
    });
    await prismaA.subjectSectionTeacher.create({
      data: { subjectSectionId: ssB.id, teacherId: teacherBUserId },
    });
  });

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);

    if (dbCreated && tempDbName) {
      assertSafeTestDb(tempDbName);
      await execFileAsync('dropdb', [
        '-h',
        'localhost',
        '-p',
        '5432',
        '--if-exists',
        tempDbName,
      ]).catch(() => undefined);
    }
  });

  it('PG-MT-1: migration.sql is idempotent on re-execution and installs both partial unique indexes and triggers', async () => {
    await execFileAsync('psql', [tempDbUrl, '-v', 'ON_ERROR_STOP=1', '-f', MIGRATION_PATH]);

    const indexes: Array<{ indexname: string }> = await prismaA.$queryRawUnsafe(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'lessons_template_teacher_active_uidx',
          'lesson_targets_active_template_section_uidx'
        )
      ORDER BY indexname
    `);
    expect(indexes.map((r) => r.indexname)).toEqual([
      'lesson_targets_active_template_section_uidx',
      'lessons_template_teacher_active_uidx',
    ]);

    const triggers: Array<{ tgname: string }> = await prismaA.$queryRawUnsafe(`
      SELECT tgname FROM pg_trigger
      WHERE NOT tgisinternal
        AND tgname IN (
          'trg_lesson_targets_sync_active_template',
          'trg_lessons_sync_target_active_template'
        )
      ORDER BY tgname
    `);
    expect(triggers.map((r) => r.tgname)).toEqual([
      'trg_lesson_targets_sync_active_template',
      'trg_lessons_sync_target_active_template',
    ]);
  });

  it('PG-MT-2 & PG-MT-3: blocks cross-teacher section targeting after reassignment and (under an artificial temporary relaxation of one-primary-teacher-per-section) under concurrent saveTargeting and concurrent SQL inserts (23505)', async () => {
    // (أ) حالة إعادة إسناد الشعبة في الوضع القياسي (معلم رئيسي واحد لكل شعبة):
    const tplReassign = await createReadyTemplate('درس إعادة الإسناد');
    await targetingA.saveTargeting(school1Id, teacherAUuid, tplReassign.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionAUuid],
    } as any);

    const ssA = await prismaA.subjectSection.findFirstOrThrow({
      where: { subjectId: subject1Id, sectionId: sectionAId },
    });
    const originalAssignment = await prismaA.subjectSectionTeacher.findFirstOrThrow({
      where: { subjectSectionId: ssA.id, teacherId: teacherAUserId, isDeleted: false },
    });

    // نقل إسناد الشعبة أ من المعلم أ إلى المعلم ب
    await prismaA.subjectSectionTeacher.update({
      where: { id: originalAssignment.id },
      data: { isDeleted: true, isActive: false, deletedAt: new Date() },
    });
    const reassignedB = await prismaA.subjectSectionTeacher.create({
      data: { subjectSectionId: ssA.id, teacherId: teacherBUserId },
    });
    try {
      const sectionsForB = await targetingB.getAvailableSections(
        school1Id,
        teacherBUuid,
        subject1Uuid,
        tplReassign.uuid,
      );
      const secAMeta = sectionsForB.sections.find((s) => s.uuid === sectionAUuid);
      expect(secAMeta?.coveredByColleague).toEqual({
        teacherName: 'أ. أحمد',
        status: 'READY',
      });

      await expect(
        targetingB.saveTargeting(school1Id, teacherBUuid, tplReassign.uuid, {
          linkType: 'ADDITIONAL',
          sectionUuids: [sectionAUuid],
        } as any),
      ).rejects.toThrow(ConflictException);
    } finally {
      await prismaA.subjectSectionTeacher.delete({ where: { id: reassignedB.id } });
      await prismaA.subjectSectionTeacher.update({
        where: { id: originalAssignment.id },
        data: { isDeleted: false, isActive: true, deletedAt: null },
      });
    }

    // (ب) حالة اختبار اصطناعية خارج سياسة الإسناد الحالية (التي تسمح بمعلم أساسي واحد فقط لكل مادة وشعبة):
    // نُعطّل فهرس subject_section_teachers_one_primary_idx مؤقتاً في قاعدة الاختبار المؤقتة فقط
    // لاختبار أقفال التزامن وحاجز PostgreSQL (23505) عند سباق طلبين متزامنين عبر اتصالين مستقلين prismaA و prismaB.
    const tpl = await createReadyTemplate('درس التزامن المشترك');
    await prismaA.$executeRawUnsafe(
      `DROP INDEX IF EXISTS "subject_section_teachers_one_primary_idx"`,
    );
    const sharedAssignment = await prismaA.subjectSectionTeacher.create({
      data: { subjectSectionId: ssA.id, teacherId: teacherBUserId },
    });

    try {
      const [resA, resB] = await Promise.allSettled([
        targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
          linkType: 'ADDITIONAL',
          sectionUuids: [sectionAUuid],
        } as any),
        targetingB.saveTargeting(school1Id, teacherBUuid, tpl.uuid, {
          linkType: 'ADDITIONAL',
          sectionUuids: [sectionAUuid],
        } as any),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
      const rejected = [resA, resB].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);

      // التحقق من بقاء هدف واحد فقط في PostgreSQL مع active_template_id = tpl.id
      const targets = await prismaA.lessonTarget.findMany({
        where: { sectionId: sectionAId, lesson: { templateId: tpl.id } },
      });
      expect(targets).toHaveLength(1);
      expect(targets[0].activeTemplateId).toBe(tpl.id);

      // (ج) إثبات قيد PostgreSQL المباشر (23505) عبر إدراجين متزامنين في SQL على قالب جديد:
      const tplSqlRace = await createReadyTemplate('درس سباق SQL');
      const lessonForA = await prismaA.lesson.create({
        data: {
          templateId: tplSqlRace.id,
          schoolId: school1Id,
          teacherId: teacherAUserId,
          subjectId: subject1Id,
          yearId,
          termId,
          status: 'READY',
          linkType: 'ADDITIONAL',
        },
      });
      const lessonForB = await prismaA.lesson.create({
        data: {
          templateId: tplSqlRace.id,
          schoolId: school1Id,
          teacherId: teacherBUserId,
          subjectId: subject1Id,
          yearId,
          termId,
          status: 'READY',
          linkType: 'ADDITIONAL',
        },
      });

      const [sqlResA, sqlResB] = await Promise.allSettled([
        prismaA.$executeRawUnsafe(
          `INSERT INTO "lesson_targets" ("uuid", "lesson_id", "section_id") VALUES (gen_random_uuid()::text, $1, $2)`,
          lessonForA.id,
          sectionAId,
        ),
        prismaB.$executeRawUnsafe(
          `INSERT INTO "lesson_targets" ("uuid", "lesson_id", "section_id") VALUES (gen_random_uuid()::text, $1, $2)`,
          lessonForB.id,
          sectionAId,
        ),
      ]);

      const sqlFulfilled = [sqlResA, sqlResB].filter((r) => r.status === 'fulfilled');
      const sqlRejected = [sqlResA, sqlResB].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(sqlFulfilled).toHaveLength(1);
      expect(sqlRejected).toHaveLength(1);
      expect(String(sqlRejected[0].reason)).toMatch(
        /lesson_targets_active_template_section_uidx|23505/,
      );
    } finally {
      await prismaA.subjectSectionTeacher.delete({
        where: { id: sharedAssignment.id },
      });
      await prismaA.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "subject_section_teachers_one_primary_idx" ON "subject_section_teachers" ("subject_section_id") WHERE "is_deleted" = false`,
      );
    }
  });

  it('PG-MT-4: two teachers publish the same template to their own sections independently, and archiving clears active_template_id', async () => {
    const tpl = await createReadyTemplate('درس المعلمين المستقلين');

    // أ. أحمد ينشر في الشعبة أ
    await targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionAUuid],
    } as any);
    const pubA = await targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid);
    expect(pubA.status).toBe('PUBLISHED');

    // أ. سارة ترى الشعبة أ غير تابعة لها وتستطيع استهداف ونشر الشعبة ب
    const sectionsForB = await targetingB.getAvailableSections(
      school1Id,
      teacherBUuid,
      subject1Uuid,
      tpl.uuid,
    );
    expect(sectionsForB.sections.map((s) => s.uuid)).toEqual([sectionBUuid]);

    await targetingB.saveTargeting(school1Id, teacherBUuid, tpl.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionBUuid],
    } as any);
    const pubB = await targetingB.publishLesson(school1Id, teacherBUuid, tpl.uuid);
    expect(pubB.status).toBe('PUBLISHED');

    const activeLessons = await prismaA.lesson.findMany({
      where: { templateId: tpl.id, isDeleted: false, status: { not: 'ARCHIVED' } },
    });
    expect(activeLessons).toHaveLength(2);

    // أرشفة درس أ. أحمد تصفّر active_template_id عبر Trigger في PostgreSQL
    await deliveryA.archiveLessons({ yearId, termId, actorUserId: teacherAUserId });

    const targetsAfterArchive = await prismaA.lessonTarget.findMany({
      where: { lesson: { templateId: tpl.id } },
    });
    expect(targetsAfterArchive.every((t) => t.activeTemplateId === null)).toBe(true);
  });

  it('PG-MT-5: concurrent publishLesson calls and network retries are idempotent without duplicate delivery logs', async () => {
    const tpl = await createReadyTemplate('درس إعادة المحاولة');

    await targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionAUuid],
    } as any);

    const [r1, r2] = await Promise.all([
      targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid),
      targetingB.publishLesson(school1Id, teacherAUuid, tpl.uuid),
    ]);
    const r3 = await targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid);

    expect(r1.status).toBe('PUBLISHED');
    expect(r2.status).toBe('PUBLISHED');
    expect(r3.status).toBe('PUBLISHED');
    expect(
      [Boolean((r1 as any).alreadyDelivered), Boolean((r2 as any).alreadyDelivered)].sort(),
    ).toEqual([false, true]);
    expect((r3 as any).alreadyDelivered).toBe(true);

    const lesson = await prismaA.lesson.findFirstOrThrow({
      where: { templateId: tpl.id, teacherId: teacherAUserId, isDeleted: false },
    });
    const logs = await prismaA.lessonDeliveryLog.findMany({
      where: { lessonId: lesson.id },
    });
    expect(logs.filter((l) => l.action === 'PUBLISH_ALL')).toHaveLength(1);
    expect(logs.filter((l) => l.action === 'PUBLISH_TARGET')).toHaveLength(1);
  });

  it('PG-MT-6: enforces server-side schoolId, teacher assignment, and blocks publish if section assignment was revoked', async () => {
    const tpl = await createReadyTemplate('درس الصلاحيات');

    // وصول من مدرسة أخرى مرفوض
    await expect(
      targetingA.saveTargeting(school1Id, teacherOtherSchoolUuid, tpl.uuid, {
        linkType: 'ADDITIONAL',
        sectionUuids: [sectionAUuid],
      } as any),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      targetingA.acknowledgeColleagueEdit(school2Id, teacherAUuid, tpl.uuid),
    ).rejects.toThrow(ForbiddenException);

    // حفظ استهداف في شعبة ثم سحب الإسناد قبل النشر
    const ssB = await prismaA.subjectSection.findFirstOrThrow({
      where: { subjectId: subject1Id, sectionId: sectionBId },
    });
    await targetingB.saveTargeting(school1Id, teacherBUuid, tpl.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionBUuid],
    } as any);

    await prismaA.subjectSectionTeacher.updateMany({
      where: { subjectSectionId: ssB.id, teacherId: teacherBUserId },
      data: { isActive: false },
    });
    try {
      await expect(
        targetingB.publishLesson(school1Id, teacherBUuid, tpl.uuid),
      ).rejects.toThrow(ForbiddenException);
    } finally {
      await prismaA.subjectSectionTeacher.updateMany({
        where: { subjectSectionId: ssB.id, teacherId: teacherBUserId },
        data: { isActive: true },
      });
    }

    // إقرار لم يُنشر بعد مرفوض
    await expect(
      targetingB.acknowledgeColleagueEdit(school1Id, teacherBUuid, tpl.uuid),
    ).rejects.toThrow(NotFoundException);
  });

  it('PG-MT-7: revision-pinned acknowledgement prevents clearing newer unseen colleague edits', async () => {
    const tpl = await createReadyTemplate('درس شفافية التعديل');

    await targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
      linkType: 'ADDITIONAL',
      sectionUuids: [sectionAUuid],
    } as any);
    await targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid);

    // أ. سارة تعدّل المحتوى مرتين (rev 1 -> 2 -> 3)
    await prismaB.$transaction(async (tx) => {
      await bumpContentRevision(tx as any, tpl.id, {
        actorUserId: teacherBUserId,
        actorTeacherId: teacherBUserId,
        schoolId: school1Id,
      });
    });
    await prismaB.$transaction(async (tx) => {
      await bumpContentRevision(tx as any, tpl.id, {
        actorUserId: teacherBUserId,
        actorTeacherId: teacherBUserId,
        schoolId: school1Id,
      });
    });

    // أ. أحمد شاهد rev 2 فقط وأقرّها بينما القالب أصبح على rev 3
    const partialAck = await targetingA.acknowledgeColleagueEdit(
      school1Id,
      teacherAUuid,
      tpl.uuid,
      { seenContentRevision: 2, seenQuestionsRevision: 1 },
    );
    expect(partialAck.hasNewerUnseenChanges).toBe(true);
    expect(partialAck.acknowledgedContentRevision).toBe(2);
    expect(partialAck.currentContentRevision).toBe(3);

    // التنبيه لا يزال يظهر لأ. أحمد في القائمة حتى يراجع rev 3
    const listDuringReview = await lessonsA.getLessonsByUnits(
      school1Id,
      teacherAUuid,
      subject1Uuid,
    );
    const tplItem = listDuringReview.units[0].lessons.find(
      (l) => l.uuid === tpl.uuid,
    );
    expect(tplItem?.colleagueEditNotice?.contentRevision).toBe(3);

    // إقرار rev 3 يغلق التنبيه
    const finalAck = await targetingA.acknowledgeColleagueEdit(
      school1Id,
      teacherAUuid,
      tpl.uuid,
      { seenContentRevision: 3, seenQuestionsRevision: 1 },
    );
    expect(finalAck.hasNewerUnseenChanges).toBe(false);

    const listAfterAck = await lessonsA.getLessonsByUnits(
      school1Id,
      teacherAUuid,
      subject1Uuid,
    );
    const tplItemAfter = listAfterAck.units[0].lessons.find(
      (l) => l.uuid === tpl.uuid,
    );
    expect(tplItemAfter?.colleagueEditNotice).toBeNull();

    // التحقق من توثيق AuditLog للتعديلات المشتركة
    const auditLogs = await prismaA.auditLog.findMany({
      where: {
        entityType: 'LESSON_TEMPLATE',
        entityId: tpl.uuid,
        action: 'SHARED_LESSON_CONTENT_EDITED',
      },
    });
    expect(auditLogs.length).toBeGreaterThanOrEqual(2);
  });

  it('PG-MT-8: migration deduplication cleans empty READY duplicates with audit snapshot and fails fast on PUBLISHED duplicates', async () => {
    const fullSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
    // استخراج كتلة الفحص والتنظيف (القسم 4) لاختبارها على بيانات مكررة معزولة داخل قاعدة الاختبار
    const dedupSectionMatch = fullSql.match(
      /-- 4\. Fail-fast deduplication[\s\S]*?-- 6\. Backfill active_template_id/,
    );
    expect(dedupSectionMatch).not.toBeNull();
    const dedupSql = dedupSectionMatch![0];

    const tpl = await createReadyTemplate('درس اختبار الترحيل');

    // إسقاط الفهرس مؤقتاً لمحاكاة قاعدة بيانات قبل تطبيق DEC-027 تحتوي تكرارات قديمة
    await prismaA.$executeRawUnsafe(
      `DROP INDEX IF EXISTS "lessons_template_teacher_active_uidx"`,
    );
    await prismaA.$executeRawUnsafe(
      `DROP INDEX IF EXISTS "lesson_targets_active_template_section_uidx"`,
    );

    const lessonReady1 = await prismaA.lesson.create({
      data: {
        templateId: tpl.id,
        schoolId: school1Id,
        teacherId: teacherAUserId,
        subjectId: subject1Id,
        yearId,
        termId,
        status: 'READY',
      },
    });
    const lessonReady2 = await prismaA.lesson.create({
      data: {
        templateId: tpl.id,
        schoolId: school1Id,
        teacherId: teacherAUserId,
        subjectId: subject1Id,
        yearId,
        termId,
        status: 'READY',
      },
    });

    // 1) تكرار READY فارغ → يُنظف الأقدم مع تسجيل لقطته في audit_logs
    await execFileAsync('psql', [
      tempDbUrl,
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      dedupSql,
    ]);

    const afterReadyDedup = await prismaA.lesson.findMany({
      where: { id: { in: [lessonReady1.id, lessonReady2.id] } },
      orderBy: { id: 'asc' },
    });
    expect(afterReadyDedup[0].isDeleted).toBe(true);
    expect(afterReadyDedup[1].isDeleted).toBe(false);

    const auditSnapshot = await prismaA.auditLog.findFirst({
      where: {
        entityType: 'LESSON',
        entityId: lessonReady1.uuid,
        action: 'MIGRATION_DEC027_DEDUP_READY_LESSON',
      },
    });
    expect(auditSnapshot).not.toBeNull();

    // 2) تكرار PUBLISHED → يجب أن يرفض الترحيل بـ Exception ولا يحذف/يخفي أي سجل
    await prismaA.lesson.update({
      where: { id: lessonReady2.id },
      data: { status: 'PUBLISHED' },
    });
    const secondPublished = await prismaA.lesson.create({
      data: {
        templateId: tpl.id,
        schoolId: school1Id,
        teacherId: teacherAUserId,
        subjectId: subject1Id,
        yearId,
        termId,
        status: 'PUBLISHED',
      },
    });

    await expect(
      execFileAsync('psql', [tempDbUrl, '-v', 'ON_ERROR_STOP=1', '-c', dedupSql]),
    ).rejects.toThrow(/DEC-027 migration aborted/);

    const publishedAfterAbort = await prismaA.lesson.findMany({
      where: { id: { in: [lessonReady2.id, secondPublished.id] } },
    });
    expect(publishedAfterAbort.every((l) => !l.isDeleted && l.status === 'PUBLISHED')).toBe(
      true,
    );

    // 3) تكرار READY مع وجود سجلات في lesson_delivery_logs → يجب أن يرفض الترحيل أيضاً ويحفظ السجلات
    await prismaA.lesson.updateMany({
      where: { id: { in: [lessonReady2.id, secondPublished.id] } },
      data: { isDeleted: true, deletedAt: new Date() },
    });
    const readyWithLogs1 = await prismaA.lesson.create({
      data: {
        templateId: tpl.id,
        schoolId: school1Id,
        teacherId: teacherAUserId,
        subjectId: subject1Id,
        yearId,
        termId,
        status: 'READY',
      },
    });
    const readyWithLogs2 = await prismaA.lesson.create({
      data: {
        templateId: tpl.id,
        schoolId: school1Id,
        teacherId: teacherAUserId,
        subjectId: subject1Id,
        yearId,
        termId,
        status: 'READY',
      },
    });
    await prismaA.lessonDeliveryLog.create({
      data: {
        lessonId: readyWithLogs1.id,
        actorUserId: teacherAUserId,
        action: 'SCHEDULE_TARGETS',
      },
    });
    await prismaA.lessonDeliveryLog.create({
      data: {
        lessonId: readyWithLogs2.id,
        actorUserId: teacherAUserId,
        action: 'CANCEL_SCHEDULE',
      },
    });

    await expect(
      execFileAsync('psql', [tempDbUrl, '-v', 'ON_ERROR_STOP=1', '-c', dedupSql]),
    ).rejects.toThrow(/DEC-027 migration aborted.*delivery logs/);

    const readyWithLogsAfterAbort = await prismaA.lesson.findMany({
      where: { id: { in: [readyWithLogs1.id, readyWithLogs2.id] } },
    });
    expect(readyWithLogsAfterAbort.every((l) => !l.isDeleted)).toBe(true);

    // تنظيف سجلات الاختبار وإعادة تشغيل migration.sql كاملة للتحقق من نجاحها واستعادة الفهارس
    await prismaA.lesson.updateMany({
      where: { id: { in: [readyWithLogs1.id, readyWithLogs2.id] } },
      data: { isDeleted: true, deletedAt: new Date() },
    });
    await execFileAsync('psql', [tempDbUrl, '-v', 'ON_ERROR_STOP=1', '-f', MIGRATION_PATH]);
  });

  it('PG-MT-9: concurrent saveTargeting and publishLesson for same teacher never triggers PostgreSQL deadlock (40P01)', async () => {
    for (let round = 0; round < 5; round++) {
      const tpl = await createReadyTemplate(`درس اختبار عدم التعارض الدائري ${round}`);
      await targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
        linkType: 'ADDITIONAL' as any,
        sectionUuids: [sectionAUuid],
      });

      const [saveOutcome, publishOutcome] = await Promise.allSettled([
        targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
          linkType: 'ADDITIONAL' as any,
          sectionUuids: [sectionAUuid],
        }),
        targetingB.publishLesson(school1Id, teacherAUuid, tpl.uuid),
      ]);

      // لا يجوز أن يفشل أي طلب بـ PostgreSQL deadlock (40P01)
      for (const outcome of [saveOutcome, publishOutcome]) {
        if (outcome.status === 'rejected') {
          const msg = String(outcome.reason?.message ?? outcome.reason ?? '');
          const code = String(outcome.reason?.code ?? '');
          expect(code).not.toBe('40P01');
          expect(msg.toLowerCase()).not.toContain('deadlock detected');
        }
      }

      // النشر يجب أن ينجح دائماً (سواء قبل إعادة الحفظ أو بعدها) وينتهي الدرس بحالة PUBLISHED وسجل PUBLISH_ALL واحد فقط
      expect(publishOutcome.status).toBe('fulfilled');

      const finalLesson = await prismaA.lesson.findFirst({
        where: {
          templateId: tpl.id,
          teacherId: teacherAUserId,
          isDeleted: false,
          status: { not: 'ARCHIVED' },
        },
        include: { targets: true, deliveryLogs: true },
      });
      expect(finalLesson).not.toBeNull();
      expect(finalLesson!.status).toBe('PUBLISHED');
      expect(finalLesson!.targets).toHaveLength(1);
      expect(finalLesson!.targets[0].publishedAt).not.toBeNull();
      expect(
        finalLesson!.deliveryLogs.filter((dl) => dl.action === 'PUBLISH_ALL'),
      ).toHaveLength(1);
    }
  });

  async function withScheduledSchoolPolicy<T>(fn: () => Promise<T>): Promise<T> {
    await prismaA.school.update({
      where: { id: school1Id },
      data: { deliveryPolicy: DeliveryPolicy.SCHEDULED },
    });
    try {
      return await fn();
    } finally {
      await prismaA.school.update({
        where: { id: school1Id },
        data: { deliveryPolicy: DeliveryPolicy.OPEN },
      });
    }
  }

  async function ensurePublishedSectionSlot(
    sectionId: number,
    weekday = 0,
    lessonNumber = 1,
  ) {
    const ss = await prismaA.subjectSection.findFirstOrThrow({
      where: { subjectId: subject1Id, sectionId, isDeleted: false },
    });
    const timetable = await prismaA.timetable.upsert({
      where: {
        sectionId_yearId_termId: { sectionId, yearId, termId },
      },
      update: { status: 'PUBLISHED', isDeleted: false },
      create: {
        sectionId,
        yearId,
        termId,
        status: 'PUBLISHED',
      },
    });
    const slot = await prismaA.timetableSlot.upsert({
      where: {
        timetableId_weekday_lessonNumber: {
          timetableId: timetable.id,
          weekday,
          lessonNumber,
        },
      },
      update: {
        subjectSectionId: ss.id,
        isDeleted: false,
        deletedAt: null,
      },
      create: {
        timetableId: timetable.id,
        weekday,
        lessonNumber,
        subjectSectionId: ss.id,
      },
    });
    return { ss, timetable, slot };
  }

  it('PG-MT-10: concurrent SCHEDULED publish calls and network retries are idempotent without duplicate delivery logs', async () => {
    await withScheduledSchoolPolicy(async () => {
      const { slot } = await ensurePublishedSectionSlot(sectionAId, 0, 1);
      const tpl = await createReadyTemplate('درس جدولة متزامن');

      await targetingA.saveTargeting(school1Id, teacherAUuid, tpl.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionAUuid],
        slotAssignments: [
          {
            sectionUuid: sectionAUuid,
            slotUuid: slot.uuid,
            weekDate: '2026-12-19', // سبت قادم: 2026-12-18T21:00:00.000Z
          },
        ],
      } as any);

      // طلبان متزامنان عبر اتصالَي Prisma منفصلين لسياسة SCHEDULED
      const [r1, r2] = await Promise.all([
        targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid),
        targetingB.publishLesson(school1Id, teacherAUuid, tpl.uuid),
      ]);

      // إعادة محاولة متسلسلة بعد انقطاع الشبكة + استدعاء مباشر لـ deliverLesson تحت القفل
      const r3 = await targetingA.publishLesson(school1Id, teacherAUuid, tpl.uuid);
      const lesson = await prismaA.lesson.findFirstOrThrow({
        where: {
          templateId: tpl.id,
          teacherId: teacherAUserId,
          isDeleted: false,
          status: { not: 'ARCHIVED' },
        },
        include: { targets: true, deliveryLogs: true },
      });
      const r4 = await deliveryA.deliverLesson({
        lessonId: lesson.id,
        schoolId: school1Id,
        actorUserId: teacherAUserId,
        policy: DeliveryPolicy.SCHEDULED,
      });

      expect(r1.status).toBe('SCHEDULED');
      expect(r2.status).toBe('SCHEDULED');
      expect(r3.status).toBe('SCHEDULED');
      expect(r4.status).toBe('SCHEDULED');
      expect(
        [Boolean((r1 as any).alreadyDelivered), Boolean((r2 as any).alreadyDelivered)].sort(),
      ).toEqual([false, true]);
      expect((r3 as any).alreadyDelivered).toBe(true);
      expect((r4 as any).alreadyDelivered).toBe(true);

      expect(lesson.status).toBe('SCHEDULED');
      expect(lesson.deliveryMethod).toBe('SCHEDULED');
      expect(lesson.targets).toHaveLength(1);
      expect(lesson.targets[0].scheduledAt?.toISOString()).toBe(
        '2026-12-18T21:00:00.000Z',
      );
      expect(lesson.deliveryLogs.filter((l) => l.action === 'SCHEDULE_TARGETS')).toHaveLength(1);
      expect(lesson.deliveryLogs.filter((l) => l.action === 'PUBLISH_TARGET')).toHaveLength(0);
    });
  });

  it('PG-MT-11: concurrent archive vs SCHEDULED publish is deadlock-free, ARCHIVED rejects delivery, and published historical coverage is preserved', async () => {
    await withScheduledSchoolPolicy(async () => {
      const { ss, slot } = await ensurePublishedSectionSlot(sectionAId, 0, 2);

      // أ) تزامن الأرشفة مع محاولة النشر المجدول تحت أقفال PostgreSQL الحقيقية
      for (let round = 0; round < 4; round++) {
        const tplRace = await createReadyTemplate(`درس سباق الأرشفة ${round}`);
        await targetingA.saveTargeting(school1Id, teacherAUuid, tplRace.uuid, {
          linkType: 'SLOT_COVERAGE',
          sectionUuids: [sectionAUuid],
          slotAssignments: [
            {
              sectionUuid: sectionAUuid,
              slotUuid: slot.uuid,
              weekDate: '2026-12-19',
            },
          ],
        } as any);

        const lessonRow = await prismaA.lesson.findFirstOrThrow({
          where: {
            templateId: tplRace.id,
            teacherId: teacherAUserId,
            isDeleted: false,
            status: { not: 'ARCHIVED' },
          },
        });

        const [archiveRes, publishRes] = await Promise.allSettled([
          prismaB.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "lessons" WHERE "id" = ${lessonRow.id} FOR UPDATE`;
            await tx.lessonTarget.updateMany({
              where: { lessonId: lessonRow.id, scheduledAt: { not: null }, publishedAt: null },
              data: { scheduledAt: null },
            });
            await tx.lesson.update({
              where: { id: lessonRow.id },
              data: { status: 'ARCHIVED' },
            });
          }),
          deliveryA.deliverLesson({
            lessonId: lessonRow.id,
            schoolId: school1Id,
            actorUserId: teacherAUserId,
            policy: DeliveryPolicy.SCHEDULED,
          }),
        ]);

        for (const outcome of [archiveRes, publishRes]) {
          if (outcome.status === 'rejected') {
            expect(String(outcome.reason?.code ?? '')).not.toBe('40P01');
          }
        }
        expect(archiveRes.status).toBe('fulfilled');

        const afterRace = await prismaA.lesson.findUniqueOrThrow({
          where: { id: lessonRow.id },
          include: { targets: true, deliveryLogs: true },
        });
        expect(afterRace.status).toBe('ARCHIVED');
        expect(afterRace.targets.every((t) => t.scheduledAt === null)).toBe(true);
        expect(afterRace.targets.every((t) => t.activeTemplateId === null)).toBe(true);

        if (publishRes.status === 'rejected') {
          expect(publishRes.reason).toBeInstanceOf(BadRequestException);
          expect(afterRace.deliveryLogs.filter((l) => l.action !== 'SAVE_TARGETING')).toHaveLength(0);
        } else {
          // لو سبق النشر الأرشفةَ، تبقى الحالة النهائية متسقة: archived بلا scheduledAt
          expect(afterRace.deliveryLogs.filter((l) => l.action === 'SCHEDULE_TARGETS')).toHaveLength(1);
        }

        // التأكد أن استدعاء deliverLesson مباشرة على الدرس المؤرشف يُرفض في كلا السياستين
        await expect(
          deliveryA.deliverLesson({
            lessonId: lessonRow.id,
            schoolId: school1Id,
            actorUserId: teacherAUserId,
            policy: DeliveryPolicy.SCHEDULED,
          }),
        ).rejects.toThrow(new BadRequestException('الدرس مؤرشف — لا يمكن نشره'));

        await expect(
          deliveryA.deliverLesson({
            lessonId: lessonRow.id,
            schoolId: school1Id,
            actorUserId: teacherAUserId,
            policy: DeliveryPolicy.OPEN,
          }),
        ).rejects.toThrow(new BadRequestException('الدرس مؤرشف — لا يمكن نشره'));
      }

      // ب) أرشفة عبر archiveLessons بالتزامن مع إعادة محاولة deliverLesson على درس مجدول
      const tplArch = await createReadyTemplate('درس أرشفة دورية متزامنة');
      await targetingA.saveTargeting(school1Id, teacherAUuid, tplArch.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionAUuid],
        slotAssignments: [
          {
            sectionUuid: sectionAUuid,
            slotUuid: slot.uuid,
            weekDate: '2026-12-19',
          },
        ],
      } as any);
      const schedRes = await targetingA.publishLesson(school1Id, teacherAUuid, tplArch.uuid);
      expect(schedRes.status).toBe('SCHEDULED');
      const schedLesson = await prismaA.lesson.findFirstOrThrow({
        where: { templateId: tplArch.id, teacherId: teacherAUserId, isDeleted: false },
      });

      const [archiveCountOutcome, retryOutcome] = await Promise.allSettled([
        deliveryB.archiveLessons({ yearId, termId, actorUserId: teacherAUserId }),
        deliveryA.deliverLesson({
          lessonId: schedLesson.id,
          schoolId: school1Id,
          actorUserId: teacherAUserId,
          policy: DeliveryPolicy.SCHEDULED,
        }),
      ]);
      expect(archiveCountOutcome.status).toBe('fulfilled');
      if (retryOutcome.status === 'rejected') {
        expect(retryOutcome.reason).toBeInstanceOf(BadRequestException);
      }

      // ج) الحفاظ على التغطية التاريخية للدرس المنشور عند تفريغ الحصة لاحقاً
      const tplHist = await createReadyTemplate('درس التغطية التاريخية');
      await targetingA.saveTargeting(school1Id, teacherAUuid, tplHist.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionAUuid],
        slotAssignments: [
          {
            sectionUuid: sectionAUuid,
            slotUuid: slot.uuid,
            weekDate: '2026-12-05', // تاريخ ماضٍ → نشر فوري (PUBLISHED) ضمن سياسة SCHEDULED
          },
        ],
      } as any);
      const pubHist = await targetingA.publishLesson(school1Id, teacherAUuid, tplHist.uuid);
      expect(pubHist.status).toBe('PUBLISHED');

      try {
        // تفريغ الحصة من الجدول بعد النشر
        await prismaA.timetableSlot.update({
          where: { id: slot.id },
          data: { subjectSectionId: null },
        });

        const loadedHist = await targetingA.getTargeting(
          school1Id,
          teacherAUuid,
          tplHist.uuid,
        );
        expect(loadedHist.status).toBe('PUBLISHED');
        expect(loadedHist.excludedInvalidSlotsCount).toBe(0);
        expect(loadedHist.assignedSlots).toHaveLength(1);
        expect(loadedHist.assignedSlots[0].slotUuid).toBe(slot.uuid);
      } finally {
        await prismaA.timetableSlot.update({
          where: { id: slot.id },
          data: { subjectSectionId: ss.id },
        });
      }
    });
  });

  it('PG-MT-12: multi-teacher SCHEDULED publishing isolates teachers and rejects cleared ghost slots cleanly', async () => {
    await withScheduledSchoolPolicy(async () => {
      const slotInfoA = await ensurePublishedSectionSlot(sectionAId, 0, 3);
      const slotInfoB = await ensurePublishedSectionSlot(sectionBId, 1, 1);

      const tplMulti = await createReadyTemplate('درس جدولة متعدد المعلمين');

      await targetingA.saveTargeting(school1Id, teacherAUuid, tplMulti.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionAUuid],
        slotAssignments: [
          {
            sectionUuid: sectionAUuid,
            slotUuid: slotInfoA.slot.uuid,
            weekDate: '2026-12-19',
          },
        ],
      } as any);
      const pubA = await targetingA.publishLesson(school1Id, teacherAUuid, tplMulti.uuid);
      expect(pubA.status).toBe('SCHEDULED');

      await targetingB.saveTargeting(school1Id, teacherBUuid, tplMulti.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionBUuid],
        slotAssignments: [
          {
            sectionUuid: sectionBUuid,
            slotUuid: slotInfoB.slot.uuid,
            weekDate: '2026-12-19',
          },
        ],
      } as any);
      const pubB = await targetingB.publishLesson(school1Id, teacherBUuid, tplMulti.uuid);
      expect(pubB.status).toBe('SCHEDULED');

      const bothScheduled = await prismaA.lesson.findMany({
        where: { templateId: tplMulti.id, isDeleted: false, status: 'SCHEDULED' },
        include: { targets: true },
      });
      expect(bothScheduled).toHaveLength(2);
      expect(bothScheduled.every((l) => l.targets[0]?.scheduledAt != null)).toBe(true);

      // أ. سارة تنشئ استهدافاً مجدولاً لشعبتها على نفس القالب، لكن نفرّغ حصتها قبل النشر (Ghost Slot)
      const tplGhost = await createReadyTemplate('درس حصة مفرغة متعدد المعلمين');
      await targetingA.saveTargeting(school1Id, teacherAUuid, tplGhost.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionAUuid],
        slotAssignments: [
          {
            sectionUuid: sectionAUuid,
            slotUuid: slotInfoA.slot.uuid,
            weekDate: '2026-12-19',
          },
        ],
      } as any);
      const pubA2 = await targetingA.publishLesson(school1Id, teacherAUuid, tplGhost.uuid);
      expect(pubA2.status).toBe('SCHEDULED');

      await targetingB.saveTargeting(school1Id, teacherBUuid, tplGhost.uuid, {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: [sectionBUuid],
        slotAssignments: [
          {
            sectionUuid: sectionBUuid,
            slotUuid: slotInfoB.slot.uuid,
            weekDate: '2026-12-19',
          },
        ],
      } as any);

      try {
        await prismaA.timetableSlot.update({
          where: { id: slotInfoB.slot.id },
          data: { subjectSectionId: null },
        });

        await expect(
          targetingB.publishLesson(school1Id, teacherBUuid, tplGhost.uuid),
        ).rejects.toThrow(BadRequestException);

        // استهداف أ. أحمد المجدول على نفس القالب لا يتأثر أبداً
        const lessonA = await prismaA.lesson.findFirstOrThrow({
          where: { templateId: tplGhost.id, teacherId: teacherAUserId, isDeleted: false },
          include: { targets: true },
        });
        expect(lessonA.status).toBe('SCHEDULED');
        expect(lessonA.targets[0].scheduledAt).not.toBeNull();
      } finally {
        await prismaA.timetableSlot.update({
          where: { id: slotInfoB.slot.id },
          data: { subjectSectionId: slotInfoB.ss.id },
        });
      }
    });
  });
});
