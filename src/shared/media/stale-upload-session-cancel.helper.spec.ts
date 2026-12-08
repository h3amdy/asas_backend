import {
  CANCELED_SESSION_R2_CLEANUP_DELAY_SEC,
  cancelPreSendSessionsOfDeletedAssets,
  UPLOAD_CANCEL_REASON_ASSET_UNLINKED,
  UPLOAD_CANCEL_REASON_STALE_DELETED_ASSET,
} from './stale-upload-session-cancel.helper';

describe('cancelPreSendSessionsOfDeletedAssets', () => {
  it('يرجع مصفوفة فارغة دون أي استعلام عندما تكون assetIds فارغة صراحةً', async () => {
    const tx: any = {
      $queryRaw: jest.fn(),
      mediaR2OrphanCleanup: { create: jest.fn() },
    };

    const res = await cancelPreSendSessionsOfDeletedAssets(tx, {
      assetIds: [],
      now: new Date('2026-12-08T12:00:00Z'),
      reason: UPLOAD_CANCEL_REASON_ASSET_UNLINKED,
    });

    expect(res).toEqual([]);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.mediaR2OrphanCleanup.create).not.toHaveBeenCalled();
  });

  it('يسجل مفاتيح R2 المؤقتة للجلسات المباشرة فقط وبموعد +2100 ثانية، ولا يسجل VPS_CHUNKED', async () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    const returnedRows = [
      {
        id: 101,
        uuid: 'sess-direct-mp',
        media_asset_id: 10,
        upload_transport: 'DIRECT_R2_MULTIPART',
        r2_temp_key: 'school/a10/orig.mp4',
        r2_upload_id: 'mp-upload-1',
      },
      {
        id: 102,
        uuid: 'sess-direct-single',
        media_asset_id: 10,
        upload_transport: 'DIRECT_R2_SINGLE_PUT',
        r2_temp_key: 'school/a10/single.mp4',
        r2_upload_id: null,
      },
      {
        id: 103,
        uuid: 'sess-vps',
        media_asset_id: 10,
        upload_transport: 'VPS_CHUNKED',
        r2_temp_key: null,
        r2_upload_id: null,
      },
      {
        id: 104,
        uuid: 'sess-direct-no-key',
        media_asset_id: 10,
        upload_transport: 'DIRECT_R2_MULTIPART',
        r2_temp_key: null,
        r2_upload_id: null,
      },
    ];

    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValueOnce(returnedRows),
      mediaR2OrphanCleanup: { create: jest.fn().mockResolvedValue({}) },
    };

    const res = await cancelPreSendSessionsOfDeletedAssets(tx, {
      assetIds: [10, 10, -1],
      now,
      reason: UPLOAD_CANCEL_REASON_ASSET_UNLINKED,
    });

    expect(res).toHaveLength(4);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);

    const sqlText = (tx.$queryRaw.mock.calls[0][0]?.strings ?? []).join(' ');
    expect(sqlText).toContain('FOR UPDATE OF s SKIP LOCKED');
    expect(sqlText).toContain("SET status = 'CANCELED'::\"MediaUploadStatus\"");
    expect(sqlText).toContain('media_asset_id = ANY(');

    const expectedRetryAt = new Date(
      now.getTime() + CANCELED_SESSION_R2_CLEANUP_DELAY_SEC * 1000,
    );
    expect(tx.mediaR2OrphanCleanup.create).toHaveBeenCalledTimes(2);
    expect(tx.mediaR2OrphanCleanup.create).toHaveBeenNthCalledWith(1, {
      data: {
        storageKey: 'school/a10/orig.mp4',
        r2UploadId: 'mp-upload-1',
        sessionId: 101,
        assetId: 10,
        reason: `UPLOAD_CANCELED_${UPLOAD_CANCEL_REASON_ASSET_UNLINKED}`,
        status: 'PENDING',
        nextRetryAt: expectedRetryAt,
      },
    });
    expect(tx.mediaR2OrphanCleanup.create).toHaveBeenNthCalledWith(2, {
      data: {
        storageKey: 'school/a10/single.mp4',
        r2UploadId: null,
        sessionId: 102,
        assetId: 10,
        reason: `UPLOAD_CANCELED_${UPLOAD_CANCEL_REASON_ASSET_UNLINKED}`,
        status: 'PENDING',
        nextRetryAt: expectedRetryAt,
      },
    });
  });

  it('يتحمل استرجاع قيمة غير مصفوفية من $queryRaw ولا يدرج في orphan عند وضع الكنّاس الشامل دون assetIds', async () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValueOnce(undefined),
      mediaR2OrphanCleanup: { create: jest.fn() },
    };

    const res = await cancelPreSendSessionsOfDeletedAssets(tx, {
      now: new Date('2026-12-08T12:00:00.000Z'),
      reason: UPLOAD_CANCEL_REASON_STALE_DELETED_ASSET,
      limit: 50,
    });

    expect(res).toEqual([]);
    const sqlText = (tx.$queryRaw.mock.calls[0][0]?.strings ?? []).join(' ');
    expect(sqlText).not.toContain('media_asset_id = ANY(');
    expect(tx.mediaR2OrphanCleanup.create).not.toHaveBeenCalled();
  });
});

