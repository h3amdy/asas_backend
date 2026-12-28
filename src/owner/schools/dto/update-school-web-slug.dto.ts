// src/owner/schools/dto/update-school-web-slug.dto.ts
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateSchoolWebSlugDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  webSlug!: string | null;
}
