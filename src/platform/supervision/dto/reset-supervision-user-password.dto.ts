// src/platform/supervision/dto/reset-supervision-user-password.dto.ts
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class ResetSupervisionUserPasswordDto {
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  initialPassword?: string;
}
