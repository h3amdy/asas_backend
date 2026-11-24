// src/school/media/dto/init-upload-session.dto.ts
// VIDEO P4-3 (W-050 / W-058 / §4.1):
//   - إزالة @Max(52_428_800) الصلب من DTO ونقل فحص السقف حسب kind إلى الخدمة المركزية
//     (UploadValidationHelper.validateFileSize) لإعادة FILE_TOO_LARGE مع max_size_bytes.
//   - إضافة subjectUuid و lessonUuid الاختياريين للتحقق المبكر من ملكية المعلم (§4.1).
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Min,
} from 'class-validator';
import { MediaKind } from '@prisma/client';

export class InitUploadSessionDto {
  @IsEnum(MediaKind)
  kind!: MediaKind;

  @IsString()
  contentType!: string;

  @IsInt()
  @Min(1)
  totalSizeBytes!: number;

  @IsInt()
  @IsOptional()
  @Min(65536) // 64KB minimum chunk
  chunkSizeBytes?: number;

  @IsString()
  @IsOptional()
  subjectUuid?: string;

  @IsString()
  @IsOptional()
  lessonUuid?: string;

  /** M2: Explicit Client Opt-In — غيابه يرجع VPS_CHUNKED حتمياً لحماية التطبيقات المنشورة */
  @IsOptional()
  @IsIn(['VPS_CHUNKED', 'DIRECT_R2'])
  uploadModePreference?: 'VPS_CHUNKED' | 'DIRECT_R2';

  /** M2: بصمة SHA-256 (hex 64)؛ إلزامية لـ SINGLE_PUT واختيارية عند البدء لـ MULTIPART */
  @IsOptional()
  @Matches(/^[a-f0-9]{64}$/i, {
    message: 'originalSha256 must be a 64-char hex SHA-256 digest',
  })
  originalSha256?: string | null;

  /** M2: مفتاح منع تكرار إنشاء الجلسة (Idempotency) */
  @IsOptional()
  @IsUUID()
  clientRequestUuid?: string;
}
