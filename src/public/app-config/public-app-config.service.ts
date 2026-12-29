import { Injectable } from '@nestjs/common';

export interface PublicAppSupportConfigResponse {
  supportPhone: string;
  supportWhatsApp: string;
  privacyPolicyUrl: string;
}

export const DEFAULT_SUPPORT_PHONE = '+967731050378';
export const DEFAULT_SUPPORT_WHATSAPP = '967731050378';
export const DEFAULT_PRIVACY_POLICY_URL = 'https://mafhooom.com/privacy';

/**
 * Normalizes a phone number into E.164 (`+...`) and WhatsApp digits-only format.
 * Handles local Yemeni mobile numbers (9 digits starting with 7, e.g. `731 050 378`)
 * by prepending country code `967`.
 */
export function normalizeSupportPhone(
  raw: string | undefined | null,
): { e164: string; whatsapp: string } | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (!digits) return null;
  if (digits.length === 9 && digits.startsWith('7')) {
    digits = `967${digits}`;
  }
  return {
    e164: `+${digits}`,
    whatsapp: digits,
  };
}

function normalizeHttpUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

@Injectable()
export class PublicAppConfigService {
  getSupportConfig(): PublicAppSupportConfigResponse {
    const phoneParsed = normalizeSupportPhone(process.env.PLATFORM_SUPPORT_PHONE);
    const whatsAppParsed = normalizeSupportPhone(
      process.env.PLATFORM_SUPPORT_WHATSAPP,
    );
    const privacyUrl = normalizeHttpUrl(process.env.PLATFORM_PRIVACY_POLICY_URL);

    return {
      supportPhone: phoneParsed?.e164 ?? DEFAULT_SUPPORT_PHONE,
      supportWhatsApp:
        whatsAppParsed?.whatsapp ??
        phoneParsed?.whatsapp ??
        DEFAULT_SUPPORT_WHATSAPP,
      privacyPolicyUrl: privacyUrl ?? DEFAULT_PRIVACY_POLICY_URL,
    };
  }
}
