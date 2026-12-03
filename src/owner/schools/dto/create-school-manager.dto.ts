// src/owner/schools/dto/create-school-manager.dto.ts
import { IsNotEmpty, IsOptional, IsString, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { normalizePasswordInput } from '../../../common/security/password-policy.util';

export class CreateSchoolManagerDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  // كلمة المرور اختيارية (للـ update)،
  // لو أرسلت يجب أن تكون طولها >= 6
  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const normalized = normalizePasswordInput(value);
    return normalized.length > 0 ? normalized : undefined;
  })
  @IsString()
  @MinLength(6)
  password?: string;
}