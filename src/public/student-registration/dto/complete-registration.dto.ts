// src/public/student-registration/dto/complete-registration.dto.ts
import { IsString, IsNotEmpty, IsInt, IsIn, MinLength, MaxLength, IsOptional } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';

export class CompleteRegistrationDto {
  @IsString()
  @IsNotEmpty()
  registrationToken: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsIn(['MALE', 'FEMALE'])
  gender: string;

  @IsInt()
  provinceId: number;

  @IsInt()
  districtId: number;

  @IsInt()
  gradeId: number;

  // Audit H-03: تطبيع كلمة المرور وحد 72 بايت لتطابق SchoolLoginDto تماماً
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizePasswordInput(value) : value,
  )
  @IsString()
  @MinLength(4)
  @MaxLength(72)
  @MaxUtf8Bytes(72)
  password: string;

  /**
   * URS-REG-005: اسم المدرسة الفعلية للطالب.
   * إلزامي في التطبيق، اختياري هنا للتوافق مع النسخ القديمة.
   */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(150)
  externalSchoolName?: string;

  /**
   * MULTI-ACCOUNT-ARCH-001 (BE-1 / P1-5): بصمة الجهاز الحقيقية ونوعه من التطبيق
   * اختيارية للتوافق مع النسخ القديمة (fallback: self-reg-{userUuid} / ANDROID).
   * السلاسل الفارغة أو المسافات فقط تُحوّل إلى undefined لمنع تلوث قاعدة البيانات بـ "".
   */
  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t.length > 0 ? t : undefined;
  })
  @IsString()
  @MaxLength(255)
  deviceFingerprint?: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim().toUpperCase();
    return t.length > 0 ? t : undefined;
  })
  @IsIn(['ANDROID', 'IOS', 'WEB'])
  deviceType?: 'ANDROID' | 'IOS' | 'WEB';

  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t.length > 0 ? t : undefined;
  })
  @IsString()
  @MaxLength(512)
  pushToken?: string;
}
