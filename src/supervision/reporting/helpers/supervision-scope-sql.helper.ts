// src/supervision/reporting/helpers/supervision-scope-sql.helper.ts
import { Prisma } from '@prisma/client';
import { ResolvedSupervisionScope } from '../../scope/supervision-scope.types';

/**
 * هل يحتوي نطاق الموجه على أي تكليف مقيد بمعلمين محددين (SELECTED_TEACHERS)؟
 * عندما يكون true، يجب تجاوز جداول اللقطات (التي لا تخزن teacher_id) والاعتماد على الاستعلام الحي المترابط.
 */
export function hasTeacherScopedAssignment(scope: ResolvedSupervisionScope): boolean {
  return (
    scope.role === 'SUPERVISOR' &&
    scope.supervisorAssignments.some((a) => a.teacherScopeMode === 'SELECTED_TEACHERS')
  );
}

/**
 * بناء شرط SQL مترابط (Correlated Per-Assignment OR) لاستعلامات الدروس (`lessons` + `subjects`).
 * يضمن أن كل تكليف للموجه يُطبّق قيوده (المدارس + المواد + المعلمون) معاً داخل التكليف نفسه،
 * ثم تُجمع التكليفات بـ OR — مما يمنع تماماً أي جداء ديكارتي (Cross-Product) بين تكليفين مختلفين.
 */
export function buildCorrelatedLessonSql(
  scope: ResolvedSupervisionScope,
  lessonAlias: string,
  subjectAlias: string,
  filteredSchoolIds?: number[],
): Prisma.Sql {
  const effectiveSchools = filteredSchoolIds ?? scope.allowedSchoolIds;
  if (effectiveSchools.length === 0) {
    return Prisma.sql`FALSE`;
  }

  const lSchoolCol = Prisma.raw(`${lessonAlias}.school_id`);
  const sDictCol = Prisma.raw(`${subjectAlias}.dictionary_id`);
  const lTeacherCol = Prisma.raw(`${lessonAlias}.teacher_id`);

  if (scope.role !== 'SUPERVISOR') {
    return Prisma.sql`${lSchoolCol} = ANY(${effectiveSchools}::int[])`;
  }

  const allowedSet = new Set(effectiveSchools);
  const clauses: Prisma.Sql[] = [];

  for (const slice of scope.supervisorAssignments) {
    const sliceSchools = slice.resolvedSchoolIds.filter((id) => allowedSet.has(id));
    if (sliceSchools.length === 0) continue;

    const parts: Prisma.Sql[] = [
      Prisma.sql`${lSchoolCol} = ANY(${sliceSchools}::int[])`,
    ];

    if (slice.subjectScopeMode === 'SELECTED_SUBJECTS') {
      if (slice.subjectDictionaryIds.length === 0) continue;
      parts.push(Prisma.sql`${sDictCol} = ANY(${slice.subjectDictionaryIds}::int[])`);
    }

    if (slice.teacherScopeMode === 'SELECTED_TEACHERS') {
      if (slice.teacherUserIds.length === 0) continue;
      parts.push(Prisma.sql`${lTeacherCol} = ANY(${slice.teacherUserIds}::int[])`);
    }

    clauses.push(Prisma.sql`(${Prisma.join(parts, ' AND ')})`);
  }

  if (clauses.length === 0) {
    return Prisma.sql`FALSE`;
  }
  return Prisma.sql`(${Prisma.join(clauses, ' OR ')})`;
}

/**
 * بناء شرط SQL مترابط لاستعلامات إسناد المعلمين (`subject_section_teachers` + `subjects` + `teachers`).
 */
export function buildCorrelatedTeacherAssignmentSql(
  scope: ResolvedSupervisionScope,
  schoolIdExpr: string,
  subjectDictIdExpr: string,
  teacherUserIdExpr: string,
  filteredSchoolIds?: number[],
): Prisma.Sql {
  const effectiveSchools = filteredSchoolIds ?? scope.allowedSchoolIds;
  if (effectiveSchools.length === 0) {
    return Prisma.sql`FALSE`;
  }

  const schoolCol = Prisma.raw(schoolIdExpr);
  const dictCol = Prisma.raw(subjectDictIdExpr);
  const teacherCol = Prisma.raw(teacherUserIdExpr);

  if (scope.role !== 'SUPERVISOR') {
    return Prisma.sql`${schoolCol} = ANY(${effectiveSchools}::int[])`;
  }

  const allowedSet = new Set(effectiveSchools);
  const clauses: Prisma.Sql[] = [];

  for (const slice of scope.supervisorAssignments) {
    const sliceSchools = slice.resolvedSchoolIds.filter((id) => allowedSet.has(id));
    if (sliceSchools.length === 0) continue;

    const parts: Prisma.Sql[] = [
      Prisma.sql`${schoolCol} = ANY(${sliceSchools}::int[])`,
    ];

    if (slice.subjectScopeMode === 'SELECTED_SUBJECTS') {
      if (slice.subjectDictionaryIds.length === 0) continue;
      parts.push(Prisma.sql`${dictCol} = ANY(${slice.subjectDictionaryIds}::int[])`);
    }

    if (slice.teacherScopeMode === 'SELECTED_TEACHERS') {
      if (slice.teacherUserIds.length === 0) continue;
      parts.push(Prisma.sql`${teacherCol} = ANY(${slice.teacherUserIds}::int[])`);
    }

    clauses.push(Prisma.sql`(${Prisma.join(parts, ' AND ')})`);
  }

  if (clauses.length === 0) {
    return Prisma.sql`FALSE`;
  }
  return Prisma.sql`(${Prisma.join(clauses, ' OR ')})`;
}

/**
 * بناء شرط SQL مترابط لقراءة لقطات `rpt_student_subject_term_snapshots` (للموجهين غير المقيدين بـ SELECTED_TEACHERS).
 */
export function buildCorrelatedSnapshotSubjectSql(
  scope: ResolvedSupervisionScope,
  snapAlias: string,
  filteredSchoolIds?: number[],
): Prisma.Sql {
  const effectiveSchools = filteredSchoolIds ?? scope.allowedSchoolIds;
  if (effectiveSchools.length === 0 || hasTeacherScopedAssignment(scope)) {
    return Prisma.sql`FALSE`;
  }

  const schoolCol = Prisma.raw(`${snapAlias}.school_id`);
  const dictCol = Prisma.raw(`${snapAlias}.subject_dictionary_id`);

  if (scope.role !== 'SUPERVISOR') {
    return Prisma.sql`${schoolCol} = ANY(${effectiveSchools}::int[])`;
  }

  const allowedSet = new Set(effectiveSchools);
  const clauses: Prisma.Sql[] = [];

  for (const slice of scope.supervisorAssignments) {
    const sliceSchools = slice.resolvedSchoolIds.filter((id) => allowedSet.has(id));
    if (sliceSchools.length === 0) continue;

    const parts: Prisma.Sql[] = [
      Prisma.sql`${schoolCol} = ANY(${sliceSchools}::int[])`,
    ];
    if (slice.subjectScopeMode === 'SELECTED_SUBJECTS') {
      if (slice.subjectDictionaryIds.length === 0) continue;
      parts.push(Prisma.sql`${dictCol} = ANY(${slice.subjectDictionaryIds}::int[])`);
    }
    clauses.push(Prisma.sql`(${Prisma.join(parts, ' AND ')})`);
  }

  if (clauses.length === 0) {
    return Prisma.sql`FALSE`;
  }
  return Prisma.sql`(${Prisma.join(clauses, ' OR ')})`;
}
