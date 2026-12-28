// src/school/auth/dto/school-web-logout.dto.ts
import { IsBoolean, IsOptional } from 'class-validator';

export class SchoolWebLogoutDto {
  @IsOptional()
  @IsBoolean()
  logoutAll?: boolean;
}
