// src/supervision/auth/guards/supervision-user-throttler.guard.ts
import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * حارس تقييد معدل الطلبات مخصص لبوابة الإشراف والتقارير:
 * - يتتبع الاستهلاك بمعرّف المستخدم المصادق (`supervisionActor.userUuid`) بدلاً من IP المشترك
 *   داخل مكاتب التربية أو المدارس، حتى لا يحظر مستخدم واحد زملاءه خلف نفس الشبكة.
 * - يجب وضعه بعد `SupervisionJwtAuthGuard` في `@UseGuards(...)`.
 * - عند غياب `supervisionActor` لأي سبب، يعود تلقائياً للتتبع الافتراضي عبر IP.
 */
@Injectable()
export class SupervisionUserThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const userUuid = req?.supervisionActor?.userUuid;
    if (typeof userUuid === 'string' && userUuid.trim().length > 0) {
      return `sup_user:${userUuid.trim()}`;
    }
    return super.getTracker(req);
  }
}
