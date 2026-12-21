// src/supervision/auth/dto/supervision-change-password.dto.ts
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class SupervisionChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  currentPassword: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  newPassword: string;
}
