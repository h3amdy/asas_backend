// src/owner/imports/imports.service.ts
import {
    Injectable,
    NotFoundException,
    BadRequestException,
    GoneException,
    InternalServerErrorException,
    Logger,
    Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { PreviewStudentsImportDto, PreviewTeachersImportDto } from './dto/import.dto';
import { UserType } from '@prisma/client';
import { normalizeImportName } from './utils/import-name.normalizer';
import { normalizeSection, normalizeAssignmentSections } from './utils/import-section.normalizer';
import { PERSON } from '../../shared/validation/person';
import { SubscriptionTrialService } from '../../school/common/subscription/subscription-trial.service';
import { UserCodeGeneratorService } from '../../common/user-code/user-code-generator.service';
import { ImportCredentialsCryptoService } from './import-credentials-crypto.service';
import { generateNumericTempPassword } from '../../common/security/password-policy.util';
import { markDirtySchoolTermBySchoolYearAfterCommit } from '../../supervision/reporting/helpers/dirty-snapshot.helper';

export const DEFAULT_IMPORT_CREDENTIALS_TTL_HOURS = 24;
export const MIN_IMPORT_CREDENTIALS_TTL_HOURS = 1;
export const MAX_IMPORT_CREDENTIALS_TTL_HOURS = 72;

// ─── Types ────────────────────────────────────────────────────

export interface RecordResult {
    index: number;
    name: string;
    status: 'NEW' | 'DUPLICATE' | 'ERROR';
    errors: string[];
    details: Record<string, any>;
}

export interface CredentialEntry {
    name: string;
    schoolNumber: number;
    password: string;
    role: 'STUDENT' | 'PARENT' | 'TEACHER';
    phone?: string;
    studentNames?: string[];
    subjects?: string[];
}

@Injectable()
export class ImportsService {
    private readonly logger = new Logger(ImportsService.name);
    constructor(
        private readonly prisma: PrismaService,
        private readonly trialService: SubscriptionTrialService,
        private readonly userCodeGenerator: UserCodeGeneratorService,
        @Optional()
        private readonly credentialsCrypto: ImportCredentialsCryptoService = new ImportCredentialsCryptoService(),
    ) { }

    getCredentialsTtlHours(): number {
        const raw = (process.env.IMPORT_CREDENTIALS_TTL_HOURS || '').trim();
        if (!raw) return DEFAULT_IMPORT_CREDENTIALS_TTL_HOURS;
        const parsed = Number(raw);
        if (
            Number.isInteger(parsed) &&
            parsed >= MIN_IMPORT_CREDENTIALS_TTL_HOURS &&
            parsed <= MAX_IMPORT_CREDENTIALS_TTL_HOURS
        ) {
            return parsed;
        }
        return DEFAULT_IMPORT_CREDENTIALS_TTL_HOURS;
    }

    private isCredentialsExpired(
        session: { completedAt: Date | null; createdAt: Date },
        now: Date = new Date(),
    ): boolean {
        const anchor = session.completedAt ?? session.createdAt;
        const ttlMs = this.getCredentialsTtlHours() * 60 * 60 * 1000;
        return now.getTime() - anchor.getTime() >= ttlMs;
    }

    // ─── Password Generation (SEC-NUM-01 / SEC-IMP-02) ───────────
    /**
     * توليد كلمات مرور مؤقتة للاستيراد الجماعي باستخدام CSPRNG حصراً ودون أي اشتقاق من الأكواد/العدادات:
     * - جميع الأدوار (STUDENT / TEACHER / PARENT): 8 أرقام عشوائية [10000000..99999999]
     *   مضمونة ضد الأنماط الضعيفة، ومحمية بقفل الحساب (LoginLockoutService).
     */
    private generateImportPassword(_role: 'STUDENT' | 'PARENT' | 'TEACHER'): string {
        return generateNumericTempPassword(8);
    }

    // ─── Helpers ────────────────────────────────────────────────

    private async resolveSchool(schoolUuid: string) {
        const school = await this.prisma.school.findUnique({
            where: { uuid: schoolUuid },
        });
        if (!school) throw new NotFoundException('SCHOOL_NOT_FOUND');
        return school;
    }

    private async getCurrentYear(schoolId: number) {
        const year = await this.prisma.year.findFirst({
            where: { schoolId, isCurrent: true, isDeleted: false },
        });
        if (!year) throw new BadRequestException('NO_CURRENT_YEAR');
        return year;
    }

    private async resolveImportSession(schoolUuid: string, importUuid: string) {
        const school = await this.resolveSchool(schoolUuid);
        const session = await this.prisma.importSession.findUnique({
            where: { uuid: importUuid },
        });
        if (!session || session.schoolId !== school.id) {
            throw new NotFoundException('IMPORT_SESSION_NOT_FOUND');
        }
        return { school, session };
    }

    private async resolvePlatformUser(platformUserUuid: string) {
        const user = await this.prisma.platformUser.findUnique({
            where: { uuid: platformUserUuid },
        });
        if (!user) throw new NotFoundException('PLATFORM_USER_NOT_FOUND');
        return user;
    }

    // ═══════════════════════════════════════════════════════════════
    //  Import Readiness — ADM-089
    // ═══════════════════════════════════════════════════════════════

    async getImportReadiness(schoolUuid: string) {
        const school = await this.prisma.school.findUnique({
            where: { uuid: schoolUuid },
        });
        if (!school) throw new NotFoundException('SCHOOL_NOT_FOUND');

        // ─── Setup: Year & Term ─────────────────────────────────
        const currentYear = await this.prisma.year.findFirst({
            where: { schoolId: school.id, isCurrent: true, isDeleted: false },
            include: {
                terms: {
                    where: { isCurrent: true, isDeleted: false },
                    take: 1,
                },
            },
        });

        const hasCurrentYear = !!currentYear;
        const currentTerm = currentYear?.terms?.[0] ?? null;
        const hasCurrentTerm = !!currentTerm;

        // ─── Structure: Grades + Sections ───────────────────────
        const schoolGrades = await this.prisma.schoolGrade.findMany({
            where: { schoolId: school.id, isActive: true, isDeleted: false },
            include: {
                dictionary: true,
                sections: {
                    where: { isActive: true, isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                },
            },
            orderBy: { sortOrder: 'asc' },
        });

        const grades = schoolGrades.map(g => ({
            code: g.dictionary?.code ?? null,
            name: g.displayName,
            sectionsCount: g.sections.length,
            sections: g.sections.map(s => s.name),
        }));

        const totalSections = schoolGrades.reduce(
            (sum, g) => sum + g.sections.length, 0,
        );

        // ─── Structure: Subjects ────────────────────────────────
        const subjects = await this.prisma.subject.findMany({
            where: { schoolId: school.id, isActive: true, isDeleted: false },
            include: {
                dictionary: true,
                grade: { include: { dictionary: true } },
            },
            orderBy: { displayName: 'asc' },
        });

        const officialSubjects = subjects.filter(s => s.dictionaryId !== null);
        const localSubjects = subjects.filter(s => s.dictionaryId === null);

        const subjectList = officialSubjects.map(s => ({
            code: s.dictionary?.code ?? s.code ?? '',
            name: s.displayName,
            gradeName: s.grade.displayName,
            gradeCode: s.grade.dictionary?.code ?? null,
        }));

        // ─── Users count ────────────────────────────────────────
        const userCounts = await this.prisma.user.groupBy({
            by: ['userType'],
            where: { schoolId: school.id, isDeleted: false, isActive: true },
            _count: true,
        });

        const getUserCount = (type: UserType) =>
            userCounts.find(u => u.userType === type)?._count ?? 0;

        // ─── Manager ────────────────────────────────────────────
        const manager = await this.prisma.user.findFirst({
            where: {
                schoolId: school.id,
                userType: UserType.ADMIN,
                isDeleted: false,
                isActive: true,
            },
            select: { name: true },
        });

        // ─── Readiness checks ───────────────────────────────────
        const hasGrades = schoolGrades.length > 0;
        const hasSections = totalSections > 0;
        const hasOfficialGrades = schoolGrades.some(g => g.dictionaryId !== null);
        const hasSubjects = subjects.length > 0;
        const hasOfficialSubjects = officialSubjects.length > 0;

        // Students readiness
        const studentsMissing: string[] = [];
        if (!hasCurrentYear) studentsMissing.push('لا توجد سنة دراسية حالية');
        if (!hasGrades) studentsMissing.push('لا توجد صفوف دراسية');
        if (!hasSections) studentsMissing.push('لا توجد شعب دراسية');
        if (!hasOfficialGrades) studentsMissing.push('لا توجد صفوف مرتبطة بالقاموس الرسمي (grade_code)');

        // Teachers readiness = only requires a current year
        const teachersMissing: string[] = [];
        if (!hasCurrentYear) teachersMissing.push('لا توجد سنة دراسية حالية');

        // ─── Recent imports ─────────────────────────────────────
        const recentImports = await this.prisma.importSession.findMany({
            where: { schoolId: school.id },
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: {
                uuid: true,
                importType: true,
                createdAt: true,
                completedAt: true,
                credentialsJson: true,
                totalRecords: true,
                createdRecords: true,
                status: true,
            },
        });

        return {
            school: {
                name: school.name,
                schoolCode: school.schoolCode,
                appType: school.appType,
                isActive: school.isActive,
                createdAt: school.createdAt,
                managerName: manager?.name ?? null,
            },
            setup: {
                hasCurrentYear,
                hasCurrentTerm,
                currentYearName: currentYear?.name ?? null,
                currentTermName: currentTerm?.name ?? null,
            },
            structure: {
                grades,
                totalGrades: schoolGrades.length,
                totalSections,
                subjects: {
                    total: subjects.length,
                    official: officialSubjects.length,
                    local: localSubjects.length,
                    list: subjectList,
                },
            },
            users: {
                managers: getUserCount(UserType.ADMIN),
                teachers: getUserCount(UserType.TEACHER),
                students: getUserCount(UserType.STUDENT),
                parents: getUserCount(UserType.PARENT),
            },
            readiness: {
                students: {
                    ready: studentsMissing.length === 0,
                    missing: studentsMissing,
                },
                teachers: {
                    ready: teachersMissing.length === 0,
                    missing: teachersMissing,
                },
            },
            recentImports: recentImports.map(i => ({
                uuid: i.uuid,
                type: i.importType,
                date: i.createdAt,
                totalRecords: i.totalRecords,
                createdRecords: i.createdRecords,
                status: i.status,
                hasActiveCredentials:
                    this.credentialsCrypto.isEncryptedEnvelope(i.credentialsJson) &&
                    !this.isCredentialsExpired(i),
            })),
        };
    }

    // ─── Preview Students ───────────────────────────────────────

    async previewStudents(schoolUuid: string, dto: PreviewStudentsImportDto, platformUserUuid: string) {
        if (dto._schema !== 'asas_students_import_v1') {
            throw new BadRequestException('INVALID_SCHEMA_VERSION');
        }

        const school = await this.resolveSchool(schoolUuid);
        const platformUser = await this.resolvePlatformUser(platformUserUuid);
        const currentYear = await this.getCurrentYear(school.id);

        // Load school structure
        const schoolGrades = await this.prisma.schoolGrade.findMany({
            where: { schoolId: school.id, isActive: true, isDeleted: false },
            include: {
                dictionary: true,
                sections: { where: { isActive: true, isDeleted: false } },
            },
        });

        // Build lookup maps
        const gradeByCode = new Map<string, typeof schoolGrades[0]>();
        for (const g of schoolGrades) {
            if (g.dictionary) {
                gradeByCode.set(g.dictionary.code, g);
            }
        }

        // Track name+grade+section in file for in-file duplicate detection
        const studentsInFile = new Map<string, number>();

        const records: RecordResult[] = [];
        let newCount = 0, dupCount = 0, errCount = 0;

        for (let i = 0; i < dto.students.length; i++) {
            const s = dto.students[i];
            const errors: string[] = [];
            let isDuplicate = false;

            // ─── Normalize: اسم الطالب ──────────────────────
            const studentName = normalizeImportName(s, 'student_name');
            if (!studentName || studentName.length < 1) {
                errors.push('اسم الطالب مطلوب (student_name أو first_name على الأقل)');
            } else if (studentName.length > PERSON.NAME_MAX) {
                errors.push(`اسم الطالب يجب ألا يتجاوز ${PERSON.NAME_MAX} حرف`);
            }

            // ─── Normalize: الشعبة ──────────────────────────
            const sectionName = normalizeSection(s);
            if (!sectionName) {
                errors.push('اسم الشعبة مطلوب (section أو section_name)');
            }

            // Validate grade
            const grade = gradeByCode.get(s.grade_code);
            if (!grade) {
                errors.push(`الصف "${s.grade_code}" غير موجود أو غير مفعل في المدرسة`);
            }

            // Validate section
            let sectionId: number | null = null;
            if (grade && sectionName) {
                const section = grade.sections.find(
                    sec => sec.name === sectionName,
                );
                if (!section) {
                    const gradeName = grade.dictionary?.defaultName || s.grade_code;
                    errors.push(`الشعبة "${sectionName}" غير موجودة في الصف ${gradeName} (${s.grade_code})`);
                } else {
                    sectionId = section.id;
                }
            }

            // ─── كشف التكرار بالاسم+الصف+الشعبة ─────────────
            if (studentName && s.grade_code && sectionName) {
                const dupKey = `${studentName}|${s.grade_code}|${sectionName}`;

                // تكرار داخل الملف
                if (studentsInFile.has(dupKey)) {
                    isDuplicate = true;
                } else {
                    studentsInFile.set(dupKey, i);
                }

                // تكرار في المدرسة (بالاسم + الصف + الشعبة + السنة)
                if (!isDuplicate && grade && sectionId) {
                    const existingEnrollment = await this.prisma.studentEnrollment.findFirst({
                        where: {
                            yearId: currentYear.id,
                            gradeId: grade.id,
                            sectionId: sectionId,
                            isDeleted: false,
                            student: {
                                user: {
                                    name: studentName,
                                    schoolId: school.id,
                                    isDeleted: false,
                                },
                            },
                        },
                    });
                    if (existingEnrollment) {
                        isDuplicate = true;
                    }
                }
            }

            // Validate birth_date format
            if (s.birth_date && isNaN(Date.parse(s.birth_date))) {
                errors.push(`تاريخ الميلاد "${s.birth_date}" غير صالح`);
            }

            // ─── Normalize: ولي الأمر ───────────────────────
            let parentName: string | null = null;
            if (s.parent) {
                parentName = normalizeImportName(s.parent, 'name');
                if (!parentName || parentName.length < 1) {
                    errors.push('اسم ولي الأمر مطلوب (name أو first_name على الأقل)');
                } else if (parentName.length > PERSON.NAME_MAX) {
                    errors.push(`اسم ولي الأمر يجب ألا يتجاوز ${PERSON.NAME_MAX} حرف`);
                }
            }

            const hasErrors = errors.length > 0;
            const status = hasErrors ? 'ERROR' : isDuplicate ? 'DUPLICATE' : 'NEW';

            if (status === 'NEW') newCount++;
            else if (status === 'DUPLICATE') dupCount++;
            else errCount++;

            records.push({
                index: i,
                name: studentName || `طالب #${i + 1}`,
                status,
                errors,
                details: {
                    grade_code: s.grade_code,
                    gradeName: grade?.dictionary?.defaultName || s.grade_code,
                    section: sectionName,
                    gradeId: grade?.id,
                    sectionId,
                    isDuplicate,
                    parent: s.parent ? { name: parentName, phone: s.parent.phone } : null,
                },
            });
        }

        // Save session
        const session = await this.prisma.importSession.create({
            data: {
                schoolId: school.id,
                platformUserId: platformUser.id,
                importType: 'STUDENTS',
                status: 'PREVIEW',
                originalJson: JSON.stringify(dto),
                previewResult: JSON.stringify(records),
                totalRecords: dto.students.length,
                newRecords: newCount,
                duplicateRecords: dupCount,
                errorRecords: errCount,
            },
        });

        return {
            importUuid: session.uuid,
            summary: {
                total: dto.students.length,
                new: newCount,
                duplicate: dupCount,
                errors: errCount,
            },
            records,
        };
    }

    // ─── Preview Teachers ───────────────────────────────────────

    async previewTeachers(schoolUuid: string, dto: PreviewTeachersImportDto, platformUserUuid: string) {
        if (dto._schema !== 'asas_teachers_import_v1') {
            throw new BadRequestException('INVALID_SCHEMA_VERSION');
        }

        const school = await this.resolveSchool(schoolUuid);
        const platformUser = await this.resolvePlatformUser(platformUserUuid);
        await this.getCurrentYear(school.id);

        // Load school structure
        const schoolGrades = await this.prisma.schoolGrade.findMany({
            where: { schoolId: school.id, isActive: true, isDeleted: false },
            include: {
                dictionary: true,
                sections: { where: { isActive: true, isDeleted: false } },
            },
        });

        // Load subjects with dictionary
        const subjects = await this.prisma.subject.findMany({
            where: { schoolId: school.id, isActive: true, isDeleted: false },
            include: {
                dictionary: true,
                grade: { include: { dictionary: true } },
                subjectSections: {
                    include: {
                        section: true,
                        teachers: { where: { role: 'PRIMARY', isDeleted: false } },
                    },
                },
            },
        });

        // Build lookup: SubjectDictionary.code → Subject
        const subjectByDictCode = new Map<string, typeof subjects[0]>();
        for (const subj of subjects) {
            if (subj.dictionary?.code) {
                subjectByDictCode.set(subj.dictionary.code, subj);
            }
        }

        // Build grade lookup
        const gradeByDictId = new Map<number, typeof schoolGrades[0]>();
        for (const g of schoolGrades) {
            if (g.dictionaryId) {
                gradeByDictId.set(g.dictionaryId, g);
            }
        }

        // Track phones in file for in-file duplicate detection
        const phonesInFile = new Map<string, number>();

        const records: RecordResult[] = [];
        let newCount = 0, dupCount = 0, errCount = 0;

        for (let i = 0; i < dto.teachers.length; i++) {
            const t = dto.teachers[i];
            const errors: string[] = [];
            let isDuplicate = false;

            // ─── Normalize: اسم المعلم ──────────────────────
            const teacherName = normalizeImportName(t, 'teacher_name');
            if (!teacherName || teacherName.length < 1) {
                errors.push('اسم المعلم مطلوب (teacher_name أو first_name على الأقل)');
            } else if (teacherName.length > PERSON.NAME_MAX) {
                errors.push(`اسم المعلم يجب ألا يتجاوز ${PERSON.NAME_MAX} حرف`);
            }

            // Check in-file duplicate by phone
            if (t.phone) {
                if (phonesInFile.has(t.phone)) {
                    errors.push(`المعلم مكرر في الملف (سطر ${phonesInFile.get(t.phone)! + 1})`);
                } else {
                    phonesInFile.set(t.phone, i);
                }

                // Check existing teacher in school
                const existingTeacher = await this.prisma.user.findFirst({
                    where: {
                        phone: t.phone,
                        userType: 'TEACHER',
                        schoolId: school.id,
                        isDeleted: false,
                    },
                });
                if (existingTeacher) {
                    isDuplicate = true;
                }
            }

            // Validate assignments
            const assignmentResults: any[] = [];
            if (t.assignments) {
                for (const assignment of t.assignments) {
                    const subject = subjectByDictCode.get(assignment.subject_code);
                    if (!subject) {
                        errors.push(`كود المادة "${assignment.subject_code}" غير موجود في القاموس أو غير مفعل في المدرسة`);
                        continue;
                    }

                    // Resolve sections
                    const grade = gradeByDictId.get(subject.grade.dictionaryId!);
                    if (!grade) {
                        errors.push(`الصف المرتبط بالمادة "${assignment.subject_code}" غير مفعل في المدرسة`);
                        continue;
                    }

                    const normalizedSections = normalizeAssignmentSections(assignment);
                    const targetSections = normalizedSections.length > 0
                        ? normalizedSections
                        : grade.sections.map(s => s.name); // DEC-ADM-091-06: all sections

                    for (const secName of targetSections) {
                        const section = grade.sections.find(
                            s => s.name === secName,
                        );
                        if (!section) {
                            errors.push(`الشعبة "${secName}" غير موجودة في الصف "${grade.displayName}"`);
                            continue;
                        }

                        // Check assignment conflict
                        const subjectSection = subject.subjectSections.find(
                            ss => ss.sectionId === section.id,
                        );
                        const assignmentRole = assignment.role || 'PRIMARY';
                        if (subjectSection) {
                            const existingTeacher = subjectSection.teachers.find(t => t.role === assignmentRole);
                            if (existingTeacher) {
                                errors.push(`المادة "${subject.displayName}" في الشعبة "${secName}" مسندة لمعلم آخر (${assignmentRole})`);
                                continue;
                            }
                        }

                        assignmentResults.push({
                            subject_code: assignment.subject_code,
                            subject_name: subject.displayName,
                            section: secName,
                            role: assignmentRole,
                            subjectId: subject.id,
                            sectionId: section.id,
                            gradeId: grade.id,
                        });
                    }
                }
            }

            const hasAssignmentErrors = errors.length > 0;
            const status = hasAssignmentErrors ? 'ERROR' : isDuplicate ? 'DUPLICATE' : 'NEW';

            if (status === 'NEW') newCount++;
            else if (status === 'DUPLICATE') dupCount++;
            else errCount++;

            records.push({
                index: i,
                name: teacherName || `معلم #${i + 1}`,
                status,
                errors,
                details: {
                    phone: t.phone,
                    isDuplicate,
                    assignments: assignmentResults,
                },
            });
        }

        // Save session
        const session = await this.prisma.importSession.create({
            data: {
                schoolId: school.id,
                platformUserId: platformUser.id,
                importType: 'TEACHERS',
                status: 'PREVIEW',
                originalJson: JSON.stringify(dto),
                previewResult: JSON.stringify(records),
                totalRecords: dto.teachers.length,
                newRecords: newCount,
                duplicateRecords: dupCount,
                errorRecords: errCount,
            },
        });

        return {
            importUuid: session.uuid,
            summary: {
                total: dto.teachers.length,
                new: newCount,
                duplicate: dupCount,
                errors: errCount,
            },
            records,
        };
    }

    // ─── Get Import Preview ─────────────────────────────────────

    async getImportPreview(schoolUuid: string, importUuid: string) {
        const { session } = await this.resolveImportSession(schoolUuid, importUuid);

        return {
            importUuid: session.uuid,
            importType: session.importType,
            status: session.status,
            summary: {
                total: session.totalRecords,
                new: session.newRecords,
                duplicate: session.duplicateRecords,
                errors: session.errorRecords,
                created: session.createdRecords,
                failed: session.failedRecords,
            },
            records: session.previewResult ? JSON.parse(session.previewResult) : [],
        };
    }

    // ─── Execute Import ─────────────────────────────────────────

    async executeImport(schoolUuid: string, importUuid: string) {
        const { school, session } = await this.resolveImportSession(schoolUuid, importUuid);

        if (session.status !== 'PREVIEW') {
            throw new BadRequestException('IMPORT_ALREADY_EXECUTED');
        }

        // Mark as executing
        await this.prisma.importSession.update({
            where: { id: session.id },
            data: { status: 'EXECUTING', startedAt: new Date() },
        });

        const originalData = JSON.parse(session.originalJson!);
        const previewRecords: RecordResult[] = JSON.parse(session.previewResult!);
        const credentials: CredentialEntry[] = [];
        let createdCount = 0;
        let failedCount = 0;

        if (session.importType === 'STUDENTS') {
            const currentYear = await this.getCurrentYear(school.id);

            for (let i = 0; i < previewRecords.length; i++) {
                const record = previewRecords[i];
                if (record.status !== 'NEW') continue;

                const studentData = originalData.students[i];
                try {
                    await this.createStudentInTransaction(
                        school, studentData, record.details, currentYear.id, credentials,
                    );
                    record.status = 'NEW'; // remains new = success
                    createdCount++;
                } catch (err: any) {
                    record.status = 'ERROR';
                    const errMsg = err.message || 'Unknown error';
                    record.errors.push(`فشل الإنشاء: ${errMsg}`);
                    failedCount++;
                    this.logger.error(
                        `[ImportExecute] Student #${i} "${record.name}" failed: ${errMsg}`,
                        err.stack,
                    );
                    // Log Prisma-specific details if available
                    if (err.code) {
                        this.logger.error(
                            `[ImportExecute] Prisma error code: ${err.code}, meta: ${JSON.stringify(err.meta)}`,
                        );
                    }
                }
            }

            if (createdCount > 0) {
                await markDirtySchoolTermBySchoolYearAfterCommit(
                    this.prisma,
                    school.id,
                    currentYear.id,
                    'STUDENT_BULK_IMPORT',
                );
            }
        } else if (session.importType === 'TEACHERS') {
            for (let i = 0; i < previewRecords.length; i++) {
                const record = previewRecords[i];
                if (record.status === 'ERROR') continue;

                const teacherData = originalData.teachers[i];
                try {
                    await this.createTeacherInTransaction(
                        school, teacherData, record, credentials,
                    );
                    createdCount++;
                } catch (err: any) {
                    record.status = 'ERROR';
                    record.errors.push(`فشل الإنشاء: ${err.message}`);
                    failedCount++;
                }
            }
        }

        this.logger.log(
            `[ImportExecute] Import ${session.uuid} completed: created=${createdCount}, failed=${failedCount}, total=${previewRecords.length}`,
        );

        const completedAt = new Date();
        const encryptedCredentials =
            credentials.length > 0
                ? this.credentialsCrypto.encrypt(credentials, school.id, session.uuid)
                : null;

        // Update session (SEC-IMP-01: تشفير AES-256-GCM قبل التخزين + TTL 24h)
        await this.prisma.importSession.update({
            where: { id: session.id },
            data: {
                status: 'COMPLETED',
                completedAt,
                createdRecords: createdCount,
                failedRecords: failedCount,
                previewResult: JSON.stringify(previewRecords),
                credentialsJson: encryptedCredentials,
            },
        });

        return {
            importUuid: session.uuid,
            status: 'COMPLETED',
            created: createdCount,
            failed: failedCount,
            credentials,
        };
    }

    private async createStudentInTransaction(
        school: any, studentData: any, details: any, yearId: number,
        credentials: CredentialEntry[],
    ) {
        // ─ Normalize: استخدم الاسم الموحّد من preview details
        const studentName = normalizeImportName(studentData, 'student_name') || details.name;
        const parentName = details.parent?.name || normalizeImportName(studentData.parent, 'name');
        const needsParent = !!(studentData.parent && parentName);

        // ─ SRS-SCH-NUM-001: حجز الأرقام في معاملة قصيرة مستقلة قبل معاملة السجل،
        //   حتى لا يبقى صف البادئة مقفلاً أثناء bcrypt وبقية خطوات الإنشاء.
        //   رقم ولي الأمر يُحجز فقط إذا لم يكن موجوداً مسبقاً (لتقليل الفجوات).
        const parentExistsBefore = needsParent
            ? await this.prisma.user.findFirst({
                where: {
                    phone: studentData.parent.phone,
                    userType: 'PARENT',
                    schoolId: school.id,
                    isDeleted: false,
                },
                select: { id: true },
            })
            : null;
        const reserveParentCode = needsParent && !parentExistsBefore;
        const [code, reservedParentCode] = await this.prisma.$transaction((tx) =>
            this.userCodeGenerator.allocateCodes(reserveParentCode ? 2 : 1, tx),
        );

        const password = this.generateImportPassword('STUDENT');
        const passwordHash = await bcrypt.hash(password, 10);

        await this.prisma.$transaction(async (tx) => {
            // Create user
            const user = await tx.user.create({
                data: {
                    schoolId: school.id,
                    userType: 'STUDENT',
                    code,
                    name: studentName,
                    displayName: studentName,
                    gender: studentData.gender,
                    phone: studentData.phone || null,
                    passwordHash,
                    mustChangePassword: true,
                    isActive: true,
                },
            });

            // Create student profile
            await tx.student.create({
                data: {
                    userId: user.id,
                    birthDate: studentData.birth_date
                        ? new Date(studentData.birth_date)
                        : null,
                },
            });

            // Create enrollment
            await tx.studentEnrollment.create({
                data: {
                    studentId: user.id,
                    yearId,
                    gradeId: details.gradeId,
                    sectionId: details.sectionId,
                    status: 'ACTIVE',
                    isCurrent: true,
                    joinedAt: new Date(),
                },
            });

            // إنشاء فترة تجربة للطالب الجديد (إن كان نظام الاشتراك مفعّلاً + التجربة مفعّلة)
            await this.trialService.createTrialForNewStudentTx(tx, school.id, user.id, new Date());

            // Create parent if provided
            if (needsParent) {
                let parentUserId: number;

                // Check if parent already exists by phone
                const existingParent = await tx.user.findFirst({
                    where: {
                        phone: studentData.parent.phone,
                        userType: 'PARENT',
                        schoolId: school.id,
                        isDeleted: false,
                    },
                });

                if (existingParent) {
                    parentUserId = existingParent.id;
                    const existingCred = credentials.find(
                        (c) => c.role === 'PARENT' && c.phone === studentData.parent.phone
                    );
                    if (existingCred) {
                        if (!existingCred.studentNames) {
                            existingCred.studentNames = [];
                        }
                        if (!existingCred.studentNames.includes(studentName)) {
                            existingCred.studentNames.push(studentName);
                        }
                    } else {
                        credentials.push({
                            name: parentName,
                            schoolNumber: existingParent.code,
                            password: '*****',
                            role: 'PARENT',
                            phone: studentData.parent.phone,
                            studentNames: [studentName],
                        });
                    }
                } else {
                    // Create parent — الرقم محجوز مسبقاً؛ وإن لم يُحجز (حالة نادرة: حُذف ولي الأمر
                    // الموجود بين الفحص والمعاملة) يُحجز هنا داخل المعاملة
                    const parentCode =
                        reservedParentCode ??
                        (await this.userCodeGenerator.generateUserCode(tx, 'PARENT'));
                    const parentPassword = this.generateImportPassword('PARENT');
                    const parentHash = await bcrypt.hash(parentPassword, 10);

                    const parentUser = await tx.user.create({
                        data: {
                            schoolId: school.id,
                            userType: 'PARENT',
                            code: parentCode,
                            name: parentName,
                            displayName: parentName,
                            gender: studentData.parent.gender || null,
                            phone: studentData.parent.phone,
                            passwordHash: parentHash,
                            mustChangePassword: true,
                            isActive: true,
                        },
                    });

                    await tx.parent.create({
                        data: { userId: parentUser.id },
                    });

                    parentUserId = parentUser.id;

                    credentials.push({
                        name: parentName,
                        schoolNumber: parentCode,
                        password: parentPassword,
                        role: 'PARENT',
                        phone: studentData.parent.phone,
                        studentNames: [studentName],
                    });
                }

                // Link parent to student
                await tx.parentStudent.create({
                    data: { parentId: parentUserId, studentId: user.id },
                });
            }

            credentials.push({
                name: studentName,
                schoolNumber: code,
                password,
                role: 'STUDENT',
                phone: studentData.phone || null,
            });
        });
    }

    private async createTeacherInTransaction(
        school: any, teacherData: any, record: RecordResult,
        credentials: CredentialEntry[],
    ) {
        // ─ Normalize: استخدم الاسم الموحّد من record
        const teacherName = record.name;

        // ─ SRS-SCH-NUM-001: حجز رقم المعلم الجديد في معاملة قصيرة مستقلة قبل معاملة السجل
        const isNewTeacher = !record.details.isDuplicate;
        const code = isNewTeacher
            ? await this.prisma.$transaction((tx) =>
                this.userCodeGenerator.generateUserCode(tx, 'TEACHER'),
            )
            : null;
        const password = code !== null ? this.generateImportPassword('TEACHER') : null;
        const passwordHash = password !== null ? await bcrypt.hash(password, 10) : null;

        await this.prisma.$transaction(async (tx) => {
            let teacherUserId: number;

            if (!isNewTeacher) {
                // Find existing teacher — don't create account
                const existing = await tx.user.findFirst({
                    where: {
                        phone: teacherData.phone,
                        userType: 'TEACHER',
                        schoolId: school.id,
                        isDeleted: false,
                    },
                });
                if (!existing) throw new Error('DUPLICATE_TEACHER_NOT_FOUND');
                teacherUserId = existing.id;
            } else {
                // Create new teacher (الرقم وكلمة المرور مُجهّزان قبل المعاملة)
                const user = await tx.user.create({
                    data: {
                        schoolId: school.id,
                        userType: 'TEACHER',
                        code: code!,
                        name: teacherName,
                        displayName: teacherName,
                        gender: teacherData.gender,
                        phone: teacherData.phone || null,
                        passwordHash: passwordHash!,
                        mustChangePassword: true,
                        isActive: true,
                    },
                });

                await tx.teacher.create({
                    data: {
                        userId: user.id,
                        specialization: teacherData.specialization || null,
                    },
                });

                // Create extra permissions with defaults
                await tx.teacherExtraPermission.create({
                    data: { teacherId: user.id },
                });

                teacherUserId = user.id;

                const subjectsList: string[] = [];
                if (record.details.assignments) {
                    for (const a of record.details.assignments) {
                        if (a.subject_name && !subjectsList.includes(a.subject_name)) {
                            subjectsList.push(a.subject_name);
                        }
                    }
                }

                credentials.push({
                    name: teacherName,
                    schoolNumber: code!,
                    password: password!,
                    role: 'TEACHER',
                    phone: teacherData.phone || null,
                    subjects: subjectsList,
                });
            }

            // Create assignments (using role from preview)
            if (record.details.assignments) {
                for (const assignment of record.details.assignments) {
                    // Find or create SubjectSection
                    let subjectSection = await tx.subjectSection.findFirst({
                        where: {
                            subjectId: assignment.subjectId,
                            sectionId: assignment.sectionId,
                        },
                    });

                    if (!subjectSection) {
                        subjectSection = await tx.subjectSection.create({
                            data: {
                                subjectId: assignment.subjectId,
                                sectionId: assignment.sectionId,
                            },
                        });
                    }

                    // Create teacher assignment
                    const existingAssignment = await tx.subjectSectionTeacher.findFirst({
                        where: {
                            subjectSectionId: subjectSection.id,
                            teacherId: teacherUserId,
                        },
                    });

                    if (!existingAssignment) {
                        await tx.subjectSectionTeacher.create({
                            data: {
                                subjectSectionId: subjectSection.id,
                                teacherId: teacherUserId,
                                role: assignment.role || 'PRIMARY',
                            },
                        });
                    }
                }
            }
        });
    }

    // ─── Get Credentials (SEC-IMP-01: تشفير AES-256-GCM + TTL 24h) ─

    async getCredentials(schoolUuid: string, importUuid: string) {
        const { school, session } = await this.resolveImportSession(schoolUuid, importUuid);

        if (session.status !== 'COMPLETED') {
            throw new BadRequestException('IMPORT_NOT_COMPLETED');
        }

        if (!session.credentialsJson) {
            throw new GoneException('IMPORT_CREDENTIALS_EXPIRED');
        }

        if (this.isCredentialsExpired(session)) {
            await this.prisma.importSession.update({
                where: { id: session.id },
                data: { credentialsJson: null },
            });
            throw new GoneException('IMPORT_CREDENTIALS_EXPIRED');
        }

        if (!this.credentialsCrypto.isEncryptedEnvelope(session.credentialsJson)) {
            this.logger.warn(
                `[ImportCredentials] Purging legacy unencrypted credentials for session ${session.uuid}`,
            );
            await this.prisma.importSession.update({
                where: { id: session.id },
                data: { credentialsJson: null },
            });
            throw new GoneException('IMPORT_CREDENTIALS_EXPIRED');
        }

        let credentials: CredentialEntry[];
        try {
            const parsed = this.credentialsCrypto.decrypt<CredentialEntry[]>(
                session.credentialsJson,
                school.id,
                session.uuid,
            );
            if (!Array.isArray(parsed)) {
                throw new Error('INVALID_CREDENTIALS_PAYLOAD');
            }
            credentials = parsed;
        } catch (err) {
            this.logger.error(
                `[ImportCredentials] Failed to decrypt credentials for session ${session.uuid}: ${err instanceof Error ? err.message : 'decrypt_error'}`,
            );
            throw new InternalServerErrorException('IMPORT_CREDENTIALS_DECRYPT_FAILED');
        }

        const anchor = session.completedAt ?? session.createdAt;
        const expiresAt = new Date(
            anchor.getTime() + this.getCredentialsTtlHours() * 60 * 60 * 1000,
        ).toISOString();

        return {
            importUuid: session.uuid,
            importType: session.importType,
            credentials,
            expiresAt,
        };
    }

    // ─── Scheduled Purge (SEC-IMP-01) ──────────────────────────

    @Cron('25 * * * *')
    async handleScheduledCredentialsCleanup(): Promise<void> {
        try {
            await this.purgeExpiredCredentials();
        } catch (err) {
            this.logger.error(
                `Scheduled import credentials cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    async purgeExpiredCredentials(
        options: { ttlHours?: number } = {},
    ): Promise<{ purgedCount: number; skippedDueToLock: boolean }> {
        const rawTtl = options.ttlHours ?? this.getCredentialsTtlHours();
        const ttlHours =
            Number.isInteger(rawTtl) &&
            rawTtl >= MIN_IMPORT_CREDENTIALS_TTL_HOURS &&
            rawTtl <= MAX_IMPORT_CREDENTIALS_TTL_HOURS
                ? rawTtl
                : DEFAULT_IMPORT_CREDENTIALS_TTL_HOURS;

        const result = await this.prisma.$transaction(async (tx) => {
            const lockRows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
                SELECT pg_try_advisory_xact_lock(hashtext('asas:import_sessions_credentials_cleanup')) AS "acquired"
            `;
            if (!lockRows[0]?.acquired) {
                return { purgedCount: 0, skippedDueToLock: true };
            }

            const purgedCount = await tx.$executeRaw`
                UPDATE "import_sessions"
                SET "credentials_json" = NULL, "updated_at" = NOW()
                WHERE "credentials_json" IS NOT NULL
                  AND (
                    COALESCE("completed_at", "created_at") < NOW() - (${ttlHours}::int * INTERVAL '1 hour')
                    OR "credentials_json" NOT LIKE 'enc:v1:%'
                  )
            `;

            return { purgedCount: Number(purgedCount), skippedDueToLock: false };
        });

        if (result.purgedCount > 0) {
            this.logger.log(
                `[ImportCredentials] Purged ${result.purgedCount} expired/legacy credential payload(s)`,
            );
        }

        return result;
    }
}
