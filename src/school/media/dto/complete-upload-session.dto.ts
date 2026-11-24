// src/school/media/dto/complete-upload-session.dto.ts
// M2: جميع الحقول @IsOptional() لتوافق ValidationPipe({ forbidNonWhitelisted: true })
// مع إبقاء طلبات التطبيقات المنشورة ذات الـ body الفارغ تعمل بلا أي تغيير.
import { Type } from 'class-transformer';
import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';

export class UploadedPartItemDto {
  @IsInt()
  @Min(1)
  part_number!: number;

  @IsString()
  etag!: string;
}

export class CompleteUploadSessionDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UploadedPartItemDto)
  parts?: UploadedPartItemDto[];

  @IsOptional()
  @Matches(/^[a-f0-9]{64}$/i, {
    message: 'original_sha256 must be a 64-char hex SHA-256 digest',
  })
  original_sha256?: string;
}

