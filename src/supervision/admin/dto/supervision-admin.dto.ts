// src/supervision/admin/dto/supervision-admin.dto.ts
import { Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class ListProvinceOfficialsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 25;
}

/**
 * قرار A-02: يُسمح لمدير عام التربية بتعديل البيانات الأساسية فقط (name, phone, email, jobTitle)
 * ويُرفض أي حقل آخر (role, provinceId, districtId, isActive) عبر ValidationPipe(forbidNonWhitelisted).
 */
export class UpdateProvinceOfficialProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string | null;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  jobTitle?: string;
}
