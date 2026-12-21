// src/supervision/auth/dto/supervision-login.dto.ts
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SupervisionSessionAccountKind } from '@prisma/client';

export class SupervisionLoginDto {
  @IsEnum(SupervisionSessionAccountKind)
  accountKind: SupervisionSessionAccountKind;

  @ValidateIf((o) => o.accountKind === SupervisionSessionAccountKind.OFFICIAL)
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  username?: string;

  @ValidateIf(
    (o) => o.accountKind === SupervisionSessionAccountKind.SCHOOL_PRINCIPAL,
  )
  @Type(() => Number)
  @IsInt()
  @Min(1)
  schoolCode?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  password: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  requestId?: string;
}
