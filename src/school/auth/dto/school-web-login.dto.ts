// src/school/auth/dto/school-web-login.dto.ts
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';
import {
  normalizeArabicDigits,
  normalizePasswordInput,
} from '../../../common/security/password-policy.util';

export class SchoolWebLoginDto {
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
}
