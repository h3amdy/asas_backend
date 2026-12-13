/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
// src/platform/media/platform-media-adopt.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 PLATFORM-LESSON-IMPORT-MEDIA-MIGRATION — Real PostgreSQL Integration Tests
// ═══════════════════════════════════════════════════════════════

import { NotFoundException } from '@nestjs/common';
import {
  AppType,
  MediaKind,
  PlatformRole,
  ProcessingStatus,
  UserType,
} from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { promisify } from 'util';
import { PrismaService } from '../../prisma/prisma.service';
import { TeacherQuestionsService } from '../../school/teacher/questions/teacher-questions.service';
import { LocalObjectStorageProvider } from '../../shared/media/local-object-storage.provider';
import { MediaAccessPolicyService } from '../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../shared/media/media-lifecycle.service';
import {
  HeadOutcome,
  LocalFileDigest,
  ObjectStorageProvider,
  StorageProviderName,
  VerifyResult,
} from '../../shared/media/object-storage.interface';
import { ObjectStorageRegistry } from '../../shared/media/object-storage.registry';
import { StorageService } from '../../shared/media/storage.service';
import { DistributionService } from '../distribution/distribution.service';
import { PlatformLessonsService } from '../lessons/platform-lessons.service';
import { PlatformQuestionsService } from '../questions/platform-questions.service';
import { PlatformMediaAdoptService } from './platform-media-adopt.service';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_adopt_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: test database name "${dbName}" violates format.`);
  }
  const lower = dbName.toLowerCase();
  if (lower.includes('prod') || lower.includes('staging') || lower.includes('dev')) {
    throw new Error(`SAFETY: "${dbName}" matches a protected database name.`);
  }
}

class InMemoryR2Provider implements ObjectStorageProvider {
  readonly name: StorageProviderName = 'R2';
  readonly objects = new Map<string, { data: Buffer; etag: string }>();
  failCopyForSourceKey: string | null = null;
  failDeleteForDestKeyPattern: string | null = null;

  put(key: string, data: Buffer): LocalFileDigest {
    const hex = sha256Hex(data);
    this.objects.set(key, { data, etag: `"${hex.slice(0, 16)}"` });
    return {
      sizeBytes: data.length,
      sha256Hex: hex,
      sha256Base64: Buffer.from(hex, 'hex').toString('base64'),
    };
  }

  async uploadFromFile(): Promise<never> {
    throw new Error('not used');
  }

  async copyObject(sourceKey: string, destinationKey: string) {
    if (this.failCopyForSourceKey && sourceKey === this.failCopyForSourceKey) {
      throw new Error('R2_COPY_INTERRUPTED');
    }
    const src = this.objects.get(sourceKey);
    if (!src) throw new Error(`Missing source R2 object: ${sourceKey}`);
    const etag = `"r2-${sha256Hex(src.data).slice(0, 16)}"`;
    this.objects.set(destinationKey, { data: Buffer.from(src.data), etag });
    return { key: destinationKey, etag };
  }

  async verifyStoredObjectSha256(
    key: string,
    expected: LocalFileDigest,
  ): Promise<VerifyResult> {
    const obj = this.objects.get(key);
    if (!obj) {
      return { ok: false, remoteBytesRead: 0, remoteSha256Hex: '', reason: 'NOT_FOUND' };
    }
    const actualHex = sha256Hex(obj.data);
    if (obj.data.length !== expected.sizeBytes) {
      return {
        ok: false,
        remoteBytesRead: obj.data.length,
        remoteSha256Hex: actualHex,
        reason: 'SIZE_MISMATCH',
      };
    }
    if (actualHex !== expected.sha256Hex) {
      return {
        ok: false,
        remoteBytesRead: obj.data.length,
        remoteSha256Hex: actualHex,
        reason: 'SHA256_MISMATCH',
      };
    }
    return { ok: true, remoteBytesRead: obj.data.length, remoteSha256Hex: actualHex };
  }

  async headObject(key: string): Promise<HeadOutcome> {
    const obj = this.objects.get(key);
    if (!obj) return { kind: 'NOT_FOUND' };
    return {
      kind: 'FOUND',
      info: { key, sizeBytes: obj.data.length, etag: obj.etag },
    };
  }

  async getObjectStream(key: string): Promise<Readable> {
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`Missing R2 object: ${key}`);
    return Readable.from(obj.data);
  }

  async deleteObject(key: string): Promise<void> {
    if (
      this.failDeleteForDestKeyPattern &&
      key.includes(this.failDeleteForDestKeyPattern)
    ) {
      throw new Error('R2_DELETE_FORBIDDEN');
    }
    this.objects.delete(key);
  }
}

describe('PLATFORM-LESSON-IMPORT-MEDIA-MIGRATION — Real PostgreSQL Integration', () => {
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
  let prevStoragePath: string | undefined;

  let prisma: PrismaService;
  let storage: StorageService;
  let localProvider: LocalObjectStorageProvider;
  let r2Provider: InMemoryR2Provider;
  let registry: ObjectStorageRegistry;

  let adoptService: PlatformMediaAdoptService;
  let adoptServicePeer: PlatformMediaAdoptService;
  let accessPolicy: MediaAccessPolicyService;
  let mediaLifecycle: MediaLifecycleService;
  let platformLessons: PlatformLessonsService;
  let platformQuestions: PlatformQuestionsService;
  let teacherQuestions: TeacherQuestionsService;
  let distributionService: DistributionService;

  let schoolAId = 0;
  let schoolAUuid = '';
  let schoolBId = 0;
  let schoolBUuid = '';
  let teacherUserUuid = '';
  let teacherLessonUuid = '';
  let platformAdminId = 0;
  let platformAdminUuid = '';
  let subjectDictUuid = '';
  let platformUnitUuid = '';

  beforeAll(async () => {
    tempDbName = `asas_adopt_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    assertSafeTestDb(tempDbName);
    const dbUser = process.env.PGUSER || process.env.USER || 'postgres';
    tempDbUrl = `postgresql://${dbUser}@localhost:5432/${tempDbName}`;

    await execFileAsync('createdb', ['-h', 'localhost', '-p', '5432', tempDbName]);
    dbCreated = true;

    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl },
    });

    prisma = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    await prisma.$connect();

    tmpStorageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'adopt-pg-storage-'));
    prevStoragePath = process.env.MEDIA_STORAGE_PATH;
    process.env.MEDIA_STORAGE_PATH = tmpStorageDir;

    storage = new StorageService();
    localProvider = new LocalObjectStorageProvider(storage);
    r2Provider = new InMemoryR2Provider();
    registry = {
      get: (p?: string | null) =>
        (p ?? 'LOCAL') === 'R2' ? r2Provider : localProvider,
    } as unknown as ObjectStorageRegistry;

    accessPolicy = new MediaAccessPolicyService(prisma);
    mediaLifecycle = new MediaLifecycleService(accessPolicy);
    adoptService = new PlatformMediaAdoptService(prisma, registry, storage);
    adoptServicePeer = new PlatformMediaAdoptService(prisma, registry, storage);
    platformLessons = new PlatformLessonsService(prisma, mediaLifecycle, accessPolicy);
    platformQuestions = new PlatformQuestionsService(prisma, accessPolicy);
    teacherQuestions = new TeacherQuestionsService(prisma, accessPolicy);
    distributionService = new DistributionService(prisma, mediaLifecycle, accessPolicy);

    // Seed School A, School B, Teacher, Subject, Platform Admin
    const schoolA = await prisma.school.create({
      data: { name: 'School A', schoolCode: 98101, appType: AppType.PUBLIC },
    });
    const schoolB = await prisma.school.create({
      data: { name: 'School B', schoolCode: 98102, appType: AppType.PUBLIC },
    });
    schoolAId = schoolA.id;
    schoolAUuid = schoolA.uuid;
    schoolBId = schoolB.id;
    schoolBUuid = schoolB.uuid;

    const gradeDict = await prisma.gradeDictionary.create({
      data: { code: 'G-ADOPT', defaultName: 'Grade 5' },
    });
    const subjectDict = await prisma.subjectDictionary.create({
      data: { gradeDictionaryId: gradeDict.id, code: 'MATH-5', defaultName: 'Math' },
    });
    subjectDictUuid = subjectDict.uuid;

    const platformUnit = await prisma.unit.create({
      data: {
        ownerType: 'PLATFORM',
        subjectDictionaryId: subjectDict.id,
        title: 'Unit 1',
        orderIndex: 1,
      },
    });
    platformUnitUuid = platformUnit.uuid;

    const platformAdmin = await prisma.platformUser.create({
      data: {
        username: 'adopt-admin',
        passwordHash: 'hash',
        name: 'Platform Admin',
        role: PlatformRole.PLATFORM_ADMIN,
      },
    });
    platformAdminId = platformAdmin.id;
    platformAdminUuid = platformAdmin.uuid;

    const schoolGradeA = await prisma.schoolGrade.create({
      data: { schoolId: schoolAId, dictionaryId: gradeDict.id, displayName: 'G5', sortOrder: 1 },
    });
    const sectionA = await prisma.section.create({
      data: { gradeId: schoolGradeA.id, name: 'A', orderIndex: 1 },
    });
    const subjectA = await prisma.subject.create({
      data: { schoolId: schoolAId, gradeId: schoolGradeA.id, dictionaryId: subjectDict.id, displayName: 'Math' },
    });
    const subjectSectionA = await prisma.subjectSection.create({
      data: { subjectId: subjectA.id, sectionId: sectionA.id },
    });
    const teacherUser = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        code: 2205001,
        name: 'Teacher A',
        userType: UserType.TEACHER,
        passwordHash: 'hash',
        isActive: true,
        teacher: { create: {} },
      },
    });
    teacherUserUuid = teacherUser.uuid;
    await prisma.subjectSectionTeacher.create({
      data: { subjectSectionId: subjectSectionA.id, teacherId: teacherUser.id },
    });
    const unitA = await prisma.unit.create({
      data: { ownerType: 'SCHOOL', schoolId: schoolAId, subjectId: subjectA.id, title: 'UA', orderIndex: 1 },
    });
    const lessonA = await prisma.lessonTemplate.create({
      data: {
        ownerType: 'SCHOOL',
        schoolId: schoolAId,
        subjectId: subjectA.id,
        unitId: unitA.id,
        title: 'School Lesson A',
        createdByUserId: teacherUser.id,
      },
    });
    teacherLessonUuid = lessonA.uuid;
  }, 60000);

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
    if (prevStoragePath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevStoragePath;
    if (tmpStorageDir) {
      await fs.promises.rm(tmpStorageDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (dbCreated && tempDbName) {
      await execFileAsync('dropdb', ['-h', 'localhost', '-p', '5432', '--if-exists', tempDbName]).catch(() => undefined);
    }
  });

  async function seedSchoolAssets() {
    // 1. IMAGE (LOCAL)
    const imgUuid = crypto.randomUUID();
    const imgKey = `${schoolAUuid}/${imgUuid}/medium.webp`;
    const imgBuf = Buffer.from('local-webp-image-payload-for-pg-test');
    const imgPath = storage.resolvePath(imgKey);
    await fs.promises.mkdir(path.dirname(imgPath), { recursive: true });
    await fs.promises.writeFile(imgPath, imgBuf);
    const imgSha = sha256Hex(imgBuf);

    const imgAsset = await prisma.mediaAsset.create({
      data: {
        uuid: imgUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'LOCAL',
        storageKey: imgKey,
        contentType: 'image/webp',
        sizeBytes: BigInt(imgBuf.length),
        etag: '"img-etag"',
        sha256: imgSha,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          medium: {
            storage_key: imgKey,
            etag: '"img-etag"',
            sha256: imgSha,
            size_bytes: imgBuf.length,
            content_type: 'image/webp',
            width: 600,
            height: 400,
          },
        }),
      },
    });

    // 2. AUDIO (R2)
    const audUuid = crypto.randomUUID();
    const audKey = `${schoolAUuid}/${audUuid}/original.mp3`;
    const audBuf = Buffer.from('r2-audio-payload-for-pg-test');
    const audDigest = r2Provider.put(audKey, audBuf);

    const audAsset = await prisma.mediaAsset.create({
      data: {
        uuid: audUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        storageProvider: 'R2',
        storageKey: audKey,
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(audDigest.sizeBytes),
        etag: '"aud-etag"',
        sha256: audDigest.sha256Hex,
        originalStorageKey: audKey,
        originalSha256: audDigest.sha256Hex,
        originalSizeBytes: BigInt(audDigest.sizeBytes),
        originalContentType: 'audio/mpeg',
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          original: {
            storage_key: audKey,
            etag: '"aud-etag"',
            sha256: audDigest.sha256Hex,
            size_bytes: audDigest.sizeBytes,
            content_type: 'audio/mpeg',
            status: 'VERIFIED',
          },
          low: {
            storage_key: audKey,
            etag: '"aud-etag"',
            sha256: audDigest.sha256Hex,
            size_bytes: audDigest.sizeBytes,
            content_type: 'audio/mpeg',
            status: 'VERIFIED',
          },
        }),
      },
    });

    // 3. VIDEO (R2 with 360p, thumb, source)
    const vidUuid = crypto.randomUUID();
    const v360Key = `media/${schoolAUuid}/${vidUuid}/f1/360p.mp4`;
    const vThumbKey = `media/${schoolAUuid}/${vidUuid}/f1/thumb.webp`;
    const vSrcKey = `video-sources/ready/${schoolAUuid}/${vidUuid}/f1/original.mp4`;
    const d360 = r2Provider.put(v360Key, Buffer.from('r2-video-360p-bytes'));
    const dThumb = r2Provider.put(vThumbKey, Buffer.from('r2-video-thumb-bytes'));
    const dSrc = r2Provider.put(vSrcKey, Buffer.from('r2-video-source-bytes'));

    const vidAsset = await prisma.mediaAsset.create({
      data: {
        uuid: vidUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        storageKey: v360Key,
        contentType: 'video/mp4',
        sizeBytes: BigInt(d360.sizeBytes),
        etag: '"vid-360"',
        sha256: d360.sha256Hex,
        originalStorageKey: vSrcKey,
        originalSha256: dSrc.sha256Hex,
        originalSizeBytes: BigInt(dSrc.sizeBytes),
        originalContentType: 'video/mp4',
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        preferredVariant: '360p',
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          schema_version: 1,
          quality_ladder: [360],
          preferred_variant: '360p',
          variants: {
            '360p': {
              storage_key: v360Key,
              width: 640,
              height: 360,
              size_bytes: d360.sizeBytes,
              sha256: d360.sha256Hex,
              etag: '"vid-360"',
              status: 'VERIFIED',
              verified_at: '2026-01-01T00:00:00Z',
            },
          },
          thumb: {
            storage_key: vThumbKey,
            size_bytes: dThumb.sizeBytes,
            sha256: dThumb.sha256Hex,
            etag: '"vid-thumb"',
            status: 'VERIFIED',
            verified_at: '2026-01-01T00:00:00Z',
          },
          source: {
            storage_key: vSrcKey,
            ext: 'mp4',
            location: 'READY',
            size_bytes: dSrc.sizeBytes,
            sha256: dSrc.sha256Hex,
            etag: '"vid-src"',
            status: 'VERIFIED',
            verified_at: '2026-01-01T00:00:00Z',
          },
        }),
      },
    });

    return { imgAsset, audAsset, vidAsset };
  }

  it('end-to-end: adopts School A media -> Platform lesson & question -> distributes to School B -> enforces isolation + survives School A deletion + idempotent reuse', async () => {
    const { imgAsset, audAsset, vidAsset } = await seedSchoolAssets();

    // 1. Adopt from School A to Platform
    const adoptRes = await adoptService.adoptFromSchool(
      {
        assets: [
          { uuid: imgAsset.uuid, expectedKind: MediaKind.IMAGE },
          { uuid: audAsset.uuid, expectedKind: MediaKind.AUDIO },
          { uuid: vidAsset.uuid, expectedKind: MediaKind.VIDEO },
        ],
      },
      platformAdminId,
    );
    expect(adoptRes.summary).toEqual({ adopted: 3, reused: 0, alreadyPlatform: 0 });
    expect(adoptRes.operationUuid).toBeTruthy();

    const platImgUuid = adoptRes.mapping[imgAsset.uuid];
    const platAudUuid = adoptRes.mapping[audAsset.uuid];
    const platVidUuid = adoptRes.mapping[vidAsset.uuid];

    const [platImg, platAud, platVid] = await Promise.all([
      prisma.mediaAsset.findUniqueOrThrow({ where: { uuid: platImgUuid } }),
      prisma.mediaAsset.findUniqueOrThrow({ where: { uuid: platAudUuid } }),
      prisma.mediaAsset.findUniqueOrThrow({ where: { uuid: platVidUuid } }),
    ]);

    expect(platImg.ownerType).toBe('PLATFORM');
    expect(platImg.schoolId).toBeNull();
    expect(platImg.sourceAssetId).toBe(imgAsset.id);
    expect(platImg.sourceAssetUuid).toBe(imgAsset.uuid);
    expect(platImg.storageKey).toMatch(/^platform\//);
    expect(fs.existsSync(storage.resolvePath(platImg.storageKey!))).toBe(true);

    expect(platVid.ownerType).toBe('PLATFORM');
    expect(platVid.storageKey).toMatch(/^media\/platform\//);

    // 2. Link into Platform lesson & question (including explanation media)
    const createdLesson = await platformLessons.createLesson(
      platformAdminUuid,
      subjectDictUuid,
      platformUnitUuid,
      { title: 'Adopted Platform Lesson', orderIndex: 1 },
    );
    const createdBlock = await platformLessons.createBlock(
      platformAdminUuid,
      createdLesson.uuid,
      { title: 'Block 1', orderIndex: 1 },
    );
    await platformLessons.createBlockItem(
      platformAdminUuid,
      createdLesson.uuid,
      createdBlock.uuid,
      { itemType: 'IMAGE', orderIndex: 1, mediaAssetUuid: platImgUuid },
    );
    await platformLessons.createBlockItem(
      platformAdminUuid,
      createdLesson.uuid,
      createdBlock.uuid,
      { itemType: 'VIDEO', orderIndex: 2, mediaAssetUuid: platVidUuid },
    );

    const createdPlatQuestion = await platformQuestions.createQuestion(
      platformAdminUuid,
      createdLesson.uuid,
      {
        type: 'ORDERING',
        orderIndex: 1,
        questionText: 'Order items',
        questionAudioAssetUuid: platAudUuid,
        explanationImageAssetUuid: platImgUuid,
        explanationAudioAssetUuid: platAudUuid,
        orderingItems: [
          { itemText: 'Step 1', correctIndex: 1, orderIndex: 1, imageAssetUuid: platImgUuid, audioAssetUuid: platAudUuid },
          { itemText: 'Step 2', correctIndex: 2, orderIndex: 2 },
        ],
      },
    );
    // Verify PlatformQuestionsService returns explanation UUIDs
    expect(createdPlatQuestion.explanationImageAssetUuid).toBe(platImgUuid);
    expect(createdPlatQuestion.explanationAudioAssetUuid).toBe(platAudUuid);

    // Add 4 more questions so Platform lesson satisfies MIN_LESSON_QUESTIONS (5) for READY
    for (let orderIdx = 2; orderIdx <= 5; orderIdx++) {
      await platformQuestions.createQuestion(
        platformAdminUuid,
        createdLesson.uuid,
        {
          type: 'MCQ',
          orderIndex: orderIdx,
          questionText: `Question ${orderIdx}`,
          options: [
            { optionText: 'Yes', isCorrect: true, orderIndex: 1 },
            { optionText: 'No', isCorrect: false, orderIndex: 2 },
          ],
        },
      );
    }

    // Also verify TeacherQuestionsService returns explanation UUIDs
    const createdTeacherQ = await teacherQuestions.createQuestion(
      schoolAId,
      teacherUserUuid,
      teacherLessonUuid,
      {
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'Teacher Q',
        explanationImageAssetUuid: imgAsset.uuid,
        explanationAudioAssetUuid: audAsset.uuid,
        options: [
          { optionText: 'A', isCorrect: true, orderIndex: 1 },
          { optionText: 'B', isCorrect: false, orderIndex: 2 },
        ],
      },
    );
    expect(createdTeacherQ.explanationImageAssetUuid).toBe(imgAsset.uuid);
    expect(createdTeacherQ.explanationAudioAssetUuid).toBe(audAsset.uuid);

    // Mark Platform lesson READY and distribute to School B
    await platformLessons.updateStatus(platformAdminUuid, createdLesson.uuid, {
      status: 'READY',
    });
    await distributionService.distribute(platformAdminUuid, {
      lessonTemplateUuids: [createdLesson.uuid],
      schoolUuids: [schoolBUuid],
    });

    // 3. School A still accesses its own assets; School B accesses Platform assets, NOT School A originals
    await expect(
      accessPolicy.getAccessibleSchoolAsset(imgAsset.uuid, schoolAId),
    ).resolves.toBeDefined();
    await expect(
      accessPolicy.getAccessibleSchoolAsset(platImgUuid, schoolBId),
    ).resolves.toBeDefined();
    await expect(
      accessPolicy.getAccessibleSchoolAsset(platAudUuid, schoolBId),
    ).resolves.toBeDefined();
    await expect(
      accessPolicy.getAccessibleSchoolAsset(platVidUuid, schoolBId),
    ).resolves.toBeDefined();

    await expect(
      accessPolicy.getAccessibleSchoolAsset(imgAsset.uuid, schoolBId),
    ).rejects.toThrow(NotFoundException);
    await expect(
      accessPolicy.getAccessibleSchoolAsset(audAsset.uuid, schoolBId),
    ).rejects.toThrow(NotFoundException);
    await expect(
      accessPolicy.getAccessibleSchoolAsset(vidAsset.uuid, schoolBId),
    ).rejects.toThrow(NotFoundException);

    // 4. Hard-delete School A's original MediaAsset -> Platform asset survives & re-import reuses!
    await prisma.questionOption.deleteMany({ where: { question: { template: { schoolId: schoolAId } } } });
    await prisma.question.deleteMany({ where: { template: { schoolId: schoolAId } } });
    await prisma.mediaAsset.delete({ where: { id: imgAsset.id } });
    const platImgAfterDelete = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: platImgUuid },
    });
    expect(platImgAfterDelete.sourceAssetId).toBeNull();
    expect(platImgAfterDelete.sourceAssetUuid).toBe(imgAsset.uuid);

    const reAdopt = await adoptService.adoptFromSchool(
      { assets: [{ uuid: imgAsset.uuid, expectedKind: MediaKind.IMAGE }] },
      platformAdminId,
    );
    expect(reAdopt.summary).toEqual({ adopted: 0, reused: 1, alreadyPlatform: 0 });
    expect(reAdopt.mapping[imgAsset.uuid]).toBe(platImgUuid);
  }, 30000);

  it('concurrent adoption of the same school asset produces exactly 1 Platform MediaAsset (P2002 recovery)', async () => {
    const { audAsset } = await seedSchoolAssets();
    const objectsBefore = r2Provider.objects.size;

    const [r1, r2] = await Promise.all([
      adoptService.adoptFromSchool(
        { assets: [{ uuid: audAsset.uuid, expectedKind: MediaKind.AUDIO }] },
        platformAdminId,
      ),
      adoptServicePeer.adoptFromSchool(
        { assets: [{ uuid: audAsset.uuid, expectedKind: MediaKind.AUDIO }] },
        platformAdminId,
      ),
    ]);

    expect(r1.mapping[audAsset.uuid]).toBe(r2.mapping[audAsset.uuid]);
    const platRows = await prisma.mediaAsset.findMany({
      where: { sourceAssetUuid: audAsset.uuid, ownerType: 'PLATFORM', isDeleted: false },
    });
    expect(platRows).toHaveLength(1);
    // Only 1 new object copied for the winning platform asset (loser cleaned up)
    expect(r2Provider.objects.size).toBe(objectsBefore + 1);
  });

  it('mid-batch failure rolls back earlier DB rows & storage objects (COMPENSATED) and enqueues R2 orphans on delete failure (COMPENSATION_FAILED)', async () => {
    const { audAsset: a1, vidAsset: a2 } = await seedSchoolAssets();
    const r2CountBefore = r2Provider.objects.size;

    // Case 1: clean rollback -> COMPENSATED
    r2Provider.failCopyForSourceKey = `media/${schoolAUuid}/${a2.uuid}/f1/360p.mp4`;
    await expect(
      adoptService.adoptFromSchool(
        { assets: [{ uuid: a1.uuid }, { uuid: a2.uuid }] },
        platformAdminId,
      ),
    ).rejects.toThrow();

    expect(
      await prisma.mediaAsset.count({
        where: { sourceAssetUuid: { in: [a1.uuid, a2.uuid] }, ownerType: 'PLATFORM' },
      }),
    ).toBe(0);
    expect(r2Provider.objects.size).toBe(r2CountBefore);
    const lastOp1 = await prisma.mediaAdoptionOperation.findFirstOrThrow({
      orderBy: { id: 'desc' },
    });
    expect(lastOp1.status).toBe('COMPENSATED');

    // Case 2: rollback delete fails -> COMPENSATION_FAILED + media_r2_orphan_cleanup
    r2Provider.failDeleteForDestKeyPattern = 'original.mp3';
    await expect(
      adoptService.adoptFromSchool(
        { assets: [{ uuid: a1.uuid }, { uuid: a2.uuid }] },
        platformAdminId,
      ),
    ).rejects.toThrow();

    const lastOp2 = await prisma.mediaAdoptionOperation.findFirstOrThrow({
      orderBy: { id: 'desc' },
    });
    expect(lastOp2.status).toBe('COMPENSATION_FAILED');
    const orphanCount = await prisma.mediaR2OrphanCleanup.count({
      where: { reason: 'PLATFORM_ADOPTION_ROLLBACK_FAILED', status: 'PENDING' },
    });
    expect(orphanCount).toBeGreaterThanOrEqual(1);
    r2Provider.failCopyForSourceKey = null;
    r2Provider.failDeleteForDestKeyPattern = null;
  });

  it('adopts smart pass-through VIDEO (originalStatus=ORIGINAL_STORED, isOriginalPlayable=true, variantsStatus=NOT_REQUIRED, variantsJson=null)', async () => {
    const ptUuid = crypto.randomUUID();
    const ptOrigKey = `media/${schoolAUuid}/${ptUuid}/original.mp4`;
    const ptDigest = r2Provider.put(ptOrigKey, Buffer.from('passthrough-mp4-stream'));

    const ptAsset = await prisma.mediaAsset.create({
      data: {
        uuid: ptUuid,
        schoolId: schoolAId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        storageKey: ptOrigKey,
        contentType: 'video/mp4',
        sizeBytes: BigInt(ptDigest.sizeBytes),
        etag: '"pt-etag"',
        sha256: ptDigest.sha256Hex,
        originalStorageKey: ptOrigKey,
        originalSha256: ptDigest.sha256Hex,
        originalSizeBytes: BigInt(ptDigest.sizeBytes),
        originalContentType: 'video/mp4',
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'NOT_REQUIRED',
        variantsJson: null,
        processingStatus: ProcessingStatus.DONE,
      },
    });

    const res = await adoptService.adoptFromSchool(
      { assets: [{ uuid: ptAsset.uuid, expectedKind: MediaKind.VIDEO }] },
      platformAdminId,
    );
    expect(res.summary).toEqual({ adopted: 1, reused: 0, alreadyPlatform: 0 });

    const platPt = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: res.mapping[ptAsset.uuid] },
    });
    expect(platPt.ownerType).toBe('PLATFORM');
    expect(platPt.schoolId).toBeNull();
    expect(platPt.originalStatus).toBe('ORIGINAL_STORED');
    expect(platPt.isOriginalPlayable).toBe(true);
    expect(platPt.variantsStatus).toBe('NOT_REQUIRED');
    expect(platPt.originalStorageKey).toBe(`platform/${platPt.uuid}/original.mp4`);
    expect(platPt.originalSha256).toBe(ptDigest.sha256Hex);
    expect(r2Provider.objects.has(platPt.originalStorageKey!)).toBe(true);
  });

  it('SIGKILL crash recovery: cleans up PLANNED copied R2 object from real PostgreSQL PENDING operation and permits clean retry', async () => {
    const { audAsset } = await seedSchoolAssets();
    const audKey = audAsset.storageKey!;
    const r2CountBefore = r2Provider.objects.size;

    // Simulate uncatchable SIGKILL right after copyObject completes and BEFORE
    // persistOperationProgress or compensateOperation can execute.
    const crashSpyPersist = jest
      .spyOn(adoptService as any, 'persistOperationProgress')
      .mockRejectedValueOnce(new Error('SIMULATED_SIGKILL_PROCESS_EXIT'));
    const crashSpyCompensate = jest
      .spyOn(adoptService as any, 'compensateOperation')
      .mockResolvedValueOnce(undefined);

    await expect(
      adoptService.adoptFromSchool(
        { assets: [{ uuid: audAsset.uuid, expectedKind: MediaKind.AUDIO }] },
        platformAdminId,
      ),
    ).rejects.toThrow();

    crashSpyPersist.mockRestore();
    crashSpyCompensate.mockRestore();

    // Physical file WAS copied onto R2 before SIGKILL!
    expect(r2Provider.objects.size).toBe(r2CountBefore + 1);

    // PostgreSQL still has PENDING operation with PLANNED key (Write-Ahead protected!)
    const crashedOp = await prisma.mediaAdoptionOperation.findFirstOrThrow({
      orderBy: { id: 'desc' },
    });
    expect(crashedOp.status).toBe('PENDING');
    const plannedKeys = crashedOp.copiedKeysJson as Array<{
      provider: string;
      key: string;
      state: string;
    }>;
    expect(plannedKeys).toHaveLength(1);
    expect(plannedKeys[0].state).toBe('PLANNED');
    expect(r2Provider.objects.has(plannedKeys[0].key)).toBe(true);

    // Fresh service instance after restart (no in-memory state)
    const restartedService = new PlatformMediaAdoptService(
      prisma,
      registry,
      storage,
    );
    const reconcile = await restartedService.reconcileStalePendingOperation(
      crashedOp.uuid,
    );

    expect(reconcile.status).toBe('COMPENSATED');
    expect(reconcile.deletedKeys).toEqual([plannedKeys[0].key]);
    expect(reconcile.unresolvedKeys).toEqual([]);
    // Orphan deleted; School A original untouched
    expect(r2Provider.objects.has(plannedKeys[0].key)).toBe(false);
    expect(r2Provider.objects.has(audKey)).toBe(true);
    expect(r2Provider.objects.size).toBe(r2CountBefore);

    const reconciledOp = await prisma.mediaAdoptionOperation.findUniqueOrThrow({
      where: { id: crashedOp.id },
    });
    expect(reconciledOp.status).toBe('COMPENSATED');
    expect(reconciledOp.finishedAt).not.toBeNull();

    // Retry succeeds cleanly after crash recovery
    const retryRes = await restartedService.adoptFromSchool(
      { assets: [{ uuid: audAsset.uuid, expectedKind: MediaKind.AUDIO }] },
      platformAdminId,
    );
    expect(retryRes.summary).toEqual({ adopted: 1, reused: 0, alreadyPlatform: 0 });
  });
});
