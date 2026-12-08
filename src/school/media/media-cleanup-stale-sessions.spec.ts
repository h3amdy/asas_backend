import { MediaUploadStatus } from '@prisma/client';
import { MediaCleanupService } from './media-cleanup.service';
import { CANCELED_SESSION_R2_CLEANUP_DELAY_SEC } from '../../shared/media/stale-upload-session-cancel.helper';

describe('MediaCleanupService — Stale deleted-asset sweep & Canceled VPS .part cleanup', () => {
  describe('cancelStaleSessionsOfDeletedAssets', () => {
    it('يكرر الدفعات حتى تقل عن 200 ثم يتوقف ويجمع العدد الإجمالي', async () => {
      const fullBatch = Array.from({ length: 200 }, (_, idx) => ({
        id: idx + 1,
        uuid: `sess-${idx + 1}`,
        media_asset_id: idx + 1000,
        upload_transport: 'VPS_CHUNKED',
        r2_temp_key: null,
        r2_upload_id: null,
      }));
      const partialBatch = [
        {
          id: 201,
          uuid: 'sess-201',
          media_asset_id: 1201,
          upload_transport: 'DIRECT_R2_SINGLE_PUT',
          r2_temp_key: 'school/1201/orig.mp4',
          r2_upload_id: null,
        },
      ];

      const tx: any = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce(fullBatch)
          .mockResolvedValueOnce(partialBatch),
        mediaR2OrphanCleanup: {
          create: jest.fn().mockResolvedValue({}),
        },
      };
      const prisma: any = {
        $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      };
      const storage: any = { deleteTempFile: jest.fn() };

      const service = new MediaCleanupService(prisma, storage);
      const now = new Date('2026-12-08T12:00:00.000Z');
      const canceledCount =
        await service.cancelStaleSessionsOfDeletedAssets(now);

      expect(canceledCount).toBe(201);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(tx.mediaR2OrphanCleanup.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('cleanupCanceledVpsTempFiles', () => {
    it('يستعلم عن VPS_CHUNKED الملغاة بين -48 ساعة و -35 دقيقة ويواصل عند فشل حذف ملف واحد', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const prisma: any = {
        mediaUploadSession: {
          findMany: jest.fn().mockResolvedValueOnce([
            { uuid: 'vps-sess-1' },
            { uuid: 'vps-sess-2-err' },
            { uuid: 'vps-sess-3' },
          ]),
        },
      };
      const storage: any = {
        deleteTempFile: jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('EACCES permission denied'))
          .mockResolvedValueOnce(undefined),
      };

      const service = new MediaCleanupService(prisma, storage);
      const cleaned = await service.cleanupCanceledVpsTempFiles(now);

      expect(cleaned).toBe(2);
      expect(storage.deleteTempFile).toHaveBeenCalledTimes(3);
      expect(storage.deleteTempFile).toHaveBeenNthCalledWith(1, 'vps-sess-1');
      expect(storage.deleteTempFile).toHaveBeenNthCalledWith(
        2,
        'vps-sess-2-err',
      );
      expect(storage.deleteTempFile).toHaveBeenNthCalledWith(3, 'vps-sess-3');

      expect(prisma.mediaUploadSession.findMany).toHaveBeenCalledWith({
        where: {
          status: MediaUploadStatus.CANCELED,
          uploadTransport: 'VPS_CHUNKED',
          canceledAt: {
            gte: new Date(now.getTime() - 48 * 60 * 60 * 1000),
            lte: new Date(
              now.getTime() - CANCELED_SESSION_R2_CLEANUP_DELAY_SEC * 1000,
            ),
          },
        },
        select: { uuid: true },
        orderBy: { canceledAt: 'asc' },
        take: 500,
      });
    });
  });
});

