import { IsArray, IsOptional, IsUUID, ArrayMinSize } from 'class-validator';

export class PreviewUpdateDto {
    @IsArray()
    @ArrayMinSize(1, { message: 'يجب تحديد درس واحد على الأقل' })
    @IsUUID('4', { each: true })
    lessonTemplateUuids: string[];

    @IsOptional()
    @IsArray()
    @IsUUID('4', { each: true })
    schoolUuids?: string[];
}
