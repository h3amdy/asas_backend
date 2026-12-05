// src/public/student-registration/dto/complete-without-otp.dto.ts
import { IsString, IsNotEmpty, IsInt, IsIn, MinLength, Matches, MaxLength, IsOptional } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';

/**
 * DTO لإكمال التسجيل بدون OTP — يُستخدم فقط عند تعطيل OTP مؤقتاً
 *
 * الفرق الوحيد عن CompleteRegistrationDto:
 * - يستقبل `phone` مباشرةً بدلاً من `registrationToken`
 * - المتحقق من phone: يجب أن يبدأ بـ + ويتبعه أرقام فقط (E.164 بسيط)
 */
export class CompleteWithoutOtpDto {
  /**
   * رقم الهاتف بصيغة دولية (+967XXXXXXXXX)
   * يُطبَّق عليه نفس normalizePhone المستخدم في OtpService
   */
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+\d{7,15}$/, {
    message: 'phone must be in international format starting with + (e.g. +967712345678)',
  })
  phone: string;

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
