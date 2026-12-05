import test from "node:test";
import assert from "node:assert/strict";
import { summarizeResults } from "../src/results-summary.ts";

test("result summary gives each work equal weight and rounds only the final mean", () => {
  assert.deepEqual(
    summarizeResults([
      { correct: 2, total: 3, durationSeconds: 125 },
      { correct: 0, total: 6, durationSeconds: 126 },
    ]),
    {
      count: 2,
      averagePercentage: 33,
      averageDurationSeconds: 126,
      averageTaskDurationSeconds: null,
      timedCount: 2,
      excludedTimedCount: 0,
    },
  );
});

test("unknown duration is excluded from the mean while a recorded zero is included", () => {
  assert.deepEqual(
    summarizeResults([
      { correct: 0, total: 10, durationSeconds: null },
      { correct: 10, total: 10, durationSeconds: 0 },
      { correct: 5, total: 10, durationSeconds: 120 },
    ]),
    {
      count: 3,
      averagePercentage: 50,
      averageDurationSeconds: 60,
      averageTaskDurationSeconds: null,
      timedCount: 2,
      excludedTimedCount: 0,
    },
  );
  assert.equal(
    summarizeResults([{ correct: 1, total: 1, durationSeconds: null }])
      .averageDurationSeconds,
    null,
  );
});

test("an empty list has no average values", () => {
  assert.deepEqual(summarizeResults([]), {
    count: 0,
    averagePercentage: null,
    averageDurationSeconds: null,
    averageTaskDurationSeconds: null,
    timedCount: 0,
    excludedTimedCount: 0,
  });
});

test("trim the longest 10% of timed works and divide by tasks, including historical works", () => {
  const normal = { correct: 5, total: 7, durationSeconds: 60, taskCount: 5 };
  const long = { correct: 0, total: 7, durationSeconds: 3_600, taskCount: 5 };
  const moreTasks = {
    correct: 7,
    total: 10,
    durationSeconds: 132,
    taskCount: 7,
  };
  const untimed = { ...normal, durationSeconds: null };
  const works = [long, ...Array(7).fill(normal), moreTasks, untimed];
  assert.equal(summarizeResults(works).excludedTimedCount, 0);
  const summary = summarizeResults([...works, normal]);
  assert.deepEqual(summary, {
    count: 11,
    averagePercentage: 65,
    averageDurationSeconds: 68,
    averageTaskDurationSeconds: 13,
    timedCount: 10,
    excludedTimedCount: 1,
  });
  const largerSummary = summarizeResults([
    ...works,
    ...Array(10).fill(normal),
    { ...long, durationSeconds: 2_400 },
  ]);
  assert.equal(largerSummary.excludedTimedCount, 2);
  assert.equal(largerSummary.averageDurationSeconds, 64);
});
