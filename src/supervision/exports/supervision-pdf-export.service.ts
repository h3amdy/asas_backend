// src/supervision/exports/supervision-pdf-export.service.ts
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../prisma/prisma.service';
import { SUPERVISION_NOT_FOUND_MESSAGE } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionReportingService } from '../reporting/supervision-reporting.service';
import { isSupervisionPortalEnabled } from '../supervision-feature-flag';
import { toAdenIsoString } from '../reporting/helpers/reporting-period.helper';
import {
  ExportSupervisionPdfDto,
  SupervisionPdfReportType,
} from './dto/export-pdf.dto';

const execFileAsync = promisify(execFile);

const MAX_CONCURRENT_RENDERS = 2;
const DEFAULT_MAX_RENDER_QUEUE = 8;
const PDF_QUEUE_ADVISORY_LOCK_KEY = 78421091;
const RENDER_TIMEOUT_MS = 25_000;
const JOB_TTL_MS = 15 * 60 * 1000; // 15 دقيقة وفق API Contracts v1.5 §8.1
const DEFAULT_SYNC_ROW_LIMIT = 500;
const DEFAULT_SUMMARY_PDF_ROWS = 100;
const HARD_MAX_PDF_ROWS = 2000;
const SAFE_STORAGE_KEY_REGEX = /^[a-f0-9-]{36}\.pdf$/i;

let cachedLogoDataUri: string | null | undefined;

async function loadMafhooomLogoDataUri(): Promise<string | null> {
  if (cachedLogoDataUri !== undefined) return cachedLogoDataUri;
  const candidates = [
    path.resolve(__dirname, '../../../assets/mafhooom-logo.png'),
    path.resolve(__dirname, '../../../../assets/mafhooom-logo.png'),
    path.resolve(process.cwd(), 'assets/mafhooom-logo.png'),
  ];
  for (const filePath of candidates) {
    try {
      const buf = await fs.readFile(filePath);
      if (buf.length > 0) {
        cachedLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
        return cachedLogoDataUri;
      }
    } catch {
      // جرّب المسار التالي
    }
  }
  cachedLogoDataUri = null;
  return null;
}

interface BuiltReportHtml {
  title: string;
  fileName: string;
  html: string;
  rowCount: number;
  totalCount?: number;
  truncated?: boolean;
}

function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtPct(value: number | null | undefined, emptyLabel: string): string {
  if (value === null || value === undefined) return emptyLabel;
  return `${value}%`;
}

