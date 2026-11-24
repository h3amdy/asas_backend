// src/shared/media/mp4-faststart.util.ts
// ═══════════════════════════════════════════════════════════════
// 📦 M3-1 — محلل ISO BMFF / MP4 Faststart الصارم (Fail-Closed)
// ═══════════════════════════════════════════════════════════════
// - يفحص الصناديق العليا فقط (top-level boxes):
//     * 32-bit size standard
//     * 64-bit largesize (size === 1)
//     * size === 0 (يمتد حتى نهاية الملف EOF)
// - يطبق مبدأ Fail-Closed: أي رأس ناقص، size < 8 (2..7)، تجاوز حجم الملف،
//   أو عدد صناديق مفرط (> 4096) يُعيد false مباشرةً دون رمي استثناءات.
// - يُعيد true فقط إذا وُجد كلا الصندوقين moov و mdat وكان moov قبل mdat.
// ═══════════════════════════════════════════════════════════════

import { promises as fsp } from 'fs';

const MAX_TOP_LEVEL_BOXES = 4096;

/**
 * يتحقق مما إذا كان ملف MP4/MOV مهيّأً بـ Faststart (`moov` قبل `mdat`).
 * أي شذوذ أو تلف في البنية يعيد `false` (Fail-Closed).
 */
export async function inspectMp4Faststart(filePath: string): Promise<boolean> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size < 16) {
      return false;
    }

    const fileSize = BigInt(stat.size);
    const headerBuf = Buffer.alloc(16);
    let offset = 0n;
    let boxCount = 0;
    let moovOffset: bigint | null = null;
    let mdatOffset: bigint | null = null;
    let sawFtyp = false;

    while (offset < fileSize && boxCount < MAX_TOP_LEVEL_BOXES) {
      const remaining = fileSize - offset;
      if (remaining < 8n) {
        return false;
      }

      const toRead = remaining >= 16n ? 16 : 8;
      const { bytesRead } = await fh.read(
        headerBuf,
        0,
        toRead,
        Number(offset),
      );
      if (bytesRead < 8) {
        return false;
      }

      const size32 = headerBuf.readUInt32BE(0);
      const typeBytes = headerBuf.subarray(4, 8);
      // التحقق أن رمز النوع يحتوي بايتات ASCII صالحة للصناديق
      for (let i = 0; i < 4; i++) {
        const b = typeBytes[i];
        if (b < 0x20 || b > 0x7e) {
          return false;
        }
      }
      const boxType = typeBytes.toString('ascii');

      let boxSize: bigint;
      if (size32 === 0) {
        boxSize = remaining;
      } else if (size32 === 1) {
        if (bytesRead < 16) {
          return false;
        }
        boxSize = headerBuf.readBigUInt64BE(8);
        if (boxSize < 16n) {
          return false;
        }
      } else if (size32 < 8) {
        return false;
      } else {
        boxSize = BigInt(size32);
      }

      if (boxSize > remaining) {
        return false;
      }

      if (boxType === 'ftyp') {
        sawFtyp = true;
      } else if (boxType === 'moov' && moovOffset === null) {
        moovOffset = offset;
      } else if (boxType === 'mdat' && mdatOffset === null) {
        mdatOffset = offset;
      }

      offset += boxSize;
      boxCount += 1;

      if (size32 === 0) {
        break;
      }
    }

    if (offset !== fileSize) {
      return false;
    }

    return (
      sawFtyp &&
      moovOffset !== null &&
      mdatOffset !== null &&
      moovOffset < mdatOffset
    );
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

