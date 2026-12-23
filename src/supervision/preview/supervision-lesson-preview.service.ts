// src/supervision/preview/supervision-lesson-preview.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { MediaAsset, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaService } from '../../school/media/media.service';
import {
  SUPERVISION_NOT_FOUND_MESSAGE,
  SupervisionScopeResolverService,
} from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  normalizeWhatsappPhone,
  toAdenIsoString,
} from '../reporting/helpers/reporting-period.helper';

interface AuthorizedPreviewLesson {
  id: number;
  uuid: string;
  schoolId: number;
  templateId: number;
  teacherId: number;
  subjectDictionaryId: number | null;
}

@Injectable()
export class SupervisionLessonPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopeResolver: SupervisionScopeResolverService,
    private readonly mediaService: MediaService,
  ) {}

  /**
   * التحقق الأساسي المشترك لكل عمليات المعاينة والوسائط:
   *  1) الدرس موجود وغير محذوف ونشط ومدرسته نشطة وغير مستبعدة.
   *  2) للدرس شعبة واحدة منشورة على الأقل (publishedAt IS NOT NULL).
   *  3) التحقق المترابط عبر scopeResolver.assertTupleInScope(schoolId, subjectDictionaryId, teacherId)
   *     لمنع أي تركيب متقاطع لتكليفات الموجه (Cross-Product).
   */
  async assertLessonInPreviewScope(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
  ): Promise<AuthorizedPreviewLesson> {
    const scope = await this.scopeResolver.resolveScope(actor);

    const lesson = await this.prisma.lesson.findUnique({
      where: { uuid: lessonUuid },
      select: {
        id: true,
        uuid: true,
        schoolId: true,
        templateId: true,
        teacherId: true,
        isDeleted: true,
        isActive: true,
        school: {
          select: {
            isDeleted: true,
            isActive: true,
            isExcludedFromSupervision: true,
          },
        },
        subject: {
          select: {
            dictionaryId: true,
            isDeleted: true,
          },
        },
        template: {
          select: {
            isDeleted: true,
          },
        },
        targets: {
          where: { publishedAt: { not: null } },
          select: { id: true },
          take: 1,
        },
      },
    });

    if (
      !lesson ||
      lesson.isDeleted ||
      !lesson.isActive ||
      lesson.template.isDeleted ||
      lesson.subject.isDeleted ||
      lesson.school.isDeleted ||
      !lesson.school.isActive ||
      lesson.school.isExcludedFromSupervision ||
      lesson.targets.length === 0
    ) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    this.scopeResolver.assertTupleInScope(scope, {
      schoolId: lesson.schoolId,
      subjectDictionaryId: lesson.subject.dictionaryId,
      teacherUserId: lesson.teacherId,
    });

    return {
      id: lesson.id,
      uuid: lesson.uuid,
      schoolId: lesson.schoolId,
      templateId: lesson.templateId,
      teacherId: lesson.teacherId,
      subjectDictionaryId: lesson.subject.dictionaryId,
    };
  }

  /**
   * الشاشة 5: معاينة الدرس قراءة فقط (صفر كتابة في progress/results) — وضع معاينة المعلم
   * (الشرح + جميع الأسئلة في قائمة واحدة منسدلة + بيانات واتساب المعلم مع عنوان الدرس).
   */
  async getLessonPreview(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
  ) {
    const authorized = await this.assertLessonInPreviewScope(actor, lessonUuid);

    const lesson = await this.prisma.lesson.findUniqueOrThrow({
      where: { id: authorized.id },
      select: {
        uuid: true,
        school: {
          select: {
            uuid: true,
            name: true,
            displayName: true,
          },
        },
        subject: {
          select: {
            id: true,
            dictionaryId: true,
            displayName: true,
          },
        },
        teacher: {
          select: {
            user: {
              select: {
                uuid: true,
                name: true,
                phone: true,
              },
            },
          },
        },
        targets: {
          where: { publishedAt: { not: null } },
          orderBy: { publishedAt: 'asc' },
          select: {
            publishedAt: true,
            section: {
              select: {
                id: true,
                name: true,
                grade: { select: { id: true, displayName: true } },
              },
            },
          },
        },
        template: {
          select: {
            title: true,
            unit: { select: { title: true } },
            coverMediaAsset: {
              select: {
                uuid: true,
                kind: true,
                contentType: true,
                storageProvider: true,
                processingStatus: true,
                variantsJson: true,
                isDeleted: true,
              },
            },
            contents: {
              where: { isDeleted: false },
              orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
              select: {
                uuid: true,
                type: true,
                title: true,
                contentText: true,
                orderIndex: true,
                mediaAsset: {
                  select: {
                    uuid: true,
                    kind: true,
                    contentType: true,
                    storageProvider: true,
                    processingStatus: true,
                    variantsJson: true,
                    isDeleted: true,
                  },
                },
              },
            },
            contentBlocks: {
              where: { isDeleted: false },
              orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
              select: {
                uuid: true,
                title: true,
                orderIndex: true,
                items: {
                  where: { isDeleted: false },
                  orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    itemType: true,
                    orderIndex: true,
                    textContent: true,
                    caption: true,
                    mediaAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                  },
                },
              },
            },
            questions: {
              where: { isDeleted: false },
              orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
              select: {
                uuid: true,
                orderIndex: true,
                type: true,
                score: true,
                instructionText: true,
                questionText: true,
                explanationText: true,
                questionImageAsset: {
                  select: {
                    uuid: true,
                    kind: true,
                    contentType: true,
                    storageProvider: true,
                    processingStatus: true,
                    variantsJson: true,
                    isDeleted: true,
                  },
                },
                questionAudioAsset: {
                  select: {
                    uuid: true,
                    kind: true,
                    contentType: true,
                    storageProvider: true,
                    processingStatus: true,
                    variantsJson: true,
                    isDeleted: true,
                  },
                },
                explanationImageAsset: {
                  select: {
                    uuid: true,
                    kind: true,
                    contentType: true,
                    storageProvider: true,
                    processingStatus: true,
                    variantsJson: true,
                    isDeleted: true,
                  },
                },
                explanationAudioAsset: {
                  select: {
                    uuid: true,
                    kind: true,
                    contentType: true,
                    storageProvider: true,
                    processingStatus: true,
                    variantsJson: true,
                    isDeleted: true,
                  },
                },
                options: {
                  where: { isDeleted: false },
                  orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    orderIndex: true,
                    optionText: true,
                    isCorrect: true,
                    imageAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                    audioAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                  },
                },
                matchingPairs: {
                  where: { isDeleted: false },
                  orderBy: [{ leftOrderIndex: 'asc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    pairKey: true,
                    leftText: true,
                    rightText: true,
                    leftOrderIndex: true,
                    rightOrderIndex: true,
                    leftImageAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                    leftAudioAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                    rightImageAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                    rightAudioAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                  },
                },
                orderingItems: {
                  where: { isDeleted: false },
                  orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    itemText: true,
                    orderIndex: true,
                    correctIndex: true,
                    imageAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                    audioAsset: {
                      select: {
                        uuid: true,
                        kind: true,
                        contentType: true,
                        storageProvider: true,
                        processingStatus: true,
                        variantsJson: true,
                        isDeleted: true,
                      },
                    },
                  },
                },
                fillBlanks: {
                  where: { isDeleted: false },
                  orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    blankKey: true,
                    orderIndex: true,
                    placeholder: true,
                  },
                },
                fillAnswers: {
                  where: { isDeleted: false },
                  orderBy: [{ blankKey: 'asc' }, { isPrimary: 'desc' }, { id: 'asc' }],
                  select: {
                    uuid: true,
                    blankKey: true,
                    answerText: true,
                    isPrimary: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const formatMediaRef = (
      asset:
        | {
            uuid: string;
            kind: string;
            contentType: string;
            storageProvider: string;
            processingStatus: string;
            variantsJson: string | null;
            isDeleted?: boolean;
          }
        | null
        | undefined,
    ) => {
      if (!asset || asset.isDeleted) return null;
      const kind = String(asset.kind || '').toUpperCase();
      let availableVariants: string[] = [];
      let preferredVariant: string | null = null;
      let hasThumb = false;

      if (asset.variantsJson) {
        try {
          const parsed = JSON.parse(asset.variantsJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const rec = parsed as Record<string, unknown>;
            // الفيديو يستخدم manifest متداخل (schema_version: 1)
            if (
              kind === 'VIDEO' &&
              rec.variants &&
              typeof rec.variants === 'object' &&
              !Array.isArray(rec.variants)
            ) {
              const tierMap = rec.variants as Record<string, unknown>;
              availableVariants = Object.entries(tierMap)
                .filter(([, meta]) => {
                  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
                    return false;
                  }
                  return (meta as Record<string, unknown>).status === 'VERIFIED';
                })
                .map(([tier]) => tier);
              const rawPref =
                typeof rec.preferred_variant === 'string'
                  ? rec.preferred_variant.trim()
                  : '';
              if (rawPref && availableVariants.includes(rawPref)) {
                preferredVariant = rawPref;
              } else if (availableVariants.length > 0) {
                preferredVariant = availableVariants[availableVariants.length - 1];
              }
              const thumbObj = rec.thumb;
              hasThumb = Boolean(
                thumbObj &&
                  typeof thumbObj === 'object' &&
                  !Array.isArray(thumbObj) &&
                  (thumbObj as Record<string, unknown>).status === 'VERIFIED',
              );
            } else {
              // الأنواع المسطحة (IMAGE / AUDIO / DOCUMENT)
              const entries = Object.entries(rec).filter(
                ([, meta]) =>
                  meta && typeof meta === 'object' && !Array.isArray(meta),
              );
              const hasExplicitStatus = entries.some(
                ([, meta]) =>
                  typeof (meta as Record<string, unknown>).status === 'string',
              );
              availableVariants = entries
                .filter(([, meta]) =>
                  hasExplicitStatus
                    ? (meta as Record<string, unknown>).status === 'VERIFIED'
                    : true,
                )
                .map(([k]) => k);
              hasThumb = availableVariants.includes('thumb');
            }
          }
        } catch {
          availableVariants = [];
          preferredVariant = null;
          hasThumb = false;
        }
      }

      return {
        assetUuid: asset.uuid,
        kind,
        mimeType: asset.contentType,
        contentType: asset.contentType,
        storageProvider: asset.storageProvider,
        status: asset.processingStatus,
        availableVariants,
        preferredVariant,
        hasThumb,
        metaUrl: `/api/v1/supervision/lessons/${lesson.uuid}/media/${asset.uuid}/meta`,
        downloadUrlEndpoint: `/api/v1/supervision/lessons/${lesson.uuid}/media/${asset.uuid}/download-url`,
      };
    };

    const teacherName = lesson.teacher?.user?.name ?? '';
    const teacherPhone = normalizeWhatsappPhone(lesson.teacher?.user?.phone);
    const lessonTitle = lesson.template.title;

    // استخدام contentBlocks إن وُجدت، وإلا التحويل التلقائي من lesson_contents القديمة (4 دروس منشورة)
    const normalizedBlocks =
      lesson.template.contentBlocks.length > 0
        ? lesson.template.contentBlocks.map((b) => ({
            blockUuid: b.uuid,
            title: b.title,
            orderIndex: b.orderIndex,
            items: b.items.map((it) => ({
              itemUuid: it.uuid,
              itemType: it.itemType,
              orderIndex: it.orderIndex,
              textContent: it.textContent,
              caption: it.caption,
              media: formatMediaRef(it.mediaAsset),
            })),
          }))
        : lesson.template.contents.map((c) => ({
            blockUuid: c.uuid,
            title: c.title,
            orderIndex: c.orderIndex,
            items: [
              {
                itemUuid: c.uuid,
                itemType: c.type,
                orderIndex: 0,
                textContent: c.contentText,
                caption: null,
                media: formatMediaRef(c.mediaAsset),
              },
            ],
          }));

    const formattedQuestions = lesson.template.questions.map((q) => ({
      questionUuid: q.uuid,
      orderIndex: q.orderIndex,
      type: q.type,
      score: q.score,
      instructionText: q.instructionText,
      questionText: q.questionText,
      questionImage: formatMediaRef(q.questionImageAsset),
      questionAudio: formatMediaRef(q.questionAudioAsset),
      options: q.options.map((o) => ({
        optionUuid: o.uuid,
        orderIndex: o.orderIndex,
        optionText: o.optionText,
        isCorrect: o.isCorrect,
        image: formatMediaRef(o.imageAsset),
        audio: formatMediaRef(o.audioAsset),
      })),
      matchingPairs: q.matchingPairs.map((m) => ({
        pairUuid: m.uuid,
        pairKey: m.pairKey,
        leftText: m.leftText,
        rightText: m.rightText,
        leftOrderIndex: m.leftOrderIndex,
        rightOrderIndex: m.rightOrderIndex,
        leftImage: formatMediaRef(m.leftImageAsset),
        leftAudio: formatMediaRef(m.leftAudioAsset),
        rightImage: formatMediaRef(m.rightImageAsset),
        rightAudio: formatMediaRef(m.rightAudioAsset),
      })),
      orderingItems: q.orderingItems.map((oi) => ({
        itemUuid: oi.uuid,
        itemText: oi.itemText,
        orderIndex: oi.orderIndex,
        correctIndex: oi.correctIndex,
        image: formatMediaRef(oi.imageAsset),
        audio: formatMediaRef(oi.audioAsset),
      })),
      fillBlanks: q.fillBlanks.map((fb) => ({
        blankUuid: fb.uuid,
        blankKey: fb.blankKey,
        orderIndex: fb.orderIndex,
        placeholder: fb.placeholder,
      })),
      fillAnswers: q.fillAnswers.map((fa) => ({
        answerUuid: fa.uuid,
        blankKey: fa.blankKey,
        answerText: fa.answerText,
        isPrimary: fa.isPrimary,
      })),
      explanationText: q.explanationText,
      explanationImage: formatMediaRef(q.explanationImageAsset),
      explanationAudio: formatMediaRef(q.explanationAudioAsset),
    }));

    const coverAsset = formatMediaRef(lesson.template.coverMediaAsset);
    const totalScore = formattedQuestions.reduce(
      (sum, q) => sum + (Number.isFinite(Number(q.score)) ? Number(q.score) : 0),
      0,
    );
    const mediaAssetUuids = new Set<string>();
    const trackMedia = (m: { assetUuid: string } | null) => {
      if (m?.assetUuid) mediaAssetUuids.add(m.assetUuid);
    };
    trackMedia(coverAsset);
    for (const b of normalizedBlocks) {
      for (const it of b.items) trackMedia(it.media);
    }
    for (const q of formattedQuestions) {
      trackMedia(q.questionImage);
      trackMedia(q.questionAudio);
      trackMedia(q.explanationImage);
      trackMedia(q.explanationAudio);
      for (const o of q.options) {
        trackMedia(o.image);
        trackMedia(o.audio);
      }
      for (const m of q.matchingPairs) {
        trackMedia(m.leftImage);
        trackMedia(m.leftAudio);
        trackMedia(m.rightImage);
        trackMedia(m.rightAudio);
      }
      for (const oi of q.orderingItems) {
        trackMedia(oi.image);
        trackMedia(oi.audio);
      }
    }

    return {
      data: {
        lesson: {
          lessonUuid: lesson.uuid,
          title: lessonTitle,
          description: null,
          subjectName: lesson.subject.displayName,
          unitTitle: lesson.template.unit?.title ?? null,
          schoolName: lesson.school.displayName || lesson.school.name,
          totalScore,
          questionsCount: formattedQuestions.length,
          blocksCount: normalizedBlocks.length,
          mediaCount: mediaAssetUuids.size,
          publishedSections: lesson.targets.map((t) => ({
            gradeId: t.section.grade.id,
            gradeName: t.section.grade.displayName,
            sectionId: t.section.id,
            sectionName: t.section.name,
            publishedAt: toAdenIsoString(t.publishedAt),
          })),
          coverAsset,
        },
        teacherContact: {
          name: teacherName || null,
          phone: teacherPhone.phone,
          whatsappAvailable: teacherPhone.whatsappAvailable,
          whatsappPhoneE164: teacherPhone.whatsappPhoneE164,
          prefilledMessage: teacherPhone.whatsappAvailable
            ? `السلام عليكم ${teacherName ? `أستاذ ${teacherName}` : ''}، بخصوص درس: ${lessonTitle}`
            : null,
        },
        blocks: normalizedBlocks,
        questions: formattedQuestions,
      },
    };
  }

  /**
   * التحقق الثلاثي الإلزامي لوسائط معاينة الدرس (Authorization & Scope Design v2.2 §7.2):
   *  1) نطاق الدرس المترابط + نشر فعلي (assertLessonInPreviewScope).
   *  2) ارتباط الأصل بالدرس نفسه عبر lesson.templateId في أي من العلاقات الـ 11 (يرفض أصول الدروس الأخرى حتى في نفس المدرسة بـ 404!).
   *  3) عزل قراءة الوسائط S4 للمدرسة (MediaService.getAsset بدون SubscriptionGuard).
   */
  async assertAndLoadLessonMediaAsset(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
    assetUuid: string,
  ): Promise<{ lesson: AuthorizedPreviewLesson; asset: MediaAsset }> {
    const lesson = await this.assertLessonInPreviewScope(actor, lessonUuid);

    let asset: MediaAsset;
    try {
      asset = await this.mediaService.getAsset(assetUuid, lesson.schoolId);
    } catch {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const belongsRows = await this.prisma.$queryRaw<Array<{ linked: boolean }>>(
      Prisma.sql`
        SELECT (
          EXISTS (
            SELECT 1 FROM lesson_templates lt
            WHERE lt.id = ${lesson.templateId}
              AND lt.is_deleted = false
              AND lt.cover_media_asset_id = ${asset.id}
          )
          OR EXISTS (
            SELECT 1 FROM lesson_contents lc
            WHERE lc.template_id = ${lesson.templateId}
              AND lc.is_deleted = false
              AND lc.media_asset_id = ${asset.id}
          )
          OR EXISTS (
            SELECT 1 FROM lesson_block_items lbi
            JOIN lesson_content_blocks lcb ON lcb.id = lbi.block_id
            WHERE lcb.template_id = ${lesson.templateId}
              AND lcb.is_deleted = false
              AND lbi.is_deleted = false
              AND lbi.media_asset_id = ${asset.id}
          )
          OR EXISTS (
            SELECT 1 FROM questions q
            WHERE q.template_id = ${lesson.templateId}
              AND q.is_deleted = false
              AND (
                q.question_image_asset_id = ${asset.id}
                OR q.question_audio_asset_id = ${asset.id}
                OR q.explanation_image_asset_id = ${asset.id}
                OR q.explanation_audio_asset_id = ${asset.id}
              )
          )
          OR EXISTS (
            SELECT 1 FROM question_options qo
            JOIN questions q ON q.id = qo.question_id
            WHERE q.template_id = ${lesson.templateId}
              AND q.is_deleted = false
              AND qo.is_deleted = false
              AND (qo.image_asset_id = ${asset.id} OR qo.audio_asset_id = ${asset.id})
          )
          OR EXISTS (
            SELECT 1 FROM question_matching_pairs qm
            JOIN questions q ON q.id = qm.question_id
            WHERE q.template_id = ${lesson.templateId}
              AND q.is_deleted = false
              AND qm.is_deleted = false
              AND (
                qm.left_image_asset_id = ${asset.id}
                OR qm.left_audio_asset_id = ${asset.id}
                OR qm.right_image_asset_id = ${asset.id}
                OR qm.right_audio_asset_id = ${asset.id}
              )
          )
          OR EXISTS (
            SELECT 1 FROM question_ordering_items qoi
            JOIN questions q ON q.id = qoi.question_id
            WHERE q.template_id = ${lesson.templateId}
              AND q.is_deleted = false
              AND qoi.is_deleted = false
              AND (qoi.image_asset_id = ${asset.id} OR qoi.audio_asset_id = ${asset.id})
          )
        ) AS linked
      `,
    );

    if (!belongsRows[0]?.linked) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    return { lesson, asset };
  }

  async getLessonMediaMeta(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
    assetUuid: string,
  ) {
    const { lesson, asset } = await this.assertAndLoadLessonMediaAsset(
      actor,
      lessonUuid,
      assetUuid,
    );
    return this.mediaService.getAssetMeta(assetUuid, lesson.schoolId, asset);
  }

  async getLessonMediaDownloadUrl(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
    assetUuid: string,
    variant?: string,
  ) {
    const { lesson, asset } = await this.assertAndLoadLessonMediaAsset(
      actor,
      lessonUuid,
      assetUuid,
    );
    return this.mediaService.getDownloadUrl(
      assetUuid,
      lesson.schoolId,
      variant,
      `supervision:${actor.userUuid}`,
      asset,
    );
  }

  async resolveLessonLocalMediaVariant(
    actor: SupervisionAuthenticatedActor,
    lessonUuid: string,
    assetUuid: string,
    variant?: string,
  ) {
    const { lesson, asset } = await this.assertAndLoadLessonMediaAsset(
      actor,
      lessonUuid,
      assetUuid,
    );
    const defaultVariant =
      asset.kind === 'IMAGE'
        ? 'medium'
        : asset.kind === 'DOCUMENT'
          ? 'original'
          : 'low';
    const selectedVariant = variant || defaultVariant;
    const resolved = await this.mediaService.resolveVariantStorageKey(
      assetUuid,
      lesson.schoolId,
      selectedVariant,
      asset,
    );
    return { asset, resolved };
  }
}
