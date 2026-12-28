// src/school/auth/m1-school-web-auth-security.postgres.integration.spec.ts
import 'dotenv/config';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { AppModule } from '../../app.module';
import { buildAppCorsOptions } from '../../config/cors.config';
import { PrismaService } from '../../prisma/prisma.service';

// BigInt JSON support matches src/main.ts
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};

interface ParsedCookie {
  value: string;
  raw: string;
}

function parseSetCookieDetails(res: Response): Record<string, ParsedCookie> {
  const rawList: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  const map: Record<string, ParsedCookie> = {};
  for (const line of rawList) {
    const first = line.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      const rawVal = first.slice(eq + 1).trim();
      map[name] = {
        value: decodeURIComponent(rawVal),
        raw: line,
      };
    }
  }
  return map;
}

function buildCookieHeader(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

describe('M1 — School Web Auth, CSRF, web:portal Reservation, MediaContext, Quiz Idempotency & webSlug (PostgreSQL HTTP E2E)', () => {
  jest.setTimeout(60000);

  const runSuffix = `m1web_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const webOrigin = 'https://app.mafhooom.com';
  const passwordPlain = 'WebPass!2026';

  let app: NestExpressApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  let passwordHash: string;

  // Platform admin fixture for webSlug management
  let platformAdminId: number;
  let platformAdminUsername: string;
  let platformAccessToken: string;

  // School A (free school — subscriptions NOT activated)
  let schoolAId: number;
  let schoolAUuid: string;
  let schoolACode: number;
  let schoolASlug: string;

  // School B (separate school for cross-school isolation)
  let schoolBId: number;
  let schoolBUuid: string;
  let schoolBCode: number;
  let schoolBSlug: string;

  // School C (inactive school)
  let schoolCId: number;
  let schoolCUuid: string;

  // Users in School A
  let studentA1Id: number;
  let studentA1Uuid: string;
  let studentA1Code: number;

  let studentA2Id: number;
  let studentA2Uuid: string;
  let studentA2Code: number;

  let parentA1Id: number;
  let parentA1Uuid: string;
  let parentA1Code: number;

  let teacherA1Id: number;
  let teacherA1Code: number;

  let adminA1Id: number;
  let adminA1Code: number;

  // Student in School B
  let studentB1Id: number;
  let studentB1Uuid: string;
  let studentB1Code: number;

  // Lesson & Quiz in School A
  let yearAId: number;
  let termAId: number;
  let gradeAId: number;
  let sectionAId: number;
  let subjectAId: number;
  let templateAId: number;
  let lessonAId: number;
  let lessonAUuid: string;
  let q1Uuid: string;
  let q1CorrectOptUuid: string;

  // Non-educational media asset in School A (free school)
  let mediaAId: number;
  let mediaAUuid: string;

  // Dedicated user for T-BE-06 concurrency test
  let concStudentId: number;
  let concStudentCode: number;

  // Dedicated user for T-BE-05 concurrent cap + ANDROID preservation test
  let capStudentId: number;
  let capStudentCode: number;

  // Dedicated user for T-BE-06b mobile reservation test
  let mobStudentId: number;
  let mobStudentCode: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.getHttpAdapter().getInstance().set('trust proxy', 'loopback');
    app.enableCors(buildAppCorsOptions());
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    prisma = app.get(PrismaService);
    passwordHash = await bcrypt.hash(passwordPlain, 10);

    // Ensure unique 7-digit codes in 29xxxxx test band so parseUserCode() accepts them cleanly
    const seedBase = 2900000 + Math.floor(Math.random() * 80000);
    const schoolCodeBase = 910000 + Math.floor(Math.random() * 50000);
    const randShort = Math.floor(Math.random() * 100000);
    schoolASlug = `m1a-${randShort}`;
    schoolBSlug = `m1b-${randShort}`;

    // Platform Admin for PATCH /schools/:uuid/web-slug
    platformAdminUsername = `m1_owner_${runSuffix}`;
    const pa = await prisma.platformUser.create({
      data: {
        username: platformAdminUsername,
        passwordHash,
        name: 'M1 Platform Admin',
        role: 'PLATFORM_ADMIN',
        isActive: true,
      },
    });
    platformAdminId = pa.id;

    // Login as Platform Admin
    const paLoginRes = await fetch(`${baseUrl}/auth/platform/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.200.0.1' },
      body: JSON.stringify({ login: platformAdminUsername, password: passwordPlain }),
    });
    expect(paLoginRes.status).toBe(201);
    const paLoginBody = await paLoginRes.json();
    platformAccessToken = paLoginBody.accessToken;

    // School A (active, free — no SchoolSubscriptionSettings active)
    const sA = await prisma.school.create({
      data: {
        name: `M1 School A ${runSuffix}`,
        displayName: `مدرسة أ ${randShort}`,
        schoolCode: schoolCodeBase,
        appType: 'PUBLIC',
        isActive: true,
        primaryColor: '#1E3A8A',
      },
    });
    schoolAId = sA.id;
    schoolAUuid = sA.uuid;
    schoolACode = sA.schoolCode;

    // School B (active)
    const sB = await prisma.school.create({
      data: {
        name: `M1 School B ${runSuffix}`,
        displayName: `مدرسة ب ${randShort}`,
        schoolCode: schoolCodeBase + 1,
        appType: 'PRIVATE',
        isActive: true,
      },
    });
    schoolBId = sB.id;
    schoolBUuid = sB.uuid;
    schoolBCode = sB.schoolCode;

    // School C (inactive)
    const sC = await prisma.school.create({
      data: {
        name: `M1 School C ${runSuffix}`,
        displayName: `مدرسة ج معطلة ${randShort}`,
        schoolCode: schoolCodeBase + 2,
        appType: 'PRIVATE',
        isActive: false,
      },
    });
    schoolCId = sC.id;
    schoolCUuid = sC.uuid;

    // Users in School A
    const st1 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'STUDENT',
        code: seedBase + 1,
        name: 'Student A1',
        passwordHash,
        isActive: true,
      },
    });
    studentA1Id = st1.id;
    studentA1Uuid = st1.uuid;
    studentA1Code = st1.code!;
    await prisma.student.create({ data: { userId: studentA1Id } });

    const st2 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'STUDENT',
        code: seedBase + 2,
        name: 'Student A2 (Unlinked)',
        passwordHash,
        isActive: true,
      },
    });
    studentA2Id = st2.id;
    studentA2Uuid = st2.uuid;
    studentA2Code = st2.code!;
    await prisma.student.create({ data: { userId: studentA2Id } });

    const par1 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'PARENT',
        code: seedBase + 3,
        name: 'Parent A1',
        passwordHash,
        isActive: true,
      },
    });
    parentA1Id = par1.id;
    parentA1Uuid = par1.uuid;
    parentA1Code = par1.code!;
    await prisma.parent.create({ data: { userId: parentA1Id } });
    // Link Parent A1 -> Student A1 ONLY (NOT Student A2 or Student B1)
    await prisma.parentStudent.create({
      data: { parentId: parentA1Id, studentId: studentA1Id },
    });

    const t1 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'TEACHER',
        code: seedBase + 4,
        name: 'Teacher A1',
        passwordHash,
        isActive: true,
      },
    });
    teacherA1Id = t1.id;
    teacherA1Code = t1.code!;
    await prisma.teacher.create({ data: { userId: teacherA1Id } });

    const adm1 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'ADMIN',
        code: seedBase + 5,
        name: 'Admin A1',
        passwordHash,
        isActive: true,
      },
    });
    adminA1Id = adm1.id;
    adminA1Code = adm1.code!;

    // Student B1 in School B
    const stB1 = await prisma.user.create({
      data: {
        schoolId: schoolBId,
        userType: 'STUDENT',
        code: seedBase + 6,
        name: 'Student B1',
        passwordHash,
        isActive: true,
      },
    });
    studentB1Id = stB1.id;
    studentB1Uuid = stB1.uuid;
    studentB1Code = stB1.code!;
    await prisma.student.create({ data: { userId: studentB1Id } });

    // Dedicated students for isolated tests
    const capSt = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'STUDENT',
        code: seedBase + 7,
        name: 'Cap Student',
        passwordHash,
        isActive: true,
      },
    });
    capStudentId = capSt.id;
    capStudentCode = capSt.code!;
    await prisma.student.create({ data: { userId: capStudentId } });

    const concSt = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'STUDENT',
        code: seedBase + 8,
        name: 'Concurrent Student',
        passwordHash,
        isActive: true,
      },
    });
    concStudentId = concSt.id;
    concStudentCode = concSt.code!;
    await prisma.student.create({ data: { userId: concStudentId } });

    const mobSt = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: 'STUDENT',
        code: seedBase + 9,
        name: 'Mobile Reserve Student',
        passwordHash,
        isActive: true,
      },
    });
    mobStudentId = mobSt.id;
    mobStudentCode = mobSt.code!;
    await prisma.student.create({ data: { userId: mobStudentId } });

    // Academic structure + Quiz Lesson in School A
    const year = await prisma.year.create({
      data: { schoolId: schoolAId, name: `Y_${runSuffix}`, isCurrent: true },
    });
    yearAId = year.id;
    const term = await prisma.term.create({
      data: { yearId: yearAId, name: 'الفصل الأول', orderIndex: 1, isCurrent: true },
    });
    termAId = term.id;
    const grade = await prisma.schoolGrade.create({
      data: { schoolId: schoolAId, displayName: 'الصف الثامن', sortOrder: 1 },
    });
    gradeAId = grade.id;
    const section = await prisma.section.create({
      data: { gradeId: gradeAId, name: 'أ', orderIndex: 1 },
    });
    sectionAId = section.id;
    const subject = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: gradeAId, displayName: 'العلوم' },
    });
    subjectAId = subject.id;

    for (const sid of [studentA1Id, studentA2Id]) {
      await prisma.studentEnrollment.create({
        data: {
          studentId: sid,
          yearId: yearAId,
          gradeId: gradeAId,
          sectionId: sectionAId,
          isCurrent: true,
          status: 'ACTIVE',
        },
      });
    }

    const template = await prisma.lessonTemplate.create({
      data: {
        schoolId: schoolAId,
        subjectId: subjectAId,
        title: `M1 Quiz Lesson ${runSuffix}`,
        status: 'PUBLISHED',
        questionsRevision: 1,
      },
    });
    templateAId = template.id;

    const q1 = await prisma.question.create({
      data: {
        templateId: templateAId,
        type: 'MCQ',
        orderIndex: 1,
        questionText: '1 + 1 = ?',
        score: 10,
        options: {
          create: [
            { optionText: '2', isCorrect: true, orderIndex: 1 },
            { optionText: '3', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
      include: { options: true },
    });
    q1Uuid = q1.uuid;
    q1CorrectOptUuid = q1.options.find((o) => o.isCorrect)!.uuid;

    const lesson = await prisma.lesson.create({
      data: {
        templateId: templateAId,
        schoolId: schoolAId,
        teacherId: teacherA1Id,
        subjectId: subjectAId,
        yearId: yearAId,
        termId: termAId,
        status: 'PUBLISHED',
        targets: {
          create: [{ sectionId: sectionAId, publishedAt: new Date(Date.now() - 60_000) }],
        },
      },
    });
    lessonAId = lesson.id;
    lessonAUuid = lesson.uuid;

    // Non-educational media asset in School A (IMAGE, not linked to any lesson/question)
    const media = await prisma.mediaAsset.create({
      data: {
        schoolId: schoolAId,
        kind: 'IMAGE',
        contentType: 'image/png',
        processingStatus: 'DONE',
        sizeBytes: BigInt(1234),
      },
    });
    mediaAId = media.id;
    mediaAUuid = media.uuid;
  });

  afterAll(async () => {
    try {
      const userIds = [
        studentA1Id,
        studentA2Id,
        parentA1Id,
        teacherA1Id,
        adminA1Id,
        studentB1Id,
        capStudentId,
        concStudentId,
        mobStudentId,
      ].filter(Boolean);

      if (userIds.length > 0) {
        await prisma.processedClientChange.deleteMany({ where: { studentId: { in: userIds } } });
        await prisma.studentAnswer.deleteMany({ where: { result: { studentId: { in: userIds } } } });
        await prisma.studentLessonResult.deleteMany({ where: { studentId: { in: userIds } } });
        await prisma.authSession.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.userDevice.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.parentStudent.deleteMany({
          where: { OR: [{ parentId: { in: userIds } }, { studentId: { in: userIds } }] },
        });
        await prisma.studentEnrollment.deleteMany({ where: { studentId: { in: userIds } } });
      }
      if (lessonAId) {
        await prisma.studentLessonProgress.deleteMany({ where: { lessonId: lessonAId } });
        await prisma.lessonTarget.deleteMany({ where: { lessonId: lessonAId } });
        await prisma.lesson.deleteMany({ where: { id: lessonAId } });
      }
      if (templateAId) {
        await prisma.questionOption.deleteMany({ where: { question: { templateId: templateAId } } });
        await prisma.question.deleteMany({ where: { templateId: templateAId } });
        await prisma.lessonTemplate.deleteMany({ where: { id: templateAId } });
      }
      if (mediaAId) {
        await prisma.mediaAsset.deleteMany({ where: { id: mediaAId } });
      }
      const schoolIds = [schoolAId, schoolBId, schoolCId].filter(Boolean);
      if (schoolIds.length > 0) {
        await prisma.auditLog.deleteMany({ where: { schoolId: { in: schoolIds } } });
        await prisma.supervisionAuditEvent.deleteMany({ where: { schoolId: { in: schoolIds } } });
        await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: schoolIds } } });
      }
      if (subjectAId) await prisma.subject.deleteMany({ where: { id: subjectAId } });
      if (sectionAId) await prisma.section.deleteMany({ where: { id: sectionAId } });
      if (gradeAId) await prisma.schoolGrade.deleteMany({ where: { id: gradeAId } });
      if (termAId) await prisma.term.deleteMany({ where: { id: termAId } });
      if (yearAId) await prisma.year.deleteMany({ where: { id: yearAId } });
      if (userIds.length > 0) {
        await prisma.student.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.parent.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.teacher.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      if (schoolIds.length > 0) {
        await prisma.school.deleteMany({ where: { id: { in: schoolIds } } });
      }
      if (platformAdminId) {
        await prisma.platformAuthSession.deleteMany({ where: { platformUserId: platformAdminId } });
        await prisma.platformUser.deleteMany({ where: { id: platformAdminId } });
      }
    } finally {
      await app?.close();
    }
  });

  // Helper to perform web login under HTTPS proxy headers
  async function webLogin(
    identifier: number | string,
    password: string,
    opts?: { schoolUuid?: string; ip?: string; origin?: string; proto?: string },
  ) {
    const res = await fetch(`${baseUrl}/school/auth/web/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: opts?.origin ?? webOrigin,
        'X-Forwarded-Proto': opts?.proto ?? 'https',
        'X-Forwarded-For': opts?.ip ?? '10.200.1.10',
      },
      body: JSON.stringify({
        identifier: String(identifier),
        password,
        ...(opts?.schoolUuid ? { schoolUuid: opts.schoolUuid } : {}),
      }),
    });
    const cookies = parseSetCookieDetails(res);
    const body = await res.json().catch(() => null);
    return { res, cookies, body };
  }

  test('CORS Preflight: allows X-School-Uuid, X-Student-Context, X-CSRF-Token on app & valid school subdomain; blocks evil & reserved subdomain', async () => {
    const allowedApp = await fetch(`${baseUrl}/school/student/my-subjects`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.mafhooom.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,x-school-uuid,x-student-context,x-csrf-token',
      },
    });
    expect(allowedApp.headers.get('access-control-allow-origin')).toBe('https://app.mafhooom.com');
    expect(allowedApp.headers.get('access-control-allow-credentials')).toBe('true');
    const allowHeaders = (allowedApp.headers.get('access-control-allow-headers') || '').toLowerCase();
    expect(allowHeaders).toContain('x-school-uuid');
    expect(allowHeaders).toContain('x-student-context');
    expect(allowHeaders).toContain('x-csrf-token');

    const allowedSub = await fetch(`${baseUrl}/school/student/my-subjects`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://alsaeed.mafhooom.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-school-uuid',
      },
    });
    expect(allowedSub.headers.get('access-control-allow-origin')).toBe('https://alsaeed.mafhooom.com');

    const evilRes = await fetch(`${baseUrl}/school/student/my-subjects`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(evilRes.headers.get('access-control-allow-origin')).toBeNull();

    const reservedApiRes = await fetch(`${baseUrl}/school/student/my-subjects`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://api.mafhooom.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(reservedApiRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('T-BE-01: Student/Parent web login creates single web:portal device and sets sch_rt (HttpOnly) + __Host-sch_csrf (Secure; Path=/; no Domain)', async () => {
    const st = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.1.1' });
    expect(st.res.status).toBe(200);
    expect(typeof st.body.accessToken).toBe('string');
    expect(st.body.refreshToken).toBeUndefined();
    expect(st.body.csrfToken).toBeUndefined();
    expect(st.body.user.userType).toBe('STUDENT');
    expect(st.body.school.uuid).toBe(schoolAUuid);

    // Cookie assertions (HTTPS)
    expect(st.cookies['sch_rt']).toBeDefined();
    expect(st.cookies['sch_rt'].raw).toMatch(/HttpOnly/i);
    expect(st.cookies['sch_rt'].raw).toMatch(/Secure/i);
    expect(st.cookies['sch_rt'].raw).toMatch(/SameSite=Lax/i);
    expect(st.cookies['sch_rt'].raw).toMatch(/Path=\/api\/v1\/school\/auth\/web/i);
    expect(st.cookies['sch_rt'].raw).not.toMatch(/Domain=/i);

    expect(st.cookies['__Host-sch_csrf']).toBeDefined();
    expect(st.cookies['__Host-sch_csrf'].raw).toMatch(/Secure/i);
    expect(st.cookies['__Host-sch_csrf'].raw).toMatch(/Path=\/(?:;|$)/i);
    expect(st.cookies['__Host-sch_csrf'].raw).toMatch(/SameSite=Lax/i);
    expect(st.cookies['__Host-sch_csrf'].raw).not.toMatch(/HttpOnly/i);
    expect(st.cookies['__Host-sch_csrf'].raw).not.toMatch(/Domain=/i);
    expect(st.cookies['sch_csrf']).toBeUndefined();

    // Verify canonical DB device
    const webDevices = await prisma.userDevice.findMany({ where: { userId: studentA1Id } });
    expect(webDevices).toHaveLength(1);
    expect(webDevices[0].deviceFingerprint).toBe('web:portal');
    expect(webDevices[0].deviceType).toBe('WEB');

    // Parent login
    const par = await webLogin(parentA1Code, passwordPlain, { ip: '10.200.1.2' });
    expect(par.res.status).toBe(200);
    expect(par.body.user.userType).toBe('PARENT');
    expect(par.cookies['__Host-sch_csrf']).toBeDefined();
  });

  test('T-BE-02: Rejects ADMIN/TEACHER with 403 WEB_ROLE_NOT_ENABLED (no session created) and unifies invalid credentials to 401', async () => {
    const teacherRes = await webLogin(teacherA1Code, passwordPlain, { ip: '10.200.2.1' });
    expect(teacherRes.res.status).toBe(403);
    expect(teacherRes.body.errorCode).toBe('WEB_ROLE_NOT_ENABLED');
    expect(await prisma.authSession.count({ where: { userId: teacherA1Id } })).toBe(0);

    const adminRes = await webLogin(adminA1Code, passwordPlain, { ip: '10.200.2.2' });
    expect(adminRes.res.status).toBe(403);
    expect(adminRes.body.errorCode).toBe('WEB_ROLE_NOT_ENABLED');
    expect(await prisma.authSession.count({ where: { userId: adminA1Id } })).toBe(0);

    const badPass = await webLogin(teacherA1Code, 'WrongPass!999', { ip: '10.200.2.3' });
    expect(badPass.res.status).toBe(401);
    expect(badPass.body.message).toBe('INVALID_CREDENTIALS');

    const unknownUser = await webLogin(2999999, passwordPlain, { ip: '10.200.2.4' });
    expect(unknownUser.res.status).toBe(401);
    expect(unknownUser.body.message).toBe('INVALID_CREDENTIALS');
  });

  test('T-BE-03: Refresh/Logout enforce __Host-sch_csrf, reject bare sch_csrf downgrade under HTTPS, bad Origin, and cross-site Sec-Fetch-Site', async () => {
    const login = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.3.1' });
    const rt = login.cookies['sch_rt'].value;
    const csrf = login.cookies['__Host-sch_csrf'].value;

    // 1. Missing X-CSRF-Token
    const noHeader = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: webOrigin,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.3.2',
        Cookie: buildCookieHeader({ sch_rt: rt, '__Host-sch_csrf': csrf }),
      },
    });
    expect(noHeader.status).toBe(403);

    // 2. Downgrade attempt: bare sch_csrf ONLY under HTTPS
    const bareCsrf = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: webOrigin,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.3.3',
        'X-CSRF-Token': csrf,
        Cookie: buildCookieHeader({ sch_rt: rt, sch_csrf: csrf }),
      },
    });
    expect(bareCsrf.status).toBe(403);
    expect((await bareCsrf.json()).errorCode).toBe('CSRF_ORIGIN_REJECTED');

    // 3. Unauthorized Origin
    const badOrigin = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.3.4',
        'X-CSRF-Token': csrf,
        Cookie: buildCookieHeader({ sch_rt: rt, '__Host-sch_csrf': csrf }),
      },
    });
    expect(badOrigin.status).toBe(403);

    // 4. Cross-site Sec-Fetch-Site
    const crossSite = await fetch(`${baseUrl}/school/auth/web/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: webOrigin,
        'Sec-Fetch-Site': 'cross-site',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.3.5',
        'X-CSRF-Token': csrf,
        Cookie: buildCookieHeader({ sch_rt: rt, '__Host-sch_csrf': csrf }),
      },
      body: '{}',
    });
    expect(crossSite.status).toBe(403);
  });

  test('T-BE-04: Refresh rotates token atomically and replaying old refresh token fails & clears cookies', async () => {
    const login = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.4.1' });
    const oldRt = login.cookies['sch_rt'].value;
    const oldCsrf = login.cookies['__Host-sch_csrf'].value;

    const refreshed = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: webOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.4.2',
        'X-CSRF-Token': oldCsrf,
        Cookie: buildCookieHeader({ sch_rt: oldRt, '__Host-sch_csrf': oldCsrf }),
      },
    });
    expect(refreshed.status).toBe(200);
    const refCookies = parseSetCookieDetails(refreshed);
    const newRt = refCookies['sch_rt'].value;
    const newCsrf = refCookies['__Host-sch_csrf'].value;
    expect(newRt).not.toBe(oldRt);
    expect(newCsrf).not.toBe(oldCsrf);

    // Replay old refresh token with new valid csrf cookie -> must fail & clear cookies
    const replay = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: webOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.4.3',
        'X-CSRF-Token': newCsrf,
        Cookie: buildCookieHeader({ sch_rt: oldRt, '__Host-sch_csrf': newCsrf }),
      },
    });
    expect(replay.status).toBe(403);
    const replayCookies = parseSetCookieDetails(replay);
    expect(replayCookies['sch_rt'].raw).toMatch(/Max-Age=0/i);
    expect(replayCookies['__Host-sch_csrf'].raw).toMatch(/Max-Age=0/i);
  });

  test('T-BE-04b: Active web sessions list/revoke (with cross-user 404 isolation) and valid POST /logout clears cookies & revokes session with LOGOUT', async () => {
    const s1 = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.4.10' });
    const s2 = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.4.11' });
    const other = await webLogin(studentA2Code, passwordPlain, { ip: '10.200.4.12' });
    expect(s1.res.status).toBe(200);
    expect(s2.res.status).toBe(200);
    expect(other.res.status).toBe(200);

    // 1. GET /sessions lists both active sessions with accurate isCurrent
    const listRes = await fetch(`${baseUrl}/school/auth/web/sessions`, {
      headers: {
        Authorization: `Bearer ${s2.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
    });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.maxConcurrent).toBe(2);
    expect(listBody.sessions).toHaveLength(2);
    const s1Entry = listBody.sessions.find((s: any) => s.uuid === s1.body.session.uuid);
    const s2Entry = listBody.sessions.find((s: any) => s.uuid === s2.body.session.uuid);
    expect(s1Entry?.isCurrent).toBe(false);
    expect(s2Entry?.isCurrent).toBe(true);

    // 2. Cross-user DELETE returns 404 and does NOT revoke other user's session
    const crossDel = await fetch(
      `${baseUrl}/school/auth/web/sessions/${other.body.session.uuid}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${s2.body.accessToken}`,
          'X-School-Uuid': schoolAUuid,
        },
      },
    );
    expect(crossDel.status).toBe(404);

    // 3. Valid DELETE of own other session (s1) revokes s1 immediately
    const delS1 = await fetch(
      `${baseUrl}/school/auth/web/sessions/${s1.body.session.uuid}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${s2.body.accessToken}`,
          'X-School-Uuid': schoolAUuid,
        },
      },
    );
    expect(delS1.status).toBe(200);

    const s1AfterDel = await fetch(`${baseUrl}/school/profile/me`, {
      headers: {
        Authorization: `Bearer ${s1.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
    });
    expect(s1AfterDel.status).toBe(403);
    expect((await s1AfterDel.json()).message).toBe('SESSION_REVOKED');

    // 4. Valid POST /logout clears cookies, sets revokeReason = LOGOUT, and invalidates access token
    const logoutRes = await fetch(`${baseUrl}/school/auth/web/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: webOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.4.13',
        'X-CSRF-Token': s2.cookies['__Host-sch_csrf'].value,
        Cookie: buildCookieHeader({
          sch_rt: s2.cookies['sch_rt'].value,
          '__Host-sch_csrf': s2.cookies['__Host-sch_csrf'].value,
        }),
      },
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    expect((await logoutRes.json()).ok).toBe(true);
    const outCookies = parseSetCookieDetails(logoutRes);
    expect(outCookies['sch_rt'].raw).toMatch(/Max-Age=0/i);
    expect(outCookies['__Host-sch_csrf'].raw).toMatch(/Max-Age=0/i);

    const s2Row = await prisma.authSession.findUnique({ where: { uuid: s2.body.session.uuid } });
    expect(s2Row?.revokedAt).not.toBeNull();
    expect(s2Row?.revokeReason).toBe('LOGOUT');

    const s2AfterOut = await fetch(`${baseUrl}/school/profile/me`, {
      headers: {
        Authorization: `Bearer ${s2.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
    });
    expect(s2AfterOut.status).toBe(403);
    expect((await s2AfterOut.json()).message).toBe('SESSION_REVOKED');
  });

  test('T-BE-05: 3 sequential WEB logins evict oldest (CONCURRENT_SESSION_LIMIT), old Access Token returns 403 SESSION_REVOKED, ANDROID session stays active', async () => {
    // Mobile ANDROID login first
    const mobRes = await fetch(`${baseUrl}/school/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.200.5.1' },
      body: JSON.stringify({
        identifier: String(capStudentCode),
        password: passwordPlain,
        deviceFingerprint: `android-uuid-${randomUUID()}`,
        deviceType: 'ANDROID',
      }),
    });
    expect(mobRes.status).toBe(201);
    const mobBody = await mobRes.json();

    // 3 sequential WEB logins
    const w1 = await webLogin(capStudentCode, passwordPlain, { ip: '10.200.5.2' });
    const w2 = await webLogin(capStudentCode, passwordPlain, { ip: '10.200.5.3' });
    const w3 = await webLogin(capStudentCode, passwordPlain, { ip: '10.200.5.4' });
    expect(w1.res.status).toBe(200);
    expect(w2.res.status).toBe(200);
    expect(w3.res.status).toBe(200);

    // Check DB state
    const w1Row = await prisma.authSession.findUnique({ where: { uuid: w1.body.session.uuid } });
    expect(w1Row?.revokedAt).not.toBeNull();
    expect(w1Row?.revokeReason).toBe('CONCURRENT_SESSION_LIMIT');

    // Old Access Token from evicted w1 MUST immediately fail with 403 SESSION_REVOKED
    const w1Call = await fetch(`${baseUrl}/school/profile/me`, {
      headers: {
        Authorization: `Bearer ${w1.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
    });
    expect(w1Call.status).toBe(403);
    expect((await w1Call.json()).message).toBe('SESSION_REVOKED');

    // Refresh on evicted w1 also reports CONCURRENT_SESSION_LIMIT and clears cookies
    const w1Ref = await fetch(`${baseUrl}/school/auth/web/refresh`, {
      method: 'POST',
      headers: {
        Origin: webOrigin,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '10.200.5.5',
        'X-CSRF-Token': w1.cookies['__Host-sch_csrf'].value,
        Cookie: buildCookieHeader({
          sch_rt: w1.cookies['sch_rt'].value,
          '__Host-sch_csrf': w1.cookies['__Host-sch_csrf'].value,
        }),
      },
    });
    expect(w1Ref.status).toBe(403);
    expect((await w1Ref.json()).revokeReason).toBe('CONCURRENT_SESSION_LIMIT');

    // w2, w3, and ANDROID session MUST still work!
    for (const tok of [w2.body.accessToken, w3.body.accessToken, mobBody.accessToken]) {
      const ok = await fetch(`${baseUrl}/school/profile/me`, {
        headers: {
          Authorization: `Bearer ${tok}`,
          'X-School-Uuid': schoolAUuid,
        },
      });
      expect(ok.status).toBe(200);
    }
  });

  test('T-BE-06: 5 concurrent WEB logins (Promise.all) produce zero deadlocks, exactly 2 active WEB sessions, 3 evicted, and exactly 1 web:portal device', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((idx) =>
        webLogin(concStudentCode, passwordPlain, { ip: `10.200.6.${idx}` }),
      ),
    );
    for (const r of results) {
      expect(r.res.status).toBe(200);
    }

    const devices = await prisma.userDevice.findMany({ where: { userId: concStudentId } });
    expect(devices).toHaveLength(1);
    expect(devices[0].deviceFingerprint).toBe('web:portal');
    expect(devices[0].deviceType).toBe('WEB');

    const sessions = await prisma.authSession.findMany({ where: { userId: concStudentId } });
    expect(sessions).toHaveLength(5);
    const active = sessions.filter((s) => s.revokedAt === null);
    const evicted = sessions.filter(
      (s) => s.revokedAt !== null && s.revokeReason === 'CONCURRENT_SESSION_LIMIT',
    );
    expect(active).toHaveLength(2);
    expect(evicted).toHaveLength(3);
  });

  test('T-BE-06b: web:portal and WEB:* fingerprints are reserved and rejected with 400 RESERVED_DEVICE_FINGERPRINT on all mobile auth routes', async () => {
    // Establish a legitimate web:portal device first
    const legitWeb = await webLogin(mobStudentCode, passwordPlain, { ip: '10.200.7.1' });
    expect(legitWeb.res.status).toBe(200);

    for (const deviceType of ['ANDROID', 'IOS', 'WEB'] as const) {
      for (const fp of ['web:portal', 'WEB:custom', 'Web:Spoof']) {
        const res = await fetch(`${baseUrl}/school/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.200.7.${Math.floor(Math.random() * 200) + 10}` },
          body: JSON.stringify({
            identifier: String(mobStudentCode),
            password: passwordPlain,
            deviceFingerprint: fp,
            deviceType,
          }),
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.message).toBe('RESERVED_DEVICE_FINGERPRINT');
      }
    }

    const refRes = await fetch(`${baseUrl}/school/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.200.7.250' },
      body: JSON.stringify({
        sessionId: randomUUID(),
        refreshToken: 'dummy-token',
        deviceFingerprint: 'web:portal',
        deviceType: 'ANDROID',
      }),
    });
    expect(refRes.status).toBe(400);
    expect((await refRes.json()).message).toBe('RESERVED_DEVICE_FINGERPRINT');

    const outRes = await fetch(`${baseUrl}/school/auth/logout-by-refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.200.7.251' },
      body: JSON.stringify({
        sessionId: randomUUID(),
        refreshToken: 'dummy-token',
        deviceFingerprint: 'WEB:portal',
      }),
    });
    expect(outRes.status).toBe(400);
    expect((await outRes.json()).message).toBe('RESERVED_DEVICE_FINGERPRINT');

    // Original web:portal device must remain WEB and active
    const webDev = await prisma.userDevice.findFirst({ where: { userId: mobStudentId } });
    expect(webDev?.deviceFingerprint).toBe('web:portal');
    expect(webDev?.deviceType).toBe('WEB');
    expect(webDev?.isActive).toBe(true);
  });

  test('T-BE-07: X-Student-Context strict isolation (other parent child, cross-school, FREE school non-edu media, profile endpoint, X-School-Uuid mismatch)', async () => {
    const par = await webLogin(parentA1Code, passwordPlain, { ip: '10.200.8.1' });
    const parToken = par.body.accessToken;

    // Positive: linked child A1 succeeds on student route and free-school media meta/status
    const okSubj = await fetch(`${baseUrl}/school/student/my-subjects`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentA1Uuid,
      },
    });
    expect(okSubj.status).toBe(200);

    const okMediaMeta = await fetch(`${baseUrl}/school/media/${mediaAUuid}/meta`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentA1Uuid,
      },
    });
    expect(okMediaMeta.status).toBe(200);

    // 1. Unlinked child (Student A2 in same school) -> 403 on student route
    const unlinkedStudent = await fetch(`${baseUrl}/school/student/my-subjects`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentA2Uuid,
      },
    });
    expect(unlinkedStudent.status).toBe(403);

    // 2. Cross-school student (Student B1 in School B) -> 403
    const crossSchool = await fetch(`${baseUrl}/school/student/my-subjects`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentB1Uuid,
      },
    });
    expect(crossSchool.status).toBe(403);

    // 3. FREE school & non-educational asset on /school/media/* MUST STILL REJECT unlinked/cross-school child!
    const mediaUnlinkedMeta = await fetch(`${baseUrl}/school/media/${mediaAUuid}/meta`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentA2Uuid,
      },
    });
    expect(mediaUnlinkedMeta.status).toBe(403);

    const mediaCrossStatus = await fetch(`${baseUrl}/school/media/${mediaAUuid}/status`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentB1Uuid,
      },
    });
    expect(mediaCrossStatus.status).toBe(403);

    // 4. Sending X-Student-Context to /school/profile/me returns PARENT's own profile, never the student's
    const profRes = await fetch(`${baseUrl}/school/profile/me`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolAUuid,
        'X-Student-Context': studentA1Uuid,
      },
    });
    expect(profRes.status).toBe(200);
    const profBody = await profRes.json();
    expect(profBody.uuid).toBe(parentA1Uuid);
    expect(profBody.userType).toBe('PARENT');

    // 5. Mismatched X-School-Uuid -> 403 SCHOOL_SCOPE_MISMATCH
    const mismatchSchool = await fetch(`${baseUrl}/school/student/my-subjects`, {
      headers: {
        Authorization: `Bearer ${parToken}`,
        'X-School-Uuid': schoolBUuid,
        'X-Student-Context': studentA1Uuid,
      },
    });
    expect(mismatchSchool.status).toBe(403);
    expect((await mismatchSchool.json()).message).toBe('SCHOOL_SCOPE_MISMATCH');
  });

  test('T-BE-08: Quiz submit idempotency via clientAttemptUuid (replay returns same resultUuid; cross-student returns 409)', async () => {
    const st1 = await webLogin(studentA1Code, passwordPlain, { ip: '10.200.9.1' });
    const st2 = await webLogin(studentA2Code, passwordPlain, { ip: '10.200.9.2' });
    const attemptUuid = randomUUID();

    const submitPayload = {
      contentRevision: 1,
      questionsRevision: 1,
      clientAttemptUuid: attemptUuid,
      answers: [{ questionUuid: q1Uuid, answerValue: { selectedOptionUuid: q1CorrectOptUuid } }],
    };

    const first = await fetch(`${baseUrl}/school/student/lesson/${lessonAUuid}/submit-quiz`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${st1.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
      body: JSON.stringify(submitPayload),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expect(firstBody.resultUuid).toBeDefined();
    expect(firstBody.percent).toBe(100);

    // Retry with same clientAttemptUuid -> idempotent replay, still 1 result row
    const second = await fetch(`${baseUrl}/school/student/lesson/${lessonAUuid}/submit-quiz`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${st1.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
      body: JSON.stringify(submitPayload),
    });
    expect(second.status).toBe(201);
    const secondBody = await second.json();
    expect(secondBody.resultUuid).toBe(firstBody.resultUuid);
    expect(secondBody.idempotentReplay).toBe(true);

    const count = await prisma.studentLessonResult.count({
      where: { studentId: studentA1Id, lessonId: lessonAId, isDeleted: false },
    });
    expect(count).toBe(1);

    // Another student reusing same clientAttemptUuid -> 409 CLIENT_ATTEMPT_CONFLICT
    const conflict = await fetch(`${baseUrl}/school/student/lesson/${lessonAUuid}/submit-quiz`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${st2.body.accessToken}`,
        'X-School-Uuid': schoolAUuid,
      },
      body: JSON.stringify(submitPayload),
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).message).toBe('CLIENT_ATTEMPT_CONFLICT');
  });

  test('T-BE-09: webSlug governance (invalid/reserved/duplicate/inactive rejected, AuditLog recorded), by-slug lookup, subdomain login scope, and 404 on deactivation', async () => {
    // 1. Invalid format
    const badFmt = await fetch(`${baseUrl}/schools/${schoolAUuid}/web-slug`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${platformAccessToken}`,
      },
      body: JSON.stringify({ webSlug: 'ab' }),
    });
    expect(badFmt.status).toBe(400);

    // 2. Reserved slug
    const reserved = await fetch(`${baseUrl}/schools/${schoolAUuid}/web-slug`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${platformAccessToken}`,
      },
      body: JSON.stringify({ webSlug: 'admin' }),
    });
    expect(reserved.status).toBe(400);
    expect((await reserved.json()).message).toBe('RESERVED_WEB_SLUG');

    // 3. Inactive school rejected
    const inactive = await fetch(`${baseUrl}/schools/${schoolCUuid}/web-slug`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${platformAccessToken}`,
      },
      body: JSON.stringify({ webSlug: `inactive-${Date.now() % 10000}` }),
    });
    expect(inactive.status).toBe(400);
    expect((await inactive.json()).message).toBe('SCHOOL_INACTIVE');

    // 4. Valid slug assignment on School A & School B
    const setA = await fetch(`${baseUrl}/schools/${schoolAUuid}/web-slug`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${platformAccessToken}`,
        'X-Request-Id': 'req-m1-slug-a',
      },
      body: JSON.stringify({ webSlug: schoolASlug }),
    });
    expect(setA.status).toBe(200);
    const setABody = await setA.json();
    expect(setABody.school.webSlug).toBe(schoolASlug);

    // AuditLog verification
    const audit = await prisma.auditLog.findFirst({
      where: {
        entityType: 'School',
        entityId: schoolAUuid,
        action: 'SCHOOL_WEB_SLUG_UPDATED',
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).not.toBeNull();
    expect((audit!.newValues as any).webSlug).toBe(schoolASlug);
    expect(audit!.actorUserId).toBe(platformAdminId);

    // 5. Duplicate slug rejected with 409 WEB_SLUG_TAKEN
    const dup = await fetch(`${baseUrl}/schools/${schoolBUuid}/web-slug`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${platformAccessToken}`,
      },
      body: JSON.stringify({ webSlug: schoolASlug }),
    });
    expect(dup.status).toBe(409);
    expect((await dup.json()).message).toBe('WEB_SLUG_TAKEN');

    // 6. GET /public/schools/by-slug/:slug returns safe branding
    const bySlug = await fetch(`${baseUrl}/public/schools/by-slug/${schoolASlug}`);
    expect(bySlug.status).toBe(200);
    const slugBody = await bySlug.json();
    expect(slugBody.uuid).toBe(schoolAUuid);
    expect(slugBody.webSlug).toBe(schoolASlug);
    expect(slugBody.primaryColor).toBe('#1E3A8A');

    // Reserved slug lookup returns 404
    const bySlugReserved = await fetch(`${baseUrl}/public/schools/by-slug/admin`);
    expect(bySlugReserved.status).toBe(404);

    // 7. Subdomain login isolation: Student B1 CANNOT log into School A scope
    const crossSubLogin = await webLogin(studentB1Code, passwordPlain, {
      schoolUuid: schoolAUuid,
      origin: `https://${schoolASlug}.mafhooom.com`,
      ip: '10.200.9.50',
    });
    expect(crossSubLogin.res.status).toBe(401);

    // 8. Deactivating School A makes by-slug return 404
    await prisma.school.update({ where: { id: schoolAId }, data: { isActive: false } });
    const afterDeactivate = await fetch(`${baseUrl}/public/schools/by-slug/${schoolASlug}`);
    expect(afterDeactivate.status).toBe(404);
    // Restore School A active state
    await prisma.school.update({ where: { id: schoolAId }, data: { isActive: true } });
  });
});
