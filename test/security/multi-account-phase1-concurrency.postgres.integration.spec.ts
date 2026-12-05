/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DeviceType, RevokeReason, UserType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../src/prisma/prisma.service';
import { SCHOOL_AUTH_ERRORS, SCHOOL_AUTH_JWT } from '../../src/school/auth/constants';
import { LoginLockoutService } from '../../src/school/auth/login-lockout.service';
import { SchoolAuthService } from '../../src/school/auth/school-auth.service';
import { ProfileService } from '../../src/school/profile/profile.service';
import { SessionsService } from '../../src/school/sessions/sessions.service';
import { sha256 } from '../../src/school/auth/utils/crypto.util';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

function resolvePgBinary(name: 'createdb' | 'dropdb'): string {
  const candidates = [
    `/usr/local/opt/libpq/bin/${name}`,
    `/opt/homebrew/opt/libpq/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return name;
}

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_ma_p1_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: invalid test database name "${dbName}".`);
  }
}

describe('MULTI-ACCOUNT-ARCH-001 Phase 1 Hardening — Real PostgreSQL Concurrency & Isolation Integration', () => {
  jest.setTimeout(120_000);

  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;

  let prismaA: PrismaService;
  let prismaB: PrismaService;
  let sessionsA: SessionsService;
  let sessionsB: SessionsService;
  let authA: SchoolAuthService;
  let authB: SchoolAuthService;
  let profileA: ProfileService;
  let profileB: ProfileService;
  let jwtService: JwtService;

  let school1Id: number;
  let school2Id: number;
  let userA: { id: number; uuid: string; code: number };
  let userB: { id: number; uuid: string; code: number };
  const plainPass = '48291753';

  beforeAll(async () => {
    tempDbName = `asas_ma_p1_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    assertSafeTestDb(tempDbName);

    const dbUser = process.env.PGUSER || process.env.USER || 'postgres';
    tempDbUrl = `postgresql://${dbUser}@localhost:5432/${tempDbName}?connection_limit=10`;

    await execFileAsync(resolvePgBinary('createdb'), [
      '-h',
      'localhost',
      '-p',
      '5432',
      tempDbName,
    ]);
    dbCreated = true;

    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl },
    });

    process.env.DATABASE_URL = tempDbUrl;
    process.env.JWT_SECRET = 'pg-test-secret-key-for-multi-account-phase1';

    prismaA = new PrismaService();
    prismaB = new PrismaService();
    await prismaA.$connect();
    await prismaB.$connect();

    jwtService = new JwtService({
      secret: process.env.JWT_SECRET,
    });

    sessionsA = new SessionsService(prismaA);
    sessionsB = new SessionsService(prismaB);
    const lockoutA = new LoginLockoutService(prismaA);
    const lockoutB = new LoginLockoutService(prismaB);

    authA = new SchoolAuthService(prismaA, jwtService, sessionsA, lockoutA);
    authB = new SchoolAuthService(prismaB, jwtService, sessionsB, lockoutB);
    profileA = new ProfileService(prismaA);
    profileB = new ProfileService(prismaB);

    const passwordHash = await bcrypt.hash(plainPass, 10);

    const s1 = await prismaA.school.create({
      data: {
        name: 'مدرسة الأمل',
        displayName: 'مدرسة الأمل',
        schoolCode: 1001,
        appType: 'PUBLIC',
        primaryColor: '#1E88E5',
        isActive: true,
      },
    });
    const s2 = await prismaA.school.create({
      data: {
        name: 'مدرسة النور',
        displayName: 'مدرسة النور',
        schoolCode: 1002,
        appType: 'PUBLIC',
        primaryColor: '#43A047',
        isActive: true,
      },
    });
    school1Id = s1.id;
    school2Id = s2.id;

    const uA = await prismaA.user.create({
      data: {
        schoolId: school1Id,
        userType: UserType.TEACHER,
        code: 2261431,
        name: 'أحمد المعلم',
        displayName: 'أحمد المعلم',
        passwordHash,
        isActive: true,
      },
    });
    const uB = await prismaA.user.create({
      data: {
        schoolId: school2Id,
        userType: UserType.STUDENT,
        code: 2228871,
        name: 'سارة الطالبة',
        displayName: 'سارة الطالبة',
        passwordHash,
        isActive: true,
      },
    });
    userA = { id: uA.id, uuid: uA.uuid, code: uA.code };
    userB = { id: uB.id, uuid: uB.uuid, code: uB.code };
  });

  afterAll(async () => {
    try {
      await prismaA?.$disconnect();
      await prismaB?.$disconnect();
    } finally {
      if (dbCreated) {
        assertSafeTestDb(tempDbName);
        await execFileAsync(resolvePgBinary('dropdb'), [
          '-h',
          'localhost',
          '-p',
          '5432',
          '--if-exists',
          '--force',
          tempDbName,
        ]);
      }
    }
  });

  it('1. Multi-account isolation: two users from different schools share one deviceFingerprint with independent UserDevice & AuthSession rows', async () => {
    const sharedFp = 'shared-phone-fp-001';

    const loginA = await authA.login(
      {
        identifier: String(userA.code),
        password: plainPass,
        deviceFingerprint: sharedFp,
        deviceType: 'ANDROID',
        pushToken: 'fcm-user-a',
      },
      { clientIp: '198.51.100.10' },
    );
    const loginB = await authB.login(
      {
        identifier: String(userB.code),
        password: plainPass,
        deviceFingerprint: sharedFp,
        deviceType: 'ANDROID',
        pushToken: 'fcm-user-b',
      },
      { clientIp: '198.51.100.10' },
    );

    const devices = await prismaA.userDevice.findMany({
      where: { deviceFingerprint: sharedFp },
    });
    expect(devices).toHaveLength(2);

    // Logging out User A via logout-by-refresh revokes ONLY User A and clears ONLY User A's pushToken
    const logoutRes = await authA.logoutByRefresh({
      sessionId: loginA.sessionId,
      refreshToken: loginA.refreshToken,
      deviceFingerprint: sharedFp,
    });
    expect(logoutRes).toEqual({ success: true });

    // Idempotent retry
    const retryRes = await authA.logoutByRefresh({
      sessionId: loginA.sessionId,
      refreshToken: loginA.refreshToken,
      deviceFingerprint: sharedFp,
    });
    expect(retryRes).toEqual({ success: true });

    const devA = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userA.id, deviceFingerprint: sharedFp } },
    });
    const devB = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userB.id, deviceFingerprint: sharedFp } },
    });
    expect(devA?.pushToken).toBeNull();
    expect(devB?.pushToken).toBe('fcm-user-b');

    // User B refresh still succeeds cleanly via single-tx P1-4
    const refreshedB = await authB.refresh({
      sessionId: loginB.sessionId,
      refreshToken: loginB.refreshToken,
      deviceFingerprint: sharedFp,
      deviceType: 'ANDROID',
    });
    expect(refreshedB.accessToken).toBeTruthy();
    expect(refreshedB.school.primaryColor).toBe('#43A047');

    // Cleanup B's session
    await authB.logoutByRefresh({
      sessionId: refreshedB.sessionId,
      refreshToken: refreshedB.refreshToken,
      deviceFingerprint: sharedFp,
    });
  });

  it('2. P1-1 Real PostgreSQL concurrency: refresh vs logout-by-refresh has ZERO 40P01 deadlocks and stale RT1 never kills rotated RT2', async () => {
    const fp = 'race-refresh-logout-fp';

    for (let i = 0; i < 6; i++) {
      const loginRes = await authA.login(
        {
          identifier: String(userA.code),
          password: plainPass,
          deviceFingerprint: fp,
          deviceType: 'ANDROID',
          pushToken: `fcm-iter-${i}`,
        },
        { clientIp: '198.51.100.11' },
      );

      const [refreshOutcome, logoutOutcome] = await Promise.allSettled([
        authA.refresh({
          sessionId: loginRes.sessionId,
          refreshToken: loginRes.refreshToken,
          deviceFingerprint: fp,
          deviceType: 'ANDROID',
        }),
        authB.logoutByRefresh({
          sessionId: loginRes.sessionId,
          refreshToken: loginRes.refreshToken,
          deviceFingerprint: fp,
        }),
      ]);

      // Must NEVER hit PostgreSQL deadlock (40P01)
      for (const outcome of [refreshOutcome, logoutOutcome]) {
        if (outcome.status === 'rejected') {
          expect(String(outcome.reason)).not.toContain('40P01');
          expect(outcome.reason).toBeInstanceOf(ForbiddenException);
        }
      }

      // Exactly one succeeds:
      // - If refresh won (rotated RT1 -> RT2), logout with stale RT1 MUST be rejected and session MUST stay active!
      // - If logout won, refresh MUST be rejected with SESSION_REVOKED!
      expect(refreshOutcome.status === 'fulfilled' || logoutOutcome.status === 'fulfilled').toBe(true);
      expect(refreshOutcome.status === 'fulfilled' && logoutOutcome.status === 'fulfilled').toBe(false);

      const dbSession = await prismaA.authSession.findUnique({
        where: { uuid: loginRes.sessionId },
      });

      if (refreshOutcome.status === 'fulfilled') {
        expect(dbSession?.revokedAt).toBeNull();
        // Clean up rotated session before next iteration
        await authA.logoutByRefresh({
          sessionId: refreshOutcome.value.sessionId,
          refreshToken: refreshOutcome.value.refreshToken,
          deviceFingerprint: fp,
        });
      } else {
        expect(dbSession?.revokedAt).not.toBeNull();
        expect(dbSession?.revokeReason).toBe(RevokeReason.LOGOUT);
      }
    }
  });

  it('3. P1-1 Real PostgreSQL concurrency: logout never wipes pushToken of concurrent fresh login, and never overwrites ADMIN_REVOKE', async () => {
    const fp = 'race-login-pushtoken-fp';
    const initial = await authA.login(
      {
        identifier: String(userA.code),
        password: plainPass,
        deviceFingerprint: fp,
        deviceType: 'ANDROID',
        pushToken: 'fcm-old',
      },
      { clientIp: '198.51.100.12' },
    );

    // Run revokeSession (Conn A) concurrently with a new login (Conn B) on the same UserDevice
    const [revokeRes, freshLoginRes] = await Promise.all([
      sessionsA.revokeSession({
        sessionUuid: initial.sessionId,
        reason: 'LOGOUT',
      }),
      authB.login(
        {
          identifier: String(userA.code),
          password: plainPass,
          deviceFingerprint: fp,
          deviceType: 'ANDROID',
          pushToken: 'fcm-fresh-new',
        },
        { clientIp: '198.51.100.12' },
      ),
    ]);

    expect(revokeRes).toEqual({ success: true });
    expect(freshLoginRes.sessionId).toBeTruthy();

    // Because user_devices is locked FOR UPDATE in both paths, fcm-fresh-new MUST survive!
    const deviceAfter = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userA.id, deviceFingerprint: fp } },
    });
    expect(deviceAfter?.pushToken).toBe('fcm-fresh-new');

    // Audit-trail immutability: ADMIN_REVOKE must NOT be overwritten by a subsequent logout-by-refresh
    await sessionsA.revokeSession({
      sessionUuid: freshLoginRes.sessionId,
      reason: 'ADMIN_REVOKE',
    });
    await authB.logoutByRefresh({
      sessionId: freshLoginRes.sessionId,
      refreshToken: freshLoginRes.refreshToken,
      deviceFingerprint: fp,
    });
    const sessionAfter = await prismaA.authSession.findUnique({
      where: { uuid: freshLoginRes.sessionId },
    });
    expect(sessionAfter?.revokeReason).toBe(RevokeReason.ADMIN_REVOKE);
  });

  it('4. P1-2 Real PostgreSQL concurrency: concurrent changePassword uses atomic CAS, clears evicted device pushToken, and preserves other user on same phone', async () => {
    const dev1Fp = 'chgpw-phone-1';
    const dev2Fp = 'chgpw-phone-2';

    const s1A = await authA.login(
      {
        identifier: String(userA.code),
        password: plainPass,
        deviceFingerprint: dev1Fp,
        deviceType: 'ANDROID',
        pushToken: 'fcm-userA-dev1',
      },
      { clientIp: '198.51.100.13' },
    );
    const s2A = await authB.login(
      {
        identifier: String(userA.code),
        password: plainPass,
        deviceFingerprint: dev2Fp,
        deviceType: 'IOS',
        pushToken: 'fcm-userA-dev2',
      },
      { clientIp: '198.51.100.13' },
    );
    // User B shares dev1Fp on the same physical phone
    const s1B = await authB.login(
      {
        identifier: String(userB.code),
        password: plainPass,
        deviceFingerprint: dev1Fp,
        deviceType: 'ANDROID',
        pushToken: 'fcm-userB-dev1',
      },
      { clientIp: '198.51.100.13' },
    );

    const newPass1 = '91827364';
    const newPass2 = '73649182';

    // Concurrent changePassword from Device 1 (Conn A) and Device 2 (Conn B) with same oldPassword
    const [res1, res2] = await Promise.allSettled([
      profileA.changePassword(
        userA.uuid,
        { oldPassword: plainPass, newPassword: newPass1 },
        s1A.sessionId,
      ),
      profileB.changePassword(
        userA.uuid,
        { oldPassword: plainPass, newPassword: newPass2 },
        s2A.sessionId,
      ),
    ]);

    // Exactly ONE succeeds and ONE fails (atomic CAS + session lock!)
    const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
    const rejected = [res1, res2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winnerIsDev1 = res1.status === 'fulfilled';
    const winnerSid = winnerIsDev1 ? s1A.sessionId : s2A.sessionId;
    const loserSid = winnerIsDev1 ? s2A.sessionId : s1A.sessionId;
    const winnerFp = winnerIsDev1 ? dev1Fp : dev2Fp;
    const loserFp = winnerIsDev1 ? dev2Fp : dev1Fp;
    const winnerToken = winnerIsDev1 ? 'fcm-userA-dev1' : 'fcm-userA-dev2';

    const winnerSession = await prismaA.authSession.findUnique({ where: { uuid: winnerSid } });
    const loserSession = await prismaA.authSession.findUnique({ where: { uuid: loserSid } });
    expect(winnerSession?.revokedAt).toBeNull();
    expect(loserSession?.revokedAt).not.toBeNull();
    expect(loserSession?.revokeReason).toBe(RevokeReason.PASSWORD_CHANGED);

    // Winner device keeps pushToken; evicted device has pushToken wiped to NULL (P1-2)
    const winnerDev = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userA.id, deviceFingerprint: winnerFp } },
    });
    const loserDev = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userA.id, deviceFingerprint: loserFp } },
    });
    expect(winnerDev?.pushToken).toBe(winnerToken);
    expect(loserDev?.pushToken).toBeNull();

    // User B on the exact same physical phone (dev1Fp) is 100% UNTOUCHED!
    const sessionB = await prismaA.authSession.findUnique({ where: { uuid: s1B.sessionId } });
    const devB = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userB.id, deviceFingerprint: dev1Fp } },
    });
    expect(sessionB?.revokedAt).toBeNull();
    expect(devB?.pushToken).toBe('fcm-userB-dev1');

    // Restore plainPass for any subsequent test
    const restoredHash = await bcrypt.hash(plainPass, 10);
    await prismaA.user.update({ where: { id: userA.id }, data: { passwordHash: restoredHash } });
  });

  it('5. P1-3 & P1-4 Real PostgreSQL: legacy deviceId==null session does not create UserDevice or rotate refreshTokenHash when user is inactive', async () => {
    const rtPlain = 'legacy-unbound-rt-secret';
    const rtHash = sha256(rtPlain);

    const legacySession = await prismaA.authSession.create({
      data: {
        userId: userA.id,
        schoolId: school1Id,
        deviceId: null,
        refreshTokenHash: rtHash,
        expiresAt: new Date(Date.now() + 86400_000),
      },
    });

    await prismaA.user.update({ where: { id: userA.id }, data: { isActive: false } });
    const unboundFp = 'legacy-unbound-fp-001';

    await expect(
      authA.refresh({
        sessionId: legacySession.uuid,
        refreshToken: rtPlain,
        deviceFingerprint: unboundFp,
        deviceType: DeviceType.ANDROID,
      }),
    ).rejects.toThrow(new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE));

    // Neither UserDevice nor refreshTokenHash was mutated!
    const createdDev = await prismaA.userDevice.findUnique({
      where: { userId_deviceFingerprint: { userId: userA.id, deviceFingerprint: unboundFp } },
    });
    const sessionAfterReject = await prismaA.authSession.findUnique({
      where: { uuid: legacySession.uuid },
    });
    expect(createdDev).toBeNull();
    expect(sessionAfterReject?.deviceId).toBeNull();
    expect(sessionAfterReject?.refreshTokenHash).toBe(rtHash);

    // Re-enable user → now refresh succeeds, binds device, and rotates hash in one tx
    await prismaA.user.update({ where: { id: userA.id }, data: { isActive: true } });
    const okRefresh = await authA.refresh({
      sessionId: legacySession.uuid,
      refreshToken: rtPlain,
      deviceFingerprint: unboundFp,
      deviceType: DeviceType.ANDROID,
    });
    expect(okRefresh.accessToken).toBeTruthy();
    expect(okRefresh.refreshToken).not.toBe(rtPlain);
    expect(okRefresh.school.primaryColor).toBe('#1E88E5');
  });
});
