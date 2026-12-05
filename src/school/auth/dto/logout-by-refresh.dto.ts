// src/school/auth/dto/logout-by-refresh.dto.ts
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';

/**
 * MULTI-ACCOUNT-ARCH-001 (BE-2 / BE-REV-001 / P1-6):
 * DTO لإلغاء جلسة خاملة انتهى Access Token الخاص بها (أو خروج Offline متأخر)
 * عبر إثبات الملكية بـ (sessionId + refreshToken + deviceFingerprint).
 */
export class LogoutByRefreshDto {
  @IsUUID()
  sessionId!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  refreshToken!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  deviceFingerprint!: string;
}
