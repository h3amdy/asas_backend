// src/school/teacher/lessons/dto/save-targeting.dto.ts
import { ArrayMinSize, IsArray, IsEnum, IsOptional, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export enum LinkType {
    SLOT_COVERAGE = 'SLOT_COVERAGE',
    ADDITIONAL = 'ADDITIONAL',
}

export class SlotAssignmentDto {
    @IsString()
    sectionUuid: string;

    @IsString()
    slotUuid: string;

    @IsOptional()
    @IsString()
    weekDate?: string; // MS-13A: "2026-09-01" — per-week targeting
}

export class SaveTargetingDto {
    @IsArray()
    @ArrayMinSize(1, { message: 'يجب اختيار شعبة واحدة على الأقل' })
    @IsString({ each: true })
    sectionUuids: string[];

    @IsEnum(LinkType)
    linkType: LinkType;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => SlotAssignmentDto)
    slotAssignments?: SlotAssignmentDto[];
}
