// src/school/manager/students/students.service.ts
import {
    Injectable, NotFoundException, BadRequestException,
    ForbiddenException, ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../prisma/prisma.service';
import {
    CreateStudentDto, UpdateStudentDto,
    SectionTransferDto, GradeTransferDto,
    DropEnrollmentDto, ReEnrollDto, ResetPasswordDto,
    DeleteStudentDto,
} from './dto/students.dto';
import { SubscriptionTrialService } from '../../common/subscription/subscription-trial.service';
import { UserCodeGeneratorService } from '../../../common/user-code/user-code-generator.service';
import { generateReadablePassword } from '../common/password-generator.util';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';
import { PERSON } from '../../../shared/validation/person';
import {
    markDirtySchoolTermByStudentAfterCommit,
    markDirtySchoolTermBySchoolYearAfterCommit,
} from '../../../supervision/reporting/helpers/dirty-snapshot.helper';

export type StudentDeleteTier =
    | 'BLOCKED_ACTIVE_PAID'
    | 'REQUIRES_CONFIRMATION'
    | 'SAFE_DIRECT';

export interface StudentDeletePreview {
    tier: StudentDeleteTier;
    canDelete: boolean;
    requiresConfirmation: boolean;
    blockReason: string | null;
    studentUuid: string;
    studentName: string;
    studentCode: number | null;
    hasLoggedIn: boolean;
    lastLoginAt: Date | null;
    completedLessonsCount: number;
    quizResultsCount: number;
    answersCount: number;
    linkedParentsCount: number;
    hasActivePaidSubscription: boolean;
    activePaidExpiresAt: Date | null;
    hasPastPaidCode: boolean;
    activeTrialExpiresAt: Date | null;
}

@Injectable()
export class StudentsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly trialService: SubscriptionTrialService,
        private readonly userCodeGenerator: UserCodeGeneratorService,
    ) { }

    // ─── Helpers ────────────────────────────────────────────────

    private async findStudentByUuid(uuid: string, schoolId: number) {
        const user = await this.prisma.user.findFirst({
            where: { uuid, userType: 'STUDENT', isDeleted: false, schoolId },
            select: { id: true, uuid: true, code: true, isActive: true },
        });
        if (!user) throw new NotFoundException('STUDENT_NOT_FOUND');
        return user;
    }

    private async getCurrentYear(schoolId: number) {
        const year = await this.prisma.year.findFirst({
            where: { schoolId, isCurrent: true, isDeleted: false },
        });
        if (!year) throw new BadRequestException('NO_CURRENT_YEAR');
        return year;
    }

    private async getActiveEnrollment(studentId: number) {
        const enrollment = await this.prisma.studentEnrollment.findFirst({
            where: { studentId, isCurrent: true, isDeleted: false },
        });
        if (!enrollment) throw new BadRequestException('NO_ACTIVE_ENROLLMENT');
        return enrollment;
    }

    private async validateGradeSection(gradeId: number, sectionId: number, schoolId: number) {
        const grade = await this.prisma.schoolGrade.findFirst({
            where: { id: gradeId, schoolId, isActive: true, isDeleted: false },
        });
        if (!grade) throw new NotFoundException('GRADE_NOT_FOUND');

        const section = await this.prisma.section.findFirst({
            where: { id: sectionId, gradeId, isActive: true, isDeleted: false },
        });
        if (!section) throw new NotFoundException('SECTION_NOT_FOUND');

        return { grade, section };
    }

    // ─── SRS-STU-01: List Students ──────────────────────────────

    static readonly DEFAULT_PAGE_SIZE = 20;
    static readonly MAX_PAGE_SIZE = 100;
    private static readonly MAX_INT32 = 2147483647;

    /**
     * تطبيع معاملات الترقيم (page/limit) بحيث تعود القيم غير الصحيحة أو ≤ 0
     * إلى الافتراضي (page = 1, limit = 20) مع قص limit إلى السقف الأقصى (100).
     */
    static normalizePaging(rawPage?: number, rawLimit?: number) {
        const page = Number.isInteger(rawPage) && rawPage! >= 1 ? rawPage! : 1;
        const limit = Number.isInteger(rawLimit) && rawLimit! >= 1
            ? Math.min(rawLimit!, StudentsService.MAX_PAGE_SIZE)
            : StudentsService.DEFAULT_PAGE_SIZE;
        return { page, limit, skip: (page - 1) * limit };
    }

    /** يُبقي الأعداد الصحيحة الموجبة ضمن نطاق INT4 فقط وإلا يرجع undefined. */
    private static normalizePositiveInt(value?: number): number | undefined {
        return Number.isInteger(value) && value! >= 1 && value! <= StudentsService.MAX_INT32
            ? value
            : undefined;
    }

    async listStudents(
        schoolId: number,
        query: {
            gradeId?: number;
            sectionId?: number;
            yearId?: number;
            search?: string;
            page?: number;
            limit?: number;
        },
    ) {
        const { page, limit, skip } = StudentsService.normalizePaging(
            query.page,
            query.limit,
        );
        const gradeId = StudentsService.normalizePositiveInt(query.gradeId);
        const sectionId = StudentsService.normalizePositiveInt(query.sectionId);
        const yearId = StudentsService.normalizePositiveInt(query.yearId);

        const yearFilter = yearId
            ? { yearId }
            : { year: { isCurrent: true, isDeleted: false } };

        const trimmedSearch = query.search?.trim();
        const parsedCode =
            trimmedSearch && /^\d+$/.test(trimmedSearch) ? Number(trimmedSearch) : undefined;
        const validCode = StudentsService.normalizePositiveInt(parsedCode);

        const searchFilter = trimmedSearch
            ? {
                student: {
                    user: {
                        schoolId,
                        isDeleted: false,
                        OR: [
                            { name: { contains: trimmedSearch, mode: 'insensitive' as const } },
                            ...(validCode !== undefined ? [{ code: validCode }] : []),
                        ],
                    },
                },
            }
            : { student: { user: { schoolId, isDeleted: false } } };

        const where = {
            isDeleted: false,
            ...yearFilter,
            ...(gradeId !== undefined ? { gradeId } : {}),
            ...(sectionId !== undefined ? { sectionId } : {}),
            ...searchFilter,
        };

        const [data, total] = await Promise.all([
            this.prisma.studentEnrollment.findMany({
                where,
                include: {
                    student: {
                        include: {
                            user: {
                                select: {
                                    uuid: true, name: true, displayName: true,
                                    code: true, phone: true, isActive: true, updatedAt: true,
                                },
                            },
                        },
                    },
                    grade: { select: { id: true, displayName: true, sortOrder: true } },
                    section: { select: { id: true, name: true, orderIndex: true } },
                },
                orderBy: [
                    { grade: { sortOrder: 'asc' } },
                    { section: { orderIndex: 'asc' } },
                    { student: { user: { name: 'asc' } } },
                    { id: 'asc' },
                ],
                skip,
                take: limit,
            }),
            this.prisma.studentEnrollment.count({ where }),
        ]);

        return {
            data: data.map((e) => ({
                id: e.student.user.uuid,
                uuid: e.student.user.uuid,
                name: e.student.user.name,
                displayName: e.student.user.displayName,
                code: e.student.user.code,
                isActive: e.student.user.isActive,
                gradeName: e.grade.displayName,
                sectionName: e.section.name,
                gradeId: e.gradeId,
                sectionId: e.sectionId,
                enrollmentId: e.id,
                enrollmentStatus: e.status,
                isCurrent: e.isCurrent,
                updatedAt: e.student.user.updatedAt,
            })),
            meta: { total, page, limit },
        };
    }

    // ─── SRS-STU-02: Create Student ─────────────────────────────

    async createStudent(schoolId: number, dto: CreateStudentDto) {
        const currentYear = await this.getCurrentYear(schoolId);
        await this.validateGradeSection(dto.gradeId, dto.sectionId, schoolId);

        // schoolCode ما زال ضمن الاستجابة الحالية (يُحذف من واجهات المشاركة في المرحلة 3)
        const school = await this.prisma.school.findUniqueOrThrow({
            where: { id: schoolId },
            select: { schoolCode: true },
        });

        const normalizedPassword = normalizePasswordInput(dto.password);
        if (normalizedPassword.length < PERSON.PASSWORD_MIN) {
            throw new BadRequestException(
                `كلمة المرور يجب أن تتكون من ${PERSON.PASSWORD_MIN} خانات على الأقل`,
            );
        }
        const passwordHash = await bcrypt.hash(normalizedPassword, 10);

        const result = await this.prisma.$transaction(async (tx) => {
            // Step 1: الرقم المدرسي الموحد (SRS-SCH-NUM-001)
            const code = await this.userCodeGenerator.generateUserCode(tx, 'STUDENT');

            // Step 2: Create user
            const user = await tx.user.create({
                data: {
                    schoolId,
                    userType: 'STUDENT',
                    code,
                    name: dto.name,
                    displayName: dto.name,
                    gender: dto.gender,
                    phone: dto.phone,
                    province: dto.province,
                    district: dto.district,
                    addressArea: dto.addressArea,
                    passwordHash,
                    mustChangePassword: true,
                    isActive: true,
                },
            });

            // Step 3: Create student profile
            await tx.student.create({
                data: {
                    userId: user.id,
                    birthDate: dto.birthDate ? new Date(dto.birthDate) : null,
                },
            });

            // Step 4: Create enrollment
            await tx.studentEnrollment.create({
                data: {
                    studentId: user.id,
                    yearId: currentYear.id,
                    gradeId: dto.gradeId,
                    sectionId: dto.sectionId,
                    status: 'ACTIVE',
                    isCurrent: true,
                    joinedAt: new Date(),
                },
            });

            // Step 5: Link parent (optional)
            if (dto.parentId) {
                const parent = await tx.parent.findFirst({
                    where: { userId: dto.parentId, user: { schoolId, isDeleted: false } },
                });
                if (!parent) throw new NotFoundException('PARENT_NOT_FOUND');

                await tx.parentStudent.create({
                    data: { parentId: dto.parentId, studentId: user.id },
                });
            }

            // Step 6: إنشاء فترة تجربة للطالب الجديد (إن كان نظام الاشتراك مفعّلاً + التجربة مفعّلة)
            await this.trialService.createTrialForNewStudentTx(tx, schoolId, user.id, new Date());

            return user;
        });

        await markDirtySchoolTermBySchoolYearAfterCommit(
            this.prisma,
            schoolId,
            currentYear.id,
            'STUDENT_CREATED',
        );

        // Return with credentials (SRS §6.5)
        return {
            student: {
                uuid: result.uuid,
                name: result.name,
                code: result.code,
            },
            credentials: {
                schoolCode: school.schoolCode,
                studentCode: result.code,
                password: normalizedPassword,
            },
        };
    }

    // ─── SRS-STU-03: Student Profile ────────────────────────────

    async getStudentProfile(uuid: string, schoolId: number) {
        const user = await this.prisma.user.findFirst({
            where: { uuid, userType: 'STUDENT', isDeleted: false, schoolId },
            select: {
                uuid: true, name: true, displayName: true, code: true, gender: true,
                phone: true, email: true, province: true, district: true,
                addressArea: true, addressDetails: true,
                isActive: true, lastLoginAt: true, createdAt: true, updatedAt: true,
                student: {
                    select: {
                        birthDate: true,
                        externalSchoolName: true, // URS-REG-005 — عرض فقط
                        enrollments: {
                            where: { isDeleted: false, isCurrent: true },
                            include: {
                                grade: { select: { id: true, displayName: true } },
                                section: { select: { id: true, name: true } },
                                year: { select: { id: true, name: true } },
                            },
                        },
                        parentLinks: {
                            where: {
                                isDeleted: false,
                                parent: { user: { isDeleted: false } },
                            },
                            include: {
                                parent: {
                                    include: {
                                        user: { select: { uuid: true, name: true, phone: true } },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!user) throw new NotFoundException('STUDENT_NOT_FOUND');

        const currentEnrollment = user.student?.enrollments?.[0] ?? null;

        return {
            uuid: user.uuid,
            name: user.name,
            displayName: user.displayName,
            code: user.code,
            gender: user.gender,
            isActive: user.isActive,
            phone: user.phone,
            email: user.email,
            birthDate: user.student?.birthDate,
            externalSchoolName: user.student?.externalSchoolName ?? null,
            province: user.province,
            district: user.district,
            addressArea: user.addressArea,
            addressDetails: user.addressDetails,
            lastLoginAt: user.lastLoginAt,
            hasLoggedIn: user.lastLoginAt !== null,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            currentEnrollment: currentEnrollment
                ? {
                    id: currentEnrollment.id,
                    gradeName: currentEnrollment.grade.displayName,
                    sectionName: currentEnrollment.section.name,
                    gradeId: currentEnrollment.gradeId,
                    sectionId: currentEnrollment.sectionId,
                    status: currentEnrollment.status,
                    isCurrent: currentEnrollment.isCurrent,
                    joinedAt: currentEnrollment.joinedAt,
                    yearName: currentEnrollment.year.name,
                }
                : null,
            parents: (user.student?.parentLinks ?? []).map((link) => ({
                uuid: link.parent.user.uuid,
                name: link.parent.user.name,
                phone: link.parent.user.phone,
            })),
        };
    }

    // ─── SRS-STU-04: Update Student ─────────────────────────────

    async updateStudent(uuid: string, schoolId: number, dto: UpdateStudentDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);

        const userData: Record<string, any> = {};
        if (dto.name !== undefined) userData.name = dto.name;
        if (dto.displayName !== undefined) userData.displayName = dto.displayName;
        if (dto.gender !== undefined) userData.gender = dto.gender;
        if (dto.phone !== undefined) userData.phone = dto.phone;
        if (dto.email !== undefined) userData.email = dto.email;
        if (dto.province !== undefined) userData.province = dto.province;
        if (dto.district !== undefined) userData.district = dto.district;
        if (dto.addressArea !== undefined) userData.addressArea = dto.addressArea;
        if (dto.addressDetails !== undefined) userData.addressDetails = dto.addressDetails;

        await this.prisma.$transaction(async (tx) => {
            if (Object.keys(userData).length > 0) {
                await tx.user.update({ where: { id: student.id }, data: userData });
            }
            if (dto.birthDate !== undefined) {
                await tx.student.update({
                    where: { userId: student.id },
                    data: { birthDate: dto.birthDate ? new Date(dto.birthDate) : null },
                });
            }
        });

        return this.getStudentProfile(uuid, schoolId);
    }

    // ─── SRS-STU-05: Section Transfer ──────────────────────────

    async transferSection(uuid: string, schoolId: number, dto: SectionTransferDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);
        const enrollment = await this.getActiveEnrollment(student.id);

        if (enrollment.sectionId === dto.newSectionId) {
            throw new BadRequestException('SAME_SECTION');
        }

        // Validate section belongs to same grade
        const section = await this.prisma.section.findFirst({
            where: {
                id: dto.newSectionId,
                gradeId: enrollment.gradeId,
                isActive: true,
                isDeleted: false,
            },
        });
        if (!section) throw new BadRequestException('SECTION_GRADE_MISMATCH');

        await this.prisma.studentEnrollment.update({
            where: { id: enrollment.id },
            data: { sectionId: dto.newSectionId },
        });
        await markDirtySchoolTermBySchoolYearAfterCommit(
            this.prisma,
            schoolId,
            enrollment.yearId,
            'STUDENT_TRANSFER_SECTION',
        );

        return this.getStudentProfile(uuid, schoolId);
    }

    // ─── SRS-STU-06: Grade Transfer ────────────────────────────

    async transferGrade(uuid: string, schoolId: number, dto: GradeTransferDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);
        const enrollment = await this.getActiveEnrollment(student.id);

        if (enrollment.gradeId === dto.newGradeId) {
            throw new BadRequestException('SAME_GRADE');
        }

        await this.validateGradeSection(dto.newGradeId, dto.newSectionId, schoolId);

        await this.prisma.studentEnrollment.update({
            where: { id: enrollment.id },
            data: { gradeId: dto.newGradeId, sectionId: dto.newSectionId },
        });
        await markDirtySchoolTermBySchoolYearAfterCommit(
            this.prisma,
            schoolId,
            enrollment.yearId,
            'STUDENT_TRANSFER_GRADE',
        );

        return this.getStudentProfile(uuid, schoolId);
    }

    // ─── SRS-STU-07: Drop Enrollment ──────────────────────────

    async dropEnrollment(uuid: string, schoolId: number, dto: DropEnrollmentDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);
        const enrollment = await this.getActiveEnrollment(student.id);

        await this.prisma.studentEnrollment.update({
            where: { id: enrollment.id },
            data: {
                status: dto.status,
                isCurrent: false,
                leftAt: new Date(),
            },
        });
        await markDirtySchoolTermBySchoolYearAfterCommit(
            this.prisma,
            schoolId,
            enrollment.yearId,
            'STUDENT_DROP_ENROLLMENT',
        );

        return { success: true, status: dto.status };
    }

    // ─── SRS-STU-08: Re-Enroll ────────────────────────────────

    async reEnroll(uuid: string, schoolId: number, dto: ReEnrollDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);
        const currentYear = await this.getCurrentYear(schoolId);

        // Check no active enrollment exists
        const existing = await this.prisma.studentEnrollment.findFirst({
            where: { studentId: student.id, isCurrent: true, isDeleted: false },
        });
        if (existing) throw new BadRequestException('ALREADY_ENROLLED');

        // Scenario A: Reuse existing non-current enrollment in current year (dropped or soft-deleted with deleted section)
        const previousInYear = await this.prisma.studentEnrollment.findFirst({
            where: {
                studentId: student.id,
                yearId: currentYear.id,
                isCurrent: false,
            },
            include: {
                grade: { select: { isActive: true, isDeleted: true } },
                section: { select: { isActive: true, isDeleted: true } },
            },
        });

        if (previousInYear) {
            const previousTargetValid =
                !previousInYear.isDeleted &&
                previousInYear.grade.isActive &&
                !previousInYear.grade.isDeleted &&
                previousInYear.section.isActive &&
                !previousInYear.section.isDeleted;

            if (dto.gradeId && dto.sectionId) {
                await this.validateGradeSection(dto.gradeId, dto.sectionId, schoolId);
                await this.prisma.studentEnrollment.update({
                    where: { id: previousInYear.id },
                    data: {
                        gradeId: dto.gradeId,
                        sectionId: dto.sectionId,
                        status: 'ACTIVE',
                        isCurrent: true,
                        isDeleted: false,
                        deletedAt: null,
                        leftAt: null,
                    },
                });
            } else if (previousTargetValid) {
                await this.prisma.studentEnrollment.update({
                    where: { id: previousInYear.id },
                    data: { status: 'ACTIVE', isCurrent: true, leftAt: null },
                });
            } else {
                // الصف أو الشعبة السابقة محذوفة أو موقوفة → يجب تحديد صف وشعبة جديدين
                throw new BadRequestException('GRADE_OR_SECTION_REQUIRED');
            }
        } else {
            // Scenario B: Create new enrollment
            if (!dto.gradeId || !dto.sectionId) {
                throw new BadRequestException('VALIDATION_ERROR');
            }
            await this.validateGradeSection(dto.gradeId, dto.sectionId, schoolId);

            // Check unique constraint
            const conflict = await this.prisma.studentEnrollment.findFirst({
                where: { studentId: student.id, yearId: currentYear.id },
            });
            if (conflict) throw new ConflictException('ENROLLMENT_CONFLICT');

            await this.prisma.studentEnrollment.create({
                data: {
                    studentId: student.id,
                    yearId: currentYear.id,
                    gradeId: dto.gradeId,
                    sectionId: dto.sectionId,
                    status: 'ACTIVE',
                    isCurrent: true,
                    joinedAt: new Date(),
                },
            });
        }

        await markDirtySchoolTermBySchoolYearAfterCommit(
            this.prisma,
            schoolId,
            currentYear.id,
            'STUDENT_REENROLL',
        );

        return this.getStudentProfile(uuid, schoolId);
    }

    // ─── SRS-STU-09: Toggle Active ────────────────────────────

    async toggleStudentActive(uuid: string, schoolId: number, isActive: boolean) {
        const student = await this.findStudentByUuid(uuid, schoolId);

        await this.prisma.user.update({
            where: { id: student.id },
            data: { isActive },
        });
        await markDirtySchoolTermByStudentAfterCommit(
            this.prisma,
            schoolId,
            student.id,
            'STUDENT_TOGGLE_ACTIVE',
        );

        return { uuid, isActive, updatedAt: new Date() };
    }

    // ─── SRS-STU-10: Reset Password ──────────────────────────

    async resetPassword(uuid: string, schoolId: number, dto?: ResetPasswordDto) {
        const student = await this.findStudentByUuid(uuid, schoolId);
        const trimmed = dto?.newPassword
            ? normalizePasswordInput(dto.newPassword)
            : undefined;
        const password = trimmed && trimmed.length > 0 ? trimmed : generateReadablePassword();
        const passwordHash = await bcrypt.hash(password, 10);

        await this.prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: student.id },
                data: { passwordHash, mustChangePassword: true },
            });
            await tx.authSession.updateMany({
                where: { userId: student.id, revokedAt: null },
                data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
            });
            // Audit M-02: تصفير pushToken لأجهزة الطالب فقط بعد سحب جلساته
            if (tx.userDevice && typeof tx.userDevice.updateMany === 'function') {
                await tx.userDevice.updateMany({
                    where: { userId: student.id, pushToken: { not: null } },
                    data: { pushToken: null },
                });
            }
        });

        const school = await this.prisma.school.findUniqueOrThrow({
            where: { id: schoolId },
            select: { schoolCode: true },
        });

        return {
            credentials: {
                schoolCode: school.schoolCode,
                studentCode: student.code,
                password,
            },
        };
    }

    // ─── SRS-STU-11: Get Credentials ─────────────────────────

    async getCredentials(uuid: string, schoolId: number) {
        const user = await this.prisma.user.findFirst({
            where: { uuid, userType: 'STUDENT', isDeleted: false, schoolId },
            select: { code: true, passwordHash: true },
        });
        if (!user) throw new NotFoundException('STUDENT_NOT_FOUND');

        const school = await this.prisma.school.findUniqueOrThrow({
            where: { id: schoolId },
            select: { schoolCode: true },
        });

        // Note: passwordHash cannot be reversed.
        // The plain password is only available at create/reset time.
        // This endpoint returns what we can: school_code + student_code.
        // For password, the admin must use reset-password (SRS-STU-10).
        return {
            schoolCode: school.schoolCode,
            studentCode: user.code,
            note: 'Password is not stored in plain text. Use reset-password to generate a new one.',
        };
    }

    // ─── Safe Student Soft Delete & Restore ──────────────────

    private async computeDeletePreview(
        db: PrismaService | Prisma.TransactionClient,
        student: {
            id: number;
            uuid: string;
            name: string;
            code: number | null;
            lastLoginAt: Date | null;
        },
        schoolId: number,
        now: Date,
    ): Promise<StudentDeletePreview> {
        const [
            activePaidPeriod,
            activeTrialPeriod,
            consumedCodesCount,
            quizResultsCount,
            completedLessonsCount,
            answersCount,
            linkedParentsCount,
        ] = await Promise.all([
            db.studentAccessPeriod.findFirst({
                where: {
                    schoolId,
                    studentUserId: student.id,
                    periodType: 'PAID',
                    endedEarlyAt: null,
                    expiresAt: { gt: now },
                },
                select: { id: true, expiresAt: true },
                orderBy: { expiresAt: 'desc' },
            }),
            db.studentAccessPeriod.findFirst({
                where: {
                    schoolId,
                    studentUserId: student.id,
                    periodType: 'TRIAL',
                    endedEarlyAt: null,
                    expiresAt: { gt: now },
                },
                select: { id: true, expiresAt: true },
                orderBy: { expiresAt: 'desc' },
            }),
            db.activationCode.count({
                where: { schoolId, consumedByUserId: student.id },
            }),
            db.studentLessonResult.count({
                where: { studentId: student.id, isDeleted: false },
            }),
            db.studentLessonProgress.count({
                where: { studentId: student.id, isDeleted: false },
            }),
            db.studentAnswer.count({
                where: { studentId: student.id, isDeleted: false },
            }),
            db.parentStudent.count({
                where: {
                    studentId: student.id,
                    isDeleted: false,
                    parent: { user: { isDeleted: false } },
                },
            }),
        ]);

        const hasActivePaidSubscription = activePaidPeriod !== null;
        const hasLoggedIn = student.lastLoginAt !== null;
        const hasPastPaidCode = consumedCodesCount > 0;
        const hasActivity =
            hasLoggedIn ||
            quizResultsCount > 0 ||
            completedLessonsCount > 0 ||
            answersCount > 0 ||
            hasPastPaidCode;

        let tier: StudentDeleteTier;
        if (hasActivePaidSubscription) {
            tier = 'BLOCKED_ACTIVE_PAID';
        } else if (hasActivity) {
            tier = 'REQUIRES_CONFIRMATION';
        } else {
            tier = 'SAFE_DIRECT';
        }

        return {
            tier,
            canDelete: tier !== 'BLOCKED_ACTIVE_PAID',
            requiresConfirmation: tier === 'REQUIRES_CONFIRMATION',
            blockReason:
                tier === 'BLOCKED_ACTIVE_PAID'
                    ? 'STUDENT_HAS_ACTIVE_PAID_SUBSCRIPTION'
                    : null,
            studentUuid: student.uuid,
            studentName: student.name,
            studentCode: student.code,
            hasLoggedIn,
            lastLoginAt: student.lastLoginAt,
            completedLessonsCount,
            quizResultsCount,
            answersCount,
            linkedParentsCount,
            hasActivePaidSubscription,
            activePaidExpiresAt: activePaidPeriod?.expiresAt ?? null,
            hasPastPaidCode,
            activeTrialExpiresAt: activeTrialPeriod?.expiresAt ?? null,
        };
    }

    async getDeletePreview(uuid: string, schoolId: number): Promise<StudentDeletePreview> {
        const student = await this.prisma.user.findFirst({
            where: { uuid, userType: 'STUDENT', isDeleted: false, schoolId },
            select: { id: true, uuid: true, name: true, code: true, lastLoginAt: true },
        });
        if (!student) throw new NotFoundException('STUDENT_NOT_FOUND');

        return this.computeDeletePreview(this.prisma, student, schoolId, new Date());
    }

    async deleteStudent(
        uuid: string,
        schoolId: number,
        actorUserUuid: string,
        dto: DeleteStudentDto = {},
    ) {
        if (!actorUserUuid) {
            throw new ForbiddenException('ACTOR_NOT_FOUND');
        }

        return this.prisma.$transaction(
            async (tx) => {
                const actor = await tx.user.findFirst({
                    where: { uuid: actorUserUuid, schoolId, isDeleted: false },
                    select: { id: true },
                });
                if (!actor) throw new ForbiddenException('ACTOR_NOT_FOUND');

                const initialStudent = await tx.user.findFirst({
                    where: { uuid, userType: 'STUDENT', isDeleted: false, schoolId },
                    select: { id: true },
                });
                if (!initialStudent) throw new NotFoundException('STUDENT_NOT_FOUND');

                // قفل تزامني مطابق لقفل الاشتراكات (schoolId, student.id)
                await tx.$executeRawUnsafe(
                    `SELECT pg_advisory_xact_lock($1::int4, $2::int4)`,
                    schoolId,
                    initialStudent.id,
                );

                // إعادة قراءة الطالب تحت القفل لمنع السباق (TOCTOU)
                const student = await tx.user.findFirst({
                    where: {
                        id: initialStudent.id,
                        userType: 'STUDENT',
                        isDeleted: false,
                        schoolId,
                    },
                    select: {
                        id: true,
                        uuid: true,
                        name: true,
                        code: true,
                        isActive: true,
                        lastLoginAt: true,
                    },
                });
                if (!student) throw new NotFoundException('STUDENT_NOT_FOUND');

                const now = new Date();
                const preview = await this.computeDeletePreview(tx, student, schoolId, now);

                if (preview.tier === 'BLOCKED_ACTIVE_PAID') {
                    throw new ConflictException('STUDENT_HAS_ACTIVE_PAID_SUBSCRIPTION');
                }
                if (preview.tier === 'REQUIRES_CONFIRMATION' && !dto.confirmWithActivity) {
                    throw new BadRequestException('DELETE_CONFIRMATION_REQUIRED');
                }

                // 1) جمع القيود وروابط أولياء الأمور والفترات التجريبية والأجهزة النشطة قبل التحديث لتسجيلها بدقة في AuditLog
                const [activeEnrollments, activeParentLinks, activeTrialPeriods, activeDevices] =
                    await Promise.all([
                        tx.studentEnrollment.findMany({
                            where: { studentId: student.id, isDeleted: false },
                            select: { id: true, yearId: true },
                        }),
                        tx.parentStudent.findMany({
                            where: { studentId: student.id, isDeleted: false },
                            select: { id: true },
                        }),
                        tx.studentAccessPeriod.findMany({
                            where: {
                                schoolId,
                                studentUserId: student.id,
                                periodType: 'TRIAL',
                                endedEarlyAt: null,
                                expiresAt: { gt: now },
                            },
                            select: { id: true },
                        }),
                        tx.userDevice.findMany({
                            where: { userId: student.id, isActive: true },
                            select: { id: true },
                        }),
                    ]);

                const deletedEnrollmentIds = activeEnrollments.map((e) => e.id);
                const deletedParentLinkIds = activeParentLinks.map((p) => p.id);
                const endedTrialPeriodIds = activeTrialPeriods.map((t) => t.id);
                const deactivatedDeviceIds = activeDevices.map((d) => d.id);

                // 2) الحذف المنطقي الذرّي للطالب والقيود والروابط مع الحفاظ على avatarMediaAssetId للاستعادة
                await tx.user.update({
                    where: { id: student.id },
                    data: {
                        isDeleted: true,
                        deletedAt: now,
                        isActive: false,
                    },
                });

                if (deletedEnrollmentIds.length > 0) {
                    await tx.studentEnrollment.updateMany({
                        where: { id: { in: deletedEnrollmentIds } },
                        data: {
                            isDeleted: true,
                            isCurrent: false,
                            deletedAt: now,
                        },
                    });
                }

                if (deletedParentLinkIds.length > 0) {
                    await tx.parentStudent.updateMany({
                        where: { id: { in: deletedParentLinkIds } },
                        data: {
                            isDeleted: true,
                            deletedAt: now,
                        },
                    });
                }

                // 3) تعطيل الأجهزة النشطة أولاً ثم إنهاء الجلسات (موافقةً لترتيب الأقفال user_devices -> auth_sessions في SessionsService)
                if (deactivatedDeviceIds.length > 0) {
                    await tx.userDevice.updateMany({
                        where: { id: { in: deactivatedDeviceIds } },
                        data: { isActive: false },
                    });
                }

                const revokedSessions = await tx.authSession.updateMany({
                    where: { userId: student.id, revokedAt: null },
                    data: {
                        revokedAt: now,
                        revokeReason: 'ADMIN_REVOKE',
                    },
                });

                // 4) إنهاء أي فترة تجريبية (TRIAL) نشطة مبكراً
                if (endedTrialPeriodIds.length > 0) {
                    await tx.studentAccessPeriod.updateMany({
                        where: { id: { in: endedTrialPeriodIds } },
                        data: { endedEarlyAt: now },
                    });
                }

                // 5) تسجيل العملية كاملة في سجل التدقيق AuditLog
                const trimmedReason = dto.reason?.trim() || null;
                await tx.auditLog.create({
                    data: {
                        actorUserId: actor.id,
                        schoolId,
                        entityType: 'STUDENT',
                        entityId: student.uuid,
                        action: 'STUDENT_SOFT_DELETE',
                        oldValues: {
                            name: student.name,
                            code: student.code,
                            isActive: student.isActive,
                            lastLoginAt: student.lastLoginAt?.toISOString() ?? null,
                        },
                        newValues: {
                            isDeleted: true,
                            isActive: false,
                            deletedAt: now.toISOString(),
                        },
                        metadata: {
                            tier: preview.tier,
                            reason: trimmedReason,
                            confirmWithActivity: Boolean(dto.confirmWithActivity),
                            deletedEnrollmentIds,
                            deletedParentLinkIds,
                            endedTrialPeriodIds,
                            deactivatedDeviceIds,
                            revokedSessionsCount: revokedSessions.count,
                            deactivatedDevicesCount: deactivatedDeviceIds.length,
                            impactSummary: {
                                completedLessonsCount: preview.completedLessonsCount,
                                quizResultsCount: preview.quizResultsCount,
                                answersCount: preview.answersCount,
                                linkedParentsCount: preview.linkedParentsCount,
                                hasPastPaidCode: preview.hasPastPaidCode,
                            },
                        },
                    },
                });

                return {
                    studentId: student.id,
                    affectedYearIds: Array.from(
                        new Set(activeEnrollments.map((e) => e.yearId)),
                    ),
                    payload: {
                        success: true,
                        uuid: student.uuid,
                        tier: preview.tier,
                        deletedAt: now,
                        revokedSessionsCount: revokedSessions.count,
                        unlinkedParentsCount: deletedParentLinkIds.length,
                    },
                };
            },
            { timeout: 15000 },
        ).then(async ({ studentId, affectedYearIds, payload }) => {
            if (affectedYearIds.length > 0) {
                for (const yearId of affectedYearIds) {
                    await markDirtySchoolTermBySchoolYearAfterCommit(
                        this.prisma,
                        schoolId,
                        yearId,
                        'STUDENT_SOFT_DELETE',
                    );
                }
            } else {
                await markDirtySchoolTermByStudentAfterCommit(
                    this.prisma,
                    schoolId,
                    studentId,
                    'STUDENT_SOFT_DELETE',
                );
            }
            return payload;
        });
    }

    async restoreStudent(uuid: string, schoolId: number, actorUserUuid: string) {
        if (!actorUserUuid) {
            throw new ForbiddenException('ACTOR_NOT_FOUND');
        }

        return this.prisma.$transaction(
            async (tx) => {
                const actor = await tx.user.findFirst({
                    where: { uuid: actorUserUuid, schoolId, isDeleted: false },
                    select: { id: true },
                });
                if (!actor) throw new ForbiddenException('ACTOR_NOT_FOUND');

                const initialStudent = await tx.user.findFirst({
                    where: { uuid, userType: 'STUDENT', isDeleted: true, schoolId },
                    select: { id: true },
                });
                if (!initialStudent) throw new NotFoundException('DELETED_STUDENT_NOT_FOUND');

                await tx.$executeRawUnsafe(
                    `SELECT pg_advisory_xact_lock($1::int4, $2::int4)`,
                    schoolId,
                    initialStudent.id,
                );

                const student = await tx.user.findFirst({
                    where: {
                        id: initialStudent.id,
                        userType: 'STUDENT',
                        isDeleted: true,
                        schoolId,
                    },
                    select: {
                        id: true,
                        uuid: true,
                        name: true,
                        code: true,
                        deletedAt: true,
                    },
                });
                if (!student) throw new NotFoundException('DELETED_STUDENT_NOT_FOUND');

                const deletedAt = student.deletedAt;
                const restoreNow = new Date();

                // جلب آخر سجل حذف لاستعادة حالة isActive الأصلية وقائمة الأجهزة المعطّلة بسبب الحذف فقط
                const lastDeleteLog = await tx.auditLog.findFirst({
                    where: {
                        schoolId,
                        entityType: 'STUDENT',
                        entityId: student.uuid,
                        action: 'STUDENT_SOFT_DELETE',
                    },
                    orderBy: { createdAt: 'desc' },
                    select: { oldValues: true, metadata: true },
                });
                const oldIsActive = (
                    lastDeleteLog?.oldValues as Record<string, unknown> | null
                )?.isActive;
                const restoredIsActive =
                    typeof oldIsActive === 'boolean' ? oldIsActive : true;

                // 1) استعادة حساب الطالب بالحالة النشطة التي كان عليها قبل الحذف
                await tx.user.update({
                    where: { id: student.id },
                    data: {
                        isDeleted: false,
                        deletedAt: null,
                        isActive: restoredIsActive,
                    },
                });

                // 2) استعادة القيود التي حُذفت في نفس لحظة الحذف فقط (مع تجاهل قيد العام الحالي إن حُذفت أو عُطّلت شعبته/صفه ليُعاد قيده لاحقاً)
                const restoredEnrollmentIds: number[] = [];
                const restoredYearIds = new Set<number>();
                const skippedDeletedTargetEnrollmentIds: number[] = [];
                let restoredCurrentEnrollmentId: number | null = null;
                if (deletedAt) {
                    const deletedEnrollments = await tx.studentEnrollment.findMany({
                        where: {
                            studentId: student.id,
                            isDeleted: true,
                            deletedAt,
                        },
                        include: {
                            year: { select: { isCurrent: true, isDeleted: true } },
                            grade: { select: { isActive: true, isDeleted: true } },
                            section: { select: { isActive: true, isDeleted: true } },
                        },
                    });

                    for (const enrollment of deletedEnrollments) {
                        const targetExists =
                            !enrollment.grade.isDeleted && !enrollment.section.isDeleted;
                        const targetActive =
                            enrollment.grade.isActive && enrollment.section.isActive;
                        const isCurrentYear =
                            enrollment.year.isCurrent && !enrollment.year.isDeleted;

                        // إذا حُذف الصف/الشعبة أو عُطّل لقيد العام الحالي ACTIVE، نُبقيه محذوفاً حتى لا يظهر ACTIVE بشعبة غير صالحة أو isCurrent=false
                        if (
                            isCurrentYear &&
                            (!targetExists || (enrollment.status === 'ACTIVE' && !targetActive))
                        ) {
                            skippedDeletedTargetEnrollmentIds.push(enrollment.id);
                            continue;
                        }

                        const canBeCurrent =
                            enrollment.status === 'ACTIVE' &&
                            isCurrentYear &&
                            targetExists &&
                            targetActive;

                        await tx.studentEnrollment.update({
                            where: { id: enrollment.id },
                            data: {
                                isDeleted: false,
                                deletedAt: null,
                                isCurrent: canBeCurrent,
                            },
                        });
                        restoredEnrollmentIds.push(enrollment.id);
                        restoredYearIds.add(enrollment.yearId);
                        if (canBeCurrent) {
                            restoredCurrentEnrollmentId = enrollment.id;
                        }
                    }
                }

                // 3) استعادة روابط أولياء الأمور غير المحذوفين التي حُذفت في نفس اللحظة فقط
                const restoredParentLinkIds: number[] = [];
                if (deletedAt) {
                    const deletedParentLinks = await tx.parentStudent.findMany({
                        where: {
                            studentId: student.id,
                            isDeleted: true,
                            deletedAt,
                            parent: { user: { isDeleted: false } },
                        },
                        select: { id: true },
                    });

                    if (deletedParentLinks.length > 0) {
                        const ids = deletedParentLinks.map((l) => l.id);
                        await tx.parentStudent.updateMany({
                            where: { id: { in: ids } },
                            data: {
                                isDeleted: false,
                                deletedAt: null,
                            },
                        });
                        restoredParentLinkIds.push(...ids);
                    }
                }

                // 4) إعادة تفعيل الأجهزة التي عُطّلت بسبب الحذف فقط (احتراماً لـ SEC-AUTH-06 دون فتح جهاز محظور مسبقاً)
                const restoredDeviceIds: number[] = [];
                const rawDeviceIds = (
                    lastDeleteLog?.metadata as Record<string, unknown> | null
                )?.deactivatedDeviceIds;
                const candidateDeviceIds = Array.isArray(rawDeviceIds)
                    ? rawDeviceIds.filter(
                        (id): id is number =>
                            typeof id === 'number' && Number.isInteger(id) && id > 0,
                    )
                    : [];

                if (candidateDeviceIds.length > 0) {
                    const devicesToRestore = await tx.userDevice.findMany({
                        where: {
                            id: { in: candidateDeviceIds },
                            userId: student.id,
                            isActive: false,
                        },
                        select: { id: true },
                    });
                    if (devicesToRestore.length > 0) {
                        const ids = devicesToRestore.map((d) => d.id);
                        await tx.userDevice.updateMany({
                            where: { id: { in: ids } },
                            data: { isActive: true },
                        });
                        restoredDeviceIds.push(...ids);
                    }
                }

                // 5) استعادة ما تبقّى من الفترة التجريبية (TRIAL) التي أُنهيت لحظة الحذف إذا لم تنتهِ مدتها بعد
                const restoredTrialPeriodIds: number[] = [];
                if (deletedAt) {
                    const endedTrials = await tx.studentAccessPeriod.findMany({
                        where: {
                            schoolId,
                            studentUserId: student.id,
                            periodType: 'TRIAL',
                            endedEarlyAt: deletedAt,
                            expiresAt: { gt: restoreNow },
                        },
                        select: { id: true },
                    });
                    if (endedTrials.length > 0) {
                        const ids = endedTrials.map((t) => t.id);
                        await tx.studentAccessPeriod.updateMany({
                            where: { id: { in: ids } },
                            data: { endedEarlyAt: null },
                        });
                        restoredTrialPeriodIds.push(...ids);
                    }
                }

                // 6) تسجيل الاستعادة في سجل التدقيق AuditLog
                await tx.auditLog.create({
                    data: {
                        actorUserId: actor.id,
                        schoolId,
                        entityType: 'STUDENT',
                        entityId: student.uuid,
                        action: 'STUDENT_RESTORE',
                        oldValues: {
                            isDeleted: true,
                            deletedAt: deletedAt?.toISOString() ?? null,
                        },
                        newValues: {
                            isDeleted: false,
                            isActive: restoredIsActive,
                            deletedAt: null,
                        },
                        metadata: {
                            restoredEnrollmentIds,
                            skippedDeletedTargetEnrollmentIds,
                            restoredCurrentEnrollmentId,
                            restoredParentLinkIds,
                            restoredDeviceIds,
                            restoredTrialPeriodIds,
                        },
                    },
                });

                return {
                    studentId: student.id,
                    affectedYearIds: Array.from(restoredYearIds),
                    payload: {
                        success: true,
                        uuid: student.uuid,
                        restoredEnrollmentsCount: restoredEnrollmentIds.length,
                        restoredCurrentEnrollment: restoredCurrentEnrollmentId !== null,
                        needsReEnrollment: restoredCurrentEnrollmentId === null,
                        restoredParentLinksCount: restoredParentLinkIds.length,
                        restoredDevicesCount: restoredDeviceIds.length,
                        restoredTrialPeriodsCount: restoredTrialPeriodIds.length,
                    },
                };
            },
            { timeout: 15000 },
        ).then(async ({ studentId, affectedYearIds, payload }) => {
            if (affectedYearIds.length > 0) {
                for (const yearId of affectedYearIds) {
                    await markDirtySchoolTermBySchoolYearAfterCommit(
                        this.prisma,
                        schoolId,
                        yearId,
                        'STUDENT_RESTORE',
                    );
                }
            } else {
                await markDirtySchoolTermByStudentAfterCommit(
                    this.prisma,
                    schoolId,
                    studentId,
                    'STUDENT_RESTORE',
                );
            }
            return payload;
        });
    }
}
