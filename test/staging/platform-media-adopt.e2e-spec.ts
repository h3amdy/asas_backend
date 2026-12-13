// test/staging/platform-media-adopt.e2e-spec.ts
// ═══════════════════════════════════════════════════════════════
// 🔄 PLATFORM-LESSON-IMPORT-MEDIA-MIGRATION — Staging HTTP E2E
// ═══════════════════════════════════════════════════════════════

import { INestApplication, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MediaKind, PlatformRole, ProcessingStatus, UserType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { MediaAccessPolicyService } from '../../src/shared/media/media-access-policy.service';
import { StorageService } from '../../src/shared/media/storage.service';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Platform Media Adoption (staging e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let accessPolicy: MediaAccessPolicyService;

  let schoolAId = 0;
  let schoolAUuid = '';
  let schoolBId = 0;

  let adminToken = '';
  let teacherToken = '';
  let tempTeacherId = 0;
  let tempTeacherUsername = '';
  let tempAvatarUserId = 0;

  const createdAssetIds: number[] = [];
  const createdStorageDirs: Array<{ ownerPrefix: string; assetUuid: string }> = [];
  const createdOperationUuids: string[] = [];

  let readyImgUuid = '';
  let processingImgUuid = '';
  let avatarImgUuid = '';
  let adoptedPlatUuid = '';
  const imageBytes = Buffer.from('staging-e2e-webp-payload-1234567890');

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
    accessPolicy = app.get(MediaAccessPolicyService);

    const schoolA = await prisma.school.findFirst({
      where: { schoolCode: 99001 },
      select: { id: true, uuid: true },
    });
    const schoolB = await prisma.school.findFirst({
      where: { schoolCode: 99002 },
      select: { id: true, uuid: true },
    });
    expect(schoolA).toBeTruthy();
    expect(schoolB).toBeTruthy();
    schoolAId = schoolA!.id;
    schoolAUuid = schoolA!.uuid;
    schoolBId = schoolB!.id;

    // 1. Login seeded PLATFORM_ADMIN
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .send({ login: 'owner@test.invalid', password: 'test-owner-123' })
      .expect(201);
    adminToken = adminLogin.body.accessToken;
    expect(adminToken).toBeTruthy();

    // 2. Create temporary PLATFORM_TEACHER and login
    tempTeacherUsername = `stg_adopt_tch_${Date.now()}`;
    const teacherPasswordHash = await bcrypt.hash('test-teacher-123', 10);
    const tempTeacher = await prisma.platformUser.create({
      data: {
        username: tempTeacherUsername,
        email: `${tempTeacherUsername}@test.invalid`,
        name: 'Temp Staging Teacher',
        passwordHash: teacherPasswordHash,
        role: PlatformRole.PLATFORM_TEACHER,
        isActive: true,
      },
    });
    tempTeacherId = tempTeacher.id;

    const teacherLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .send({ login: tempTeacherUsername, password: 'test-teacher-123' })
      .expect(201);
    teacherToken = teacherLogin.body.accessToken;
    expect(teacherToken).toBeTruthy();

    // 3. Seed School A READY IMAGE asset on disk
    readyImgUuid = crypto.randomUUID();
    const readyKey = storage.buildStorageKey(schoolAUuid, readyImgUuid, 'medium', 'webp');
    const readyPath = storage.resolvePath(readyKey);
    await fs.promises.mkdir(path.dirname(readyPath), { recursive: true });
    await fs.promises.writeFile(readyPath, imageBytes);
    createdStorageDirs.push({ ownerPrefix: schoolAUuid, assetUuid: readyImgUuid });

    const imgSha = sha256Hex(imageBytes);
    const imgEtag = `"${imgSha.slice(0, 32)}"`;
    const readyAsset = await prisma.mediaAsset.create({
      data: {
        uuid: readyImgUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'LOCAL',
        storageKey: readyKey,
        contentType: 'image/webp',
        sizeBytes: BigInt(imageBytes.length),
        etag: imgEtag,
        sha256: imgSha,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          medium: {
            storage_key: readyKey,
            etag: imgEtag,
            sha256: imgSha,
            size_bytes: imageBytes.length,
            content_type: 'image/webp',
            width: 600,
            height: 400,
          },
        }),
      },
    });
    createdAssetIds.push(readyAsset.id);

    // 4. Seed School A PROCESSING asset
    processingImgUuid = crypto.randomUUID();
    const procAsset = await prisma.mediaAsset.create({
      data: {
        uuid: processingImgUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'LOCAL',
        contentType: 'image/webp',
        sizeBytes: BigInt(100),
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });
    createdAssetIds.push(procAsset.id);

    // 5. Seed School A User Avatar asset (SEC-PRF-01)
    avatarImgUuid = crypto.randomUUID();
    const avatarAsset = await prisma.mediaAsset.create({
      data: {
        uuid: avatarImgUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'LOCAL',
        storageKey: `${schoolAUuid}/${avatarImgUuid}/medium.webp`,
        contentType: 'image/webp',
        sizeBytes: BigInt(100),
        processingStatus: ProcessingStatus.DONE,
      },
    });
    createdAssetIds.push(avatarAsset.id);

    const tempAvatarUser = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        code: 2999000 + Math.floor(Math.random() * 900),
        name: 'Temp Avatar User',
        userType: UserType.STUDENT,
        passwordHash: 'hash',
        isActive: true,
        avatarMediaAssetId: avatarAsset.id,
      },
    });
    tempAvatarUserId = tempAvatarUser.id;
  });

  afterAll(async () => {
    try {
      if (createdOperationUuids.length > 0) {
        await prisma.mediaAdoptionOperation.deleteMany({
          where: { uuid: { in: createdOperationUuids } },
        });
      }
      if (tempAvatarUserId > 0) {
        await prisma.user.delete({ where: { id: tempAvatarUserId } }).catch(() => undefined);
      }
      if (adoptedPlatUuid) {
        const platAsset = await prisma.mediaAsset.findUnique({
          where: { uuid: adoptedPlatUuid },
          select: { id: true },
        });
        if (platAsset) createdAssetIds.push(platAsset.id);
      }
      if (createdAssetIds.length > 0) {
        await prisma.mediaAsset.deleteMany({
          where: { id: { in: createdAssetIds } },
        });
      }
      if (tempTeacherId > 0) {
        await prisma.platformAuthSession.deleteMany({
          where: { platformUserId: tempTeacherId },
        });
        await prisma.platformUser.delete({ where: { id: tempTeacherId } }).catch(() => undefined);
      }
      for (const dir of createdStorageDirs) {
        await storage.deleteAssetDir(dir.ownerPrefix, dir.assetUuid);
      }
    } finally {
      await app.close();
    }
  });

  it('401 when unauthenticated', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .send({ assets: [{ uuid: readyImgUuid, expectedKind: 'IMAGE' }] })
      .expect(401);
  });

  it('403 when authenticated as PLATFORM_TEACHER', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .set('Authorization', `Bearer ${teacherToken}`)
      .send({ assets: [{ uuid: readyImgUuid, expectedKind: 'IMAGE' }] })
      .expect(403);
  });

  it('400 MEDIA_ADOPTION_PREFLIGHT_FAILED for PROCESSING asset and user avatar', async () => {
    const procRes = await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assets: [{ uuid: processingImgUuid, expectedKind: 'IMAGE' }] })
      .expect(400);
    expect(procRes.body.error).toBe('MEDIA_ADOPTION_PREFLIGHT_FAILED');
    expect(procRes.body.failures[0].code).toBe('ASSET_NOT_READY');

    const avatarRes = await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assets: [{ uuid: avatarImgUuid, expectedKind: 'IMAGE' }] })
      .expect(400);
    expect(avatarRes.body.error).toBe('MEDIA_ADOPTION_PREFLIGHT_FAILED');
    expect(avatarRes.body.failures[0].code).toBe('NON_EDUCATIONAL_ASSET_FORBIDDEN');
  });

  it('200 adopts School A LOCAL asset to Platform, serves via /platform/media, reuses on retry, and preserves School B isolation', async () => {
    // 1. First adoption
    const res1 = await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assets: [{ uuid: readyImgUuid, expectedKind: 'IMAGE' }] })
      .expect(200);

    expect(res1.body.operationUuid).toBeTruthy();
    createdOperationUuids.push(res1.body.operationUuid);
    expect(res1.body.summary).toEqual({ adopted: 1, reused: 0, alreadyPlatform: 0 });
    adoptedPlatUuid = res1.body.mapping[readyImgUuid];
    expect(adoptedPlatUuid).toBeTruthy();
    expect(adoptedPlatUuid).not.toBe(readyImgUuid);
    createdStorageDirs.push({ ownerPrefix: 'platform', assetUuid: adoptedPlatUuid });

    const platAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: adoptedPlatUuid },
    });
    expect(platAsset.ownerType).toBe('PLATFORM');
    expect(platAsset.schoolId).toBeNull();
    expect(platAsset.sourceAssetUuid).toBe(readyImgUuid);
    expect(platAsset.storageKey).toBe(`platform/${adoptedPlatUuid}/medium.webp`);
    expect(fs.existsSync(storage.resolvePath(platAsset.storageKey!))).toBe(true);

    // 2. Download from Platform Media Endpoint returns 200 and matching bytes
    const dlRes = await request(app.getHttpServer())
      .get(`/api/v1/platform/media/${adoptedPlatUuid}?variant=medium`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(Buffer.from(dlRes.body).equals(imageBytes)).toBe(true);

    // 3. Idempotent retry returns REUSED
    const res2 = await request(app.getHttpServer())
      .post('/api/v1/platform/media/adopt-from-school')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assets: [{ uuid: readyImgUuid, expectedKind: 'IMAGE' }] })
      .expect(200);
    expect(res2.body.operationUuid).toBeNull();
    expect(res2.body.summary).toEqual({ adopted: 0, reused: 1, alreadyPlatform: 0 });
    expect(res2.body.mapping[readyImgUuid]).toBe(adoptedPlatUuid);

    // 4. School B still cannot access School A's original asset
    await expect(
      accessPolicy.getAccessibleSchoolAsset(readyImgUuid, schoolBId),
    ).rejects.toThrow(NotFoundException);
  });
});

