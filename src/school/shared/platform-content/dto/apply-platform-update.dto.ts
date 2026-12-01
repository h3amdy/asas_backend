import { IsIn, IsOptional } from 'class-validator';

export class ApplyPlatformUpdateDto {
    @IsOptional()
    @IsIn(['ALL', 'CONTENT', 'QUESTIONS'], {
        message: 'نطاق التحديث يجب أن يكون ALL أو CONTENT أو QUESTIONS',
    })
    scope?: 'ALL' | 'CONTENT' | 'QUESTIONS';
}