@Injectable()
export class SupervisionPdfExportService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SupervisionPdfExportService.name);
  private readonly renderTmpDir = path.join(os.tmpdir(), 'mafhooom-supervision-pdf-render');
  private activeRenders = 0;
  private readonly renderWaitQueue: Array<() => void> = [];
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly reporting: SupervisionReportingService,
  ) {
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpiredJobs();
    }, 60_000);
    this.cleanupTimer.unref?.();
  }

  private getStorageDir(): string {
    return (
      process.env.SUPERVISION_PDF_STORAGE_DIR?.trim() ||
      path.resolve(process.cwd(), 'storage', 'supervision-pdf-exports')
    );
  }

  async onModuleInit() {
    if (!isSupervisionPortalEnabled()) {
      this.logger.log(
        'PDF startup stale-job sweep skipped (SUPERVISION_PORTAL_ENABLED=false).',
      );
      return;
    }
    // بعد إعادة تشغيل الخادم: أي مهام عالقة أقدم من ضعف مهلة الطباعة تُوسم FAILED حتى لا ينتظر العميل إلى الأبد،
    // بينما تبقى المهام المكتملة (READY) قابلة للتنزيل بالكامل عبر إعادة التشغيل!
    try {
      const staleCutoff = new Date(Date.now() - RENDER_TIMEOUT_MS * 2);
      await this.prisma.supervisionPdfExportJob.updateMany({
        where: {
          status: { in: ['PENDING', 'RUNNING'] },
          updatedAt: { lt: staleCutoff },
        },
        data: {
          status: 'FAILED',
          errorMessage: 'توقفت عملية التوليد بسبب إعادة تشغيل الخادم. يرجى إعادة المحاولة.',
        },
      });
    } catch (err: any) {
      this.logger.warn(`PDF startup stale-job sweep skipped: ${err?.message ?? err}`);
    }
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
  }

  /**
   * توليد تقرير PDF عربي RTL (C-03 أ الهجين — مخزن دائم في PostgreSQL + قرص مشترك):
   * - يعيد Buffer مباشرةً عندما mode === SUMMARY أو rowCount <= 500
   * - يُنشئ مهمة دائمة في supervision_pdf_export_jobs (202 Accepted) مع jobUuid عند التقارير التفصيلية الكبيرة
   */
  async requestPdfExport(
    actor: SupervisionAuthenticatedActor,
    dto: ExportSupervisionPdfDto,
  ): Promise<
    | { mode: 'SYNC'; buffer: Buffer; fileName: string; rowCount: number }
    | { mode: 'ASYNC'; jobUuid: string; status: 'PENDING'; rowCount: number }
  > {
    const built = await this.buildReportHtml(actor, dto);
    const syncRowLimit = Number(
      process.env.SUPERVISION_PDF_SYNC_MAX_ROWS ?? DEFAULT_SYNC_ROW_LIMIT,
    );
    const maxQueue = Math.max(
      1,
      Number(process.env.SUPERVISION_PDF_MAX_QUEUE ?? DEFAULT_MAX_RENDER_QUEUE),
    );
    const now = new Date();

    if (this.renderWaitQueue.length >= maxQueue) {
      throw new ServiceUnavailableException({
        errorCode: 'PDF_QUEUE_FULL',
        message: 'طابور توليد تقارير PDF ممتلئ مؤقتاً. يرجى المحاولة بعد قليل.',
        retryAfterSeconds: 15,
      });
    }

    if (dto.mode === 'DETAILED' && built.rowCount > syncRowLimit) {
      const jobUuid = randomUUID();
      const expiresAt = new Date(now.getTime() + JOB_TTL_MS);

      // فحص وحجز مقعد الطابور ذرّياً عبر قفل PostgreSQL (pg_advisory_xact_lock)
      // لمنع تجاوز السقف العالمي عند تزامن الطلبات حتى عبر عدة عمليات (Multi-Process Safe).
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PDF_QUEUE_ADVISORY_LOCK_KEY})`;
        const activeQueuedJobs = await tx.supervisionPdfExportJob.count({
          where: {
            status: { in: ['PENDING', 'RUNNING'] },
            expiresAt: { gt: now },
          },
        });
        if (activeQueuedJobs >= maxQueue) {
          throw new ServiceUnavailableException({
            errorCode: 'PDF_QUEUE_FULL',
            message: 'طابور توليد تقارير PDF ممتلئ مؤقتاً. يرجى المحاولة بعد قليل.',
            retryAfterSeconds: 15,
          });
        }
        await tx.supervisionPdfExportJob.create({
          data: {
            jobUuid,
            ownerAccountKind: actor.accountKind,
            ownerUserId: actor.userId,
            reportType: dto.reportType,
            status: 'PENDING',
            rowCount: built.rowCount,
            fileName: built.fileName,
            expiresAt,
          },
        });
      });

      void this.runAsyncJob(jobUuid, built.html);
      return {
        mode: 'ASYNC',
        jobUuid,
        status: 'PENDING',
        rowCount: built.rowCount,
      };
    }

    const activeQueuedJobs = await this.prisma.supervisionPdfExportJob.count({
      where: {
        status: { in: ['PENDING', 'RUNNING'] },
        expiresAt: { gt: now },
      },
    });
    if (activeQueuedJobs >= maxQueue) {
      throw new ServiceUnavailableException({
        errorCode: 'PDF_QUEUE_FULL',
        message: 'طابور توليد تقارير PDF ممتلئ مؤقتاً. يرجى المحاولة بعد قليل.',
        retryAfterSeconds: 15,
      });
    }

    const buffer = await this.renderHtmlToPdfBuffer(built.html);
    return {
      mode: 'SYNC',
      buffer,
      fileName: built.fileName,
      rowCount: built.rowCount,
    };
  }

  async getJobStatus(actor: SupervisionAuthenticatedActor, jobUuid: string) {
    const job = await this.assertJobOwnedByActor(actor, jobUuid);
    return {
      data: {
        jobUuid: job.jobUuid,
        reportType: job.reportType as SupervisionPdfReportType,
        status: job.status,
        rowCount: job.rowCount,
        fileName: job.fileName,
        createdAt: toAdenIsoString(job.createdAt),
        expiresAt: toAdenIsoString(job.expiresAt),
        errorMessage: job.errorMessage,
      },
    };
  }

  async getJobDownload(actor: SupervisionAuthenticatedActor, jobUuid: string) {
    const job = await this.assertJobOwnedByActor(actor, jobUuid);
    if (
      job.status !== 'READY' ||
      !job.storageKey ||
      !SAFE_STORAGE_KEY_REGEX.test(job.storageKey)
    ) {
      throw new BadRequestException({
        errorCode: 'PDF_JOB_NOT_READY',
        message: 'ملف التقرير غير جاهز للتنزيل بعد',
      });
    }
    const filePath = path.join(this.getStorageDir(), job.storageKey);
    try {
      const buffer = await fs.readFile(filePath);
      return { buffer, fileName: job.fileName };
    } catch {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
  }

  /**
   * بناء HTML العربي RTL من نفس خدمات التقارير المعتمدة (يرث تلقائياً كل قواعد النطاق المترابط!).
   */
  async buildReportHtml(
    actor: SupervisionAuthenticatedActor,
    dto: ExportSupervisionPdfDto,
  ): Promise<BuiltReportHtml> {
    const baseQuery = {
      yearId: dto.yearId,
      termOrder: dto.termOrder,
      periodPreset: dto.periodPreset ?? 'TERM',
      dateFrom: dto.dateFrom,
      dateTo: dto.dateTo,
      districtId: dto.districtId,
      schoolUuid: dto.schoolUuid,
      sector: dto.sector,
      subjectDictionaryId: dto.subjectDictionaryId,
    };

    const generatedAt = toAdenIsoString(new Date())!;
    const rowLimit = this.resolvePdfRowLimit(dto.mode);
    let title = 'تقرير إشرافي — منصة مفهوم';
    let fileName = `mafhooom-report-${dto.reportType.toLowerCase()}.pdf`;
    let rowCount = 0;
    let totalCount = 0;
    let meta: any = null;
    let bodyHtml = '';

    switch (dto.reportType) {
      case 'DASHBOARD_OVERVIEW': {
        const res = await this.reporting.getDashboardOverview(actor, baseQuery);
        meta = res.meta;
        title = 'التقرير الإشرافي العام — لوحة المتابعة';
        const k = res.data.kpis;
        rowCount = res.data.breakdownRows.length;
        bodyHtml = `
          ${this.renderKpiGrid([
            ['إجمالي المدارس', k.schoolsTotal],
            ['مدارس أنشئت حساباتها', k.schoolsAccountsCreatedCount],
            ['مدارس بدأ فيها التدريس', k.schoolsTeachingStartedCount],
            ['حسابات الطلاب المنشأة', k.studentAccountsCreatedCount],
            ['الطلاب الذين سجلوا الدخول', k.studentsLoggedInCount],
            ['المعلمون النشطون', k.activeTeachersCount],
            ['الدروس المنشورة', k.publishedLessonsCount],
            ['متوسط الإنجاز', fmtPct(k.avgCompletionPercent, 'لا توجد دروس مستحقة')],
            ['متوسط الفهم', fmtPct(k.avgUnderstandingPercent, 'لا توجد نتائج')],
          ])}
          <h2>التفصيل حسب ${res.data.breakdownLevel === 'DISTRICT' ? 'المديريات' : 'المدارس'}</h2>
          <table>
            <thead>
              <tr>
                <th>الاسم</th>
                <th>المدارس</th>
                <th>الطلاب</th>
                <th>الدخول</th>
                <th>الدروس المنشورة</th>
                <th>متوسط الإنجاز</th>
                <th>متوسط الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.breakdownRows
                .map(
                  (r: any) => `
                <tr>
                  <td>${escapeHtml(r.name)}</td>
                  <td>${escapeHtml(r.schoolsCount)}</td>
                  <td>${escapeHtml(r.studentAccountsCreatedCount)}</td>
                  <td>${escapeHtml(r.studentsLoggedInCount)}</td>
                  <td>${escapeHtml(r.publishedLessonsCount)}</td>
                  <td>${escapeHtml(fmtPct(r.avgCompletionPercent, 'لا توجد دروس مستحقة'))}</td>
                  <td>${escapeHtml(fmtPct(r.avgUnderstandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'SCHOOLS_COMPARISON': {
        const res = await this.reporting.listSchools(actor, {
          ...baseQuery,
          page: 1,
          limit: rowLimit,
        });
        meta = res.meta;
        title = 'تقرير مقارنة المدارس';
        rowCount = res.data.items.length;
        totalCount = res.meta?.pagination?.total ?? rowCount;
        bodyHtml = `
          ${this.renderTruncationNotice(rowCount, totalCount, rowLimit, dto.mode)}
          <table>
            <thead>
              <tr>
                <th>المدرسة</th>
                <th>المديرية</th>
                <th>الحالة</th>
                <th>الطلاب</th>
                <th>الدخول</th>
                <th>الدروس</th>
                <th>متوسط الإنجاز</th>
                <th>متوسط الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.items
                .map(
                  (s: any) => `
                <tr>
                  <td>${escapeHtml(s.name)}</td>
                  <td>${escapeHtml(s.district?.name ?? '—')}</td>
                  <td>${escapeHtml(s.schoolStatus === 'ACCOUNTS_CREATED' ? 'تم إنشاء حسابات الطلاب' : 'لم تُسلَّم البيانات')}</td>
                  <td>${escapeHtml(s.studentAccountsCreatedCount)}</td>
                  <td>${escapeHtml(s.studentsLoggedInCount)}</td>
                  <td>${escapeHtml(s.publishedLessonsCount)}</td>
                  <td>${escapeHtml(fmtPct(s.avgCompletionPercent, 'لا توجد دروس مستحقة'))}</td>
                  <td>${escapeHtml(fmtPct(s.avgUnderstandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'SCHOOL_DETAIL': {
        if (!dto.schoolUuid) {
          throw new BadRequestException('schoolUuid مطلوب لتقرير SCHOOL_DETAIL');
        }
        const res = await this.reporting.getSchoolDetail(
          actor,
          dto.schoolUuid,
          baseQuery,
        );
        meta = res.meta;
        title = `تقرير المدرسة: ${res.data.school.name}`;
        rowCount = res.data.sectionsComparison.length;
        const k = res.data.kpis;
        bodyHtml = `
          ${this.renderKpiGrid([
            ['الطلاب المنشأة حساباتهم', k.studentAccountsCreatedCount],
            ['الطلاب المسجل دخولهم', k.studentsLoggedInCount],
            ['المعلمون النشطون', k.activeTeachersCount],
            ['الدروس المنشورة', k.publishedLessonsCount],
            ['متوسط الإنجاز', fmtPct(k.avgCompletionPercent, 'لا توجد دروس مستحقة')],
            ['متوسط الفهم', fmtPct(k.avgUnderstandingPercent, 'لا توجد نتائج')],
          ])}
          <h2>مقارنة الصفوف والشُعب</h2>
          <table>
            <thead>
              <tr>
                <th>الصف</th>
                <th>الشعبة</th>
                <th>الطلاب</th>
                <th>الدخول</th>
                <th>الدروس</th>
                <th>متوسط الإنجاز</th>
                <th>متوسط الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.sectionsComparison
                .map(
                  (sec: any) => `
                <tr>
                  <td>${escapeHtml(sec.gradeName)}</td>
                  <td>${escapeHtml(sec.sectionName)}</td>
                  <td>${escapeHtml(sec.studentAccountsCreatedCount)}</td>
                  <td>${escapeHtml(sec.studentsLoggedInCount)}</td>
                  <td>${escapeHtml(sec.publishedLessonsCount)}</td>
                  <td>${escapeHtml(fmtPct(sec.avgCompletionPercent, 'لا توجد دروس مستحقة'))}</td>
                  <td>${escapeHtml(fmtPct(sec.avgUnderstandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'TEACHERS_REPORT': {
        const res = await this.reporting.listTeachers(actor, {
          ...baseQuery,
          gradeDictionaryId: dto.gradeDictionaryId,
          gradeId: dto.gradeId,
          sectionId: dto.sectionId,
          subjectId: dto.subjectId,
          page: 1,
          limit: rowLimit,
        });
        meta = res.meta;
        title = 'تقرير ومقارنة المعلمين';
        rowCount = res.data.items.length;
        totalCount = res.meta?.pagination?.total ?? rowCount;
        bodyHtml = `
          ${this.renderTruncationNotice(rowCount, totalCount, rowLimit, dto.mode)}
          <table>
            <thead>
              <tr>
                <th>المعلم</th>
                <th>المدرسة</th>
                <th>الشُعب المسندة</th>
                <th>الدروس المنشورة</th>
                <th>متوسط الإنجاز</th>
                <th>متوسط الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.items
                .map(
                  (t: any) => `
                <tr>
                  <td>${escapeHtml(t.name)}</td>
                  <td>${escapeHtml(t.school.name)}</td>
                  <td>${escapeHtml(t.assignedSectionsCount)}</td>
                  <td>${escapeHtml(t.publishedLessonsCount)}</td>
                  <td>${escapeHtml(fmtPct(t.avgCompletionPercent, 'لا توجد دروس مستحقة'))}</td>
                  <td>${escapeHtml(fmtPct(t.avgUnderstandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'TEACHER_LESSONS': {
        if (!dto.teacherUuid) {
          throw new BadRequestException('teacherUuid مطلوب لتقرير TEACHER_LESSONS');
        }
        const res = await this.reporting.getTeacherLessons(
          actor,
          dto.teacherUuid,
          {
            ...baseQuery,
            subjectId: dto.subjectId,
            sectionId: dto.sectionId,
            page: 1,
            limit: rowLimit,
          },
        );
        meta = res.meta;
        title = `تقرير دروس المعلم: ${res.data.teacherSummary.name}`;
        rowCount = res.data.items.length;
        totalCount = res.meta?.pagination?.total ?? rowCount;
        bodyHtml = `
          ${this.renderKpiGrid([
            ['المدرسة', res.data.teacherSummary.school.name],
            ['الشُعب المسندة', res.data.teacherSummary.assignedSectionsCount],
            ['الدروس المنشورة', res.data.teacherSummary.publishedLessonsCount],
            ['متوسط الإنجاز', fmtPct(res.data.teacherSummary.avgCompletionPercent, 'لا توجد دروس مستحقة')],
            ['متوسط الفهم', fmtPct(res.data.teacherSummary.avgUnderstandingPercent, 'لا توجد نتائج')],
          ])}
          ${this.renderTruncationNotice(rowCount, totalCount, rowLimit, dto.mode)}
          <table>
            <thead>
              <tr>
                <th>الدرس</th>
                <th>المادة</th>
                <th>الصف / الشعبة</th>
                <th>تاريخ النشر</th>
                <th>المنجزون</th>
                <th>متوسط الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.items
                .map(
                  (l: any) => `
                <tr>
                  <td>${escapeHtml(l.title)}</td>
                  <td>${escapeHtml(l.subject.name)}</td>
                  <td>${escapeHtml(`${l.gradeName} - ${l.sectionName}`)}</td>
                  <td>${escapeHtml(l.publishedAt?.slice(0, 10) ?? '—')}</td>
                  <td>${escapeHtml(`${l.completedStudentsCount}/${l.targetStudentsCount}`)}</td>
                  <td>${escapeHtml(l.isReadingOnly ? 'درس قرائي' : fmtPct(l.avgUnderstandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'STUDENTS_REPORT': {
        const res = await this.reporting.listStudents(actor, {
          ...baseQuery,
          gradeDictionaryId: dto.gradeDictionaryId,
          gradeId: dto.gradeId,
          sectionId: dto.sectionId,
          subjectId: dto.subjectId,
          page: 1,
          limit: rowLimit,
        });
        meta = res.meta;
        title = 'تقرير متابعة الطلاب';
        rowCount = res.data.items.length;
        totalCount = res.meta?.pagination?.total ?? rowCount;
        bodyHtml = `
          ${this.renderTruncationNotice(rowCount, totalCount, rowLimit, dto.mode)}
          <table>
            <thead>
              <tr>
                <th>الرقم المدرسي</th>
                <th>الطالب</th>
                <th>المدرسة</th>
                <th>حالة الدخول</th>
                <th>المنجز / المستحق</th>
                <th>الإنجاز</th>
                <th>الفهم</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.items
                .map(
                  (st: any) => `
                <tr>
                  <td>${escapeHtml(st.studentCode)}</td>
                  <td>${escapeHtml(st.name)}</td>
                  <td>${escapeHtml(st.school.name)}</td>
                  <td>${escapeHtml(st.loginStatus === 'LOGGED_IN' ? 'سجل الدخول' : 'لم يسجل الدخول')}</td>
                  <td>${escapeHtml(`${st.completedDueCount}/${st.dueLessonsCount}`)}</td>
                  <td>${escapeHtml(fmtPct(st.completionPercent, 'لا توجد دروس مستحقة'))}</td>
                  <td>${escapeHtml(fmtPct(st.understandingPercent, 'لا توجد نتائج'))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      case 'STUDENT_DETAIL': {
        if (!dto.studentUuid) {
          throw new BadRequestException('studentUuid مطلوب لتقرير STUDENT_DETAIL');
        }
        const res = await this.reporting.getStudentReport(
          actor,
          dto.studentUuid,
          baseQuery,
        );
        meta = res.meta;
        title = `بطاقة متابعة الطالب: ${res.data.student.name}`;
        rowCount = res.data.lessons.length;
        bodyHtml = `
          ${this.renderKpiGrid([
            ['الرقم المدرسي', res.data.student.studentCode],
            ['المدرسة', res.data.student.school.name],
            ['حالة الدخول', res.data.student.loginStatus === 'LOGGED_IN' ? 'سجل الدخول' : 'لم يسجل الدخول'],
            ['المنجز / المستحق', `${res.data.summary.completedDueCount}/${res.data.summary.dueLessonsCount}`],
            ['نسبة الإنجاز', fmtPct(res.data.summary.completionPercent, 'لا توجد دروس مستحقة')],
            ['نسبة الفهم', fmtPct(res.data.summary.understandingPercent, 'لا توجد نتائج')],
          ])}
          <h2>تفصيل الدروس المستحقة</h2>
          <table>
            <thead>
              <tr>
                <th>الدرس</th>
                <th>المادة</th>
                <th>تاريخ النشر</th>
                <th>الإنجاز</th>
                <th>نتيجة آخر محاولة</th>
              </tr>
            </thead>
            <tbody>
              ${res.data.lessons
                .map(
                  (l: any) => `
                <tr>
                  <td>${escapeHtml(l.title)}</td>
                  <td>${escapeHtml(l.subjectName)}</td>
                  <td>${escapeHtml(l.publishedAt?.slice(0, 10) ?? '—')}</td>
                  <td>${escapeHtml(l.isCompletedByPeriodEnd ? 'منجز' : 'غير منجز')}</td>
                  <td>${escapeHtml(l.isReadingOnly ? 'درس قرائي' : l.latestAttemptInPeriod ? `${l.latestAttemptInPeriod.percent}%` : 'لا توجد نتائج')}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
        break;
      }

      default:
        throw new BadRequestException({
          errorCode: 'INVALID_PDF_REPORT_TYPE',
          message: `نوع التقرير غير مدعوم: ${String(dto.reportType)}`,
        });
    }

    const filterMetaPairs = await this.resolvePdfFilterLabels(actor, dto);
    const extraMetaHtml = filterMetaPairs
      .map(
        ([label, val]) =>
          `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</div>`,
      )
      .join('');

    const logoDataUri = await loadMafhooomLogoDataUri();
    const brandMarkHtml = logoDataUri
      ? `<img src="${logoDataUri}" alt="شعار منصة مفهوم" class="brand-logo" />`
      : '';

    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --pdf-brand-primary: #15354c;
      --pdf-brand-secondary: #276b87;
      --pdf-text: #0f172a;
      --pdf-text-secondary: #334155;
      --pdf-text-muted: #475569;
      --pdf-text-footer: #64748b;
      --pdf-border: #cbd5e1;
      --pdf-surface: #f8fafc;
      --pdf-thead-bg: #e2e8f0;
      --pdf-warn-bg: #fffbeb;
      --pdf-warn-border: #f59e0b;
      --pdf-warn-text: #92400e;
    }
    @page { size: A4; margin: 14mm 12mm 16mm 12mm; }
    body { font-family: 'DejaVu Sans', 'Noto Naskh Arabic', Arial, sans-serif; color: var(--pdf-text); font-size: 11px; direction: rtl; margin: 0; }
    .header { border-bottom: 2px solid var(--pdf-brand-primary); padding-bottom: 10px; margin-bottom: 14px; }
    .brand-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .brand-logo { width: 42px; height: 42px; object-fit: contain; flex-shrink: 0; }
    .brand-text { display: flex; flex-direction: column; gap: 2px; }
    .brand-eyebrow { font-size: 9.5px; font-weight: 700; color: var(--pdf-brand-secondary); letter-spacing: 0.1px; }
    .header h1 { margin: 0; font-size: 16px; color: var(--pdf-brand-primary); }
    .meta-grid { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 9.8px; color: var(--pdf-text-secondary); }
    .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 14px; }
    .kpi-card { border: 1px solid var(--pdf-border); border-radius: 6px; padding: 8px; background: var(--pdf-surface); }
    .kpi-label { font-size: 9.5px; color: var(--pdf-text-muted); margin-bottom: 3px; }
    .kpi-val { font-size: 13px; font-weight: 700; color: var(--pdf-text); }
    h2 { font-size: 13px; color: var(--pdf-text); margin: 12px 0 6px 0; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 10px; }
    th, td { border: 1px solid var(--pdf-border); padding: 5px 6px; text-align: right; }
    th { background: var(--pdf-thead-bg); font-weight: 700; }
    tr:nth-child(even) td { background: var(--pdf-surface); }
    .truncation-notice { background: var(--pdf-warn-bg); border: 1px solid var(--pdf-warn-border); color: var(--pdf-warn-text); border-radius: 6px; padding: 7px 10px; margin: 8px 0; font-size: 10px; }
    .footer { margin-top: 14px; padding-top: 6px; border-top: 1px solid var(--pdf-border); font-size: 9px; color: var(--pdf-text-footer); display: flex; justify-content: space-between; }
  </style>
</head>
<body>
  <div class="header">
    <div class="brand-row">
      ${brandMarkHtml}
      <div class="brand-text">
        <div class="brand-eyebrow">منصة مفهوم — بوابة الإشراف والتقارير</div>
        <h1>${escapeHtml(title)}</h1>
      </div>
    </div>
    <div class="meta-grid">
      <div><strong>المُصدِر:</strong> ${escapeHtml(actor.name)} (${escapeHtml(actor.jobTitle)})</div>
      <div><strong>المحافظة:</strong> ${escapeHtml(meta?.appliedScope?.provinceName ?? '—')}</div>
      <div><strong>الفصل:</strong> ${escapeHtml(meta?.academicContext?.termLabel ?? '—')}</div>
      <div><strong>الفترة:</strong> ${escapeHtml(meta?.period?.preset ?? 'TERM')}</div>
      <div><strong>وقت التوليد:</strong> ${escapeHtml(generatedAt)}</div>
      <div><strong>آخر مزامنة للطلاب:</strong> ${escapeHtml(meta?.lastStudentSyncAt ?? 'لا توجد')}</div>
      <div><strong>تغطية ربط القاموس الموحد:</strong> ${escapeHtml(fmtPct(meta?.dataQuality?.subjectDictionaryCoveragePercent, '—'))}</div>
      ${extraMetaHtml}
    </div>
  </div>
  ${bodyHtml}
  <div class="footer">
    <span>منصة مفهوم — نظام الإشراف والتقارير</span>
    <span>تم التوليد في ${escapeHtml(generatedAt)}</span>
  </div>
</body>
</html>`;

    const resolvedTotal = totalCount > 0 ? totalCount : rowCount;
    return {
      title,
      fileName,
      html,
      rowCount,
      totalCount: resolvedTotal,
      truncated: resolvedTotal > rowCount,
    };
  }

  private resolvePdfRowLimit(mode?: 'SUMMARY' | 'DETAILED'): number {
    const isDetailed = mode === 'DETAILED';
    const raw = isDetailed
      ? process.env.SUPERVISION_PDF_HARD_MAX_ROWS
      : process.env.SUPERVISION_PDF_SUMMARY_MAX_ROWS;
    const fallback = isDetailed ? HARD_MAX_PDF_ROWS : DEFAULT_SUMMARY_PDF_ROWS;
    const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(HARD_MAX_PDF_ROWS, Math.max(1, Math.trunc(parsed)));
  }

  private renderTruncationNotice(
    displayed: number,
    total: number,
    rowLimit: number,
    mode?: 'SUMMARY' | 'DETAILED',
  ): string {
    if (displayed >= total) return '';
    return `<div class="truncation-notice"><strong>تنبيه اقتطاع التقرير:</strong> عُرض أول ${displayed} سجل من أصل ${total} — الحد الأقصى للتصدير (${rowLimit} سجل${mode === 'DETAILED' ? '' : ' في الوضع المختصر'}). يمكنك استخدام الفلاتر لتضييق نطاق التقرير.</div>`;
  }

  private async resolvePdfFilterLabels(
    actor: SupervisionAuthenticatedActor,
    dto: ExportSupervisionPdfDto,
  ): Promise<Array<[string, string]>> {
    const pairs: Array<[string, string]> = [];
    const hasFilter =
      dto.districtId !== undefined ||
      dto.sector !== undefined ||
      dto.schoolUuid !== undefined ||
      dto.gradeDictionaryId !== undefined ||
      dto.gradeId !== undefined ||
      dto.sectionId !== undefined ||
      dto.subjectId !== undefined ||
      dto.subjectDictionaryId !== undefined;
    if (!hasFilter) return pairs;

    try {
      const opts = await this.reporting.getFilterOptions(actor, {
        districtId: dto.districtId,
        sector: dto.sector,
        schoolUuid: dto.schoolUuid,
        gradeDictionaryId: dto.gradeDictionaryId,
        gradeId: dto.gradeId,
        sectionId: dto.sectionId,
      });

      if (dto.districtId !== undefined) {
        const d = opts.districts.find((x) => x.id === dto.districtId);
        if (d) pairs.push(['المديرية', d.name]);
      }
      if (dto.sector) {
        pairs.push(['القطاع', dto.sector === 'GOVERNMENT' ? 'حكومي' : 'أهلي']);
      }
      if (opts.fixedSchool) {
        pairs.push(['المدرسة', opts.fixedSchool.name]);
      } else if (dto.schoolUuid) {
        const s = opts.schools.find((x) => x.schoolUuid === dto.schoolUuid);
        if (s) pairs.push(['المدرسة', s.name]);
      }
      if (dto.gradeId !== undefined) {
        const g = opts.grades.find((x) => x.id === dto.gradeId);
        if (g) pairs.push(['الصف الدراسي', g.name]);
      } else if (dto.gradeDictionaryId !== undefined) {
        const gd = opts.gradeDictionaries.find((x) => x.id === dto.gradeDictionaryId);
        if (gd) pairs.push(['الصف الدراسي', gd.name]);
      }
      if (dto.sectionId !== undefined) {
        const sec = opts.sections.find((x) => x.id === dto.sectionId);
        if (sec) pairs.push(['الشعبة', sec.name]);
      }
      if (dto.subjectId !== undefined) {
        const sub = opts.subjects.find((x) => x.id === dto.subjectId);
        if (sub) {
          pairs.push([
            'المادة',
            sub.gradeName ? `${sub.name} — ${sub.gradeName}` : sub.name,
          ]);
        }
      } else if (dto.subjectDictionaryId !== undefined) {
        const sd = opts.subjectDictionaries.find((x) => x.id === dto.subjectDictionaryId);
        if (sd) {
          pairs.push([
            'المادة',
            sd.gradeName ? `${sd.defaultName} — ${sd.gradeName}` : sd.defaultName,
          ]);
        }
      }
    } catch {
      // لا يُفشل تصدير PDF بسبب تعذر جلب تسمية تكميلية؛ الفلاتر نفسها مطبقة ومفحوصة مسبقاً
    }

    return pairs;
  }

  private renderKpiGrid(pairs: Array<[string, string | number | null | undefined]>) {
    return `<div class="kpi-grid">${pairs
      .map(
        ([label, val]) =>
          `<div class="kpi-card"><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-val">${escapeHtml(val)}</div></div>`,
      )
      .join('')}</div>`;
  }

  private async runAsyncJob(jobUuid: string, html: string) {
    try {
      await this.prisma.supervisionPdfExportJob.update({
        where: { jobUuid },
        data: { status: 'RUNNING' },
      });
      const buffer = await this.renderHtmlToPdfBuffer(html);
      const storageDir = this.getStorageDir();
      await fs.mkdir(storageDir, { recursive: true });
      const storageKey = `${jobUuid}.pdf`;
      const filePath = path.join(storageDir, storageKey);
      await fs.writeFile(filePath, buffer);
      await this.prisma.supervisionPdfExportJob.update({
        where: { jobUuid },
        data: {
          status: 'READY',
          storageKey,
          errorMessage: null,
        },
      });
    } catch (error: any) {
      const msg = String(error?.message ?? 'فشل توليد ملف PDF').slice(0, 480);
      this.logger.error(`Async PDF job ${jobUuid} failed: ${msg}`);
      await this.prisma.supervisionPdfExportJob
        .update({
          where: { jobUuid },
          data: { status: 'FAILED', errorMessage: msg },
        })
        .catch(() => undefined);
    }
  }

  private async assertJobOwnedByActor(
    actor: SupervisionAuthenticatedActor,
    jobUuid: string,
  ) {
    const job = await this.prisma.supervisionPdfExportJob.findUnique({
      where: { jobUuid },
    });
    if (
      !job ||
      job.ownerUserId !== actor.userId ||
      job.ownerAccountKind !== actor.accountKind ||
      job.expiresAt <= new Date()
    ) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    return job;
  }

  async cleanupExpiredJobs() {
    if (!isSupervisionPortalEnabled()) return;
    const now = new Date();
    try {
      const expired = await this.prisma.supervisionPdfExportJob.findMany({
        where: { expiresAt: { lte: now } },
        select: { id: true, storageKey: true },
        take: 200,
      });
      if (expired.length === 0) return;

      const storageDir = this.getStorageDir();
      for (const job of expired) {
        if (job.storageKey && SAFE_STORAGE_KEY_REGEX.test(job.storageKey)) {
          await fs
            .unlink(path.join(storageDir, job.storageKey))
            .catch(() => undefined);
        }
      }
      await this.prisma.supervisionPdfExportJob.deleteMany({
        where: { id: { in: expired.map((e) => e.id) } },
      });
    } catch (err: any) {
      this.logger.warn(`Expired PDF cleanup warning: ${err?.message ?? err}`);
    }
  }

  private async acquireRenderSlot(): Promise<void> {
    if (this.activeRenders < MAX_CONCURRENT_RENDERS) {
      this.activeRenders++;
      return;
    }
    const maxQueue = Math.max(
      1,
      Number(process.env.SUPERVISION_PDF_MAX_QUEUE ?? DEFAULT_MAX_RENDER_QUEUE),
    );
    if (this.renderWaitQueue.length >= maxQueue) {
      throw new ServiceUnavailableException({
        errorCode: 'PDF_QUEUE_FULL',
        message: 'طابور توليد تقارير PDF ممتلئ مؤقتاً. يرجى المحاولة بعد قليل.',
        retryAfterSeconds: 15,
      });
    }
    await new Promise<void>((resolve) => {
      this.renderWaitQueue.push(() => {
        this.activeRenders++;
        resolve();
      });
    });
  }

  private releaseRenderSlot(): void {
    this.activeRenders = Math.max(0, this.activeRenders - 1);
    const next = this.renderWaitQueue.shift();
    if (next) next();
  }

  private async resolveChromeBinary(): Promise<string> {
    const candidates = [
      process.env.SUPERVISION_PDF_CHROME_BIN,
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ].filter((v): v is string => Boolean(v && v.trim()));

    for (const bin of candidates) {
      try {
        await fs.access(bin);
        return bin;
      } catch {
        // try next candidate
      }
    }
    throw new ServiceUnavailableException({
      errorCode: 'PDF_ENGINE_UNAVAILABLE',
      message: 'محرك توليد PDF (Chromium/Chrome) غير مثبت على الخادم حالياً',
    });
  }

  async renderHtmlToPdfBuffer(html: string): Promise<Buffer> {
    const chromeBin = await this.resolveChromeBinary();
    await this.acquireRenderSlot();
    await fs.mkdir(this.renderTmpDir, { recursive: true });
    const runId = randomUUID();
    const htmlPath = path.join(this.renderTmpDir, `${runId}.html`);
    const pdfPath = path.join(this.renderTmpDir, `${runId}.pdf`);

    try {
      await fs.writeFile(htmlPath, html, 'utf8');
      await execFileAsync(
        chromeBin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-extensions',
          '--disable-background-networking',
          '--no-pdf-header-footer',
          '--run-all-compositor-stages-before-draw',
          `--print-to-pdf=${pdfPath}`,
          `file://${htmlPath}`,
        ],
        { timeout: RENDER_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
      );
      return await fs.readFile(pdfPath);
    } finally {
      this.releaseRenderSlot();
      await fs.unlink(htmlPath).catch(() => undefined);
      await fs.unlink(pdfPath).catch(() => undefined);
    }
  }
}
