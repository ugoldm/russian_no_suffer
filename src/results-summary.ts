import type { Attempt } from "./types";

export function summarizeResults(
  results: Pick<
    Attempt,
    "correct" | "total" | "durationSeconds" | "taskCount"
  >[],
) {
  const scored = results.filter((r) => r.total > 0);
  const timed = results.flatMap(({ durationSeconds, taskCount }) =>
    durationSeconds !== null &&
    Number.isFinite(durationSeconds) &&
    durationSeconds >= 0
      ? [{ durationSeconds, taskCount }]
      : [],
  );
  const excludedTimedCount = Math.floor(timed.length * 0.05);
  const included = timed
    .sort((a, b) => b.durationSeconds - a.durationSeconds)
    .slice(excludedTimedCount);
  let totalDuration = 0;
  let taskDuration = 0;
  let taskCount = 0;
  for (const work of included) {
    totalDuration += work.durationSeconds;
    if (work.taskCount && work.taskCount > 0) {
      taskDuration += work.durationSeconds;
      taskCount += work.taskCount;
    }
  }
  return {
    count: results.length,
    averagePercentage: scored.length
      ? Math.round(
          (scored.reduce((sum, r) => sum + r.correct / r.total, 0) /
            scored.length) *
            100,
        )
      : null,
    averageDurationSeconds: included.length
      ? Math.round(totalDuration / included.length)
      : null,
    averageTaskDurationSeconds: taskCount
      ? Math.round(taskDuration / taskCount)
      : null,
    timedCount: timed.length,
    excludedTimedCount,
  };
}
