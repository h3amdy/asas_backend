import {
    generateNumericTempPassword,
    TEMP_NUMERIC_PASSWORD_LENGTH,
} from '../../../common/security/password-policy.util';

/**
 * توليد كلمة مرور مؤقتة رقمية عشوائية (8 أرقام) باستخدام CSPRNG.
 * تُستخدم موحّدةً لجميع الأدوار (طلاب / معلمين / أولياء أمور) عند الإنشاء أو إعادة التعيين.
 */
export function generateReadablePassword(
    length = TEMP_NUMERIC_PASSWORD_LENGTH,
): string {
    return generateNumericTempPassword(length);
}
