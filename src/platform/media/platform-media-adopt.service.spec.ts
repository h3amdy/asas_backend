/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
// src/platform/media/platform-media-adopt.service.spec.ts

import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { LocalObjectStorageProvider } from '../../shared/media/local-object-storage.provider';
import {
  HeadOutcome,
  LocalFileDigest,
  ObjectStorageProvider,
  StorageProviderName,
  VerifyResult,
} from '../../shared/media/object-storage.interface';
import { ObjectStorageRegistry } from '../../shared/media/object-storage.registry';
import { StorageService } from '../../shared/media/storage.service';
import { PlatformAdminGuard } from '../auth/guards/platform-admin.guard';
import { PlatformMediaAdoptController } from './platform-media-adopt.controller';
import { PlatformMediaAdoptService } from './platform-media-adopt.service';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

class FakeObjectStorageProvider implements ObjectStorageProvider {
  readonly files = new Map<string, { data: Buffer; etag: string }>();
  failVerifyForKey: string | null = null;
  failCopyForKey: string | null = null;
  failDeleteForKey: string | null = null;

  constructor(readonly name: StorageProviderName) {}

  put(key: string, content: string | Buffer, etag?: string): LocalFileDigest {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hex = sha256Hex(data);
    this.files.set(key, { data, etag: etag ?? `"${hex.slice(0, 16)}"` });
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
    if (this.failCopyForKey && sourceKey === this.failCopyForKey) {
      throw new Error('SIMULATED_COPY_FAILURE');
    }
    const src = this.files.get(sourceKey);
    if (!src) throw new Error(`SOURCE_NOT_FOUND: ${sourceKey}`);
    const etag = `"copy-${sha256Hex(src.data).slice(0, 16)}"`;
    this.files.set(destinationKey, { data: Buffer.from(src.data), etag });
    return { key: destinationKey, etag };
  }

