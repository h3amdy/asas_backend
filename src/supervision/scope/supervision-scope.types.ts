// src/supervision/scope/supervision-scope.types.ts
import {
  SupervisionRole,
  SupervisionSessionAccountKind,
  SupervisorGeoScopeMode,
  SupervisorSubjectScopeMode,
  SupervisorTeacherScopeMode,
} from '@prisma/client';

export type EffectiveSupervisionRole =
  | SupervisionRole
  | 'SCHOOL_REPORT_VIEWER';

export interface SupervisionAuthenticatedActor {
  accountKind: SupervisionSessionAccountKind;
  sessionUuid: string;
  userId: number;
  userUuid: string;
  role: EffectiveSupervisionRole;
  name: string;
  jobTitle: string;
  mustChangePassword: boolean;
  provinceId: number | null;
  districtId: number | null;
  schoolId: number | null;
  schoolUuid: string | null;
  authorizationVersion: number;
}

export interface SupervisorAssignmentSlice {
  assignmentId: number;
  assignmentUuid: string;
  geoScopeMode: SupervisorGeoScopeMode;
  districtIds: number[];
  schoolIds: number[];
  /** المدارس الفعلية النشطة وغير المستبعدة التي يغطيها هذا التكليف وحده */
  resolvedSchoolIds: number[];
  subjectScopeMode: SupervisorSubjectScopeMode;
  subjectDictionaryIds: number[];
  teacherScopeMode: SupervisorTeacherScopeMode;
  teacherUserIds: number[];
}

export interface ResolvedSupervisionScope {
  role: EffectiveSupervisionRole;
  provinceId: number | null;
  districtId: number | null;
  schoolId: number | null;
  /** للموجه التربوي فقط: التكليفات النشطة السارية وقت الطلب (يجب تطبيق قيود كل تكليف مترابطةً بـ OR لمنع التقاطع العرضي) */
  supervisorAssignments: SupervisorAssignmentSlice[];
  /** اتحاد معرفات المدارس المسموح بها (للاستخدام الجغرافي/القوائم فقط — للموجه يُلزم التحقق المترابط عبر supervisorAssignments) */
  allowedSchoolIds: number[];
}
