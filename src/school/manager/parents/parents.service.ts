// src/school/manager/parents/parents.service.ts
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../prisma/prisma.service';
import { UserCodeGeneratorService } from '../../../common/user-code/user-code-generator.service';
import { CreateParentDto, UpdateParentDto, LinkChildrenDto } from './dto/parents.dto';
import { generateReadablePassword } from '../common/password-generator.util';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';

/**
 * 👨‍👩‍👧 خدمة إدارة أولياء الأمور — SRS-PAR
 *
 * تنفذ العمليات المحددة في SRS-PAR-01→08:
 * - قائمة أولياء الأمور مع البحث
 * - إنشاء ولي أمر (مع فحص تكرار الهاتف)
 * - عرض ملف ولي الأمر (مع الأبناء)
 * - تعديل البيانات الشخصية
 * - إعادة تعيين كلمة المرور
 * - عرض بيانات الدخول
 * - إيقاف/تفعيل الحساب
 * - ربط/فك ارتباط أبناء
 */
@Injectable()
export class ParentsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly userCodeGenerator: UserCodeGeneratorService,
    ) { }

    // ─── SRS-PAR-01: List & Search ──────────────────────────

    async listParents(schoolId: number, q?: string) {
        return this.prisma.user.findMany({
            where: {
                schoolId, userType: 'PARENT', isDeleted: false,
                ...(q ? {
                    OR: [
                        { name: { contains: q, mode: 'insensitive' as const } },
                        { phone: { contains: q } },
                        // SRS-SCH-NUM-001 §4.2: البحث بالرقم المدرسي
                        ...(/^\d+$/.test(q) ? [{ code: { equals: parseInt(q, 10) } }] : []),
                    ]
                } : {}),
            },
            select: {
                uuid: true, code: true, name: true, phone: true, gender: true, isActive: true, updatedAt: true,
                parent: {
                    select: {
                        _count: {
                            select: {
                                childLinks: {
                                    where: { isDeleted: false, student: { user: { isDeleted: false } } },
                                },
                            },
                        },
                    },
                },
            },
            orderBy: { name: 'asc' },
        });
    }

    // ─── SRS-PAR-02: Create Parent ──────────────────────────

    async createParent(schoolId: number, dto: CreateParentDto) {
        // BR-02: فحص تكرار الهاتف
        const existing = await this.prisma.user.findFirst({
            where: { schoolId, userType: 'PARENT', phone: dto.phone, isDeleted: false },
        });
        if (existing) {
            // code ضمن نفس المدرسة (schoolId) — مصرّح به للمدير (SRS-SCH-NUM-001)
            return { existing: true, uuid: existing.uuid, name: existing.name, phone: existing.phone, code: existing.code };
        }

        const rawPassword = dto.password ? normalizePasswordInput(dto.password) : '';
        const password = rawPassword.length > 0 ? rawPassword : generateReadablePassword();
        const passwordHash = await bcrypt.hash(password, 10);

        const result = await this.prisma.$transaction(async (tx) => {
            const school = await tx.school.findUniqueOrThrow({ where: { id: schoolId } });
            // الرقم المدرسي الموحد (SRS-SCH-NUM-001) — كان ولي الأمر يُنشأ سابقاً بدون رقم
            const code = await this.userCodeGenerator.generateUserCode(tx, 'PARENT');

            const user = await tx.user.create({
                data: {
                    schoolId, userType: 'PARENT',
                    code,
                    name: dto.name,
                    gender: dto.gender,        // ← SRS-PAR: gender إلزامي
                    phone: dto.phone,
                    email: dto.email ?? null,
                    province: dto.province ?? null,
                    district: dto.district ?? null,
                    addressArea: dto.addressArea ?? null,
                    passwordHash,
                    mustChangePassword: true,
                    isActive: true,
                },
            });
            await tx.parent.create({ data: { userId: user.id } });

            return { user, schoolCode: school.schoolCode };
        });

        return {
            uuid: result.user.uuid,
            name: result.user.name,
            phone: result.user.phone,
            code: result.user.code,
            password,
            schoolCode: result.schoolCode,
        };
    }

    // ─── SRS-PAR-03: Parent Profile ─────────────────────────

    async getParentProfile(userUuid: string, schoolId: number) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: {
                uuid: true, code: true, name: true, phone: true, email: true,
                gender: true,
                province: true, district: true, addressArea: true,
                isActive: true, lastLoginAt: true, createdAt: true, updatedAt: true,
                parent: {
                    select: {
                        childLinks: {
                            where: { isDeleted: false, student: { user: { schoolId, isDeleted: false } } },
                            include: {
                                student: {
                                    include: {
                                        user: { select: { uuid: true, name: true, code: true, isActive: true } },
                                        enrollments: {
                                            where: { isDeleted: false, isCurrent: true },
                                            include: {
                                                grade: { select: { displayName: true } },
                                                section: { select: { name: true } },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');
        return {
            ...user,
            hasLoggedIn: user.lastLoginAt !== null,
        };
    }

    // ─── SRS-PAR-04: Update Parent ──────────────────────────

    async updateParent(userUuid: string, schoolId: number, dto: UpdateParentDto) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: { id: true, schoolId: true },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

        // BR-01: فحص تكرار الهاتف عند التعديل
        if (dto.phone !== undefined) {
            const duplicatePhone = await this.prisma.user.findFirst({
                where: {
                    schoolId: user.schoolId!,
                    userType: 'PARENT',
                    phone: dto.phone,
                    isDeleted: false,
                    id: { not: user.id },  // استبعاد نفس المستخدم
                },
            });
            if (duplicatePhone) {
                throw new BadRequestException('PHONE_ALREADY_EXISTS');
            }
        }

        const data: Record<string, any> = {};
        if (dto.name !== undefined) data.name = dto.name;
        if (dto.gender !== undefined) data.gender = dto.gender;
        if (dto.phone !== undefined) data.phone = dto.phone;
        if (dto.email !== undefined) data.email = dto.email;
        if (dto.province !== undefined) data.province = dto.province;
        if (dto.district !== undefined) data.district = dto.district;
        if (dto.addressArea !== undefined) data.addressArea = dto.addressArea;

        if (Object.keys(data).length > 0) {
            await this.prisma.user.update({ where: { id: user.id }, data });
        }

        // إرجاع الملف المحدّث
        return this.getParentProfile(userUuid, schoolId);
    }

    // ─── SRS-PAR-05: Toggle Active (Block/Unblock) ──────────

    async toggleActive(uuid: string, schoolId: number, isActive: boolean) {
        const user = await this.prisma.user.findFirst({
            where: { uuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: { id: true },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

        const updated = await this.prisma.user.update({
            where: { id: user.id },
            data: { isActive },
            select: { uuid: true, isActive: true, updatedAt: true },
        });
        return updated;
    }

    // ─── SRS-PAR-06: Reset Password ─────────────────────────

    async resetPassword(userUuid: string, schoolId: number, newPassword?: string) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: { id: true, code: true, phone: true, schoolId: true },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

        const trimmed = newPassword ? normalizePasswordInput(newPassword) : undefined;
        const password = trimmed && trimmed.length > 0 ? trimmed : generateReadablePassword();
        const passwordHash = await bcrypt.hash(password, 10);
        await this.prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: user.id },
                data: { passwordHash, mustChangePassword: true },
            });
            await tx.authSession.updateMany({
                where: { userId: user.id, revokedAt: null },
                data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
            });
            // Audit M-02: تصفير pushToken لأجهزة ولي الأمر فقط بعد سحب جلساته
            if (tx.userDevice && typeof tx.userDevice.updateMany === 'function') {
                await tx.userDevice.updateMany({
                    where: { userId: user.id, pushToken: { not: null } },
                    data: { pushToken: null },
                });
            }
        });

        // جلب كود المدرسة لبيانات الدخول
        const school = await this.prisma.school.findUnique({
            where: { id: user.schoolId! },
            select: { schoolCode: true },
        });

        // code = بيانات الدخول الفعلية (FR-NUM-007)؛ phone/schoolCode للتوافق مع الواجهات الحالية
        return { code: user.code, password, phone: user.phone, schoolCode: school?.schoolCode };
    }

    // ─── SRS-PAR-07: Get Credentials ────────────────────────

    async getCredentials(uuid: string, schoolId: number) {
        const user = await this.prisma.user.findFirst({
            where: { uuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: { code: true, phone: true },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

        const school = await this.prisma.school.findUnique({
            where: { id: schoolId },
            select: { schoolCode: true },
        });

        // ⚠️ كلمة المرور الأصلية غير قابلة للاسترجاع من hash
        // السيرفر يحتاج آلية تخزين النص الصريح — يُحسم في التنفيذ
        // حالياً نرجع null مع ملاحظة للعميل
        return {
            code: user.code,
            schoolCode: school?.schoolCode,
            phone: user.phone,
            password: null as string | null,  // يحتاج تصميم آلية التخزين
        };
    }

    // ─── SRS-PAR-08: Link Children ──────────────────────────

    async linkChildren(userUuid: string, schoolId: number, dto: LinkChildrenDto) {
        if (!Array.isArray(dto.studentUuids) || dto.studentUuids.length === 0) {
            throw new BadRequestException('INVALID_STUDENTS_FOR_SCHOOL');
        }

        const normalizedUuids = dto.studentUuids.map((uuid) =>
            typeof uuid === 'string' ? uuid.trim() : '',
        );
        if (normalizedUuids.some((uuid) => uuid.length === 0)) {
            throw new BadRequestException('INVALID_STUDENTS_FOR_SCHOOL');
        }

        const uniqueStudentUuids = [...new Set(normalizedUuids)];

        return this.prisma.$transaction(async (tx) => {
            const user = await tx.user.findFirst({
                where: {
                    uuid: userUuid,
                    userType: 'PARENT',
                    isDeleted: false,
                    schoolId,
                    parent: { isNot: null },
                },
                select: { id: true },
            });
            if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

            // التحقق من ملكية جميع المعرفات الفريدة للمدرسة الحالية قبل أي كتابة
            const students = await tx.user.findMany({
                where: {
                    uuid: { in: uniqueStudentUuids },
                    userType: 'STUDENT',
                    isDeleted: false,
                    schoolId, // SR-NUM-004: لا ربط بطلاب مدرسة أخرى
                    student: { isNot: null },
                },
                select: { id: true, uuid: true },
            });

            if (students.length !== uniqueStudentUuids.length) {
                throw new BadRequestException('INVALID_STUDENTS_FOR_SCHOOL');
            }

            for (const student of students) {
                await tx.parentStudent.upsert({
                    where: { parentId_studentId: { parentId: user.id, studentId: student.id } },
                    create: { parentId: user.id, studentId: student.id },
                    update: { isDeleted: false, deletedAt: null },
                });
            }

            return { success: true, linked: students.length };
        });
    }

    // ─── SRS-PAR-08: Unlink Child ───────────────────────────

    async unlinkChild(userUuid: string, schoolId: number, studentUuid: string) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, userType: 'PARENT', isDeleted: false, schoolId },
            select: { id: true },
        });
        if (!user) throw new NotFoundException('PARENT_NOT_FOUND');

        const student = await this.prisma.user.findFirst({
            where: { uuid: studentUuid, userType: 'STUDENT', isDeleted: false, schoolId },
            select: { id: true },
        });
        if (!student) throw new NotFoundException('STUDENT_NOT_FOUND');

        await this.prisma.parentStudent.updateMany({
            where: { parentId: user.id, studentId: student.id, isDeleted: false },
            data: { isDeleted: true, deletedAt: new Date() },
        });
        return { success: true };
    }
}
