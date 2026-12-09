import {
    SCHOOL_DEFAULT_TIMEZONE,
    SCHOOL_DEFAULT_UTC_OFFSET_MINUTES,
    computeEarliestSlotScheduledAtUtc,
    computeSlotScheduledAtUtc,
} from './lesson-schedule-time.helper';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function schoolDowFromUtcScheduledAt(
    scheduledAtUtc: Date,
    utcOffsetMinutes: number = SCHOOL_DEFAULT_UTC_OFFSET_MINUTES,
): number {
    const localMidnight = new Date(scheduledAtUtc.getTime() + utcOffsetMinutes * 60_000);
    return (localMidnight.getUTCDay() + 1) % 7; // 0=السبت .. 6=الجمعة
}

describe('lesson-schedule-time.helper', () => {
    it('defines Asia/Aden (UTC+03:00) as the school default timezone', () => {
        expect(SCHOOL_DEFAULT_TIMEZONE).toBe('Asia/Aden');
        expect(SCHOOL_DEFAULT_UTC_OFFSET_MINUTES).toBe(180);
    });

    describe('computeSlotScheduledAtUtc', () => {
        it('computes 00:00 Asia/Aden as 21:00 UTC of the previous day (Tuesday 2026-12-08)', () => {
            const weekStart = new Date('2026-12-05T00:00:00.000Z'); // السبت
            const result = computeSlotScheduledAtUtc(weekStart, 3); // الثلاثاء 2026-12-08
            expect(result.toISOString()).toBe('2026-12-07T21:00:00.000Z');
        });

        it('computes weekday=0 (Saturday 2026-12-05) at 2026-12-04T21:00:00.000Z', () => {
            const weekStart = new Date('2026-12-05T00:00:00.000Z');
            const result = computeSlotScheduledAtUtc(weekStart, 0);
            expect(result.toISOString()).toBe('2026-12-04T21:00:00.000Z');
        });

        it('handles month rollover cleanly', () => {
            const weekStart = new Date('2026-11-28T00:00:00.000Z'); // السبت 28 نوفمبر
            const result = computeSlotScheduledAtUtc(weekStart, 3); // الثلاثاء 1 ديسمبر
            expect(result.toISOString()).toBe('2026-11-30T21:00:00.000Z');
        });

        it('handles year rollover cleanly', () => {
            const weekStart = new Date('2026-12-26T00:00:00.000Z'); // السبت 26 ديسمبر 2026
            const result = computeSlotScheduledAtUtc(weekStart, 6); // الجمعة 1 يناير 2027
            expect(result.toISOString()).toBe('2026-12-31T21:00:00.000Z');
        });

        it('supports custom UTC offset minutes for future multi-country timezones', () => {
            const weekStart = new Date('2026-12-05T00:00:00.000Z'); // السبت
            // الثلاثاء 2026-12-08 (weekday=3)
            expect(computeSlotScheduledAtUtc(weekStart, 3, 120).toISOString()).toBe(
                '2026-12-07T22:00:00.000Z',
            );
            expect(computeSlotScheduledAtUtc(weekStart, 3, 0).toISOString()).toBe(
                '2026-12-08T00:00:00.000Z',
            );
        });

        it('computes all 7 weekdays (0..6) accurately on a Saturday-start week (2026-12-05)', () => {
            const weekStart = new Date('2026-12-05T00:00:00.000Z');
            const expected: Array<[number, string]> = [
                [0, '2026-12-04T21:00:00.000Z'], // السبت 2026-12-05
                [1, '2026-12-05T21:00:00.000Z'], // الأحد 2026-12-06
                [2, '2026-12-06T21:00:00.000Z'], // الاثنين 2026-12-07
                [3, '2026-12-07T21:00:00.000Z'], // الثلاثاء 2026-12-08
                [4, '2026-12-08T21:00:00.000Z'], // الأربعاء 2026-12-09
                [5, '2026-12-09T21:00:00.000Z'], // الخميس 2026-12-10
                [6, '2026-12-10T21:00:00.000Z'], // الجمعة 2026-12-11
            ];

            for (const [weekday, iso] of expected) {
                const actual = computeSlotScheduledAtUtc(weekStart, weekday);
                expect(actual.toISOString()).toBe(iso);
                expect(schoolDowFromUtcScheduledAt(actual)).toBe(weekday);
            }
        });

        it('computes all 7 weekdays (0..6) accurately on a Tuesday-start week (2026-09-01)', () => {
            const weekStart = new Date('2026-09-01T00:00:00.000Z'); // الثلاثاء 2026-09-01
            const expected: Array<[number, string]> = [
                [3, '2026-08-31T21:00:00.000Z'], // الثلاثاء 2026-09-01
                [4, '2026-09-01T21:00:00.000Z'], // الأربعاء 2026-09-02
                [5, '2026-09-02T21:00:00.000Z'], // الخميس 2026-09-03
                [6, '2026-09-03T21:00:00.000Z'], // الجمعة 2026-09-04
                [0, '2026-09-04T21:00:00.000Z'], // السبت 2026-09-05
                [1, '2026-09-05T21:00:00.000Z'], // الأحد 2026-09-06
                [2, '2026-09-06T21:00:00.000Z'], // الاثنين 2026-09-07
            ];

            for (const [weekday, iso] of expected) {
                const actual = computeSlotScheduledAtUtc(weekStart, weekday);
                expect(actual.toISOString()).toBe(iso);
                expect(schoolDowFromUtcScheduledAt(actual)).toBe(weekday);
            }
        });

        it.each([
            ['Saturday-start term', '2026-12-05T00:00:00.000Z', '2026-12-12T00:00:00.000Z'],
            ['Tuesday-start term', '2026-09-01T00:00:00.000Z', '2026-09-08T00:00:00.000Z'],
        ])(
            'maps all 7 weekdays uniquely inside each week with zero overlap or missing days across week boundaries (%s)',
            (_label, week1Iso, week2Iso) => {
                const week1Start = new Date(week1Iso);
                const week2Start = new Date(week2Iso);

                const week1Results = Array.from({ length: 7 }, (_, wd) =>
                    computeSlotScheduledAtUtc(week1Start, wd),
                );
                const week2Results = Array.from({ length: 7 }, (_, wd) =>
                    computeSlotScheduledAtUtc(week2Start, wd),
                );

                const minWeek1Ms = week1Start.getTime() - SCHOOL_DEFAULT_UTC_OFFSET_MINUTES * 60_000;
                const maxWeek1Ms = minWeek1Ms + 6 * ONE_DAY_MS;
                for (const d of week1Results) {
                    expect(d.getTime()).toBeGreaterThanOrEqual(minWeek1Ms);
                    expect(d.getTime()).toBeLessThanOrEqual(maxWeek1Ms);
                }

                const allTimestamps = [...week1Results, ...week2Results].map((d) => d.getTime());
                expect(new Set(allTimestamps).size).toBe(14);

                const sorted = [...allTimestamps].sort((a, b) => a - b);
                for (let i = 1; i < sorted.length; i++) {
                    expect(sorted[i] - sorted[i - 1]).toBe(ONE_DAY_MS);
                }
            },
        );
    });

    describe('computeEarliestSlotScheduledAtUtc', () => {
        it('returns the earliest scheduledAt across multiple slots', () => {
            const result = computeEarliestSlotScheduledAtUtc([
                {
                    weekDate: new Date('2026-12-12T00:00:00.000Z'),
                    weekday: 2, // الاثنين 2026-12-14 -> 2026-12-13T21:00Z
                },
                {
                    weekDate: new Date('2026-12-05T00:00:00.000Z'),
                    weekday: 3, // الثلاثاء 2026-12-08 -> 2026-12-07T21:00Z
                },
            ]);
            expect(result?.toISOString()).toBe('2026-12-07T21:00:00.000Z');
        });

        it('falls back to termStartDate when weekDate is null', () => {
            const result = computeEarliestSlotScheduledAtUtc([
                {
                    weekDate: null,
                    weekday: 0, // السبت 2026-09-05 (بداية الفصل السبت)
                    termStartDate: new Date('2026-09-05T00:00:00.000Z'),
                },
            ]);
            expect(result?.toISOString()).toBe('2026-09-04T21:00:00.000Z');
        });

        it('filters slots with onlyAfter and returns null when all slots are past', () => {
            const now = new Date('2026-12-07T21:00:00.000Z'); // 00:00 في اليمن ليوم 8 ديسمبر

            const filtered = computeEarliestSlotScheduledAtUtc(
                [
                    {
                        weekDate: new Date('2026-12-05T00:00:00.000Z'),
                        weekday: 3, // 2026-12-07T21:00:00Z == now (excluded)
                    },
                    {
                        weekDate: new Date('2026-12-05T00:00:00.000Z'),
                        weekday: 4, // 2026-12-08T21:00:00Z > now
                    },
                ],
                { onlyAfter: now },
            );
            expect(filtered?.toISOString()).toBe('2026-12-08T21:00:00.000Z');

            const allPast = computeEarliestSlotScheduledAtUtc(
                [
                    {
                        weekDate: new Date('2026-12-05T00:00:00.000Z'),
                        weekday: 3,
                    },
                ],
                { onlyAfter: now },
            );
            expect(allPast).toBeNull();
        });

        it('rolls over to the next week when no future slot remains in the current week', () => {
            // الوقت الحالي: الخميس 2026-12-10 الساعة 10:00 بتوقيت اليمن (07:00 UTC)
            const now = new Date('2026-12-10T07:00:00.000Z');

            const result = computeEarliestSlotScheduledAtUtc(
                [
                    {
                        weekDate: new Date('2026-12-05T00:00:00.000Z'), // الأسبوع 1 (السبت)
                        weekday: 5, // الخميس 2026-12-10 -> 2026-12-09T21:00Z (ماضٍ)
                    },
                    {
                        weekDate: new Date('2026-12-12T00:00:00.000Z'), // الأسبوع 2 (السبت)
                        weekday: 0, // السبت 2026-12-12 -> 2026-12-11T21:00Z (مستقبلي)
                    },
                    {
                        weekDate: new Date('2026-12-12T00:00:00.000Z'),
                        weekday: 3, // الثلاثاء 2026-12-15 -> 2026-12-14T21:00Z
                    },
                ],
                { onlyAfter: now },
            );
            expect(result?.toISOString()).toBe('2026-12-11T21:00:00.000Z');
        });
    });
});
