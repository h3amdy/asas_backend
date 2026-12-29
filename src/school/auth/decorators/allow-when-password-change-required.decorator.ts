// src/school/auth/decorators/allow-when-password-change-required.decorator.ts
import { SetMetadata } from '@nestjs/common';

export const ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY =
  'school:allowWhenPasswordChangeRequired';

export const AllowWhenPasswordChangeRequired = () =>
  SetMetadata(ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY, true);
