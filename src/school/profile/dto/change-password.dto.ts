// src/school/profile/dto/change-password.dto.ts
import { IsString, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';

/**
 * DTO لتغيير كلمة المرور (بدون تسجيل خروج)
 */
export class ChangeMyPasswordDto {
    @IsString()
    @MinLength(6)
    @Transform(({ value }) =>
        typeof value === 'string' ? normalizePasswordInput(value) : value,
    )
    oldPassword!: string;

    @IsString()
    @MinLength(6)
    @Transform(({ value }) =>
        typeof value === 'string' ? normalizePasswordInput(value) : value,
    )
    newPassword!: string;
}
