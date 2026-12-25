// src/school/manager/subjects/subjects.service.ts
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { MediaAccessPolicyService } from '../../../shared/media/media-access-policy.service';
import { markDirtySchoolTermBySubjectAfterCommit } from '../../../supervision/reporting/helpers/dirty-snapshot.helper';
import { CreateSubjectDto, UpdateSubjectDto, AssignSubjectSectionsDto, AssignTeacherToSectionDto } from './dto/subjects.dto';
import { ImportSubjectsDto } from './dto/import-subjects.dto';

@Injectable()
export class SubjectsService {
    private readonly mediaAccessPolicy: MediaAccessPolicyService;

    constructor(
        private readonly prisma: PrismaService,
        @Optional() mediaAccessPolicy?: MediaAccessPolicyService,
    ) {
        this.mediaAccessPolicy =
            mediaAccessPolicy ?? new MediaAccessPolicyService(this.prisma);
    }

    /**
     * P4-5 Hardening (F-P45-02) — يحل UUID غلاف المادة مع فرض سياسة W-061:
     *  - أصل المدرسة نفسها أو أصل منصة غير فيديو (Decision 3 — غلاف القاموس الرسمي PLATFORM)
     *  - أصل مدرسة أخرى → يُعامل كغير موجود (400 COVER_MEDIA_ASSET_NOT_FOUND — العقد القديم)
     *  - VIDEO → 400 VIDEO_NOT_ALLOWED_HERE
     */
    private async resolveCoverMediaAssetId(schoolId: number, uuid: string): Promise<number> {
        try {
            const asset = await this.mediaAccessPolicy.assertCanLinkNonVideoAsset(
                this.prisma,
                uuid,
                { targetOwnerType: 'SCHOOL', schoolId },
            );
            return asset.id;
        } catch (e) {
            if (e instanceof NotFoundException) {
                throw new BadRequestException('COVER_MEDIA_ASSET_NOT_FOUND');
            }
            throw e;
        }
    }

    // ═══════ القراءة ═══════

    async listSubjects(schoolId: number, gradeId?: number) {
        return this.prisma.subject.findMany({
            where: { schoolId, isDeleted: false, ...(gradeId ? { gradeId } : {}) },
            include: {
                grade: { select: { id: true, displayName: true } },
                coverMediaAsset: { select: { uuid: true } },
                subjectSections: {
                    where: {
                        isDeleted: false,
                        section: { isDeleted: false, grade: { schoolId } },
                    },
                    include: {
                        section: { select: { id: true, name: true } },
                        teachers: {
                            where: { isDeleted: false },
                            include: { teacher: { include: { user: { select: { uuid: true, name: true } } } } },
                        },
                    },
                },
            },
            orderBy: { displayName: 'asc' },
        });
    }

