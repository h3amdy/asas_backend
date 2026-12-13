// src/platform/media/dto/adopt-from-school.dto.ts
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { MediaKind } from '@prisma/client';

/**
 * عنصر واحد من مراجع الوسائط المطلوب ترحيل ملكيتها من المدرسة إلى المنصة.
 */
export class AdoptMediaAssetItemDto {
  @IsUUID('4', { message: 'معرّف الوسيط يجب أن يكون UUID v4 صالحاً' })
  uuid!: string;

  @IsOptional()
  @IsEnum(MediaKind, {
    message: 'نوع الوسيط المتوقع يجب أن يكون IMAGE أو AUDIO أو VIDEO أو DOCUMENT',
  })
  expectedKind?: MediaKind;
}

/**
 * POST /api/v1/platform/media/adopt-from-school
 * طلب ترحيل مجموعة وسائط من نطاق المدرسة إلى ملكية المنصة (All-or-Nothing).
 */
export class AdoptFromSchoolDto {
  @IsArray({ message: 'قائمة الوسائط (assets) مطلوبة' })
  @ArrayMinSize(1, { message: 'يجب تحديد وسيط واحد على الأقل للترحيل' })
  @ArrayMaxSize(100, { message: 'الحد الأقصى للترحيل في طلب واحد هو 100 وسيط' })
  @ValidateNested({ each: true })
  @Type(() => AdoptMediaAssetItemDto)
  assets!: AdoptMediaAssetItemDto[];
}

