// src/school/profile/dto/change-password.dto.ts
import { IsString, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { MaxUtf8Bytes } from '../../../common/validation/max-utf8-bytes.decorator';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';

/**
 * DTO لتغيير كلمة المرور (بدون تسجيل خروج)
 */
export class ChangeMyPasswordDto {
    @Transform(({ value }) =>
        typeof value === 'string' ? normalizePasswordInput(value) : value,
    )
    @IsString()
    @MinLength(6)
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
