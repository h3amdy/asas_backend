// src/school/auth/dto/school-login.dto.ts
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';
import {
  normalizeArabicDigits,
  normalizePasswordInput,
} from '../../../common/security/password-policy.util';

/**
 * DTO لتسجيل دخول مستخدمي المدرسة (SRS-SCH-NUM-001 §4.3)
 *
 * - `identifier`: الرقم المدرسي الموحد فقط (7 خانات) — أُلغي الدخول برقم الهاتف لجميع الفئات.
 *   لا نرفض الصيغة هنا بـ 400 حتى لا نميّز «صيغة خاطئة» عن «بيانات خاطئة»؛
 *   الخدمة ترجع INVALID_CREDENTIALS الموحّدة لأي معرّف غير صالح.
 * - `schoolUuid`: اختياري.
 *   • التطبيق العام لا يرسله — الخادم يستنتج المدرسة من حساب المستخدم.
 *   • التطبيق الخاص (White Label) يرسله — ويُستخدم للتقييد فقط (رفض مستخدمي مدرسة أخرى)،
 *     ولا يُستخدم أبداً لتحديد هوية المستخدم.
 */
export class SchoolLoginDto {
  @IsOptional()
  @IsUUID()
  schoolUuid?: string;

  @Transform(({ value }) =>
    normalizeArabicDigits(
      typeof value === 'string' ? value.trim() : String(value),
    ),
  )
  @IsString()
  identifier!: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? normalizePasswordInput(value) : value,
  )
  @IsString()
  @MaxLength(72)
  @MaxUtf8Bytes(72)
  password!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  deviceFingerprint!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['ANDROID', 'IOS', 'WEB'])
  deviceType!: 'ANDROID' | 'IOS' | 'WEB';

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