  async verifyStoredObjectSha256(
    key: string,
    expected: LocalFileDigest,
  ): Promise<VerifyResult> {
    if (this.failVerifyForKey && key.includes(this.failVerifyForKey)) {
      return {
        ok: false,
        remoteBytesRead: 0,
        remoteSha256Hex: '',
        reason: 'SHA256_MISMATCH',
      };
    }
    const obj = this.files.get(key);
    if (!obj) {
      return {
        ok: false,
        remoteBytesRead: 0,
        remoteSha256Hex: '',
        reason: 'NOT_FOUND',
      };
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
    return {
      ok: true,
      remoteBytesRead: obj.data.length,
      remoteSha256Hex: actualHex,
    };
  }

  async headObject(key: string): Promise<HeadOutcome> {
    const obj = this.files.get(key);
    if (!obj) return { kind: 'NOT_FOUND' };
    return {
      kind: 'FOUND',
      info: { key, sizeBytes: obj.data.length, etag: obj.etag },
    };
  }

  async getObjectStream(key: string): Promise<Readable> {
    const obj = this.files.get(key);
    if (!obj) throw new Error('NOT_FOUND');
    return Readable.from(obj.data);
  }

  async deleteObject(key: string): Promise<void> {
    if (this.failDeleteForKey && key.includes(this.failDeleteForKey)) {
      throw new Error('SIMULATED_R2_DELETE_FORBIDDEN');
    }
    this.files.delete(key);
  }
}

describe('PlatformMediaAdoptService — Unit Tests', () => {
  let tmpStorageDir: string;
  let storageService: StorageService;
  let localProvider: LocalObjectStorageProvider;
  let r2Provider: FakeObjectStorageProvider;
  let registry: ObjectStorageRegistry;
  let prisma: any;
  let service: PlatformMediaAdoptService;

  const schoolUuid = '11111111-1111-4111-8111-111111111111';
  const uuid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const uuid2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

  beforeEach(() => {
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-unit-'));
    process.env.MEDIA_STORAGE_PATH = tmpStorageDir;
    storageService = new StorageService();
    localProvider = new LocalObjectStorageProvider(storageService);
    r2Provider = new FakeObjectStorageProvider('R2');
    registry = {
      get: (p?: string | null) =>
        (p ?? 'LOCAL') === 'R2' ? r2Provider : localProvider,
    } as unknown as ObjectStorageRegistry;

    let idSeq = 100;
    let opSeq = 1;
    prisma = {
      mediaAsset: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: ++idSeq,
          ...data,
        })),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      user: { count: jest.fn().mockResolvedValue(0) },
      school: { count: jest.fn().mockResolvedValue(0) },
      mediaProcessingJob: { count: jest.fn().mockResolvedValue(0) },
      mediaAdoptionOperation: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: opSeq++,
          uuid: `op-uuid-${opSeq}`,
          ...data,
        })),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      mediaR2OrphanCleanup: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };

    service = new PlatformMediaAdoptService(prisma, registry, storageService);
  });

  afterEach(() => {
    fs.rmSync(tmpStorageDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function makeSchoolAsset(overrides: Partial<any> = {}) {
    return {
      id: 10,
      uuid: uuid1,
      schoolId: 1,
      ownerType: 'SCHOOL',
      kind: MediaKind.IMAGE,
      storageProvider: 'LOCAL',
      storageKey: `${schoolUuid}/${uuid1}/medium.webp`,
      originalUrl: null,
      contentType: 'image/webp',
      sizeBytes: BigInt(10),
      etag: '"etag-1"',
      sha256: null,
      width: 600,
      height: 400,
      durationSec: null,
      variantsJson: null,
      preferredVariant: 'medium',
      processingStatus: ProcessingStatus.DONE,
      originalStorageKey: null,
      originalSha256: null,
      originalSizeBytes: null,
      originalContentType: null,
      originalStatus: 'LEGACY_UNVERIFIED',
      isOriginalPlayable: false,
      variantsStatus: 'VARIANTS_READY',
      processingProfileVersion: 1,
      isDeleted: false,
      ...overrides,
    };
  }

  // ── Pre-flight Rejections ──

  it('rejects duplicate UUID with conflicting expectedKind', async () => {
    await expect(
      service.adoptFromSchool(
        {
          assets: [
            { uuid: uuid1, expectedKind: MediaKind.IMAGE },
            { uuid: uuid1, expectedKind: MediaKind.AUDIO },
          ],
        },
        1,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects missing or deleted school asset (All-or-Nothing)', async () => {
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.mediaAdoptionOperation.create).not.toHaveBeenCalled();
  });

  it('rejects kind mismatch, pending/processing/error assets, active job, avatar, and logo', async () => {
    // 1. Kind mismatch
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset({ kind: MediaKind.AUDIO }));
    await expect(
      service.adoptFromSchool(
        { assets: [{ uuid: uuid1, expectedKind: MediaKind.IMAGE }] },
        1,
      ),
    ).rejects.toMatchObject({
      response: { failures: [expect.objectContaining({ code: 'MEDIA_KIND_MISMATCH' })] },
    });

    // 2. PROCESSING status
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        makeSchoolAsset({ processingStatus: ProcessingStatus.PROCESSING }),
      );
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: { failures: [expect.objectContaining({ code: 'ASSET_NOT_READY' })] },
    });

    // 3. ORIGINAL_FAILED
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        makeSchoolAsset({ originalStatus: 'ORIGINAL_FAILED' }),
      );
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: { failures: [expect.objectContaining({ code: 'ASSET_PROCESSING_FAILED' })] },
    });

    // 4. Active MediaProcessingJob
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset());
    prisma.mediaProcessingJob.count.mockResolvedValueOnce(1);
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: { failures: [expect.objectContaining({ code: 'ASSET_NOT_READY' })] },
    });

    // 5. User avatar (SEC-PRF-01)
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset());
    prisma.user.count.mockResolvedValueOnce(1);
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: {
        failures: [expect.objectContaining({ code: 'NON_EDUCATIONAL_ASSET_FORBIDDEN' })],
      },
    });

    // 6. School logo
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset());
    prisma.school.count.mockResolvedValueOnce(1);
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: {
        failures: [expect.objectContaining({ code: 'NON_EDUCATIONAL_ASSET_FORBIDDEN' })],
      },
    });
  });

  it('rejects if source object is missing on storage during preflight headObject', async () => {
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset());
    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toMatchObject({
      response: {
        failures: [expect.objectContaining({ code: 'SOURCE_OBJECT_MISSING' })],
      },
    });
    expect(prisma.mediaAdoptionOperation.create).not.toHaveBeenCalled();
  });

  it('returns ALREADY_PLATFORM and REUSED without creating operation or copying files', async () => {
    const platUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    prisma.mediaAsset.findFirst
      // Asset 1: already platform
      .mockResolvedValueOnce(
        makeSchoolAsset({
          uuid: uuid1,
          ownerType: 'PLATFORM',
          schoolId: null,
        }),
      )
      // Asset 2: not directly platform, found by sourceAssetUuid
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        makeSchoolAsset({
          uuid: platUuid,
          sourceAssetUuid: uuid2,
          ownerType: 'PLATFORM',
          schoolId: null,
          kind: MediaKind.AUDIO,
        }),
      );

    const res = await service.adoptFromSchool(
      {
        assets: [
          { uuid: uuid1, expectedKind: MediaKind.IMAGE },
          { uuid: uuid2, expectedKind: MediaKind.AUDIO },
        ],
      },
      1,
    );

    expect(res.operationUuid).toBeNull();
    expect(res.mapping).toEqual({ [uuid1]: uuid1, [uuid2]: platUuid });
    expect(res.summary).toEqual({ adopted: 0, reused: 1, alreadyPlatform: 1 });
    expect(prisma.mediaAdoptionOperation.create).not.toHaveBeenCalled();
  });

  // ── Full Adoption across LOCAL IMAGE, R2 AUDIO (deduped), R2 VIDEO ──

  it('adopts LOCAL IMAGE + R2 AUDIO (deduped) + R2 VIDEO with full isolation & SHA-256 verification', async () => {
    // 1. LOCAL IMAGE on real filesystem
    const imgMedKey = `${schoolUuid}/${uuid1}/medium.webp`;
    const imgThumbKey = `${schoolUuid}/${uuid1}/thumb.webp`;
    const imgMedPath = storageService.resolvePath(imgMedKey);
    const imgThumbPath = storageService.resolvePath(imgThumbKey);
    fs.mkdirSync(path.dirname(imgMedPath), { recursive: true });
    const imgMedBuf = Buffer.from('fake-webp-medium-bytes');
    const imgThumbBuf = Buffer.from('fake-webp-thumb-bytes');
    fs.writeFileSync(imgMedPath, imgMedBuf);
    fs.writeFileSync(imgThumbPath, imgThumbBuf);

    const localImgAsset = makeSchoolAsset({
      id: 11,
      uuid: uuid1,
      kind: MediaKind.IMAGE,
      storageProvider: 'LOCAL',
      storageKey: imgMedKey,
      sizeBytes: BigInt(imgMedBuf.length),
      variantsJson: JSON.stringify({
        medium: {
          storage_key: imgMedKey,
          etag: '"m1"',
          size_bytes: imgMedBuf.length,
          content_type: 'image/webp',
          width: 600,
          height: 400,
        },
        thumb: {
          storage_key: imgThumbKey,
          etag: '"t1"',
          size_bytes: imgThumbBuf.length,
          content_type: 'image/webp',
          width: 120,
          height: 80,
        },
      }),
    });

    // 2. R2 AUDIO where original & low share the same storage_key
    const audKey = `${schoolUuid}/${uuid2}/original.mp3`;
    const audDigest = r2Provider.put(audKey, 'fake-mp3-audio-payload');
    const r2AudioAsset = makeSchoolAsset({
      id: 12,
      uuid: uuid2,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: audKey,
      contentType: 'audio/mpeg',
      sizeBytes: BigInt(audDigest.sizeBytes),
      sha256: audDigest.sha256Hex,
      originalStorageKey: audKey,
      originalSha256: audDigest.sha256Hex,
      originalSizeBytes: BigInt(audDigest.sizeBytes),
      originalContentType: 'audio/mpeg',
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsJson: JSON.stringify({
        original: {
          storage_key: audKey,
          etag: '"aud-1"',
          sha256: audDigest.sha256Hex,
          size_bytes: audDigest.sizeBytes,
          content_type: 'audio/mpeg',
          status: 'VERIFIED',
        },
        low: {
          storage_key: audKey,
          etag: '"aud-1"',
          sha256: audDigest.sha256Hex,
          size_bytes: audDigest.sizeBytes,
          content_type: 'audio/mpeg',
          status: 'VERIFIED',
        },
      }),
    });

    // 3. R2 VIDEO with 360p, thumb, and source
    const uuid3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
    const v360Key = `media/${schoolUuid}/${uuid3}/f1/360p.mp4`;
    const vThumbKey = `media/${schoolUuid}/${uuid3}/f1/thumb.webp`;
    const vSrcKey = `video-sources/ready/${schoolUuid}/${uuid3}/f1/original.mp4`;
    const d360 = r2Provider.put(v360Key, 'video-360p-data');
    const dThumb = r2Provider.put(vThumbKey, 'video-thumb-data');
    const dSrc = r2Provider.put(vSrcKey, 'video-raw-source-data');

    const r2VideoAsset = makeSchoolAsset({
      id: 13,
      uuid: uuid3,
      kind: MediaKind.VIDEO,
      storageProvider: 'R2',
      storageKey: v360Key,
      contentType: 'video/mp4',
      sizeBytes: BigInt(d360.sizeBytes),
      sha256: d360.sha256Hex,
      originalStorageKey: vSrcKey,
      originalSha256: dSrc.sha256Hex,
      originalSizeBytes: BigInt(dSrc.sizeBytes),
      originalContentType: 'video/mp4',
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: false,
      preferredVariant: '360p',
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
            etag: '"v360"',
            status: 'VERIFIED',
            verified_at: '2026-01-01T00:00:00Z',
          },
        },
        thumb: {
          storage_key: vThumbKey,
          size_bytes: dThumb.sizeBytes,
          sha256: dThumb.sha256Hex,
          etag: '"vt"',
          status: 'VERIFIED',
          verified_at: '2026-01-01T00:00:00Z',
        },
        source: {
          storage_key: vSrcKey,
          ext: 'mp4',
          location: 'READY',
          size_bytes: dSrc.sizeBytes,
          sha256: dSrc.sha256Hex,
          etag: '"vs"',
          status: 'VERIFIED',
          verified_at: '2026-01-01T00:00:00Z',
        },
      }),
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(localImgAsset)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(r2AudioAsset)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(r2VideoAsset);

    const res = await service.adoptFromSchool(
      {
        assets: [
          { uuid: uuid1, expectedKind: MediaKind.IMAGE },
          { uuid: uuid2, expectedKind: MediaKind.AUDIO },
          { uuid: uuid3, expectedKind: MediaKind.VIDEO },
        ],
      },
      7,
    );

    expect(res.summary).toEqual({ adopted: 3, reused: 0, alreadyPlatform: 0 });
    expect(res.operationUuid).toBeTruthy();
    expect(prisma.mediaAsset.create).toHaveBeenCalledTimes(3);

    const createdCalls = prisma.mediaAsset.create.mock.calls.map((c: any) => c[0].data);

    // Verify Platform image
    const platImg = createdCalls[0];
    expect(platImg.ownerType).toBe('PLATFORM');
    expect(platImg.schoolId).toBeNull();
    expect(platImg.sourceAssetId).toBe(11);
    expect(platImg.sourceAssetUuid).toBe(uuid1);
    expect(platImg.storageKey).toBe(`platform/${platImg.uuid}/medium.webp`);
    expect(platImg.etag).toBeTruthy();
    expect(fs.existsSync(storageService.resolvePath(platImg.storageKey))).toBe(true);

    // Verify Platform audio (deduped copy)
    const platAud = createdCalls[1];
    expect(platAud.storageKey).toBe(`platform/${platAud.uuid}/original.mp3`);
    expect(platAud.originalStorageKey).toBe(platAud.storageKey);
    const platAudVars = JSON.parse(platAud.variantsJson);
    expect(platAudVars.original.storage_key).toBe(platAudVars.low.storage_key);
    expect(platAudVars.original.status).toBe('VERIFIED');
    expect(r2Provider.files.has(platAud.storageKey)).toBe(true);

    // Verify Platform video
    const platVid = createdCalls[2];
    const platVidManifest = JSON.parse(platVid.variantsJson);
    expect(platVidManifest.variants['360p'].storage_key).toBe(
      `media/platform/${platVid.uuid}/v1/360p.mp4`,
    );
    expect(platVidManifest.thumb.storage_key).toBe(
      `media/platform/${platVid.uuid}/v1/thumb.webp`,
    );
    expect(platVidManifest.source.storage_key).toBe(
      `video-sources/ready/platform/${platVid.uuid}/v1/original.mp4`,
    );
    expect(r2Provider.files.has(platVidManifest.variants['360p'].storage_key)).toBe(true);
    expect(r2Provider.files.has(platVidManifest.thumb.storage_key)).toBe(true);
    expect(r2Provider.files.has(platVidManifest.source.storage_key)).toBe(true);
  });

  // ── Saga Compensation on Verification Failure + R2 Orphan Recording ──

  it('compensates previous assets and files when second asset fails post-copy verification', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'first-audio-ok');
    const a1 = makeSchoolAsset({
      id: 21,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });

    const k2 = `${schoolUuid}/${uuid2}/original.mp3`;
    const d2 = r2Provider.put(k2, 'second-audio-will-fail-verify');
    const a2 = makeSchoolAsset({
      id: 22,
      uuid: uuid2,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k2,
      sizeBytes: BigInt(d2.sizeBytes),
      sha256: d2.sha256Hex,
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a1)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a2);

    // Fail verification on the second asset copy (destination key uses primary.mp3)
    let createCount = 0;
    prisma.mediaAsset.create.mockImplementation(async ({ data }: any) => {
      createCount++;
      if (createCount === 1) {
        r2Provider.failVerifyForKey = 'primary.mp3';
      }
      return { id: 500 + createCount, ...data };
    });

    await expect(
      service.adoptFromSchool(
        { assets: [{ uuid: uuid1 }, { uuid: uuid2 }] },
        1,
      ),
    ).rejects.toThrow(InternalServerErrorException);

    // First created DB row rolled back (by id and platform storage keys)
    expect(prisma.mediaAsset.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        ownerType: 'PLATFORM',
        schoolId: null,
        OR: expect.arrayContaining([
          { id: { in: [501] } },
        ]),
      }),
    });
    // Copied files deleted from R2 (only original school keys remain)
    expect(Array.from(r2Provider.files.keys()).sort()).toEqual([k1, k2].sort());
    expect(prisma.mediaAdoptionOperation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPENSATED' }),
      }),
    );
  });

  it('records MediaR2OrphanCleanup and COMPENSATION_FAILED when R2 rollback delete fails', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'audio-1');
    const a1 = makeSchoolAsset({
      id: 31,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });
    const k2 = `${schoolUuid}/${uuid2}/original.mp3`;
    const d2 = r2Provider.put(k2, 'audio-2');
    const a2 = makeSchoolAsset({
      id: 32,
      uuid: uuid2,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k2,
      sizeBytes: BigInt(d2.sizeBytes),
      sha256: d2.sha256Hex,
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a1)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a2);

    r2Provider.failCopyForKey = k2;
    r2Provider.failDeleteForKey = 'primary.mp3';

    await expect(
      service.adoptFromSchool(
        { assets: [{ uuid: uuid1 }, { uuid: uuid2 }] },
        1,
      ),
    ).rejects.toThrow(InternalServerErrorException);

    expect(prisma.mediaR2OrphanCleanup.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        reason: 'PLATFORM_ADOPTION_ROLLBACK_FAILED',
        status: 'PENDING',
      }),
    });
    expect(prisma.mediaAdoptionOperation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPENSATION_FAILED' }),
      }),
    );
  });

  // ── Controller & Guard Auth Enforcement ──

  it('restricts PlatformMediaAdoptController and PlatformAdminGuard to PLATFORM_ADMIN only', async () => {
    const guard = new PlatformAdminGuard();
    const makeCtx = (role: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ user: { sub: 'u-1', role } }),
        }),
      }) as any;

    expect(guard.canActivate(makeCtx('PLATFORM_ADMIN'))).toBe(true);
    expect(() => guard.canActivate(makeCtx('PLATFORM_TEACHER'))).toThrow(
      ForbiddenException,
    );

    const ctrl = new PlatformMediaAdoptController(service, {
      platformUser: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          role: 'PLATFORM_TEACHER',
          isActive: true,
          isDeleted: false,
        }),
      },
    } as any);

    await expect(
      ctrl.adoptFromSchool(
        { assets: [{ uuid: uuid1 }] },
        { user: { sub: 'u-1', role: 'PLATFORM_ADMIN' } },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  // ── Pre-GitHub/VPS Review Fixes Tests ──

  it('does not leak internal storage_key or schoolUuid in SOURCE_OBJECT_MISSING 400 error', async () => {
    const secretKey = `${schoolUuid}/${uuid1}/secret-path/medium.webp`;
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset({ storageKey: secretKey }));

    let caught: any;
    try {
      await service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    const body = caught.getResponse();
    expect(body.failures[0].code).toBe('SOURCE_OBJECT_MISSING');
    expect(body.failures[0].message).not.toContain(secretKey);
    expect(body.failures[0].message).not.toContain(schoolUuid);
  });

  it('returns structured 400 INVALID_SOURCE_STORAGE_KEY when source has invalid storageKey', async () => {
    const evilKey = `../outside/${schoolUuid}/evil.webp`;
    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeSchoolAsset({ storageKey: evilKey }));

    let caught: any;
    try {
      await service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    const body = caught.getResponse();
    expect(body.failures[0].code).toBe('INVALID_SOURCE_STORAGE_KEY');
    expect(body.failures[0].message).not.toContain(evilKey);
    expect(body.failures[0].message).not.toContain('..');
  });

  it('filters video quality_ladder and preferredVariant strictly to verified copied tiers', async () => {
    const v360Key = `media/${schoolUuid}/${uuid1}/f1/360p.mp4`;
    const d360 = r2Provider.put(v360Key, 'video-360p-only');
    const v480FailedKey = `media/${schoolUuid}/${uuid1}/f1/480p.mp4`;

    const partialVideo = makeSchoolAsset({
      id: 40,
      uuid: uuid1,
      kind: MediaKind.VIDEO,
      storageProvider: 'R2',
      storageKey: v360Key,
      contentType: 'video/mp4',
      sizeBytes: BigInt(d360.sizeBytes),
      sha256: d360.sha256Hex,
      preferredVariant: '480p',
      variantsJson: JSON.stringify({
        schema_version: 1,
        quality_ladder: [360, 480],
        preferred_variant: '480p',
        variants: {
          '360p': {
            storage_key: v360Key,
            width: 640,
            height: 360,
            size_bytes: d360.sizeBytes,
            sha256: d360.sha256Hex,
            etag: '"v360"',
            status: 'VERIFIED',
            verified_at: '2026-01-01T00:00:00Z',
          },
          '480p': {
            storage_key: v480FailedKey,
            width: 854,
            height: 480,
            size_bytes: 999,
            sha256: 'a'.repeat(64),
            status: 'FAILED',
          },
        },
      }),
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(partialVideo);

    const res = await service.adoptFromSchool(
      { assets: [{ uuid: uuid1, expectedKind: MediaKind.VIDEO }] },
      7,
    );

    expect(res.summary.adopted).toBe(1);
    const createdData = prisma.mediaAsset.create.mock.calls[0][0].data;
    expect(createdData.preferredVariant).toBe('360p');
    const manifest = JSON.parse(createdData.variantsJson);
    expect(manifest.quality_ladder).toEqual([360]);
    expect(manifest.preferred_variant).toBe('360p');
    expect(Object.keys(manifest.variants)).toEqual(['360p']);
  });

  it('persists copiedKeysJson incrementally after EVERY copyObject BEFORE COMPLETED', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'audio-1');
    const a1 = makeSchoolAsset({
      id: 41,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });
    const k2 = `${schoolUuid}/${uuid2}/original.mp3`;
    const d2 = r2Provider.put(k2, 'audio-2');
    const a2 = makeSchoolAsset({
      id: 42,
      uuid: uuid2,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k2,
      sizeBytes: BigInt(d2.sizeBytes),
      sha256: d2.sha256Hex,
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a1)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a2);

    await service.adoptFromSchool({ assets: [{ uuid: uuid1 }, { uuid: uuid2 }] }, 1);

    const createdOpData = prisma.mediaAdoptionOperation.create.mock.calls[0][0].data;
    // Write-Ahead: all planned destination keys persisted as PLANNED BEFORE copyObject
    expect(createdOpData.status).toBe('PENDING');
    expect(createdOpData.copiedKeysJson).toHaveLength(2);
    expect(createdOpData.copiedKeysJson.every((k: any) => k.state === 'PLANNED')).toBe(true);
    expect(createdOpData.createdAssetIdsJson).toEqual([]);

    const updates = prisma.mediaAdoptionOperation.update.mock.calls.map(
      (c: any) => c[0].data,
    );
    // Incremental progress updates before final COMPLETED update:
    // 1) after copy+verify 1 (key 1 COPIED, key 2 PLANNED, 0 assets)
    // 2) after create 1 (1 asset)
    // 3) after copy+verify 2 (both COPIED, 1 asset)
    // 4) after create 2 (2 assets)
    // 5) final COMPLETED (both COPIED, 2 assets)
    expect(updates.length).toBe(5);
    expect(updates[0].status).toBeUndefined();
    expect(updates[0].copiedKeysJson.map((k: any) => k.state)).toEqual(['COPIED', 'PLANNED']);
    expect(updates[0].createdAssetIdsJson).toEqual([]);
    expect(updates[1].createdAssetIdsJson).toHaveLength(1);
    expect(updates[2].copiedKeysJson.map((k: any) => k.state)).toEqual(['COPIED', 'COPIED']);
    expect(updates[3].createdAssetIdsJson).toHaveLength(2);
    expect(updates[4].status).toBe('COMPLETED');
  });

  it('aborts and compensates unconfirmed copied object when persistOperationProgress fails after copyObject', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'audio-1');
    const a1 = makeSchoolAsset({
      id: 43,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(a1);

    // First update (incremental progress immediately after copyObject) fails;
    // second update (inside compensateOperation) succeeds.
    prisma.mediaAdoptionOperation.update
      .mockRejectedValueOnce(new Error('DB_WRITE_FAILED_AFTER_COPY'))
      .mockResolvedValueOnce({});

    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1),
    ).rejects.toThrow(InternalServerErrorException);

    // Unconfirmed copied object MUST be deleted during compensation!
    expect(Array.from(r2Provider.files.keys())).toEqual([k1]);
    expect(prisma.mediaAdoptionOperation.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMPENSATED',
        }),
      }),
    );
  });

  it('marks operation COMPENSATION_FAILED if mediaAsset.deleteMany throws during compensation', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'audio-1');
    const a1 = makeSchoolAsset({
      id: 44,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });
    const k2 = `${schoolUuid}/${uuid2}/original.mp3`;
    const d2 = r2Provider.put(k2, 'audio-2');
    const a2 = makeSchoolAsset({
      id: 45,
      uuid: uuid2,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k2,
      sizeBytes: BigInt(d2.sizeBytes),
      sha256: d2.sha256Hex,
    });

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a1)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(a2);

    r2Provider.failCopyForKey = k2;
    prisma.mediaAsset.deleteMany.mockRejectedValueOnce(new Error('DB_DELETE_LOCK'));

    await expect(
      service.adoptFromSchool({ assets: [{ uuid: uuid1 }, { uuid: uuid2 }] }, 1),
    ).rejects.toThrow(InternalServerErrorException);

    expect(prisma.mediaAdoptionOperation.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'COMPENSATION_FAILED' }),
      }),
    );
  });

  it('cleans up loser race copies on P2002 and returns REUSED winner', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    const d1 = r2Provider.put(k1, 'race-audio');
    const a1 = makeSchoolAsset({
      id: 46,
      uuid: uuid1,
      kind: MediaKind.AUDIO,
      storageProvider: 'R2',
      storageKey: k1,
      sizeBytes: BigInt(d1.sizeBytes),
      sha256: d1.sha256Hex,
    });
    const winnerUuid = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

    prisma.mediaAsset.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(a1)
      .mockResolvedValueOnce(
        makeSchoolAsset({
          id: 999,
          uuid: winnerUuid,
          ownerType: 'PLATFORM',
          schoolId: null,
          sourceAssetUuid: uuid1,
          kind: MediaKind.AUDIO,
        }),
      );

    const { Prisma } = require('@prisma/client');
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: 'test',
    });
    prisma.mediaAsset.create.mockRejectedValueOnce(p2002);

    const res = await service.adoptFromSchool({ assets: [{ uuid: uuid1 }] }, 1);

    expect(res.summary).toEqual({ adopted: 0, reused: 1, alreadyPlatform: 0 });
    expect(res.mapping).toEqual({ [uuid1]: winnerUuid });
    // Loser copy deleted; only school original remains in R2
    expect(Array.from(r2Provider.files.keys())).toEqual([k1]);
  });

  // ── SIGKILL Crash Recovery (Write-Ahead PLANNED -> Reconcile) ──

  it('reconcileStalePendingOperation cleans up R2 file created before SIGKILL (still PLANNED) and marks COMPENSATED', async () => {
    const k1 = `${schoolUuid}/${uuid1}/original.mp3`;
    r2Provider.put(k1, 'school-original');
    const crashedCopiedKey = `platform/dddddddd-dddd-4ddd-8ddd-ddddddddddd1/primary.mp3`;
    const neverCopiedPlannedKey = `platform/dddddddd-dddd-4ddd-8ddd-ddddddddddd2/primary.mp3`;
    // Simulate SIGKILL right after copyObject created crashedCopiedKey in R2,
    // BEFORE state transitioned from PLANNED to COPIED in DB.
    r2Provider.put(crashedCopiedKey, 'orphaned-before-sigkill');

    prisma.mediaAdoptionOperation.findUnique.mockResolvedValueOnce({
      id: 77,
      uuid: 'sigkill-op-1',
      status: 'PENDING',
      copiedKeysJson: [
        { provider: 'R2', key: crashedCopiedKey, state: 'PLANNED' },
        { provider: 'R2', key: neverCopiedPlannedKey, state: 'PLANNED' },
      ],
      createdAssetIdsJson: [],
    });

    const freshService = new PlatformMediaAdoptService(prisma, registry, storageService);
    const result = await freshService.reconcileStalePendingOperation('sigkill-op-1');

    expect(result.status).toBe('COMPENSATED');
    expect(result.deletedKeys).toEqual([crashedCopiedKey]);
    expect(result.unresolvedKeys).toEqual([]);
    // Orphaned file deleted while school original remains untouched
    expect(r2Provider.files.has(crashedCopiedKey)).toBe(false);
    expect(r2Provider.files.has(k1)).toBe(true);
    expect(prisma.mediaAdoptionOperation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 77 },
        data: expect.objectContaining({ status: 'COMPENSATED' }),
      }),
    );
  });

  it('reconcileStalePendingOperation marks COMPENSATION_FAILED and enqueues R2 orphan when SIGKILL orphan deletion fails', async () => {
    const crashedCopiedKey = `platform/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1/primary.mp3`;
    r2Provider.put(crashedCopiedKey, 'stuck-orphan');
    r2Provider.failDeleteForKey = crashedCopiedKey;

    prisma.mediaAdoptionOperation.findUnique.mockResolvedValueOnce({
      id: 88,
      uuid: 'sigkill-op-2',
      status: 'PENDING',
      copiedKeysJson: [
        { provider: 'R2', key: crashedCopiedKey, state: 'PLANNED' },
      ],
      createdAssetIdsJson: [],
    });

    const freshService = new PlatformMediaAdoptService(prisma, registry, storageService);
    const result = await freshService.reconcileStalePendingOperation('sigkill-op-2');

    expect(result.status).toBe('COMPENSATION_FAILED');
    expect(result.unresolvedKeys).toEqual([crashedCopiedKey]);
    expect(prisma.mediaR2OrphanCleanup.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storageKey: crashedCopiedKey,
        reason: 'PLATFORM_ADOPTION_CRASH_RECOVERY_FAILED',
        status: 'PENDING',
      }),
    });
    expect(prisma.mediaAdoptionOperation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 88 },
        data: expect.objectContaining({ status: 'COMPENSATION_FAILED' }),
      }),
    );
  });
});
