import {
  DEFAULT_PRIVACY_POLICY_URL,
  DEFAULT_SUPPORT_PHONE,
  DEFAULT_SUPPORT_WHATSAPP,
  PublicAppConfigService,
  normalizeSupportPhone,
} from './public-app-config.service';

describe('PublicAppConfigService', () => {
  const originalEnv = process.env;
  let service: PublicAppConfigService;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.PLATFORM_SUPPORT_PHONE;
    delete process.env.PLATFORM_SUPPORT_WHATSAPP;
    delete process.env.PLATFORM_PRIVACY_POLICY_URL;
    service = new PublicAppConfigService();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('returns default support config when env vars are unset', () => {
    expect(service.getSupportConfig()).toEqual({
      supportPhone: DEFAULT_SUPPORT_PHONE,
      supportWhatsApp: DEFAULT_SUPPORT_WHATSAPP,
      privacyPolicyUrl: DEFAULT_PRIVACY_POLICY_URL,
    });
  });

  it('normalizes local Yemeni number (731 050 378) to E.164 and WhatsApp format', () => {
    expect(normalizeSupportPhone('731 050 378')).toEqual({
      e164: '+967731050378',
      whatsapp: '967731050378',
    });
    expect(normalizeSupportPhone('00967 731-050-378')).toEqual({
      e164: '+967731050378',
      whatsapp: '967731050378',
    });
    expect(normalizeSupportPhone('   ')).toBeNull();
  });

  it('derives WhatsApp number from PLATFORM_SUPPORT_PHONE when WhatsApp env is unset', () => {
    process.env.PLATFORM_SUPPORT_PHONE = '771 234 567';

    expect(service.getSupportConfig()).toEqual({
      supportPhone: '+967771234567',
      supportWhatsApp: '967771234567',
      privacyPolicyUrl: DEFAULT_PRIVACY_POLICY_URL,
    });
  });

  it('supports independent PLATFORM_SUPPORT_WHATSAPP and PLATFORM_PRIVACY_POLICY_URL overrides', () => {
    process.env.PLATFORM_SUPPORT_PHONE = '+967771234567';
    process.env.PLATFORM_SUPPORT_WHATSAPP = '731 050 378';
    process.env.PLATFORM_PRIVACY_POLICY_URL = 'https://example.com/privacy';

    expect(service.getSupportConfig()).toEqual({
      supportPhone: '+967771234567',
      supportWhatsApp: '967731050378',
      privacyPolicyUrl: 'https://example.com/privacy',
    });
  });

  it('falls back to default privacy policy URL when env value is invalid', () => {
    process.env.PLATFORM_PRIVACY_POLICY_URL = 'javascript:alert(1)';
    expect(service.getSupportConfig().privacyPolicyUrl).toBe(
      DEFAULT_PRIVACY_POLICY_URL,
    );

    process.env.PLATFORM_PRIVACY_POLICY_URL = 'not-a-valid-url';
    expect(service.getSupportConfig().privacyPolicyUrl).toBe(
      DEFAULT_PRIVACY_POLICY_URL,
    );
  });
});
