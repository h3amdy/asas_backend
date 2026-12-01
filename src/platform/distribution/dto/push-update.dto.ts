import {
    ArrayMinSize,
    IsArray,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
} from 'class-validator';

export class PushUpdateDto {
    @IsArray()
    @ArrayMinSize(1, { message: 'يجب تحديد درس واحد على الأقل' })
    @IsUUID('4', { each: true })
    lessonTemplateUuids: string[];

    @IsOptional()
    @IsArray()
    @IsUUID('4', { each: true })
    schoolUuids?: string[];

    @IsOptional()
    @IsString()
    @MaxLength(500, { message: 'ملاحظة التحديث يجب ألا تتجاوز 500 حرف' })
    updateNote?: string;
}
