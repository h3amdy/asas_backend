// src/supervision/p6-supervision-http-e2e.postgres.integration.spec.ts
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { performance } from 'perf_hooks';
import { AppModule } from '../app.module';
import { PrismaService } from '../prisma/prisma.service';
import { SupervisionSnapshotsService } from './reporting/supervision-snapshots.service';

// BigInt JSON support matches src/main.ts
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};

interface SessionClient {
  accessToken: string;
  cookieHeader: string;
  csrfToken: string;
  actor: any;
}

function parseSetCookies(res: Response): Record<string, string> {
  const rawList: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  const map: Record<string, string> = {};
  for (const line of rawList) {
    const first = line.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return map;
}

function buildCookieHeader(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

/**
 * اختبار E2E HTTP حقيقي كامل للمرحلة P6 على Staging (asas_dev):
 * - يرفع خادم NestJS HTTP حقيقي (Global Prefix /api/v1 + ValidationPipe + Guards + Cookies + CSRF).
 * - يختبر الأدوار الستة بالكامل عبر طلبات HTTP فعلية، بما فيها:
 *   1) Login + HttpOnly Host-Only Cookie + CSRF/Origin Rejection + Refresh + Logout.
 *   2) قفل mustChangePassword = true على HTTP (403 PASSWORD_CHANGE_REQUIRED).
 *   3) عزل الأدوار (403 Cross-Role على 7A و7B) + استبعاد مدرسة مفهوم.
 *   4) عزل الموجه المترابط (Cross-Product 404 على معاينة الدرس والوسائط والتقارير).
 *   5) تدفق تصدير PDF الهجين عبر HTTP (SYNC %PDF- + ASYNC 202 + Polling + Download + Owner 404).
 *   6) قياسات زمن الاستجابة الفعلية على Staging.
 */
describe('P6 Full HTTP E2E — All 6 Roles, CSRF/Cookies, Isolation, Durable PDF & Latency (PostgreSQL)', () => {
  const runSuffix = `p6_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const origin = 'http://localhost:5174';

  let app: NestExpressApplication;
  let prisma: PrismaService;
  let baseUrl: string;

  let prov1Id: number;
  let prov2Id: number;
  let dist1Id: number;
  let dist2Id: number;
  let gradeDictId: number;
  let dictMathId: number;
  let dictArabId: number;
  let school1Id: number;
  let school1Uuid: string;
  let school2Id: number;
  let school2Uuid: string;
  let excludedSchoolUuid: string;
  let platformAdminId: number;

  let principalCode: number;
  let lesson1MathUuid: string;
  let lesson1ArabUuid: string;
  let student1Uuid: string;
  let teacher1Uuid: string;
  const createdPdfJobUuids: string[] = [];

  const usernames = {
    director: `p6_dir_${runSuffix}`,
    viewer: `p6_view_${runSuffix}`,
    guidance: `p6_guid_${runSuffix}`,
    district: `p6_dist_${runSuffix}`,
    supervisor: `p6_sup_${runSuffix}`,
    forcePwd: `p6_fpwd_${runSuffix}`,
  };
  const passPlain = 'StrongP6#Pass123';

  async function loginOfficial(username: string, password = passPlain): Promise<SessionClient> {
    const res = await fetch(`${baseUrl}/api/v1/supervision/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ accountKind: 'OFFICIAL', username, password }),
    });
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    // Verify host-only cookie (no Domain=) & HttpOnly on sup_rt
    const rawCookies: string[] = (res.headers as any).getSetCookie?.() ?? [];
    const rtCookie = rawCookies.find((c) => c.startsWith('sup_rt='));
    expect(rtCookie).toBeDefined();
    expect(rtCookie).toContain('HttpOnly');
    expect(rtCookie).not.toMatch(/;\s*Domain=/i);

    const body = await res.json();
    return {
      accessToken: body.accessToken,
      cookieHeader: buildCookieHeader(cookies),
      csrfToken: cookies.sup_csrf,
      actor: body.actor,
    };
  }

  async function loginPrincipal(schoolCode: number, password = passPlain): Promise<SessionClient> {
    const res = await fetch(`${baseUrl}/api/v1/supervision/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ accountKind: 'SCHOOL_PRINCIPAL', schoolCode, password }),
    });
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    const body = await res.json();
    return {
      accessToken: body.accessToken,
      cookieHeader: buildCookieHeader(cookies),
      csrfToken: cookies.sup_csrf,
      actor: body.actor,
    };
  }

  async function apiGet(client: SessionClient, path: string) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      headers: { Authorization: `Bearer ${client.accessToken}`, Origin: origin },
    });
    const ms = Math.round(performance.now() - t0);
    const json = await res.json().catch(() => null);
    return { status: res.status, json, headers: res.headers, ms };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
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
    baseUrl = `http://127.0.0.1:${addr.port}`;

    prisma = app.get(PrismaService);
    const snapshots = app.get(SupervisionSnapshotsService);
    const passHash = await bcrypt.hash(passPlain, 10);

    const p1 = await prisma.province.create({ data: { name: `محافظة P6 ${runSuffix}` } });
    const p2 = await prisma.province.create({ data: { name: `محافظة معزولة ${runSuffix}` } });
    prov1Id = p1.id; prov2Id = p2.id;

    const d1 = await prisma.district.create({ data: { name: `مديرية1 ${runSuffix}`, provinceId: prov1Id } });
    const d2 = await prisma.district.create({ data: { name: `مديرية2 ${runSuffix}`, provinceId: prov1Id } });
    dist1Id = d1.id; dist2Id = d2.id;

    const gd = await prisma.gradeDictionary.create({ data: { code: `P6G_${runSuffix}`, defaultName: 'سابع' } });
    gradeDictId = gd.id;
    const dm = await prisma.subjectDictionary.create({ data: { code: `P6M_${runSuffix}`, defaultName: 'رياضيات', gradeDictionaryId: gradeDictId } });
    const da = await prisma.subjectDictionary.create({ data: { code: `P6A_${runSuffix}`, defaultName: 'عربي', gradeDictionaryId: gradeDictId } });
    dictMathId = dm.id; dictArabId = da.id;

    const baseCode = 950000 + Math.floor(Math.random() * 40000);
    const s1 = await prisma.school.create({
      data: {
        schoolCode: baseCode + 1, appType: 'PUBLIC', name: `مدرسة1 ${runSuffix}`, displayName: `مدرسة1 ${runSuffix}`,
        districtId: dist1Id, sector: 'GOVERNMENT', studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'), isExcludedFromSupervision: false,
      },
    });
    const s2 = await prisma.school.create({
      data: {
        schoolCode: baseCode + 2, appType: 'PRIVATE', name: `مدرسة2 ${runSuffix}`, displayName: `مدرسة2 ${runSuffix}`,
        districtId: dist2Id, sector: 'PRIVATE', studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'), isExcludedFromSupervision: false,
      },
    });
    const sExcl = await prisma.school.create({
      data: {
        schoolCode: baseCode + 3, appType: 'PUBLIC', name: `مفهوم مستبعدة ${runSuffix}`, displayName: `مفهوم مستبعدة ${runSuffix}`,
        districtId: dist1Id, sector: 'GOVERNMENT', studentAccountsReadyAt: new Date('2026-09-01T08:00:00Z'), isExcludedFromSupervision: true,
      },
    });
    school1Id = s1.id; school1Uuid = s1.uuid;
    school2Id = s2.id; school2Uuid = s2.uuid;
    excludedSchoolUuid = sExcl.uuid;

    const y1 = await prisma.year.create({ data: { schoolId: school1Id, name: '2026-2027', isCurrent: true } });
    const t1 = await prisma.term.create({ data: { yearId: y1.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    const g1 = await prisma.schoolGrade.create({ data: { schoolId: school1Id, displayName: 'السابع', sortOrder: 1 } });
    const sec1 = await prisma.section.create({ data: { gradeId: g1.id, name: 'أ', orderIndex: 1 } });

    const y2 = await prisma.year.create({ data: { schoolId: school2Id, name: '2026-2027', isCurrent: true } });
    const t2 = await prisma.term.create({ data: { yearId: y2.id, name: 'الفصل الأول', orderIndex: 1, isCurrent: true } });
    const g2 = await prisma.schoolGrade.create({ data: { schoolId: school2Id, displayName: 'السابع', sortOrder: 1 } });
    const sec2 = await prisma.section.create({ data: { gradeId: g2.id, name: 'أ', orderIndex: 1 } });

    const sub1M = await prisma.subject.create({ data: { schoolId: school1Id, gradeId: g1.id, dictionaryId: dictMathId, displayName: 'رياضيات' } });
    const sub1A = await prisma.subject.create({ data: { schoolId: school1Id, gradeId: g1.id, dictionaryId: dictArabId, displayName: 'عربي' } });
    const sub2A = await prisma.subject.create({ data: { schoolId: school2Id, gradeId: g2.id, dictionaryId: dictArabId, displayName: 'عربي' } });

    let codeSeq = 8500000 + Math.floor(Math.random() * 100000);
    const nextCode = () => ++codeSeq;

    principalCode = nextCode();
    await prisma.user.create({
      data: { schoolId: school1Id, code: principalCode, name: 'مدير مدرسة1', userType: 'ADMIN', passwordHash: passHash, isActive: true },
    });
    const tch1 = await prisma.user.create({
      data: { schoolId: school1Id, code: nextCode(), name: 'معلم1', phone: '771110001', userType: 'TEACHER', passwordHash: passHash, isActive: true },
    });
    await prisma.teacher.create({ data: { userId: tch1.id } });
    teacher1Uuid = tch1.uuid;

    const tch2 = await prisma.user.create({
      data: { schoolId: school2Id, code: nextCode(), name: 'معلم2', phone: '771110002', userType: 'TEACHER', passwordHash: passHash, isActive: true },
    });
    await prisma.teacher.create({ data: { userId: tch2.id } });

    const ss1M = await prisma.subjectSection.create({ data: { subjectId: sub1M.id, sectionId: sec1.id } });
    const ss1A = await prisma.subjectSection.create({ data: { subjectId: sub1A.id, sectionId: sec1.id } });
    const ss2A = await prisma.subjectSection.create({ data: { subjectId: sub2A.id, sectionId: sec2.id } });
    await prisma.subjectSectionTeacher.createMany({
      data: [
        { subjectSectionId: ss1M.id, teacherId: tch1.id },
        { subjectSectionId: ss1A.id, teacherId: tch1.id },
        { subjectSectionId: ss2A.id, teacherId: tch2.id },
      ],
    });

    const st1 = await prisma.user.create({
      data: { schoolId: school1Id, code: nextCode(), name: 'طالب1', userType: 'STUDENT', passwordHash: passHash, isActive: true, lastLoginAt: new Date('2026-10-02T09:00:00Z') },
    });
    await prisma.student.create({ data: { userId: st1.id } });
    await prisma.studentEnrollment.create({
      data: { studentId: st1.id, yearId: y1.id, gradeId: g1.id, sectionId: sec1.id, status: 'ACTIVE', isCurrent: true },
    });
    student1Uuid = st1.uuid;

    const pub = new Date('2026-10-05T08:00:00Z');
    const ans = new Date('2026-10-06T09:00:00Z');
    const tpl1M = await prisma.lessonTemplate.create({ data: { subjectId: sub1M.id, title: 'درس رياضيات P6', orderIndex: 1 } });
    const l1M = await prisma.lesson.create({
      data: {
        schoolId: school1Id, subjectId: sub1M.id, templateId: tpl1M.id, yearId: y1.id, termId: t1.id, teacherId: tch1.id, status: 'PUBLISHED',
        targets: { create: [{ sectionId: sec1.id, publishedAt: pub }] },
      },
    });
    lesson1MathUuid = l1M.uuid;

    const tpl1A = await prisma.lessonTemplate.create({ data: { subjectId: sub1A.id, title: 'درس عربي فخ تقاطع', orderIndex: 1 } });
    const l1A = await prisma.lesson.create({
      data: {
        schoolId: school1Id, subjectId: sub1A.id, templateId: tpl1A.id, yearId: y1.id, termId: t1.id, teacherId: tch1.id, status: 'PUBLISHED',
        targets: { create: [{ sectionId: sec1.id, publishedAt: pub }] },
      },
    });
    lesson1ArabUuid = l1A.uuid;

    await prisma.studentLessonProgress.create({
      data: { studentId: st1.id, lessonId: l1M.id, status: 'COMPLETED', completedAt: ans, occurredAt: ans, receivedAt: ans, acceptedAt: ans, effectiveCompletedAt: ans, clockTrustStatus: 'TRUSTED' },
    });
    await prisma.studentLessonResult.create({
      data: { studentId: st1.id, lessonId: l1M.id, totalQuestions: 1, correctQuestions: 1, totalPoints: 10, earnedPoints: 8, percent: 80, gradeLabel: 'جيد جداً', version: 1, calculatedAt: ans, occurredAt: ans, receivedAt: ans, acceptedAt: ans, effectiveEventAt: ans, clockTrustStatus: 'TRUSTED' },
    });

    const pa = await prisma.platformUser.create({
      data: { username: `p6_pa_${runSuffix}`, email: `p6_pa_${runSuffix}@test.local`, passwordHash: passHash, name: 'PA P6', role: 'PLATFORM_ADMIN' },
    });
    platformAdminId = pa.id;

    await prisma.supervisionUser.createMany({
      data: [
        { username: usernames.director, passwordHash: passHash, name: 'مدير التربية', jobTitle: 'مدير عام التربية', role: 'PROVINCE_EDUCATION_DIRECTOR', provinceId: prov1Id, mustChangePassword: false, createdByPlatformId: platformAdminId },
        { username: usernames.viewer, passwordHash: passHash, name: 'مدير التعليم الإلكتروني', jobTitle: 'مدير التعليم الإلكتروني', role: 'PROVINCE_REPORT_VIEWER', provinceId: prov1Id, mustChangePassword: false, createdByPlatformId: platformAdminId },
        { username: usernames.guidance, passwordHash: passHash, name: 'مدير التوجيه', jobTitle: 'مدير إدارة التوجيه', role: 'PROVINCE_GUIDANCE_DIRECTOR', provinceId: prov1Id, mustChangePassword: false, createdByPlatformId: platformAdminId },
        { username: usernames.district, passwordHash: passHash, name: 'مدير المديرية', jobTitle: 'مدير مكتب المديرية', role: 'DISTRICT_REPORT_VIEWER', provinceId: prov1Id, districtId: dist1Id, mustChangePassword: false, createdByPlatformId: platformAdminId },
        { username: usernames.forcePwd, passwordHash: passHash, name: 'حساب مؤقت', jobTitle: 'مراقب', role: 'PROVINCE_REPORT_VIEWER', provinceId: prov1Id, mustChangePassword: true, createdByPlatformId: platformAdminId },
      ],
    });
    const sup = await prisma.supervisionUser.create({
      data: { username: usernames.supervisor, passwordHash: passHash, name: 'الموجه', jobTitle: 'موجه تربوي', role: 'SUPERVISOR', provinceId: prov1Id, mustChangePassword: false, createdByPlatformId: platformAdminId },
    });
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: sup.id, provinceId: prov1Id, geoScopeMode: 'SELECTED_SCHOOLS', subjectScopeMode: 'SELECTED_SUBJECTS', teacherScopeMode: 'SELECTED_TEACHERS',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'), status: 'ACTIVE', createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: school1Id }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictMathId }] },
        teachers: { create: [{ teacherUserId: tch1.id }] },
      },
    });
    await prisma.supervisorAssignment.create({
      data: {
        supervisorUserId: sup.id, provinceId: prov1Id, geoScopeMode: 'SELECTED_SCHOOLS', subjectScopeMode: 'SELECTED_SUBJECTS', teacherScopeMode: 'SELECTED_TEACHERS',
        effectiveFrom: new Date('2026-09-01T00:00:00Z'), status: 'ACTIVE', createdByPlatformId: platformAdminId,
        schools: { create: [{ schoolId: school2Id }] },
        subjectDictionaries: { create: [{ subjectDictionaryId: dictArabId }] },
        teachers: { create: [{ teacherUserId: tch2.id }] },
      },
    });

    await snapshots.refreshSchoolTermSnapshot(school1Id, y1.id, t1.id);
    await snapshots.refreshSchoolTermSnapshot(school2Id, y2.id, t2.id);
  });

  afterAll(async () => {
    if (prisma) {
      if (createdPdfJobUuids.length > 0) {
        await prisma.supervisionPdfExportJob
          .deleteMany({ where: { jobUuid: { in: createdPdfJobUuids } } })
          .catch(() => undefined);
      }
      await prisma.supervisionAuthSession.deleteMany({
        where: { OR: [{ supervisionUser: { provinceId: { in: [prov1Id, prov2Id] } } }, { schoolId: { in: [school1Id, school2Id] } }] },
      }).catch(() => undefined);
      await prisma.supervisorAssignmentSchool.deleteMany({ where: { assignment: { provinceId: prov1Id } } }).catch(() => undefined);
      await prisma.supervisorAssignmentSubject.deleteMany({ where: { assignment: { provinceId: prov1Id } } }).catch(() => undefined);
      await prisma.supervisorAssignmentTeacher.deleteMany({ where: { assignment: { provinceId: prov1Id } } }).catch(() => undefined);
      await prisma.supervisorAssignment.deleteMany({ where: { provinceId: prov1Id } }).catch(() => undefined);
      await prisma.supervisionUser.deleteMany({ where: { provinceId: { in: [prov1Id, prov2Id] } } }).catch(() => undefined);
      await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.rptStudentSubjectTermSnapshot.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.rptStudentTermSnapshot.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.studentLessonResult.deleteMany({ where: { lesson: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.studentLessonProgress.deleteMany({ where: { lesson: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.lessonTarget.deleteMany({ where: { lesson: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.lesson.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.lessonTemplate.deleteMany({ where: { subject: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.subjectSectionTeacher.deleteMany({ where: { subjectSection: { subject: { schoolId: { in: [school1Id, school2Id] } } } } }).catch(() => undefined);
      await prisma.subjectSection.deleteMany({ where: { subject: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.studentEnrollment.deleteMany({ where: { year: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.student.deleteMany({ where: { user: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.teacher.deleteMany({ where: { user: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.subject.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.section.deleteMany({ where: { grade: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.schoolGrade.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.term.deleteMany({ where: { year: { schoolId: { in: [school1Id, school2Id] } } } }).catch(() => undefined);
      await prisma.year.deleteMany({ where: { schoolId: { in: [school1Id, school2Id] } } }).catch(() => undefined);
      await prisma.school.deleteMany({ where: { districtId: { in: [dist1Id, dist2Id] } } }).catch(() => undefined);
      await prisma.subjectDictionary.deleteMany({ where: { id: { in: [dictMathId, dictArabId] } } }).catch(() => undefined);
      await prisma.gradeDictionary.deleteMany({ where: { id: gradeDictId } }).catch(() => undefined);
      await prisma.district.deleteMany({ where: { id: { in: [dist1Id, dist2Id] } } }).catch(() => undefined);
      await prisma.province.deleteMany({ where: { id: { in: [prov1Id, prov2Id] } } }).catch(() => undefined);
      await prisma.platformUser.deleteMany({ where: { id: platformAdminId } }).catch(() => undefined);
    }
    if (app) {
      await app.close();
    }
  });

  it('verifies all 6 roles over real HTTP, CSRF/Origin checks, mustChangePassword lock, scope/role isolation, and durable PDF export', async () => {
    // 1) تسجيل دخول الأدوار الستة عبر HTTP حقيقي
    const director = await loginOfficial(usernames.director);
    const viewer = await loginOfficial(usernames.viewer);
    const guidance = await loginOfficial(usernames.guidance);
    const district = await loginOfficial(usernames.district);
    const supervisor = await loginOfficial(usernames.supervisor);
    const principal = await loginPrincipal(principalCode);

    // 2) حماية CSRF و Origin على /auth/refresh:
    // - رفض غياب X-CSRF-Token بـ 403
    const badCsrf = await fetch(`${baseUrl}/api/v1/supervision/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: director.cookieHeader, Origin: origin },
    });
    expect(badCsrf.status).toBe(403);

    // - رفض Origin غير مصرح بـ 403
    const badOrigin = await fetch(`${baseUrl}/api/v1/supervision/auth/refresh`, {
      method: 'POST',
      headers: {
        Cookie: director.cookieHeader,
        Origin: 'https://evil.example.com',
        'X-CSRF-Token': director.csrfToken,
      },
    });
    expect(badOrigin.status).toBe(403);

    // - نجاح Refresh الصحيح مع تدوير التوكن والكوكيز
    const okRefresh = await fetch(`${baseUrl}/api/v1/supervision/auth/refresh`, {
      method: 'POST',
      headers: {
        Cookie: director.cookieHeader,
        Origin: origin,
        'X-CSRF-Token': director.csrfToken,
      },
    });
    expect(okRefresh.status).toBe(200);
    const refreshedBody = await okRefresh.json();
    director.accessToken = refreshedBody.accessToken;

    // 3) قفل mustChangePassword = true عبر HTTP
    const fpwd = await loginOfficial(usernames.forcePwd);
    const blockedDash = await apiGet(fpwd, '/supervision/dashboard/overview');
    expect(blockedDash.status).toBe(403);
    expect(blockedDash.json?.errorCode).toBe('PASSWORD_CHANGE_REQUIRED');
    const allowedMe = await apiGet(fpwd, '/supervision/me');
    expect(allowedMe.status).toBe(200);

    // 4) الشاشات 1–6 لمدير عام التربية + قياس زمن الاستجابة + التحقق من استبعاد مدرسة مفهوم
    const dirDash = await apiGet(director, '/supervision/dashboard/overview');
    expect(dirDash.status).toBe(200);
    expect(dirDash.json.data.kpis.schoolsTotal).toBe(2); // مدرستان فقط، استبعاد مدرسة مفهوم!

    const dirSchools = await apiGet(director, '/supervision/schools');
    expect(dirSchools.status).toBe(200);
    const schoolUuids = dirSchools.json.data.items.map((s: any) => s.schoolUuid);
    expect(schoolUuids).toContain(school1Uuid);
    expect(schoolUuids).toContain(school2Uuid);
    expect(schoolUuids).not.toContain(excludedSchoolUuid);

    const dirSchoolDetail = await apiGet(director, `/supervision/schools/${school1Uuid}`);
    expect(dirSchoolDetail.status).toBe(200);

    const dirTeachers = await apiGet(director, '/supervision/teachers');
    expect(dirTeachers.status).toBe(200);

    const dirTeacherLessons = await apiGet(director, `/supervision/teachers/${teacher1Uuid}/lessons`);
    expect(dirTeacherLessons.status).toBe(200);

    const dirStudents = await apiGet(director, '/supervision/students');
    expect(dirStudents.status).toBe(200);

    const dirStudentDetail = await apiGet(director, `/supervision/students/${student1Uuid}/report`);
    expect(dirStudentDetail.status).toBe(200);

    // 5) مدير المديرية يرى مدرسة مديريته فقط (school1) ولا يرى school2 (404)
    const distSchools = await apiGet(district, '/supervision/schools');
    expect(distSchools.status).toBe(200);
    expect(distSchools.json.data.items.map((s: any) => s.schoolUuid)).toEqual([school1Uuid]);
    expect((await apiGet(district, `/supervision/schools/${school2Uuid}`)).status).toBe(404);

    // 6) مدير المدرسة يرى مدرسته فقط ولا يرى school2 (404)
    expect((await apiGet(principal, `/supervision/schools/${school1Uuid}`)).status).toBe(200);
    expect((await apiGet(principal, `/supervision/schools/${school2Uuid}`)).status).toBe(404);

    // 7) الموجه المترابط: يرى درس الرياضيات في school1 (200) ويرفض درس العربي في school1 (404 Cross-Product!)
    expect((await apiGet(supervisor, `/supervision/lessons/${lesson1MathUuid}/preview`)).status).toBe(200);
    expect((await apiGet(supervisor, `/supervision/lessons/${lesson1ArabUuid}/preview`)).status).toBe(404);

    // 8) عزل صلاحيات الشاشات 7A و7B عبر HTTP (SupervisionRolesGuard -> 403!)
    expect((await apiGet(guidance, '/supervision/guidance/supervisors')).status).toBe(200);
    expect((await apiGet(guidance, '/supervision/admin/officials')).status).toBe(403);
    expect((await apiGet(director, '/supervision/admin/officials')).status).toBe(200);
    expect((await apiGet(director, '/supervision/guidance/supervisors')).status).toBe(403);
    expect((await apiGet(viewer, '/supervision/admin/officials')).status).toBe(403);
    expect((await apiGet(viewer, '/supervision/guidance/supervisors')).status).toBe(403);
    expect((await apiGet(principal, '/supervision/admin/officials')).status).toBe(403);

    // 9) تصدير PDF عبر HTTP: SYNC (%PDF-) + ASYNC (202 -> Poll -> Download + عزل المالك 404)
    const tPdf0 = performance.now();
    const syncPdfRes = await fetch(`${baseUrl}/api/v1/supervision/exports/pdf`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${director.accessToken}`,
        Origin: origin,
      },
      body: JSON.stringify({ reportType: 'DASHBOARD_OVERVIEW', mode: 'SUMMARY', periodPreset: 'TERM' }),
    });
    const pdfSyncMs = Math.round(performance.now() - tPdf0);
    expect(syncPdfRes.status).toBe(200);
    expect(syncPdfRes.headers.get('cache-control')).toContain('no-store');
    const syncPdfBuf = Buffer.from(await syncPdfRes.arrayBuffer());
    expect(syncPdfBuf.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    const prevSyncMax = process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
    process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = '0';
    try {
      const asyncPdfRes = await fetch(`${baseUrl}/api/v1/supervision/exports/pdf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${director.accessToken}`,
          Origin: origin,
        },
        body: JSON.stringify({ reportType: 'SCHOOLS_COMPARISON', mode: 'DETAILED', periodPreset: 'TERM' }),
      });
      expect(asyncPdfRes.status).toBe(202);
      const asyncBody = await asyncPdfRes.json();
      const jobUuid = asyncBody.data.jobUuid;
      createdPdfJobUuids.push(jobUuid);

      // مدير التوجيه لا يستطيع رؤية أو تحميل مهمة مدير التربية -> 404!
      expect((await apiGet(guidance, `/supervision/exports/pdf/${jobUuid}`)).status).toBe(404);

      let st = 'PENDING';
      for (let i = 0; i < 40 && (st === 'PENDING' || st === 'RUNNING'); i++) {
        await new Promise((r) => setTimeout(r, 150));
        const poll = await apiGet(director, `/supervision/exports/pdf/${jobUuid}`);
        expect(poll.status).toBe(200);
        st = poll.json.data.status;
      }
      expect(st).toBe('READY');

      const dlRes = await fetch(`${baseUrl}/api/v1/supervision/exports/pdf/${jobUuid}/download`, {
        headers: { Authorization: `Bearer ${director.accessToken}`, Origin: origin },
      });
      expect(dlRes.status).toBe(200);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      expect(dlBuf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    } finally {
      if (prevSyncMax === undefined) delete process.env.SUPERVISION_PDF_SYNC_MAX_ROWS;
      else process.env.SUPERVISION_PDF_SYNC_MAX_ROWS = prevSyncMax;
    }

    // 10) Logout يبطل الجلسة ويمسح الكوكيز
    const logoutRes = await fetch(`${baseUrl}/api/v1/supervision/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${viewer.accessToken}`,
        Cookie: viewer.cookieHeader,
        Origin: origin,
        'X-CSRF-Token': viewer.csrfToken,
      },
    });
    expect(logoutRes.status).toBe(200);
    // استخدام التوكن بعد Logout مرفوض بـ 401
    expect((await apiGet(viewer, '/supervision/me')).status).toBe(401);

    // تسجيل أزمنة الاستجابة المقاسة فعلياً لتقرير P6
    console.log(
      '[P6_BENCHMARKS]',
      JSON.stringify({
        dashboardMs: dirDash.ms,
        schoolsListMs: dirSchools.ms,
        schoolDetailMs: dirSchoolDetail.ms,
        teachersListMs: dirTeachers.ms,
        teacherLessonsMs: dirTeacherLessons.ms,
        studentsListMs: dirStudents.ms,
        studentDetailMs: dirStudentDetail.ms,
        pdfSyncMs,
      }),
    );
  }, 45_000);
});
