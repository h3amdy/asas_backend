// src/school/profile/dto/change-password.dto.ts
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';

/**
 * DTO لتغيير كلمة المرور (بدون تسجيل خروج — Audit H-02: حدود bcrypt 72 بايت وتوافق 4 أحرف للتسجيل الذاتي)
 */
export class ChangeMyPasswordDto {
    @Transform(({ value }) =>
        typeof value === 'string' ? normalizePasswordInput(value) : value,
    )
    @IsString()
    @IsNotEmpty()
    @MaxLength(72)
    @MaxUtf8Bytes(72)
    oldPassword!: string;

    @Transform(({ value }) =>
        typeof value === 'string' ? normalizePasswordInput(value) : value,
    )
    @IsString()
    @MinLength(6)
    @MaxLength(72)
    @MaxUtf8Bytes(72)
    newPassword!: string;
}
