// src/school/auth/school-payload.util.ts
import { Prisma } from '@prisma/client';

/**
 * بيانات المدرسة المُرجعة في login / refresh / student-registration auto-login
 * (SRS-SCH-NUM-001 §4.3-3 & MULTI-ACCOUNT-ARCH-001 P1-4 / P1-5).
 */
export const SCHOOL_PAYLOAD_SELECT = {
  id: true,
  uuid: true,
  name: true,
  displayName: true,
  schoolCode: true,
  webSlug: true,
  appType: true,
  phone: true,
  email: true,
  primaryColor: true,
  secondaryColor: true,
  backgroundColor: true,
  deliveryPolicy: true,
  educationType: true,
  logoMediaAssetId: true,
  logoMediaAsset: { select: { uuid: true } },
  province: true,
  district: true,
  addressArea: true,
  address: true,
  isActive: true,
  isDeleted: true,
} satisfies Prisma.SchoolSelect;

export type SchoolPayloadRow = Prisma.SchoolGetPayload<{
  select: typeof SCHOOL_PAYLOAD_SELECT;
}>;

export function toSchoolPayload(school: SchoolPayloadRow) {
  return {
    uuid: school.uuid,
    name: school.name,
    displayName: school.displayName ?? school.name,
    schoolCode: school.schoolCode,
    webSlug: school.webSlug ?? null,
    appType: school.appType,
    phone: school.phone ?? null,
    email: school.email ?? null,
    primaryColor: school.primaryColor ?? null,
    secondaryColor: school.secondaryColor ?? null,
    backgroundColor: school.backgroundColor ?? null,
    deliveryPolicy: school.deliveryPolicy,
    educationType: school.educationType ?? null,
    logoMediaAssetId: school.logoMediaAssetId ?? null,
    logoMediaAssetUuid: school.logoMediaAsset?.uuid ?? null,
    province: school.province ?? null,
    district: school.district ?? null,
    addressArea: school.addressArea ?? null,
    address: school.address ?? null,
    isActive: school.isActive,
  };
}
