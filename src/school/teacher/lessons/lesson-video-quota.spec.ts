/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { BadRequestException } from '@nestjs/common';
import { TeacherLessonsService } from './teacher-lessons.service';
import { MediaAccessPolicyService } from '../../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../../shared/media/media-lifecycle.service';
import {
  DEFAULT_SCHOOL_LESSON_MAX_VIDEO_BYTES,
  VideoMediaConfig,
} from '../../../shared/media/video-media.config';

jest.mock('../../common/helpers/lesson-revision.helper', () => ({
  bumpContentRevision: jest.fn().mockResolvedValue(undefined),
  bumpQuestionsRevision: jest.fn().mockResolvedValue(undefined),
  touchRelatedLessons: jest.fn().mockResolvedValue(undefined),
}));

const MB = 1024 * 1024;

describe('School Lesson 70 MB Video Quota (TeacherLessonsService + VideoMediaConfig)', () => {
  function createMockHarness(videoConfig?: VideoMediaConfig) {
    const assets = new Map<number, any>();
    const blocks: Array<any> = [
      { id: 20, uuid: 'block-1', templateId: 10, title: 'فقرة 1', orderIndex: 1, isDeleted: false },
    ];
    const items: Array<any> = [];
    let nextItemId = 100;

    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockImplementation((sqlObj: any) => {
        const ids: number[] = Array.isArray(sqlObj?.values?.[0])
          ? sqlObj.values[0]
          : [];
        return Promise.resolve(
          ids
            .map((id) => assets.get(id))
            .filter(Boolean)
            .sort((a, b) => a.id - b.id),
        );
      }),
      teacher: {
        findUnique: jest.fn().mockResolvedValue({
          userId: 5,
          isDeleted: false,
          user: { uuid: 'teacher-1', schoolId: 1, isDeleted: false },
        }),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          uuid: 'teacher-1',
          schoolId: 1,
          teacher: { userId: 5 },
        }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 9 }),
      },
      lessonTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          uuid: 'lesson-10',
          schoolId: 1,
          teacherId: 5,
          subjectId: 3,
          status: 'DRAFT',
          isDeleted: false,
        }),
        count: jest.fn().mockResolvedValue(0),
      },
      lessonContent: {
        count: jest.fn().mockResolvedValue(0),
      },
      lessonContentBlock: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          const found = blocks.find(
            (b) =>
              (!where?.uuid || b.uuid === where.uuid) &&
              (!where?.templateId || b.templateId === where.templateId) &&
              b.isDeleted === false,
          );
          return Promise.resolve(found ?? null);
        }),
        findMany: jest.fn().mockImplementation(() => {
          return Promise.resolve(
            blocks
              .filter((b) => !b.isDeleted)
              .map((b) => ({
                ...b,
                items: items
                  .filter((it) => it.blockId === b.id && !it.isDeleted)
                  .map((it) => ({
                    ...it,
                    mediaAsset: it.mediaAssetId
                      ? assets.get(it.mediaAssetId) ?? null
                      : null,
                  })),
              })),
          );
        }),
      },
      mediaAsset: {
        findUnique: jest.fn().mockImplementation(({ where }: any) => {
          for (const a of assets.values()) {
            if (where?.uuid && a.uuid === where.uuid) return Promise.resolve(a);
            if (where?.id && a.id === where.id) return Promise.resolve(a);
          }
          return Promise.resolve(null);
        }),
        update: jest.fn().mockImplementation(({ where, data }: any) => {
          const existing = assets.get(where.id);
          if (existing) {
            Object.assign(existing, data);
          }
          return Promise.resolve(existing ?? null);
        }),
      },
      lessonBlockItem: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          if (where?.uuid) {
            return Promise.resolve(
              items.find((it) => it.uuid === where.uuid && !it.isDeleted) ?? null,
            );
          }
          return Promise.resolve(null);
        }),
        findMany: jest.fn().mockImplementation(({ where }: any) => {
          return Promise.resolve(
            items
              .filter((it) => {
                if (it.isDeleted) return false;
                if (where?.itemType && it.itemType !== where.itemType) return false;
                if (where?.id?.not !== undefined && it.id === where.id.not)
                  return false;
                const block = blocks.find(
                  (b) => b.id === it.blockId && !b.isDeleted,
                );
                if (!block) return false;
                if (
                  where?.block?.templateId &&
                  block.templateId !== where.block.templateId
                ) {
                  return false;
                }
                return it.mediaAssetId != null;
              })
              .map((it) => ({
                id: it.id,
                mediaAssetId: it.mediaAssetId,
                mediaAsset: assets.get(it.mediaAssetId) ?? null,
              })),
          );
        }),
        aggregate: jest.fn().mockResolvedValue({ _max: { orderIndex: 0 } }),
        create: jest.fn().mockImplementation(({ data }: any) => {
          const id = nextItemId++;
          const created = {
            id,
            uuid: `item-${id}`,
            blockId: data.blockId,
            itemType: data.itemType,
            orderIndex: data.orderIndex,
            textContent: data.textContent ?? null,
            mediaAssetId: data.mediaAssetId ?? null,
            caption: data.caption ?? null,
            isDeleted: false,
            mediaAsset: data.mediaAssetId
              ? assets.get(data.mediaAssetId) ?? null
              : null,
          };
          items.push(created);
          return Promise.resolve(created);
        }),
        update: jest.fn().mockImplementation(({ where, data }: any) => {
          const target = items.find((it) => it.id === where.id);
          if (target) {
            Object.assign(target, data);
          }
          return Promise.resolve({
            ...target,
            mediaAsset: target?.mediaAssetId
              ? assets.get(target.mediaAssetId) ?? null
              : null,
          });
        }),
        count: jest.fn().mockResolvedValue(0),
      },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)),
    };

    const policy = new MediaAccessPolicyService(tx);
    const lifecycle = new MediaLifecycleService(policy);
    const service = new TeacherLessonsService(
      tx,
      lifecycle,
      policy,
      videoConfig ?? new VideoMediaConfig(),
    );

    const seedVideoAsset = (id: number, bytes: number, durationSec = 60) => {
      const uuid = `vid-${id}`;
      assets.set(id, {
        id,
        uuid,
        kind: 'VIDEO',
        ownerType: 'SCHOOL',
        schoolId: 1,
        processingStatus: 'DONE',
        isDeleted: false,
        sizeBytes: BigInt(bytes),
        originalSizeBytes: BigInt(bytes),
        durationSec,
      });
      return uuid;
    };

    return { service, seedVideoAsset, items };
  }

  it('defaults schoolLessonMaxVideoBytes to 70 MiB and respects env override', () => {
    const prev = process.env.MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES;
    try {
      delete process.env.MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES;
      const defaultCfg = new VideoMediaConfig();
      expect(defaultCfg.schoolLessonMaxVideoBytes).toBe(
        DEFAULT_SCHOOL_LESSON_MAX_VIDEO_BYTES,
      );
      expect(defaultCfg.schoolLessonMaxVideoBytes).toBe(70 * MB);

      process.env.MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES = String(50 * MB);
      const customCfg = new VideoMediaConfig();
      expect(customCfg.schoolLessonMaxVideoBytes).toBe(50 * MB);
    } finally {
      if (prev === undefined) {
        delete process.env.MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES;
      } else {
        process.env.MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES = prev;
      }
    }
  });

  it('allows a single 70 MiB video and rejects 70 MiB + 1 byte with LESSON_VIDEO_QUOTA_EXCEEDED', async () => {
    const { service, seedVideoAsset } = createMockHarness();
    const okUuid = seedVideoAsset(1, 70 * MB);

    const created = await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 1,
      mediaAssetUuid: okUuid,
      caption: 'فيديو كامل 70 ميجا',
    } as any);
    expect(created.mediaSizeBytes).toBe(70 * MB);

    // إضافة فيديو إضافي 1 بايت يتجاوز الـ 70 MiB
    const overUuid = seedVideoAsset(2, 1);
    await expect(
      service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
        itemType: 'VIDEO',
        orderIndex: 2,
        mediaAssetUuid: overUuid,
      } as any),
    ).rejects.toThrow(BadRequestException);

    try {
      await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
        itemType: 'VIDEO',
        orderIndex: 2,
        mediaAssetUuid: overUuid,
      } as any);
    } catch (e: any) {
      const resp = e.getResponse();
      expect(resp.code).toBe('LESSON_VIDEO_QUOTA_EXCEEDED');
      expect(resp.details.maxLessonVideoBytes).toBe(70 * MB);
      expect(resp.details.usedVideoBytes).toBe(70 * MB);
      expect(resp.details.remainingVideoBytes).toBe(0);
    }
  });

  it('allows multiple videos up to 70 MiB without count cap and frees quota on delete', async () => {
    const { service, seedVideoAsset } = createMockHarness();
    const v1 = seedVideoAsset(1, 30 * MB, 90);
    const v2 = seedVideoAsset(2, 25 * MB, 45);
    const v3 = seedVideoAsset(3, 15 * MB, 30);
    const v4 = seedVideoAsset(4, 10 * MB, 20);

    const created1 = await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 1,
      mediaAssetUuid: v1,
    } as any);
    await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 2,
      mediaAssetUuid: v2,
    } as any);
    await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 3,
      mediaAssetUuid: v3,
    } as any);

    const bundleFull = await service.getBlocks(1, 'teacher-1', 'lesson-10');
    expect(bundleFull.videoQuota).toEqual({
      maxLessonVideoBytes: 70 * MB,
      usedVideoBytes: 70 * MB,
      remainingVideoBytes: 0,
      videoCount: 3,
    });
    expect(bundleFull.blocks[0].items[0].mediaSizeBytes).toBe(30 * MB);
    expect(bundleFull.blocks[0].items[0].durationSec).toBe(90);

    // 4th video fails while quota is 70/70
    await expect(
      service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
        itemType: 'VIDEO',
        orderIndex: 4,
        mediaAssetUuid: v4,
      } as any),
    ).rejects.toThrow(BadRequestException);

    // Delete 30 MB video -> quota frees 30 MB, allowing the 10 MB video
    await service.deleteBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', created1.uuid);
    await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 4,
      mediaAssetUuid: v4,
    } as any);

    const bundleAfter = await service.getBlocks(1, 'teacher-1', 'lesson-10');
    expect(bundleAfter.videoQuota).toEqual({
      maxLessonVideoBytes: 70 * MB,
      usedVideoBytes: 50 * MB,
      remainingVideoBytes: 20 * MB,
      videoCount: 3,
    });
  });

  it('excludes previous item size on updateBlockItem video replacement', async () => {
    const { service, seedVideoAsset } = createMockHarness();
    const v50 = seedVideoAsset(1, 50 * MB);
    const v65 = seedVideoAsset(2, 65 * MB);
    const v75 = seedVideoAsset(3, 75 * MB);

    const item = await service.createBlockItem(1, 'teacher-1', 'lesson-10', 'block-1', {
      itemType: 'VIDEO',
      orderIndex: 1,
      mediaAssetUuid: v50,
    } as any);

    // Replacing 50 MB with 65 MB succeeds because 65 <= 70 (previous 50 is excluded)
    const updated = await service.updateBlockItem(
      1,
      'teacher-1',
      'lesson-10',
      'block-1',
      item.uuid,
      { mediaAssetUuid: v65 } as any,
    );
    expect(updated.mediaSizeBytes).toBe(65 * MB);

    // Replacing 65 MB with 75 MB exceeds 70 MB limit
    await expect(
      service.updateBlockItem(
        1,
        'teacher-1',
        'lesson-10',
        'block-1',
        item.uuid,
        { mediaAssetUuid: v75 } as any,
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
