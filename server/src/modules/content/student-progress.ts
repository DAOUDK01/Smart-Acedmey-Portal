import type { PrismaService } from "../../prisma.service";

/** A lecture counts as completed once this much of it has been watched (same rule as the study planner). */
export const LECTURE_COMPLETE_PERCENT = 80;

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(date: Date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * Consecutive days with any learning activity, ending today, or yesterday if the student hasn't
 * studied yet today (the streak is still alive until the day ends).
 */
export function streakFromDates(dates: Date[], now = new Date()): number {
  const days = new Set(dates.map(dayKey));
  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (days.has(dayKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/** A stored streak is only still true if the last activity was today or yesterday. */
export function liveStreak(streakDays: number, lastActivityAt: Date | null, now = new Date()): number {
  if (!lastActivityAt) return 0;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return lastActivityAt.getTime() >= startOfToday - DAY_MS ? streakDays : 0;
}

/**
 * Recomputes a student's progress record from their real activity (lecture watching, checkpoint
 * quizzes, mock exams) so every dashboard shows the same, current numbers. Rows are keyed by email.
 */
export async function refreshStudentProgress(prisma: PrismaService, studentKey: string) {
  const user = await prisma.user.findFirst({
    where: { OR: [{ email: studentKey }, { id: studentKey }] },
    select: { id: true, email: true, role: true },
  });
  if (user && user.role !== "STUDENT") return null;
  const email = user?.email ?? studentKey;
  const keys = [...new Set([email, user?.id].filter((key): key is string => Boolean(key)))];

  const [attempts, interactions, mockAttempts, publishedLectures] = await Promise.all([
    prisma.quizAttempt.findMany({
      where: { studentId: { in: keys } },
      select: { score: true, passed: true, submittedAt: true },
    }),
    prisma.studentInteraction.findMany({
      where: { studentId: { in: keys } },
      select: { lectureId: true, watchPercent: true, interactionDate: true },
    }),
    prisma.mockExamAttempt.findMany({ where: { studentId: { in: keys } }, select: { submittedAt: true } }),
    prisma.lecture.findMany({ where: { publishedAt: { not: null } }, select: { id: true } }),
  ]);

  const bestWatch = new Map<string, number>();
  for (const interaction of interactions) {
    const value = Math.min(100, Math.max(0, interaction.watchPercent ?? 0));
    bestWatch.set(interaction.lectureId, Math.max(bestWatch.get(interaction.lectureId) ?? 0, value));
  }
  const watchedShare = publishedLectures.map(({ id }) => {
    const watched = bestWatch.get(id) ?? 0;
    return watched >= LECTURE_COMPLETE_PERCENT ? 100 : watched;
  });
  const completedLectures = watchedShare.filter((value) => value === 100).length;
  // Overall progress = how much of the published course material has been watched.
  const progressPercentage =
    watchedShare.length > 0 ? Math.round(watchedShare.reduce((sum, value) => sum + value, 0) / watchedShare.length) : 0;

  const avgScore =
    attempts.length > 0 ? Math.round(attempts.reduce((sum, item) => sum + item.score, 0) / attempts.length) : 0;
  const failedQuizzes = attempts.filter((item) => !item.passed).length;

  const activityDates = [
    ...attempts.map((item) => item.submittedAt),
    ...interactions.map((item) => item.interactionDate),
    ...mockAttempts.map((item) => item.submittedAt),
  ];
  const lastActivityAt = activityDates.length
    ? new Date(Math.max(...activityDates.map((date) => date.getTime())))
    : null;

  const data = {
    avgScore,
    failedQuizzes,
    completedLectures,
    progressPercentage,
    streakDays: streakFromDates(activityDates),
    lastActivityAt,
  };

  const existing = await prisma.studentProgress.findFirst({ where: { studentId: { in: keys } } });
  if (existing) {
    return prisma.studentProgress.update({ where: { id: existing.id }, data });
  }
  return prisma.studentProgress.create({ data: { studentId: email, ...data } });
}
