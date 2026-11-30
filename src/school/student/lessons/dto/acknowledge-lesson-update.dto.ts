import { IsInt, IsOptional, Min } from 'class-validator';

export class AcknowledgeLessonUpdateDto {
    @IsOptional()
    @IsInt()
    @Min(1)
    seenContentRevision?: number;

    @IsOptional()
    @IsInt()
    @Min(1)
    seenQuestionsRevision?: number;
}
