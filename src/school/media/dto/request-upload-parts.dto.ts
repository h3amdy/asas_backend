// src/school/media/dto/request-upload-parts.dto.ts
// M2: تجديد/طلب روابط UploadPart الموقّعة (قصيرة الصلاحية <= 15 دقيقة)
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, Min } from 'class-validator';

export class RequestUploadPartsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  part_numbers!: number[];
}

