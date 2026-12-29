// src/school/profile/profile.controller.ts
import { Body, Controller, Get, Patch, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ProfileService } from './profile.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ChangeMyPasswordDto } from './dto/change-password.dto';
import { SchoolJwtAuthGuard } from '../auth/guards/school-jwt-auth.guard';
import { AllowWhenPasswordChangeRequired } from '../auth/decorators/allow-when-password-change-required.decorator';
import { SchoolContextGuard } from '../common/guards/school-context.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { CurrentSchoolUser } from '../common/decorators/current-user.decorator';

/**
 * 👤 متحكم الملف الشخصي لمستخدمي المدرسة
 * جميع الـ endpoints محمية بـ JWT + School Context
 */
@Controller('school/profile')
@UseGuards(SchoolJwtAuthGuard, SchoolContextGuard)
export class ProfileController {
    constructor(private readonly profileService: ProfileService) { }

    /**
     * GET /school/profile/me
     * جلب بيانات الملف الشخصي
     */
    @Get('me')
    getMe(@CurrentUser() user: CurrentSchoolUser) {
        return this.profileService.getMe(user.sub);
    }

    /**
     * PATCH /school/profile/me
     * تعديل بيانات الملف الشخصي
     */
    @Patch('me')
    updateMe(
        @CurrentUser() user: CurrentSchoolUser,
        @Body() dto: UpdateProfileDto,
    ) {
        return this.profileService.updateMe(user.sub, dto);
    }

    /**
     * POST /school/profile/change-password
     * تغيير كلمة المرور مع الإبقاء على الجلسة الحالية وإلغاء جلسات المستخدم الأخرى (BE-4 / BE-REV-003 / Audit H-02)
     */
    @Post('change-password')
    @AllowWhenPasswordChangeRequired()
    @UseGuards(ThrottlerGuard)
    @Throttle({ short: { ttl: 60000, limit: 5 }, long: { ttl: 3600000, limit: 20 } })
    changePassword(
        @CurrentUser() user: CurrentSchoolUser,
        @Body() dto: ChangeMyPasswordDto,
    ) {
        return this.profileService.changePassword(user.sub, dto, user.sid);
    }
}
