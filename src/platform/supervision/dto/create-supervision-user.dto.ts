// src/platform/supervision/dto/create-supervision-user.dto.ts
import {
  IsEmail,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SupervisionRole } from '@prisma/client';

export class CreateSupervisionUserDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  username: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  jobTitle: string;

  @IsEnum(SupervisionRole)
  role: SupervisionRole;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  provinceId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  districtId?: number | null;

  @IsOptional()
  @IsEmail()
  @MaxLength(160)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  initialPassword?: string;
}