    async getSubjectById(schoolId: number, subjectId: number) {
        const subject = await this.prisma.subject.findFirst({
            where: { id: subjectId, schoolId, isDeleted: false },
            include: {
                grade: { select: { id: true, displayName: true } },
                coverMediaAsset: { select: { uuid: true } },
                subjectSections: {
                    where: {
                        isDeleted: false,
                        section: { isDeleted: false, grade: { schoolId } },
                    },
                    include: {
                        section: { select: { id: true, name: true } },
                        teachers: {
                            where: { isDeleted: false },
                            include: { teacher: { include: { user: { select: { uuid: true, name: true } } } } },
                        },
                    },
                },
            },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');
        return subject;
    }

    // ═══════ الإنشاء ═══════

    async createSubject(schoolId: number, dto: CreateSubjectDto) {
        // 🛡️ 1. التحقق من وجود الصف وانتمائه للمدرسة
        const grade = await this.prisma.schoolGrade.findFirst({
            where: { id: dto.gradeId, schoolId, isDeleted: false },
        });
        if (!grade) throw new NotFoundException('GRADE_NOT_FOUND');

        // 🛡️ 2. عدم تكرار الاسم في نفس الصف (INV-02)
        const existing = await this.prisma.subject.findFirst({
            where: {
                schoolId,
                gradeId: dto.gradeId,
                displayName: dto.displayName,
                isDeleted: false,
            },
        });
        if (existing) throw new ConflictException('SUBJECT_ALREADY_EXISTS');

        // 🛡️ 3. UUID → ID لغلاف المادة (إن وُجد)
        let coverMediaAssetId: number | null = null;
        if (dto.coverMediaAssetUuid) {
            coverMediaAssetId = await this.resolveCoverMediaAssetId(schoolId, dto.coverMediaAssetUuid);
        }

        // 4. إنشاء المادة
        // ← جلب الكود والغلاف من القاموس إن وُجد
        let code: string | null = null;
        if (dto.dictionaryId) {
            const dict = await this.prisma.subjectDictionary.findFirst({
                where: { id: dto.dictionaryId, isDeleted: false },
                select: { code: true, coverMediaAssetId: true },
            });
            code = dict?.code ?? null;
            // إذا لم يرسل المستخدم غلافاً مخصصاً، ننسخ غلاف القاموس الرسمي
            if (!coverMediaAssetId && dict?.coverMediaAssetId) {
                coverMediaAssetId = dict.coverMediaAssetId;
            }
        }

        const subject = await this.prisma.subject.create({
            data: {
                schoolId,
                gradeId: dto.gradeId,
                displayName: dto.displayName,
                shortName: dto.shortName ?? null,
                code,
                dictionaryId: dto.dictionaryId ?? null,
                coverMediaAssetId,
            },
        });

        // 4. ربط تلقائي بكل شعب الصف (INV-04)
        const sections = await this.prisma.section.findMany({
            where: { gradeId: dto.gradeId, isDeleted: false },
        });
        for (const section of sections) {
            await this.prisma.subjectSection.create({
                data: { subjectId: subject.id, sectionId: section.id },
            });
        }

        return this.getSubjectById(schoolId, subject.id);
    }

    // ═══════ التعديل ═══════

    async updateSubject(schoolId: number, subjectId: number, dto: UpdateSubjectDto) {
        // 🛡️ 1. التحقق من الوجود والانتماء للمدرسة
        const subject = await this.prisma.subject.findFirst({
            where: { id: subjectId, schoolId, isDeleted: false },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');

        // 🛡️ 2. عدم تكرار الاسم إذا تغيّر
        if (dto.displayName !== undefined && dto.displayName !== subject.displayName) {
            const duplicate = await this.prisma.subject.findFirst({
                where: {
                    schoolId,
                    gradeId: subject.gradeId,
                    displayName: dto.displayName,
                    isDeleted: false,
                    id: { not: subjectId },
                },
            });
            if (duplicate) throw new ConflictException('SUBJECT_ALREADY_EXISTS');
        }

        // 3. التحديث
        const data: Record<string, any> = {};
        if (dto.displayName !== undefined) data.displayName = dto.displayName;
        if (dto.shortName !== undefined) data.shortName = dto.shortName;
        if (dto.coverMediaAssetUuid !== undefined) {
            if (dto.coverMediaAssetUuid) {
                data.coverMediaAssetId = await this.resolveCoverMediaAssetId(schoolId, dto.coverMediaAssetUuid);
            } else {
                data.coverMediaAssetId = null; // إزالة الغلاف
            }
        }

        await this.prisma.subject.update({ where: { id: subjectId }, data });
        return this.getSubjectById(schoolId, subjectId);
    }

    // ═══════ الحذف ═══════

    async deleteSubject(schoolId: number, subjectId: number) {
        // 🛡️ التحقق من الوجود والانتماء
        const subject = await this.prisma.subject.findFirst({
            where: { id: subjectId, schoolId, isDeleted: false },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');

        const now = new Date();
        await this.prisma.$transaction([
            this.prisma.subject.update({
                where: { id: subjectId },
                data: { isDeleted: true, deletedAt: now },
            }),
            // فك ربط المادة بالشعب
            this.prisma.subjectSection.updateMany({
                where: { subjectId, isDeleted: false },
                data: { isDeleted: true, deletedAt: now },
            }),
            // حذف منطقي للدروس — التقارير والتقدم تفلتر isDeleted:false فتستبعدها تلقائياً
            // updatedAt يتحدث لتلتقطها المزامنة التفاضلية وتحذفها من كاش الأجهزة
            this.prisma.lesson.updateMany({
                where: { subjectId, isDeleted: false },
                data: { isDeleted: true, deletedAt: now, updatedAt: now },
            }),
        ]);
        await markDirtySchoolTermBySubjectAfterCommit(
            this.prisma,
            subjectId,
            'SUBJECT_DELETE',
        );
        return { success: true };
    }

    // ═══════ إسناد الشعب ═══════

    async assignToSections(schoolId: number, subjectId: number, dto: AssignSubjectSectionsDto) {
        // 🛡️ التحقق من ملكية المادة للمدرسة
        const subject = await this.prisma.subject.findFirst({
            where: { id: subjectId, schoolId, isDeleted: false },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');

        const uniqueSectionIds = [...new Set(dto.sectionIds)];
        if (uniqueSectionIds.length > 0) {
            // 🛡️ التحقق من أن جميع الشُعب تتبع لنفس المدرسة ونفس صف المادة
            const validSections = await this.prisma.section.findMany({
                where: {
                    id: { in: uniqueSectionIds },
                    gradeId: subject.gradeId,
                    isDeleted: false,
                    grade: { schoolId, isDeleted: false },
                },
                select: { id: true },
            });
            if (validSections.length !== uniqueSectionIds.length) {
                throw new BadRequestException('INVALID_SECTIONS_FOR_SUBJECT');
            }

            await this.prisma.$transaction(async (tx) => {
                for (const sectionId of uniqueSectionIds) {
                    await tx.subjectSection.upsert({
                        where: { subjectId_sectionId: { subjectId, sectionId } },
                        create: { subjectId, sectionId },
                        update: { isDeleted: false, deletedAt: null },
                    });
                }
            });
        }
        return this.getSubjectById(schoolId, subjectId);
    }

    async removeFromSection(schoolId: number, subjectId: number, sectionId: number) {
        // 🛡️ التحقق
        const subject = await this.prisma.subject.findFirst({
            where: { id: subjectId, schoolId, isDeleted: false },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');

        await this.prisma.subjectSection.updateMany({
            where: {
                subjectId,
                sectionId,
                isDeleted: false,
                section: { grade: { schoolId } },
            },
            data: { isDeleted: true, deletedAt: new Date() },
        });
        return { success: true };
    }

    // ═══════ إسناد المعلمين (ADM-052 — UUID-based) ═══════

    /**
     * GET /subjects/:subjectUuid/assignment
     * عرض شعب المادة مع حالة الإسناد
     */
    async getAssignment(schoolId: number, subjectUuid: string) {
        const subject = await this.prisma.subject.findFirst({
            where: { uuid: subjectUuid, schoolId, isDeleted: false },
            include: {
                grade: { select: { displayName: true } },
                subjectSections: {
                    where: {
                        isDeleted: false,
                        section: { isDeleted: false, grade: { schoolId } },
                    },
                    orderBy: { section: { orderIndex: 'asc' } },
                    include: {
                        section: { select: { id: true, name: true } },
                        teachers: {
                            where: { isDeleted: false, isActive: true },
                            take: 1,
                            include: {
                                teacher: {
                                    include: { user: { select: { uuid: true, name: true, code: true } } },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!subject) throw new NotFoundException('SUBJECT_NOT_FOUND');

        return {
            subjectUuid: subject.uuid,
            displayName: subject.displayName,
            grade: subject.grade,
            sections: subject.subjectSections.map((ss) => ({
                subjectSectionId: ss.id,
                sectionId: ss.section.id,
                sectionName: ss.section.name,
                teacher: ss.teachers.length > 0
                    ? {
                        uuid: ss.teachers[0].teacher.user.uuid,
                        name: ss.teachers[0].teacher.user.name,
                        code: ss.teachers[0].teacher.user.code,
                    }
                    : null,
            })),
        };
    }

    /**
     * POST /subjects/:subjectUuid/sections/:sectionId/assign-teacher
     * إسناد أو تغيير معلم لشعبة
     */
    async assignTeacherToSection(
        schoolId: number,
        subjectUuid: string,
        sectionId: number,
        teacherUuid: string,
    ) {
        // 🛡️ 1. التحقق من المادة + الشعبة وملكية الشعبة لنفس المدرسة
        const subjectSection = await this.prisma.subjectSection.findFirst({
            where: {
                sectionId,
                isDeleted: false,
                subject: { uuid: subjectUuid, schoolId, isDeleted: false },
                section: { isDeleted: false, grade: { schoolId, isDeleted: false } },
            },
            include: {
                teachers: {
                    where: { isDeleted: false, isActive: true },
                    take: 1,
                    include: { teacher: { include: { user: { select: { uuid: true, name: true, code: true } } } } },
                },
            },
        });
        if (!subjectSection) throw new NotFoundException('SECTION_NOT_FOUND');

        // 🛡️ 2. التحقق من المعلم (عبر User)
        const user = await this.prisma.user.findFirst({
            where: { uuid: teacherUuid, schoolId, userType: 'TEACHER', isDeleted: false },
            include: { teacher: true },
        });
        if (!user || !user.teacher) throw new NotFoundException('TEACHER_NOT_FOUND');

        // 3. حفظ المعلم السابق (إن وُجد)
        let previousTeacher: { uuid: string; name: string; code: number } | null = null;
        if (subjectSection.teachers.length > 0) {
            const prev = subjectSection.teachers[0];
            previousTeacher = {
                uuid: prev.teacher.user.uuid,
                name: prev.teacher.user.name,
                code: prev.teacher.user.code ?? 0,
            };

            // إذا نفس المعلم → لا تغيير
            if (previousTeacher!.uuid === teacherUuid) {
                return {
                    success: true,
                    message: 'ALREADY_ASSIGNED',
                    previousTeacher: null,
                    newTeacher: previousTeacher!,
                };
            }

            // soft delete المعلم السابق
            await this.prisma.subjectSectionTeacher.updateMany({
                where: {
                    subjectSectionId: subjectSection.id,
                    isDeleted: false,
                },
                data: { isDeleted: true, deletedAt: new Date(), isActive: false },
            });
        }

        // 4. إسناد المعلم الجديد (upsert لمنع التكرار)
        await this.prisma.subjectSectionTeacher.upsert({
            where: {
                subjectSectionId_teacherId: {
                    subjectSectionId: subjectSection.id,
                    teacherId: user.teacher.userId,
                },
            },
            create: {
                subjectSectionId: subjectSection.id,
                teacherId: user.teacher.userId,
                role: 'PRIMARY',
            },
            update: {
                isDeleted: false,
                deletedAt: null,
                isActive: true,
                role: 'PRIMARY',
            },
        });

        return {
            success: true,
            previousTeacher,
            newTeacher: {
                uuid: user.uuid,
                name: user.name,
                code: user.code ?? 0,
            },
        };
    }

    /**
     * DELETE /subjects/:subjectUuid/sections/:sectionId/unassign-teacher
     * إزالة الإسناد
     */
    async unassignTeacherFromSection(
        schoolId: number,
        subjectUuid: string,
        sectionId: number,
    ) {
        // 🛡️ التحقق
        const subjectSection = await this.prisma.subjectSection.findFirst({
            where: {
                sectionId,
                isDeleted: false,
                subject: { uuid: subjectUuid, schoolId, isDeleted: false },
                section: { isDeleted: false, grade: { schoolId, isDeleted: false } },
            },
        });
        if (!subjectSection) throw new NotFoundException('SECTION_NOT_FOUND');

        const result = await this.prisma.subjectSectionTeacher.updateMany({
            where: {
                subjectSectionId: subjectSection.id,
                isDeleted: false,
            },
            data: { isDeleted: true, deletedAt: new Date(), isActive: false },
        });

        if (result.count === 0) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');

        return { success: true };
    }

    // ═══════ قاموس المواد الرسمية + الاستيراد ═══════

    /**
     * قائمة مواد القاموس الرسمي مع حالة الاستيراد
     * GET /school/manager/subjects/dictionary?gradeId=
     */
    async listSubjectDictionary(schoolId: number, gradeId?: number) {
        // 1. جلب صفوف المدرسة المرتبطة بالقاموس الرسمي فقط
        const schoolGrades = await this.prisma.schoolGrade.findMany({
            where: {
                schoolId,
                isDeleted: false,
                dictionaryId: { not: null },
            },
            select: { dictionaryId: true },
        });
        const linkedGradeDictIds = schoolGrades.map((g) => g.dictionaryId!);

        // إذا لم تكن هناك صفوف مرتبطة بالقاموس، لا توجد مواد للعرض
        if (linkedGradeDictIds.length === 0) return [];

        // 2. جلب المواد الرسمية المفعلة فقط للصفوف المرتبطة بالمدرسة
        const dictSubjects = await this.prisma.subjectDictionary.findMany({
            where: {
                isDeleted: false,
                isActive: true,
                gradeDictionaryId: gradeId
                    ? (linkedGradeDictIds.includes(gradeId) ? { equals: gradeId } : { equals: -1 })
                    : { in: linkedGradeDictIds },
            },
            include: {
                gradeDictionary: { select: { id: true, defaultName: true } },
            },
            orderBy: [
                { gradeDictionary: { sortOrder: 'asc' } },
                { sortOrder: 'asc' },
            ],
        });

        // 3. جلب المواد المستوردة فعلاً في هذه المدرسة
        const importedSubjects = await this.prisma.subject.findMany({
            where: {
                schoolId,
                isDeleted: false,
                dictionaryId: { not: null },
            },
            select: { dictionaryId: true },
        });
        const importedIds = new Set(importedSubjects.map((s) => s.dictionaryId!));

        // 4. إرجاع القائمة مع حالة الاستيراد
        return dictSubjects.map((d) => ({
            id: d.id,
            defaultName: d.defaultName,
            shortName: d.shortName,
            code: d.code,
            sortOrder: d.sortOrder,
            gradeDictionaryId: d.gradeDictionaryId,
            gradeName: d.gradeDictionary.defaultName,
            isImported: importedIds.has(d.id),
        }));
    }

    /**
     * استيراد مواد مختارة من القاموس
     * POST /school/manager/subjects/import-from-dictionary
     */
    async importFromDictionary(schoolId: number, dto: ImportSubjectsDto) {
        return this.prisma.$transaction(async (tx) => {
            const created: number[] = [];

            for (const dictId of dto.dictionaryIds) {
                // 1. تحقق من وجود المادة في القاموس
                const dictSubject = await tx.subjectDictionary.findFirst({
                    where: { id: dictId, isDeleted: false, isActive: true },
                    include: {
                        gradeDictionary: { select: { id: true } },
                        coverMediaAsset: { select: { id: true } },
                    },
                });
                if (!dictSubject) {
                    throw new BadRequestException(`INVALID_DICTIONARY_SUBJECT_${dictId}`);
                }

                // 2. منع التكرار
                const exists = await tx.subject.findFirst({
                    where: { schoolId, dictionaryId: dictId, isDeleted: false },
                });
                if (exists) {
                    throw new ConflictException(`SUBJECT_DICTIONARY_ALREADY_IMPORTED_${dictId}`);
                }

                // 3. إيجاد الصف المناسب في المدرسة (عبر dictionaryId للصف)
                const schoolGrade = await tx.schoolGrade.findFirst({
                    where: {
                        schoolId,
                        dictionaryId: dictSubject.gradeDictionaryId,
                        isDeleted: false,
                    },
                });
                if (!schoolGrade) {
                    throw new BadRequestException(
                        `GRADE_NOT_FOUND_FOR_DICTIONARY_${dictSubject.gradeDictionaryId}`,
                    );
                }

                // 4. إنشاء المادة (مع نسخ غلاف القاموس الرسمي)
                const subject = await tx.subject.create({
                    data: {
                        schoolId,
                        gradeId: schoolGrade.id,
                        dictionaryId: dictId,
                        displayName: dictSubject.defaultName,
                        shortName: dictSubject.shortName,
                        code: dictSubject.code,
                        coverMediaAssetId: dictSubject.coverMediaAsset?.id ?? null,
                    },
                });

                // 5. ربط بشعب الصف
                const sections = await tx.section.findMany({
                    where: { gradeId: schoolGrade.id, isDeleted: false },
                });
                for (const section of sections) {
                    await tx.subjectSection.create({
                        data: { subjectId: subject.id, sectionId: section.id },
                    });
                }

                created.push(subject.id);
            }

            // إرجاع المواد المُنشأة
            return this.prisma.subject.findMany({
                where: { id: { in: created } },
                include: {
                    grade: { select: { id: true, displayName: true } },
                    coverMediaAsset: { select: { uuid: true } },
                },
            });
        });
    }
}
