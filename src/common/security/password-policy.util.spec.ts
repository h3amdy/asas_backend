import * as bcrypt from 'bcrypt';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UserType } from '@prisma/client';
import { ThrottlerGuard } from '@nestjs/throttler';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  generateNumericTempPassword,
  getMinPasswordLengthForRole,
  normalizeArabicDigits,
  normalizePasswordInput,
  validatePasswordStrength,
} from './password-policy.util';
import { ProfileController } from '../../school/profile/profile.controller';
import { ProfileService } from '../../school/profile/profile.service';
import { SchoolsService } from '../../owner/schools/schools.service';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { UserCodeGeneratorService } from '../user-code/user-code-generator.service';
import { CreateStudentDto } from '../../school/manager/students/dto/students.dto';
import { CompleteRegistrationDto } from '../../public/student-registration/dto/complete-registration.dto';
import { ChangeMyPasswordDto } from '../../school/profile/dto/change-password.dto';

describe('Password Policy & Unified Numeric Generator (Phase 1)', () => {
  describe('normalizeArabicDigits & normalizePasswordInput', () => {
    it('converts Arabic-Indic and Persian digits to ASCII digits', () => {
      expect(normalizeArabicDigits('٢٢٦١٤٣١')).toBe('2261431');
      expect(normalizeArabicDigits('۴۸۲۹۱۷۵۳')).toBe('48291753');
      expect(normalizeArabicDigits('abc١٢٣')).toBe('abc123');
    });

    it('strips separators only for grouped 8-digit temp or spaced numeric passwords', () => {
      expect(normalizePasswordInput('4829 1753')).toBe('48291753');
      expect(normalizePasswordInput('4829-1753')).toBe('48291753');
      expect(normalizePasswordInput(' ٤٨٢٩-١٧٥٣ ')).toBe('48291753');
      // Preserves intentional hyphens in legacy/custom passwords
      expect(normalizePasswordInput('123-456')).toBe('123-456');
      expect(normalizePasswordInput('my-pass-26')).toBe('my-pass-26');
    });
  });

  describe('generateNumericTempPassword', () => {
    it('generates 8-digit non-weak numeric passwords without Math.random()', () => {
      const mathRandomSpy = jest.spyOn(Math, 'random');
      const generated = new Set<string>();

      for (let i = 0; i < 100; i++) {
        const pwd = generateNumericTempPassword();
        expect(pwd).toMatch(/^[1-9]\d{7}$/);
        expect(validatePasswordStrength(pwd, { minLength: 8 })).toEqual({
          valid: true,
        });
        generated.add(pwd);
      }

      expect(generated.size).toBeGreaterThan(95);
      expect(mathRandomSpy).not.toHaveBeenCalled();
      mathRandomSpy.mockRestore();
    });
  });

  describe('validatePasswordStrength', () => {
    it('enforces 8-char minimum for ADMIN and 6-char minimum for other roles', () => {
      expect(getMinPasswordLengthForRole('ADMIN')).toBe(8);
      expect(getMinPasswordLengthForRole('TEACHER')).toBe(6);
      expect(getMinPasswordLengthForRole('STUDENT')).toBe(6);
      expect(getMinPasswordLengthForRole('PARENT')).toBe(6);

      // 6 non-weak digits: valid for student/teacher, too short for admin
      expect(
        validatePasswordStrength('492715', { role: 'STUDENT' }),
      ).toEqual({ valid: true });
      expect(
        validatePasswordStrength('492715', { role: 'TEACHER' }),
      ).toEqual({ valid: true });
      expect(validatePasswordStrength('492715', { role: 'ADMIN' })).toEqual({
        valid: false,
        reason: 'TOO_SHORT',
        minLength: 8,
      });

      // 8 non-weak digits or letters: valid for admin too
      expect(
        validatePasswordStrength('49271583', { role: 'ADMIN' }),
      ).toEqual({ valid: true });
      expect(
        validatePasswordStrength('khalidhome', { role: 'ADMIN' }),
      ).toEqual({ valid: true });
    });

    it('allows numeric-only, letters-only, or mixed passwords when not weak', () => {
      expect(validatePasswordStrength('739184', { role: 'STUDENT' })).toEqual({
        valid: true,
      });
      expect(validatePasswordStrength('madrasa', { role: 'TEACHER' })).toEqual({
        valid: true,
      });
      expect(validatePasswordStrength('ali2026', { role: 'PARENT' })).toEqual({
        valid: true,
      });
    });

    it.each([
      ['123456', 'COMMON_PASSWORD'],
      ['12345678', 'COMMON_PASSWORD'],
      ['87654321', 'COMMON_PASSWORD'],
      ['000000', 'COMMON_PASSWORD'],
      ['11111111', 'COMMON_PASSWORD'],
      ['112233', 'COMMON_PASSWORD'],
      ['123123', 'COMMON_PASSWORD'],
      ['password', 'COMMON_PASSWORD'],
      ['qwerty123', 'COMMON_PASSWORD'],
      ['55555555', 'REPEATED_OR_LOW_ENTROPY'],
      ['48484848', 'REPEATED_OR_LOW_ENTROPY'],
      ['789789', 'REPEATED_OR_LOW_ENTROPY'],
      ['445566', 'REPEATED_OR_LOW_ENTROPY'],
      ['234567', 'SEQUENTIAL_PATTERN'],
      ['765432', 'SEQUENTIAL_PATTERN'],
      ['bcdefg', 'SEQUENTIAL_PATTERN'],
    ])('rejects weak password %s (%s)', (weakPwd, expectedReason) => {
      const res = validatePasswordStrength(weakPwd, { role: 'STUDENT' });
      expect(res.valid).toBe(false);
      if (!res.valid) {
        expect(res.reason).toBe(expectedReason);
      }
    });

    it('rejects passwords matching or containing school code or phone', () => {
      expect(
        validatePasswordStrength('2261431', {
          role: 'STUDENT',
          userCode: 2261431,
        }),
      ).toMatchObject({ valid: false, reason: 'CONTAINS_PERSONAL_INFO' });

      expect(
        validatePasswordStrength('771234567', {
          role: 'PARENT',
          phone: '+967 771 234 567',
        }),
      ).toMatchObject({ valid: false, reason: 'CONTAINS_PERSONAL_INFO' });

      // Last 6 digits of phone
      expect(
        validatePasswordStrength('234567', {
          role: 'PARENT',
          phone: '771234567',
        }),
      ).toMatchObject({ valid: false, reason: 'CONTAINS_PERSONAL_INFO' });
    });
  });

  describe('ProfileService.changePassword', () => {
    it('rejects weak newPassword with WEAK_PASSWORD, enforces 8 chars for ADMIN, and revokes other sessions only', async () => {
      const oldHash = await bcrypt.hash('48291753', 10);
      const txMock = {
        user: { update: jest.fn().mockResolvedValue({}) },
        authSession: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      };
      const prismaMock = {
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 5,
            userType: UserType.ADMIN,
            code: 2261431,
            phone: '771234567',
            passwordHash: oldHash,
          }),
        },
        $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<void>) =>
          cb(txMock),
        ),
      };
      const service = new ProfileService(prismaMock as unknown as PrismaService);

      // 7-char password rejected for ADMIN (requires 8)
      await expect(
        service.changePassword(
          'admin-uuid',
          {
            oldPassword: '48291753',
            newPassword: '4927158',
          },
          'session-current-uuid',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Weak 8-digit password rejected
      await expect(
        service.changePassword(
          'admin-uuid',
          {
            oldPassword: '48291753',
            newPassword: '12345678',
          },
          'session-current-uuid',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Valid 8-digit password accepted & clears mustChangePassword + revokes other sessions
      const ok = await service.changePassword(
        'admin-uuid',
        {
          oldPassword: '٤٨٢٩-١٧٥٣',
          newPassword: '49271583',
        },
        'session-current-uuid',
      );
      expect(ok).toEqual({ success: true });
      expect(txMock.user.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: {
          passwordHash: expect.stringMatching(/^\$2[aby]\$/),
          mustChangePassword: false,
          passwordChangedAt: expect.any(Date),
        },
      });
      expect(txMock.authSession.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 5,
          revokedAt: null,
          uuid: { not: 'session-current-uuid' },
        },
        data: {
          revokedAt: expect.any(Date),
          revokeReason: 'PASSWORD_CHANGED',
        },
      });
    });

    it('revokes all active sessions if currentSessionUuid is omitted', async () => {
      const oldHash = await bcrypt.hash('48291753', 10);
      const txMock = {
        user: { update: jest.fn().mockResolvedValue({}) },
        authSession: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
      };
      const prismaMock = {
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 6,
            userType: UserType.STUDENT,
            code: 2261431,
            phone: null,
            passwordHash: oldHash,
          }),
        },
        $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<void>) =>
          cb(txMock),
        ),
      };
      const service = new ProfileService(prismaMock as unknown as PrismaService);

      await expect(
        service.changePassword('stu-uuid', {
          oldPassword: '48291753',
          newPassword: '492715',
        }),
      ).resolves.toEqual({ success: true });
      expect(txMock.authSession.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 6,
          revokedAt: null,
        },
        data: {
          revokedAt: expect.any(Date),
          revokeReason: 'PASSWORD_CHANGED',
        },
      });
    });
  });

  describe('SchoolsService.resetManagerPasswordForSchool', () => {
    it('generates 8-digit password, sets mustChangePassword=true, and revokes active sessions', async () => {
      const txMock = {
        user: {
          update: jest.fn().mockResolvedValue({
            code: 2261431,
            name: 'مدير المدرسة',
          }),
        },
        authSession: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
      };
      const prismaMock = {
        school: {
          findUnique: jest.fn().mockResolvedValue({
            id: 1,
            uuid: 'school-uuid-1',
            name: 'مدرسة النور',
            schoolCode: 1001,
            appType: 'PUBLIC',
            isDeleted: false,
          }),
        },
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 99,
            code: 2261431,
            name: 'مدير المدرسة',
          }),
        },
        $transaction: jest.fn(async (cb: (tx: typeof txMock) => Promise<any>) =>
          cb(txMock),
        ),
      };

      const service = new SchoolsService(
        prismaMock as unknown as PrismaService,
        {} as unknown as UserCodeGeneratorService,
        { recordTx: jest.fn() } as unknown as SupervisionAuditService,
      );

      const res = await service.resetManagerPasswordForSchool('school-uuid-1');

      expect(res.newPassword).toMatch(/^[1-9]\d{7}$/);
      expect(txMock.user.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: {
          passwordHash: expect.stringMatching(/^\$2[aby]\$/),
          mustChangePassword: true,
        },
      });
      expect(txMock.authSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 99, revokedAt: null },
        data: {
          revokedAt: expect.any(Date),
          revokeReason: 'PASSWORD_CHANGED',
        },
      });
    });
  });

  describe('ProfileService.getMe & DTO Password Hardening', () => {
    it('returns mustChangePassword in ProfileService.getMe()', async () => {
      const prismaMock = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce({
              uuid: 'u-1',
              userType: UserType.STUDENT,
              code: 2261431,
              name: 'طالب',
              displayName: 'طالب',
              gender: 'MALE',
              phone: null,
              email: null,
              province: null,
              district: null,
              addressArea: null,
              addressDetails: null,
              mustChangePassword: true,
              updatedAt: new Date(),
              avatarMediaAsset: null,
            })
            .mockResolvedValueOnce({
              uuid: 'u-1',
              userType: UserType.STUDENT,
              code: 2261431,
              name: 'طالب',
              displayName: 'طالب',
              gender: 'MALE',
              phone: null,
              email: null,
              province: null,
              district: null,
              addressArea: null,
              addressDetails: null,
              mustChangePassword: false,
              updatedAt: new Date(),
              avatarMediaAsset: null,
            }),
        },
      };
      const service = new ProfileService(prismaMock as unknown as PrismaService);

      const first = await service.getMe('u-1');
      expect(first.mustChangePassword).toBe(true);

      const second = await service.getMe('u-1');
      expect(second.mustChangePassword).toBe(false);
    });

    it('CreateStudentDto rejects whitespace-only/padded-short passwords and normalizes grouped Arabic digits', async () => {
      const blankDto = plainToInstance(CreateStudentDto, {
        name: 'طالب تجريبي',
        password: '      ',
        gradeId: 1,
        sectionId: 1,
      });
      expect(await validate(blankDto)).not.toHaveLength(0);

      const paddedShortDto = plainToInstance(CreateStudentDto, {
        name: 'طالب تجريبي',
        password: '  12  ',
        gradeId: 1,
        sectionId: 1,
      });
      expect(await validate(paddedShortDto)).not.toHaveLength(0);

      const arabicDto = plainToInstance(CreateStudentDto, {
        name: 'طالب تجريبي',
        password: ' ٤٨٢٩-١٧٥٣ ',
        gradeId: 1,
        sectionId: 1,
      });
      expect(await validate(arabicDto)).toHaveLength(0);
      expect(arabicDto.password).toBe('48291753');
    });

    it('CompleteRegistrationDto normalizes Arabic-Indic password digits', async () => {
      const dto = plainToInstance(CompleteRegistrationDto, {
        registrationToken: 'tok-123',
        name: 'طالب',
        gender: 'MALE',
        provinceId: 1,
        districtId: 1,
        gradeId: 1,
        password: '٤٩٢٧١٥',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.password).toBe('492715');
    });

    it('ChangeMyPasswordDto rejects passwords exceeding 72 UTF-8 bytes', async () => {
      const dto = plainToInstance(ChangeMyPasswordDto, {
        oldPassword: '48291753',
        newPassword: 'أ'.repeat(40), // 80 UTF-8 bytes > 72
      });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'newPassword')).toBe(true);
    });

    it('containsPersonalInfo rejects passwords embedding last 6 phone digits with extra chars/digits', () => {
      expect(
        validatePasswordStrength('7712345679', {
          role: 'PARENT',
          phone: '+967 771 234 567',
        }),
      ).toMatchObject({ valid: false, reason: 'CONTAINS_PERSONAL_INFO' });

      expect(
        validatePasswordStrength('ali234567', {
          role: 'STUDENT',
          phone: '+967 771 234 567',
        }),
      ).toMatchObject({ valid: false, reason: 'CONTAINS_PERSONAL_INFO' });
    });

    it('ProfileService.changePassword rejects suspended user (isActive=false) with ForbiddenException', async () => {
      const oldHash = await bcrypt.hash('48291753', 10);
      const prismaMock = {
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: 7,
            userType: UserType.STUDENT,
            code: 2261431,
            phone: '771234567',
            isActive: false,
            passwordHash: oldHash,
          }),
          update: jest.fn(),
        },
      };
      const service = new ProfileService(prismaMock as unknown as PrismaService);

      await expect(
        service.changePassword('suspended-uuid', {
          oldPassword: '48291753',
          newPassword: '49271583',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('ProfileController.changePassword preserves ThrottlerGuard metadata', () => {
      const guards = Reflect.getMetadata(
        '__guards__',
        ProfileController.prototype.changePassword,
      ) as unknown[];
      expect(Array.isArray(guards)).toBe(true);
      expect(guards).toContain(ThrottlerGuard);
    });
  });
});
