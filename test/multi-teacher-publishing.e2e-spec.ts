/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppType, DeliveryPolicy, UserType } from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { promisify } from 'util';
import { PrismaService } from '../src/prisma/prisma.service';
import { SchoolJwtAuthGuard } from '../src/school/auth/guards/school-jwt-auth.guard';
import { RolesGuard } from '../src/school/common/guards/roles.guard';
import { SchoolContextGuard } from '../src/school/common/guards/school-context.guard';
import { LessonDeliveryService } from '../src/school/teacher/lesson-targeting/lesson-delivery.service';
import { TeacherLessonTargetingController } from '../src/school/teacher/lesson-targeting/teacher-lesson-targeting.controller';
import { TeacherLessonTargetingService } from '../src/school/teacher/lesson-targeting/teacher-lesson-targeting.service';
import { TeacherLessonsController } from '../src/school/teacher/lessons/teacher-lessons.controller';
import { TeacherLessonsService } from '../src/school/teacher/lessons/teacher-lessons.service';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_dec027_e2e_test_\d+_[a-f0-9]+$/.test(dbName)) {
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

describe('DEC-027 — Multi-Teacher Lesson Publishing HTTP E2E (supertest + PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;

  let app: INestApplication<App>;
  let prisma: PrismaService;

  let school1Id: number;
  let school2Id: number;
  let subjectId: number;
  let subjectUuid: string;
  let sectionAId: number;
  let sectionAUuid: string;
  let sectionBId: number;
  let sectionBUuid: string;
  let teacherAUserId: number;
  let teacherAUuid: string;
  let teacherBUserId: number;
  let teacherBUuid: string;
  let teacherOtherSchoolUuid: string;
  let templateUuid: string;
  let template2Uuid: string;

  const authHeaders = (
    userUuid: string,
    schoolId: number,
    role = 'TEACHER',
  ) => ({
    'x-test-user-uuid': userUuid,
    'x-test-school-id': String(schoolId),
    'x-test-role': role,
  });

  beforeAll(async () => {
    tempDbName = `asas_dec027_e2e_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    prisma = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    await prisma.$connect();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [
        TeacherLessonsController,
        TeacherLessonTargetingController,
      ],
      providers: [
        { provide: PrismaService, useValue: prisma },
        LessonDeliveryService,
        TeacherLessonsService,
        TeacherLessonTargetingService,
      ],
    })
      .overrideGuard(SchoolJwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = {
            sub: req.headers['x-test-user-uuid'],
            role: req.headers['x-test-role'] || 'TEACHER',
          };
          return Boolean(req.user.sub);
        },
      })
      .overrideGuard(SchoolContextGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          req.schoolContext = {
            id: Number(req.headers['x-test-school-id']),
          };
          return Number.isFinite(req.schoolContext.id);
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          return req.user?.role === 'TEACHER';
        },
      })
      .compile();

    const nestApp = moduleFixture.createNestApplication();
    nestApp.setGlobalPrefix('api/v1');
    nestApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await nestApp.init();
    app = nestApp;

    const school1 = await prisma.school.create({
      data: {
        name: 'مدرسة E2E 1',
        schoolCode: 99801,
        appType: AppType.PUBLIC,
        deliveryPolicy: DeliveryPolicy.OPEN,
      },
    });
    const school2 = await prisma.school.create({
      data: {
        name: 'مدرسة E2E 2',
        schoolCode: 99802,
        appType: AppType.PUBLIC,
        deliveryPolicy: DeliveryPolicy.OPEN,
      },
    });
    school1Id = school1.id;
    school2Id = school2.id;

    const year = await prisma.year.create({
      data: { schoolId: school1Id, name: '2026-2027', isCurrent: true },
    });
    await prisma.term.create({
      data: {
        yearId: year.id,
        name: 'الفصل الأول',
        orderIndex: 1,
        isCurrent: true,
      },
    });

    const grade = await prisma.schoolGrade.create({
      data: { schoolId: school1Id, displayName: 'الأول', sortOrder: 1 },
    });
    const secA = await prisma.section.create({
      data: { gradeId: grade.id, name: 'أ', orderIndex: 1 },
    });
    const secB = await prisma.section.create({
      data: { gradeId: grade.id, name: 'ب', orderIndex: 2 },
    });
    sectionAId = secA.id;
    sectionAUuid = secA.uuid;
    sectionBId = secB.id;
    sectionBUuid = secB.uuid;

    const subject = await prisma.subject.create({
      data: {
        schoolId: school1Id,
        gradeId: grade.id,
        displayName: 'العلوم',
      },
    });
    subjectId = subject.id;
    subjectUuid = subject.uuid;

    const unit = await prisma.unit.create({
      data: {
        subjectId,
        schoolId: school1Id,
        title: 'الوحدة الأولى',
        orderIndex: 1,
      },
    });

    const ssA = await prisma.subjectSection.create({
      data: { subjectId, sectionId: sectionAId },
    });
    const ssB = await prisma.subjectSection.create({
      data: { subjectId, sectionId: sectionBId },
    });

    const uA = await prisma.user.create({
      data: {
        schoolId: school1Id,
        userType: UserType.TEACHER,
        code: 2299101,
        name: 'أحمد',
        displayName: 'أ. أحمد',
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });
    const uB = await prisma.user.create({
      data: {
        schoolId: school1Id,
        userType: UserType.TEACHER,
        code: 2299102,
        name: 'سارة',
        displayName: 'أ. سارة',
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });
    const uOther = await prisma.user.create({
      data: {
        schoolId: school2Id,
        userType: UserType.TEACHER,
        code: 2299103,
        name: 'خارج المدرسة',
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

    await prisma.subjectSectionTeacher.create({
      data: { subjectSectionId: ssA.id, teacherId: teacherAUserId },
    });
    await prisma.subjectSectionTeacher.create({
      data: { subjectSectionId: ssB.id, teacherId: teacherBUserId },
    });

    const seedTemplate = async (title: string, orderIndex: number) => {
      const tpl = await prisma.lessonTemplate.create({
        data: {
          ownerType: 'SCHOOL',
          schoolId: school1Id,
          subjectId,
          unitId: unit.id,
          orderIndex,
          title,
          status: 'READY',
          createdByUserId: teacherAUserId,
        },
      });
      await prisma.lessonContentBlock.create({
        data: {
          templateId: tpl.id,
          title: 'فقرة 1',
          orderIndex: 1,
          items: {
            create: {
              itemType: 'TEXT',
              orderIndex: 1,
              textContent: 'شرح الدرس',
            },
          },
        },
      });
      for (let i = 1; i <= 5; i++) {
        await prisma.question.create({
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
      return tpl.uuid;
    };

    templateUuid = await seedTemplate('الدرس الأول المشترك', 1);
    template2Uuid = await seedTemplate('الدرس الثاني لإعادة الإسناد', 2);
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await prisma?.$disconnect().catch(() => undefined);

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

  it('allows Teacher A and Teacher B to target & publish the same template independently via HTTP, with idempotent publish retry', async () => {
    // ValidationPipe يرفض حفظ استهداف فارغ بـ 400
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/targeting`)
      .set(authHeaders(teacherAUuid, school1Id))
      .send({ linkType: 'ADDITIONAL', sectionUuids: [] })
      .expect(400);

    // 1. أ. أحمد يستهدف وينشر للشعبة أ
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/targeting`)
      .set(authHeaders(teacherAUuid, school1Id))
      .send({ linkType: 'ADDITIONAL', sectionUuids: [sectionAUuid] })
      .expect(201);

    const pubARes = await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/publish`)
      .set(authHeaders(teacherAUuid, school1Id))
      .expect(201);
    expect(pubARes.body.status).toBe('PUBLISHED');

    // 2. أ. سارة ترى الدرس READY في قائمتها مع ملخص نشر أ. أحمد
    const listBRes = await request(app.getHttpServer())
      .get(`/api/v1/school/teacher/subjects/${subjectUuid}/lessons-by-units`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(200);
    const lessonForB = listBRes.body.units[0].lessons.find(
      (l: any) => l.uuid === templateUuid,
    );
    expect(lessonForB.status).toBe('READY');
    expect(lessonForB.colleagueDeliveries).toEqual([
      {
        teacherName: 'أ. أحمد',
        status: 'PUBLISHED',
        sections: [
          {
            uuid: sectionAUuid,
            name: 'أ',
            isPublished: true,
            isScheduled: false,
          },
        ],
      },
    ]);

    // 3. محاولة أ. سارة استهداف الشعبة أ مرفوضة بـ 403 لأنها غير مسندة لها
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/targeting`)
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ linkType: 'ADDITIONAL', sectionUuids: [sectionAUuid] })
      .expect(403);

    // 4. أ. سارة تستهدف الشعبة ب وتنشرها بنجاح مستقل
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/targeting`)
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ linkType: 'ADDITIONAL', sectionUuids: [sectionBUuid] })
      .expect(201);

    const pubBRes = await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/publish`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(201);
    expect(pubBRes.body.status).toBe('PUBLISHED');

    // 5. إعادة إرسال طلب النشر بعد انقطاع الشبكة تعود بشكل Idempotent ولا تكرر سجلات التوصيل
    const retryBRes = await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/publish`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(201);
    expect(retryBRes.body.status).toBe('PUBLISHED');
    expect(retryBRes.body.alreadyDelivered).toBe(true);

    // 6. معلم مدرسة أخرى أو دور غير TEACHER مرفوض بـ 403
    await request(app.getHttpServer())
      .get(`/api/v1/school/teacher/subjects/${subjectUuid}/lessons-by-units`)
      .set(authHeaders(teacherOtherSchoolUuid, school1Id))
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/publish`)
      .set(authHeaders(teacherAUuid, school1Id, 'STUDENT'))
      .expect(403);
  });

  it('rejects targeting a section already covered by a colleague after reassignment (409 Conflict)', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${template2Uuid}/targeting`)
      .set(authHeaders(teacherAUuid, school1Id))
      .send({ linkType: 'ADDITIONAL', sectionUuids: [sectionAUuid] })
      .expect(201);

    const ssA = await prisma.subjectSection.findFirstOrThrow({
      where: { subjectId, sectionId: sectionAId },
    });
    const assignA = await prisma.subjectSectionTeacher.findFirstOrThrow({
      where: { subjectSectionId: ssA.id, teacherId: teacherAUserId, isDeleted: false },
    });
    await prisma.subjectSectionTeacher.update({
      where: { id: assignA.id },
      data: { isDeleted: true, isActive: false, deletedAt: new Date() },
    });
    const assignB = await prisma.subjectSectionTeacher.create({
      data: { subjectSectionId: ssA.id, teacherId: teacherBUserId },
    });

    try {
      const availRes = await request(app.getHttpServer())
        .get(
          `/api/v1/school/teacher/subjects/${subjectUuid}/available-sections?lessonTemplateUuid=${template2Uuid}`,
        )
        .set(authHeaders(teacherBUuid, school1Id))
        .expect(200);
      const secA = availRes.body.sections.find((s: any) => s.uuid === sectionAUuid);
      expect(secA.coveredByColleague).toEqual({
        teacherName: 'أ. أحمد',
        status: 'READY',
      });

      await request(app.getHttpServer())
        .post(`/api/v1/school/teacher/lessons/${template2Uuid}/targeting`)
        .set(authHeaders(teacherBUuid, school1Id))
        .send({ linkType: 'ADDITIONAL', sectionUuids: [sectionAUuid] })
        .expect(409);
    } finally {
      await prisma.subjectSectionTeacher.delete({ where: { id: assignB.id } });
      await prisma.subjectSectionTeacher.update({
        where: { id: assignA.id },
        data: { isDeleted: false, isActive: true, deletedAt: null },
      });
    }
  });

  it('tracks content edit revisions via HTTP and enforces DTO validation + revision-pinned acknowledgement', async () => {
    // أ. أحمد يضيف فقرة جديدة للدرس الأول المنشور لدى الطرفين (يرفع contentRevision إلى 2)
    await request(app.getHttpServer())
      .post(`/api/v1/school/teacher/lessons/${templateUuid}/blocks`)
      .set(authHeaders(teacherAUuid, school1Id))
      .send({ title: 'فقرة إضافية', orderIndex: 2 })
      .expect(201);

    // أ. سارة ترى الإشعار في قائمة الدروس وتقرأ الحزمة فتستلم contentRevision = 2
    const listB1 = await request(app.getHttpServer())
      .get(`/api/v1/school/teacher/subjects/${subjectUuid}/lessons-by-units`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(200);
    const itemB1 = listB1.body.units[0].lessons.find(
      (l: any) => l.uuid === templateUuid,
    );
    expect(itemB1.colleagueEditNotice).toMatchObject({
      editorName: 'أ. أحمد',
      contentChanged: true,
      questionsChanged: false,
      contentRevision: 2,
      questionsRevision: 1,
    });

    const blocksRes = await request(app.getHttpServer())
      .get(`/api/v1/school/teacher/lessons/${templateUuid}/blocks`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(200);
    expect(blocksRes.body.contentRevision).toBe(2);
    expect(blocksRes.body.questionsRevision).toBe(1);

    // ValidationPipe يرفض القيم غير الصالحة (0 أو حقول مجهولة) بـ 400
    await request(app.getHttpServer())
      .post(
        `/api/v1/school/teacher/lessons/${templateUuid}/acknowledge-colleague-edit`,
      )
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ seenContentRevision: 0 })
      .expect(400);
    await request(app.getHttpServer())
      .post(
        `/api/v1/school/teacher/lessons/${templateUuid}/acknowledge-colleague-edit`,
      )
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ unexpectedField: true })
      .expect(400);

    // إقرار rev 1 فقط بينما الدرس على rev 2 → hasNewerUnseenChanges = true ولا يختفي الإشعار
    const ackPartial = await request(app.getHttpServer())
      .post(
        `/api/v1/school/teacher/lessons/${templateUuid}/acknowledge-colleague-edit`,
      )
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ seenContentRevision: 1, seenQuestionsRevision: 1 })
      .expect(201);
    expect(ackPartial.body.hasNewerUnseenChanges).toBe(true);

    // إقرار rev 2 → hasNewerUnseenChanges = false ويختفي الإشعار
    const ackFull = await request(app.getHttpServer())
      .post(
        `/api/v1/school/teacher/lessons/${templateUuid}/acknowledge-colleague-edit`,
      )
      .set(authHeaders(teacherBUuid, school1Id))
      .send({ seenContentRevision: 2, seenQuestionsRevision: 1 })
      .expect(201);
    expect(ackFull.body.hasNewerUnseenChanges).toBe(false);

    const listB2 = await request(app.getHttpServer())
      .get(`/api/v1/school/teacher/subjects/${subjectUuid}/lessons-by-units`)
      .set(authHeaders(teacherBUuid, school1Id))
      .expect(200);
    const itemB2 = listB2.body.units[0].lessons.find(
      (l: any) => l.uuid === templateUuid,
    );
    expect(itemB2.colleagueEditNotice).toBeNull();
  });
});
