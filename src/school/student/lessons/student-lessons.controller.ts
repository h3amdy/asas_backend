import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StudentLessonsService } from './student-lessons.service';
import { SchoolJwtAuthGuard } from '../../auth/guards/school-jwt-auth.guard';
import { SchoolContextGuard } from '../../common/guards/school-context.guard';
import { ParentStudentContextGuard } from '../../common/guards/parent-student-context.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { SubscriptionGuard } from '../../common/guards/subscription.guard';
import { AcknowledgeLessonUpdateDto } from './dto/acknowledge-lesson-update.dto';

/**
 * 📖 Student Lessons Controller
 *
 * GET /school/student/my-lessons?subjectUuid=xxx → قائمة دروس المادة
 * GET /school/student/lesson/:lessonUuid         → تفاصيل درس (محتوى)
 */
@Controller('school/student')
@UseGuards(SchoolJwtAuthGuard, SchoolContextGuard, ParentStudentContextGuard, RolesGuard)
@Roles('STUDENT')
export class StudentLessonsController {
    constructor(private readonly service: StudentLessonsService) { }

    @Get('my-lessons')
    getMyLessons(
        @Req() req: any,
        @Query('subjectUuid') subjectUuid: string,
    ) {
        return this.service.getMyLessons(
            req.schoolContext.id,
            req.user.sub,
            subjectUuid,
        );
    }

    @Get('lesson/:lessonUuid')
    @UseGuards(SubscriptionGuard)
    getLessonDetail(
        @Req() req: any,
        @Param('lessonUuid') lessonUuid: string,
    ) {
        return this.service.getLessonDetail(
            req.schoolContext.id,
            req.user.sub,
            lessonUuid,
        );
    }

    @Get('my-summary')
    getMySummary(@Req() req: any) {
        return this.service.getMySummary(
            req.schoolContext.id,
            req.user.sub,
        );
    }

    @Post('lesson/:lessonUuid/acknowledge-update')
    @UseGuards(SubscriptionGuard)
    acknowledgeLessonUpdate(
        @Req() req: any,
        @Param('lessonUuid') lessonUuid: string,
        @Body() dto: AcknowledgeLessonUpdateDto,
    ) {
        return this.service.acknowledgeLessonUpdate(
            req.schoolContext.id,
            req.user.sub,
            lessonUuid,
            dto,
        );
    }
}
