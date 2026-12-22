// src/owner/schools/dto/create-school.dto.ts
import {
  IsString,
  IsOptional,
  IsEnum,
  IsEmail,
  IsInt,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AppType, SchoolSector } from '@prisma/client';

export class CreateSchoolDto {
  @IsString()
  name: string;

  // PUBLIC / PRIVATE
  @IsEnum(AppType)
  appType: AppType;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  province?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  districtId?: number;

  @IsOptional()
  @IsString()
  educationType?: string; // حكومي / أهلي

  @IsOptional()
  @IsEnum(SchoolSector)
  sector?: SchoolSector; // GOVERNMENT / PRIVATE

  @IsOptional()
  @IsString()
  ownerNotes?: string;

  @IsOptional()
  @IsString()
  primaryColor?: string;

  @IsOptional()
  @IsString()
  secondaryColor?: string;

  @IsOptional()
  @IsString()
  backgroundColor?: string;
}