// 🛡️ STG-001: تحميل .env قبل أي شيء آخر — مطلوب لأن PM2 يشغّل node dist/main.js مباشرة
import 'dotenv/config';

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { validateEnvironment } from './config/environment-safety';
import { getSupervisionAllowedOrigins } from './supervision/auth/utils/cookie-csrf.util';

// ── BigInt → JSON: Prisma يُرجع BigInt لكن JSON.stringify لا يدعمه ──
// eslint-disable-next-line no-extend-native
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};
async function bootstrap() {
  // 🛡️ STG-001: التحقق من سلامة الإعدادات قبل بدء التطبيق
  validateEnvironment();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  app.useBodyParser('json', { limit: '5mb' });
  app.useBodyParser('raw', { limit: '100mb' });

  // 🛡️ Trust proxy: Nginx على نفس الخادم يمرر X-Real-IP و X-Forwarded-For
  // 'loopback' = نثق فقط بالطلبات من 127.0.0.1 (Nginx المحلي)
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 'loopback');

  // 🛡️ تفعيل CORS بقائمة نطاقات صريحة + credentials: true لدعم Cookies بوابة الإشراف (C-04 أ)
  // مع فصل CORS_ALLOWED_ORIGINS (مثل لوحة المالك والموقع) عن SUPERVISION_ALLOWED_ORIGINS الخاصة بـ CSRF بوابة الإشراف
  // والسماح للطلبات بلا Origin (تطبيقات الجوال Flutter والأدوات الخادمية)
  const extraCorsOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const allowedCorsOrigins = new Set([
    ...getSupervisionAllowedOrigins(),
    ...extraCorsOrigins,
  ]);
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = origin.replace(/\/+$/, '');
      if (allowedCorsOrigins.has(normalized)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Accept',
      'Authorization',
      'X-CSRF-Token',
      'X-Request-Id',
      'X-School-Code',
    ],
  });

  // ✅ إضافة prefix لجميع الـ routes
  app.setGlobalPrefix('api/v1');

  // ✅ تفعيل الـ ValidationPipe زي ما هو
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,            // يحذف الحقول الزيادة
      forbidNonWhitelisted: true, // يرمي خطأ لو فيه حقل مش معروف
      transform: true,            // يحول body إلى DTO تلقائياً
    }),
  );

  // ✅ قراءة البورت من env (مهم للـ VPS)
  const port = process.env.PORT || 3000;
  await app.listen(port);

  const appEnv = process.env.APP_ENV || 'unknown';
  console.log(`🚀 Server is running on port ${port} [${appEnv}]`);
}
bootstrap();