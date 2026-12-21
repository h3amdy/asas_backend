// src/school/student/sync/p2-offline-attempt-envelopes.postgres.integration.spec.ts
import 'dotenv/config';
import { ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { StudentSyncService } from './student-sync.service';
import { resolveEffectiveEventTime } from './helpers/event-clock.helper';

describe('P2 Offline Sync Attempt Envelopes, Clock Trust & M3b Rollback Safety (PostgreSQL)', () => {
  let prisma: PrismaService;
  let syncService: StudentSyncService;

  const runSuffix = `p2_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let schoolId: number;
  let yearId: number;
  let termId: number;
  let gradeId: number;
  let sectionId: number;
  let subjectId: number;
  let teacherUserId: number;
  let studentUserId: number;
  let studentUuid: string;
  let templateId: number;
  let lessonId: number;
  let lessonUuid: string;
  let q1Id: number;
  let q1Uuid: string;
  let q1CorrectOptUuid: string;
  let q1WrongOptUuid: string;
  let q2Id: number;
  let q2Uuid: string;
  let q2CorrectOptUuid: string;
  let q2WrongOptUuid: string;
  let otherTemplateId: number;
  let otherQuestionId: number;
  let otherQuestionUuid: string;
  let futureTemplateId: number;
  let futureLessonId: number;
  let futureLessonUuid: string;
  let futureQId: number;
  let futureQUuid: string;
  let publishedAt: Date;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    syncService = new StudentSyncService(prisma);

    const baseCode = 8700000 + Math.floor(Math.random() * 100000);
    const school = await prisma.school.create({
      data: {
        name: `P2School_${runSuffix}`,
        schoolCode: baseCode,
        appType: 'PUBLIC',
        isActive: true,
        isDeleted: false,
      },
    });
    schoolId = school.id;

    const year = await prisma.year.create({
      data: { schoolId, name: `Y_${runSuffix}`, isCurrent: true },
    });
    yearId = year.id;

    const term = await prisma.term.create({
      data: { yearId, name: 'الفصل الأول', orderIndex: 1, isCurrent: true },
    });
    termId = term.id;

    const grade = await prisma.schoolGrade.create({
      data: { schoolId, displayName: 'الصف السابع', sortOrder: 1 },
    });
    gradeId = grade.id;

    const section = await prisma.section.create({
      data: { gradeId, name: 'أ', orderIndex: 1 },
    });
    sectionId = section.id;

    const subject = await prisma.subject.create({
      data: { schoolId, gradeId, displayName: 'الرياضيات' },
    });
    subjectId = subject.id;

    const teacherUser = await prisma.user.create({
      data: {
        schoolId,
        userType: 'TEACHER',
        code: baseCode + 1,
        name: 'Teacher P2',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    teacherUserId = teacherUser.id;
    await prisma.teacher.create({ data: { userId: teacherUserId } });

    const studentUser = await prisma.user.create({
      data: {
        schoolId,
        userType: 'STUDENT',
        code: baseCode + 2,
        name: 'Student P2',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    studentUserId = studentUser.id;
    studentUuid = studentUser.uuid;
    await prisma.student.create({ data: { userId: studentUserId } });
    await prisma.studentEnrollment.create({
      data: {
        studentId: studentUserId,
        yearId,
        gradeId,
        sectionId,
        isCurrent: true,
        status: 'ACTIVE',
      },
    });

    // Main lesson published 2 hours ago, questionsRevision = 2
    publishedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const template = await prisma.lessonTemplate.create({
      data: {
        schoolId,
        subjectId,
        title: `P2 Lesson ${runSuffix}`,
        status: 'PUBLISHED',
        questionsRevision: 2,
      },
    });
    templateId = template.id;

    const q1 = await prisma.question.create({
      data: {
        templateId,
        type: 'MCQ',
        orderIndex: 1,
        questionText: '2 + 2 = ?',
        score: 5,
        options: {
          create: [
            { optionText: '4', isCorrect: true, orderIndex: 1 },
            { optionText: '5', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
      include: { options: true },
    });
    q1Id = q1.id;
    q1Uuid = q1.uuid;
    q1CorrectOptUuid = q1.options.find((o) => o.isCorrect)!.uuid;
    q1WrongOptUuid = q1.options.find((o) => !o.isCorrect)!.uuid;

    const q2 = await prisma.question.create({
      data: {
        templateId,
        type: 'MCQ',
        orderIndex: 2,
        questionText: '3 + 3 = ?',
        score: 5,
        options: {
          create: [
            { optionText: '6', isCorrect: true, orderIndex: 1 },
            { optionText: '7', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
      include: { options: true },
    });
    q2Id = q2.id;
    q2Uuid = q2.uuid;
    q2CorrectOptUuid = q2.options.find((o) => o.isCorrect)!.uuid;
    q2WrongOptUuid = q2.options.find((o) => !o.isCorrect)!.uuid;

    const lesson = await prisma.lesson.create({
      data: {
        templateId,
        schoolId,
        teacherId: teacherUserId,
        subjectId,
        yearId,
        termId,
        status: 'PUBLISHED',
        targets: {
          create: [{ sectionId, publishedAt }],
        },
      },
    });
    lessonId = lesson.id;
    lessonUuid = lesson.uuid;

    // Foreign question in another template
    const otherTpl = await prisma.lessonTemplate.create({
      data: { schoolId, subjectId, title: `Other ${runSuffix}`, status: 'PUBLISHED' },
    });
    otherTemplateId = otherTpl.id;
    const otherQ = await prisma.question.create({
      data: {
        templateId: otherTemplateId,
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'Foreign Q',
        score: 1,
      },
    });
    otherQuestionId = otherQ.id;
    otherQuestionUuid = otherQ.uuid;

    // Future-published lesson (publishedAt = NOW + 1 hour)
    const futureTpl = await prisma.lessonTemplate.create({
      data: { schoolId, subjectId, title: `Future ${runSuffix}`, status: 'PUBLISHED' },
    });
    futureTemplateId = futureTpl.id;
    const fq = await prisma.question.create({
      data: {
        templateId: futureTemplateId,
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'Future Q',
        score: 1,
        options: { create: [{ optionText: 'A', isCorrect: true, orderIndex: 1 }] },
      },
    });
    futureQId = fq.id;
    futureQUuid = fq.uuid;
    const futureLsn = await prisma.lesson.create({
      data: {
        templateId: futureTemplateId,
        schoolId,
        teacherId: teacherUserId,
        subjectId,
        yearId,
        termId,
        status: 'PUBLISHED',
        targets: {
          create: [{ sectionId, publishedAt: new Date(Date.now() + 60 * 60 * 1000) }],
        },
      },
    });
    futureLessonId = futureLsn.id;
    futureLessonUuid = futureLsn.uuid;
  }, 30000);

  afterAll(async () => {
    try {
      if (studentUserId) {
        await prisma.studentSyncAttemptAnswer.deleteMany({
          where: { envelope: { studentId: studentUserId } },
        });
        await prisma.studentSyncAttemptEnvelope.deleteMany({
          where: { studentId: studentUserId },
        });
        await prisma.processedClientChange.deleteMany({
          where: { studentId: studentUserId },
        });
        await prisma.studentAnswer.deleteMany({
          where: { studentId: studentUserId },
        });
        await prisma.studentLessonResult.deleteMany({
          where: { studentId: studentUserId },
        });
        await prisma.studentLessonProgress.deleteMany({
          where: { studentId: studentUserId },
        });
        await prisma.studentEnrollment.deleteMany({ where: { studentId: studentUserId } });
        await prisma.student.deleteMany({ where: { userId: studentUserId } });
      }
      const lIds = [lessonId, futureLessonId].filter(Boolean);
      if (lIds.length > 0) {
        await prisma.lessonTarget.deleteMany({ where: { lessonId: { in: lIds } } });
        await prisma.lesson.deleteMany({ where: { id: { in: lIds } } });
      }
      const qIds = [q1Id, q2Id, otherQuestionId, futureQId].filter(Boolean);
      if (qIds.length > 0) {
        await prisma.questionOption.deleteMany({ where: { questionId: { in: qIds } } });
        await prisma.question.deleteMany({ where: { id: { in: qIds } } });
      }
      const tIds = [templateId, otherTemplateId, futureTemplateId].filter(Boolean);
      if (tIds.length > 0) {
        await prisma.lessonTemplate.deleteMany({ where: { id: { in: tIds } } });
      }
      if (teacherUserId) {
        await prisma.teacher.deleteMany({ where: { userId: teacherUserId } });
      }
      if (schoolId) {
        await prisma.rptDirtySchoolTerm.deleteMany({ where: { schoolId } });
        await prisma.user.deleteMany({ where: { schoolId } });
        await prisma.subject.deleteMany({ where: { schoolId } });
        if (gradeId) {
          await prisma.section.deleteMany({ where: { gradeId } });
        }
        await prisma.schoolGrade.deleteMany({ where: { schoolId } });
        if (yearId) {
          await prisma.term.deleteMany({ where: { yearId } });
        }
        await prisma.year.deleteMany({ where: { schoolId } });
        await prisma.school.deleteMany({ where: { id: schoolId } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('R-02 Clock Policy: validates all 5 EventClockTrustStatus outcomes and pre-publish rejection', () => {
    const pub = new Date('2026-12-01T08:00:00Z');
    const rec = new Date('2026-12-10T10:00:00Z');

    // Pre-publish receivedAt -> 403 LESSON_NOT_ACCESSIBLE
    expect(() =>
      resolveEffectiveEventTime({
        occurredAt: new Date('2026-12-01T07:00:00Z'),
        receivedAt: new Date('2026-12-01T07:30:00Z'),
        publishedAt: pub,
      }),
    ).toThrow(ForbiddenException);

    // TRUSTED
    const trusted = resolveEffectiveEventTime({
      occurredAt: new Date('2026-12-05T12:00:00Z'),
      receivedAt: rec,
      publishedAt: pub,
    });
    expect(trusted.clockTrustStatus).toBe('TRUSTED');
    expect(trusted.effectiveEventAt.toISOString()).toBe('2026-12-05T12:00:00.000Z');

    // CLAMPED_FUTURE (> +5 min)
    const future = resolveEffectiveEventTime({
      occurredAt: new Date('2026-12-10T10:15:00Z'),
      receivedAt: rec,
      publishedAt: pub,
    });
    expect(future.clockTrustStatus).toBe('CLAMPED_FUTURE');
    expect(future.effectiveEventAt.getTime()).toBe(rec.getTime());

    // CLAMPED_BEFORE_PUBLISH (occurredAt < pub while receivedAt >= pub)
    const beforePub = resolveEffectiveEventTime({
      occurredAt: new Date('2026-11-30T08:00:00Z'),
      receivedAt: rec,
      publishedAt: pub,
    });
    expect(beforePub.clockTrustStatus).toBe('CLAMPED_BEFORE_PUBLISH');
    expect(beforePub.effectiveEventAt.getTime()).toBe(pub.getTime());

    // CLAMPED_BACKDATE (> 60 days)
    const oldPub = new Date('2026-08-01T08:00:00Z');
    const backdate = resolveEffectiveEventTime({
      occurredAt: new Date('2026-09-01T08:00:00Z'),
      receivedAt: rec,
      publishedAt: oldPub,
    });
    expect(backdate.clockTrustStatus).toBe('CLAMPED_BACKDATE');

    // FALLBACK_SERVER (null occurredAt)
    const fallback = resolveEffectiveEventTime({
      occurredAt: null,
      receivedAt: rec,
      publishedAt: pub,
    });
    expect(fallback.clockTrustStatus).toBe('FALLBACK_SERVER');
    expect(fallback.effectiveEventAt.getTime()).toBe(rec.getTime());
  });

  it('D-03: handles two interleaved offline attempts (A1 older at 50%, A2 newer at 100%) where A2 finishes before A1 without mixing or corrupting student_answers', async () => {
    const a1Uuid = `att_a1_${runSuffix}`;
    const a2Uuid = `att_a2_${runSuffix}`;
    const a1Time = new Date(publishedAt.getTime() + 10 * 60 * 1000); // pub + 10m
    const a2Time = new Date(publishedAt.getTime() + 30 * 60 * 1000); // pub + 30m

    // Batch 1: Intentionally puts student_answer BEFORE lesson_attempt for A1 to verify batch sorting,
    // sends partial A1 (Q1 correct), AND completes A2 (Q1+Q2 both correct -> 100%) BEFORE A1 finishes!
    const batch1 = await syncService.push(schoolId, studentUuid, {
      changes: [
        {
          clientChangeUuid: `chg_a1_q1_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q1Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q1Uuid,
            answerValue: { selectedOptionUuid: q1CorrectOptUuid },
            attemptUuid: a1Uuid,
          },
        },
        {
          clientChangeUuid: `chg_a1_env_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: a1Uuid,
          operation: 'upsert',
          payload: {
            attemptUuid: a1Uuid,
            lessonUuid,
            questionsRevision: 2,
            attemptOccurredAt: a1Time.toISOString(),
            questionUuids: [q1Uuid, q2Uuid],
          },
        },
        {
          clientChangeUuid: `chg_a2_env_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: a2Uuid,
          operation: 'upsert',
          payload: {
            attemptUuid: a2Uuid,
            lessonUuid,
            questionsRevision: 2,
            attemptOccurredAt: a2Time.toISOString(),
            questionUuids: [q1Uuid, q2Uuid],
          },
        },
        {
          clientChangeUuid: `chg_a2_q1_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q1Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q1Uuid,
            answerValue: { selectedOptionUuid: q1CorrectOptUuid },
            attemptUuid: a2Uuid,
          },
        },
        {
          clientChangeUuid: `chg_a2_q2_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q2Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q2Uuid,
            answerValue: { selectedOptionUuid: q2CorrectOptUuid },
            attemptUuid: a2Uuid,
          },
        },
      ],
    });

    expect(batch1.results.every((r) => r.status === 'OK')).toBe(true);

    // After Batch 1: A2 is DERIVED (100%), A1 is still OPEN
    const envA1Mid = await prisma.studentSyncAttemptEnvelope.findUniqueOrThrow({
      where: { studentId_lessonId_attemptUuid: { studentId: studentUserId, lessonId, attemptUuid: a1Uuid } },
    });
    const envA2Mid = await prisma.studentSyncAttemptEnvelope.findUniqueOrThrow({
      where: { studentId_lessonId_attemptUuid: { studentId: studentUserId, lessonId, attemptUuid: a2Uuid } },
    });
    expect(envA1Mid.status).toBe('OPEN');
    expect(envA2Mid.status).toBe('DERIVED');
    expect(envA2Mid.derivedResultId).not.toBeNull();

    // Batch 2: Now A1's second answer (Q2 WRONG -> 50%) arrives AFTER A2 already derived!
    const batch2 = await syncService.push(schoolId, studentUuid, {
      changes: [
        {
          clientChangeUuid: `chg_a1_q2_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q2Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q2Uuid,
            answerValue: { selectedOptionUuid: q2WrongOptUuid },
            attemptUuid: a1Uuid,
          },
        },
        // Re-sending A1 envelope with new clientChangeUuid -> idempotent ALREADY_PROCESSED
        {
          clientChangeUuid: `chg_a1_env_retry_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: a1Uuid,
          operation: 'upsert',
          payload: {
            attemptUuid: a1Uuid,
            lessonUuid,
            questionsRevision: 2,
            attemptOccurredAt: a1Time.toISOString(),
            questionUuids: [q1Uuid, q2Uuid],
          },
        },
      ],
    });

    expect(batch2.results[0].status).toBe('OK');
    expect(batch2.results[1].status).toBe('ALREADY_PROCESSED');

    // Verify TWO distinct accurate StudentLessonResult rows exist
    const results = await prisma.studentLessonResult.findMany({
      where: { studentId: studentUserId, lessonId, isDeleted: false },
      orderBy: { effectiveEventAt: 'asc' },
    });
    expect(results).toHaveLength(2);
    expect(results[0].attemptUuid).toBe(a1Uuid);
    expect(results[0].percent).toBe(50);
    expect(results[0].effectiveEventAt.getTime()).toBe(a1Time.getTime());
    expect(results[0].clockTrustStatus).toBe('TRUSTED');

    expect(results[1].attemptUuid).toBe(a2Uuid);
    expect(results[1].percent).toBe(100);
    expect(results[1].effectiveEventAt.getTime()).toBe(a2Time.getTime());
    expect(results[1].clockTrustStatus).toBe('TRUSTED');

    // CRITICAL: student_answers MUST still reflect A2 (the newer winning attempt), NOT overwritten by late-finishing A1!
    const q2ReviewAns = await prisma.studentAnswer.findUniqueOrThrow({
      where: { studentId_questionId: { studentId: studentUserId, questionId: q2Id } },
    });
    expect(q2ReviewAns.resultId).toBe(results[1].id);
    expect(q2ReviewAns.isCorrect).toBe(true);
  });

  it('C-01(ب) & D-03 negative tests: rejects stale revision (409), orphan answer, duplicate conflicting answer, foreign question, and pre-publish attempt', async () => {
    // 1) Stale questionsRevision (1 < 2) -> QUESTIONS_REVISION_STALE with currentQuestionsRevision
    const stalePush = await syncService.push(schoolId, studentUuid, {
      changes: [
        {
          clientChangeUuid: `chg_stale_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: `att_stale_${runSuffix}`,
          operation: 'upsert',
          payload: {
            attemptUuid: `att_stale_${runSuffix}`,
            lessonUuid,
            questionsRevision: 1,
            attemptOccurredAt: new Date(publishedAt.getTime() + 15 * 60 * 1000).toISOString(),
            questionUuids: [q1Uuid, q2Uuid],
          },
        },
        // 2) Orphan answer referencing non-existent attemptUuid -> ATTEMPT_ENVELOPE_NOT_FOUND
        {
          clientChangeUuid: `chg_orphan_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q1Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q1Uuid,
            answerValue: { selectedOptionUuid: q1CorrectOptUuid },
            attemptUuid: `att_missing_${runSuffix}`,
          },
        },
        // 3) Foreign question -> QUESTION_NOT_ACCESSIBLE
        {
          clientChangeUuid: `chg_foreign_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: otherQuestionUuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: otherQuestionUuid,
            answerValue: { selectedOptionUuid: 'x' },
            attemptUuid: `att_a1_${runSuffix}`,
          },
        },
        // 4) Pre-publish attempt -> LESSON_NOT_ACCESSIBLE
        {
          clientChangeUuid: `chg_future_pub_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: `att_fut_${runSuffix}`,
          operation: 'upsert',
          payload: {
            attemptUuid: `att_fut_${runSuffix}`,
            lessonUuid: futureLessonUuid,
            questionsRevision: 1,
            attemptOccurredAt: new Date().toISOString(),
            questionUuids: [futureQUuid],
          },
        },
      ],
    });

    expect(stalePush.results[0]).toMatchObject({
      status: 'ERROR',
      error: 'QUESTIONS_REVISION_STALE',
      details: { currentQuestionsRevision: 2, submittedQuestionsRevision: 1 },
    });
    expect(stalePush.results[1]).toMatchObject({
      status: 'ERROR',
      error: 'ATTEMPT_ENVELOPE_NOT_FOUND',
    });
    expect(stalePush.results[2].status).toBe('ERROR');
    expect(stalePush.results[3]).toMatchObject({
      status: 'ERROR',
      error: 'LESSON_NOT_ACCESSIBLE',
    });

    // 5) Duplicate conflicting answer in OPEN envelope -> DUPLICATE_ATTEMPT_ANSWER
    const openAttemptUuid = `att_dup_${runSuffix}`;
    const dupPush = await syncService.push(schoolId, studentUuid, {
      changes: [
        {
          clientChangeUuid: `chg_dup_env_${runSuffix}`,
          entityType: 'lesson_attempt',
          entityUuid: openAttemptUuid,
          operation: 'upsert',
          payload: {
            attemptUuid: openAttemptUuid,
            lessonUuid,
            questionsRevision: 2,
            attemptOccurredAt: new Date(publishedAt.getTime() + 40 * 60 * 1000).toISOString(),
            questionUuids: [q1Uuid, q2Uuid],
          },
        },
        {
          clientChangeUuid: `chg_dup_q1_first_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q1Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q1Uuid,
            answerValue: { selectedOptionUuid: q1CorrectOptUuid },
            attemptUuid: openAttemptUuid,
          },
        },
        {
          clientChangeUuid: `chg_dup_q1_conflict_${runSuffix}`,
          entityType: 'student_answer',
          entityUuid: q1Uuid,
          operation: 'upsert',
          payload: {
            lessonUuid,
            questionUuid: q1Uuid,
            answerValue: { selectedOptionUuid: q1WrongOptUuid },
            attemptUuid: openAttemptUuid,
          },
        },
      ],
    });
    expect(dupPush.results[0].status).toBe('OK');
    expect(dupPush.results[1].status).toBe('OK');
    expect(dupPush.results[2]).toMatchObject({
      status: 'ERROR',
      error: 'DUPLICATE_ATTEMPT_ANSWER',
    });
  });

  it('C-01(ب) + P2 Progress Link: rejects lesson_progress(COMPLETED) tied to a rejected/stale attemptUuid on an uncompleted quiz lesson, preserves prior server COMPLETED on re-attempt, and keeps reading-only & legacy clients compatible', async () => {
    // إنشاء درس جديد بأسئلة (لم يُنجز سابقاً على الخادم) ودرس قرائي بلا أسئلة
    const freshQuizTpl = await prisma.lessonTemplate.create({
      data: {
        subjectId,
        title: `Fresh Quiz ${runSuffix}`,
        orderIndex: 10,
        questionsRevision: 2,
      },
    });
    const freshQ = await prisma.question.create({
      data: {
        templateId: freshQuizTpl.id,
        type: 'MCQ',
        questionText: 'Fresh Q1',
        orderIndex: 1,
        score: 5,
      },
    });
    const freshQuizLesson = await prisma.lesson.create({
      data: {
        schoolId,
        subjectId,
        templateId: freshQuizTpl.id,
        yearId,
        termId,
        teacherId: teacherUserId,
        status: 'PUBLISHED',
        targets: { create: { sectionId, publishedAt } },
      },
    });

    const readingTpl = await prisma.lessonTemplate.create({
      data: {
        subjectId,
        title: `Reading Only ${runSuffix}`,
        orderIndex: 11,
        questionsRevision: 1,
      },
    });
    const readingLesson = await prisma.lesson.create({
      data: {
        schoolId,
        subjectId,
        templateId: readingTpl.id,
        yearId,
        termId,
        teacherId: teacherUserId,
        status: 'PUBLISHED',
        targets: { create: { sectionId, publishedAt } },
      },
    });

    try {
      const staleAttemptUuid = `att_prog_stale_${runSuffix}`;
      // 1) درس جديد لم يُنجز سابقاً: غلاف قديم (rev 1) + lesson_progress مربوط به -> يُرفضان معاً ولا يُنشأ COMPLETED
      const staleBatch = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_prog_stale_env_${runSuffix}`,
            entityType: 'lesson_attempt',
            entityUuid: staleAttemptUuid,
            operation: 'upsert',
            payload: {
              attemptUuid: staleAttemptUuid,
              lessonUuid: freshQuizLesson.uuid,
              questionsRevision: 1,
              attemptOccurredAt: new Date(publishedAt.getTime() + 5 * 60 * 1000).toISOString(),
              questionUuids: [freshQ.uuid],
            },
          },
          {
            clientChangeUuid: `chg_prog_stale_lp_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_stale_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: freshQuizLesson.uuid,
              status: 'COMPLETED',
              questionsRevision: 1,
              attemptUuid: staleAttemptUuid,
              completedOccurredAt: new Date(publishedAt.getTime() + 5 * 60 * 1000).toISOString(),
            },
          },
        ],
      });

      expect(staleBatch.results[0]).toMatchObject({
        status: 'ERROR',
        error: 'QUESTIONS_REVISION_STALE',
      });
      expect(staleBatch.results[1]).toMatchObject({
        status: 'ERROR',
        error: 'QUESTIONS_REVISION_STALE',
        details: {
          currentQuestionsRevision: 2,
          submittedQuestionsRevision: 1,
          attemptUuid: staleAttemptUuid,
          hadServerCompleted: false,
        },
      });

      const uncompletedProgress = await prisma.studentLessonProgress.findUnique({
        where: {
          studentId_lessonId: { studentId: studentUserId, lessonId: freshQuizLesson.id },
        },
      });
      expect(uncompletedProgress).toBeNull();

      // 2) درس قرائي بلا أسئلة (questionCount === 0): يُقبل COMPLETED كالمعتاد
      const readingPush = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_reading_lp_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_reading_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: readingLesson.uuid,
              status: 'COMPLETED',
              completedOccurredAt: new Date(publishedAt.getTime() + 6 * 60 * 1000).toISOString(),
            },
          },
        ],
      });
      expect(readingPush.results[0].status).toBe('OK');

      // 3) عميل قديم بدون attemptUuid على درس بأسئلة -> متوافق خلفياً ويُقبل
      const legacyPush = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_legacy_lp_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_legacy_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: freshQuizLesson.uuid,
              status: 'COMPLETED',
              questionsRevision: 1,
              completedOccurredAt: new Date(publishedAt.getTime() + 7 * 60 * 1000).toISOString(),
            },
          },
        ],
      });
      expect(legacyPush.results[0].status).toBe('OK');

      // 4) درس مُنجز مسبقاً ومعتمد على الخادم (freshQuizLesson الآن COMPLETED) -> محاولة إعادة بمراجعة قديمة تُرفض
      //    مع hadServerCompleted: true ويبقى الإكمال السابق على الخادم دون مساس!
      const reattemptUuid = `att_re_stale_${runSuffix}`;
      const reattemptPush = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_re_stale_lp_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_re_stale_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: freshQuizLesson.uuid,
              status: 'COMPLETED',
              questionsRevision: 1,
              attemptUuid: reattemptUuid,
              completedOccurredAt: new Date(publishedAt.getTime() + 8 * 60 * 1000).toISOString(),
            },
          },
        ],
      });
      expect(reattemptPush.results[0]).toMatchObject({
        status: 'ERROR',
        error: 'QUESTIONS_REVISION_STALE',
        details: { hadServerCompleted: true },
      });

      const preservedProgress = await prisma.studentLessonProgress.findUniqueOrThrow({
        where: {
          studentId_lessonId: { studentId: studentUserId, lessonId: freshQuizLesson.id },
        },
      });
      expect(preservedProgress.status).toBe('COMPLETED');
    } finally {
      await prisma.studentLessonResult.deleteMany({
        where: {
          studentId: studentUserId,
          lessonId: { in: [freshQuizLesson.id, readingLesson.id] },
        },
      });
      await prisma.studentLessonProgress.deleteMany({
        where: {
          studentId: studentUserId,
          lessonId: { in: [freshQuizLesson.id, readingLesson.id] },
        },
      });
      await prisma.lessonTarget.deleteMany({
        where: { lessonId: { in: [freshQuizLesson.id, readingLesson.id] } },
      });
      await prisma.lesson.deleteMany({
        where: { id: { in: [freshQuizLesson.id, readingLesson.id] } },
      });
      await prisma.question.deleteMany({ where: { id: freshQ.id } });
      await prisma.lessonTemplate.deleteMany({
        where: { id: { in: [freshQuizTpl.id, readingTpl.id] } },
      });
    }
  });

  it('Delayed lesson_progress after revision bump: accepts COMPLETED tied to a previously DERIVED rev-1 envelope even after questionsRevision becomes 2, while still rejecting unaccepted rev-1 attempts', async () => {
    const delayedTpl = await prisma.lessonTemplate.create({
      data: {
        subjectId,
        title: `Delayed Progress Quiz ${runSuffix}`,
        orderIndex: 12,
        questionsRevision: 1,
      },
    });
    const delayedQ = await prisma.question.create({
      data: {
        templateId: delayedTpl.id,
        type: 'MCQ',
        questionText: 'Delayed Q1',
        orderIndex: 1,
        score: 5,
        options: {
          create: [
            { optionText: 'Right', isCorrect: true, orderIndex: 1 },
            { optionText: 'Wrong', isCorrect: false, orderIndex: 2 },
          ],
        },
      },
      include: { options: true },
    });
    const rightOptUuid = delayedQ.options.find((o) => o.isCorrect)!.uuid;
    const delayedLesson = await prisma.lesson.create({
      data: {
        schoolId,
        subjectId,
        templateId: delayedTpl.id,
        yearId,
        termId,
        teacherId: teacherUserId,
        status: 'PUBLISHED',
        targets: { create: { sectionId, publishedAt } },
      },
    });

    try {
      const acceptedRev1AttemptUuid = `att_accepted_rev1_${runSuffix}`;
      // 1) المحاولة قُبلت على الخادم وهي بالمراجعة 1 (الغلاف يصبح DERIVED) قبل وصول lesson_progress
      const attemptPush = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_del_env_${runSuffix}`,
            entityType: 'lesson_attempt',
            entityUuid: acceptedRev1AttemptUuid,
            operation: 'upsert',
            payload: {
              attemptUuid: acceptedRev1AttemptUuid,
              lessonUuid: delayedLesson.uuid,
              questionsRevision: 1,
              attemptOccurredAt: new Date(publishedAt.getTime() + 10 * 60 * 1000).toISOString(),
              questionUuids: [delayedQ.uuid],
            },
          },
          {
            clientChangeUuid: `chg_del_ans_${runSuffix}`,
            entityType: 'student_answer',
            entityUuid: delayedQ.uuid,
            operation: 'upsert',
            payload: {
              lessonUuid: delayedLesson.uuid,
              questionUuid: delayedQ.uuid,
              answerValue: { selectedOptionUuid: rightOptUuid },
              attemptUuid: acceptedRev1AttemptUuid,
            },
          },
        ],
      });
      expect(attemptPush.results.every((r) => r.status === 'OK')).toBe(true);

      const envRow = await prisma.studentSyncAttemptEnvelope.findUniqueOrThrow({
        where: {
          studentId_lessonId_attemptUuid: {
            studentId: studentUserId,
            lessonId: delayedLesson.id,
            attemptUuid: acceptedRev1AttemptUuid,
          },
        },
      });
      expect(envRow.status).toBe('DERIVED');
      expect(envRow.questionsRevision).toBe(1);

      // 2) المعلم يعدّل الأسئلة فتصبح مراجعة الدرس على الخادم = 2 قبل وصول lesson_progress المتأخر
      await prisma.lessonTemplate.update({
        where: { id: delayedTpl.id },
        data: { questionsRevision: 2 },
      });

      // 3) يصل lesson_progress المتأخر مربوطاً بالغلاف المقبول:
      //    أ) بدون questionsRevision -> يُرفض بـ QUESTIONS_REVISION_REQUIRED
      //    ب) بمراجعة الغلاف (rev 1) -> يُقبل حتى بعد ترقية الدرس إلى rev 2
      //    ج) لمحاولة rev 1 لم تُقبل أصلاً -> يُرفض بـ QUESTIONS_REVISION_STALE
      const unacceptedRev1AttemptUuid = `att_unaccepted_rev1_${runSuffix}`;
      const delayedProgressPush = await syncService.push(schoolId, studentUuid, {
        changes: [
          {
            clientChangeUuid: `chg_del_lp_missing_rev_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_del_missing_rev_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: delayedLesson.uuid,
              status: 'COMPLETED',
              attemptUuid: acceptedRev1AttemptUuid,
              completedOccurredAt: new Date(publishedAt.getTime() + 10 * 60 * 1000).toISOString(),
            },
          },
          {
            clientChangeUuid: `chg_del_lp_ok_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_del_ok_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: delayedLesson.uuid,
              status: 'COMPLETED',
              questionsRevision: 1,
              attemptUuid: acceptedRev1AttemptUuid,
              completedOccurredAt: new Date(publishedAt.getTime() + 10 * 60 * 1000).toISOString(),
            },
          },
          {
            clientChangeUuid: `chg_del_lp_reject_${runSuffix}`,
            entityType: 'lesson_progress',
            entityUuid: `lp_del_reject_${runSuffix}`,
            operation: 'upsert',
            payload: {
              lessonUuid: delayedLesson.uuid,
              status: 'COMPLETED',
              questionsRevision: 1,
              attemptUuid: unacceptedRev1AttemptUuid,
              completedOccurredAt: new Date(publishedAt.getTime() + 11 * 60 * 1000).toISOString(),
            },
          },
        ],
      });

      expect(delayedProgressPush.results[0]).toMatchObject({
        status: 'ERROR',
        error: 'QUESTIONS_REVISION_REQUIRED',
      });
      expect(delayedProgressPush.results[1].status).toBe('OK');
      expect(delayedProgressPush.results[2]).toMatchObject({
        status: 'ERROR',
        error: 'QUESTIONS_REVISION_STALE',
      });

      const savedProgress = await prisma.studentLessonProgress.findUniqueOrThrow({
        where: {
          studentId_lessonId: { studentId: studentUserId, lessonId: delayedLesson.id },
        },
      });
      expect(savedProgress.status).toBe('COMPLETED');
    } finally {
      await prisma.studentSyncAttemptAnswer.deleteMany({
        where: { envelope: { studentId: studentUserId, lessonId: delayedLesson.id } },
      });
      await prisma.studentSyncAttemptEnvelope.deleteMany({
        where: { studentId: studentUserId, lessonId: delayedLesson.id },
      });
      await prisma.studentAnswer.deleteMany({
        where: { studentId: studentUserId, questionId: delayedQ.id },
      });
      await prisma.studentLessonResult.deleteMany({
        where: { studentId: studentUserId, lessonId: delayedLesson.id },
      });
      await prisma.studentLessonProgress.deleteMany({
        where: { studentId: studentUserId, lessonId: delayedLesson.id },
      });
      await prisma.lessonTarget.deleteMany({ where: { lessonId: delayedLesson.id } });
      await prisma.lesson.deleteMany({ where: { id: delayedLesson.id } });
      await prisma.questionOption.deleteMany({ where: { questionId: delayedQ.id } });
      await prisma.question.deleteMany({ where: { id: delayedQ.id } });
      await prisma.lessonTemplate.deleteMany({ where: { id: delayedTpl.id } });
    }
  });

  it('M3b Rollback Safety: raw SQL INSERT into student_lesson_results without timing columns succeeds via DEFAULT NOW() and FALLBACK_SERVER (no 23502)', async () => {
    const legacyUuid = `legacy_rollback_${runSuffix}`;
    await prisma.$executeRaw`
      INSERT INTO student_lesson_results
        (uuid, student_id, lesson_id, total_questions, correct_questions, total_points, earned_points, percent, grade_label, calculated_at, version, updated_at)
      VALUES
        (${legacyUuid}, ${studentUserId}, ${lessonId}, 2, 2, 10, 10, 100, 'ممتاز', NOW(), 99, NOW())
    `;

    const inserted = await prisma.studentLessonResult.findUniqueOrThrow({
      where: { uuid: legacyUuid },
    });
    expect(inserted.receivedAt).toBeInstanceOf(Date);
    expect(inserted.acceptedAt).toBeInstanceOf(Date);
    expect(inserted.effectiveEventAt).toBeInstanceOf(Date);
    expect(inserted.clockTrustStatus).toBe('FALLBACK_SERVER');
  });
});
