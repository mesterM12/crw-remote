import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { ClientError } from "../src/client.js";
import type { Reply } from "../src/client.js";
import type { JobEvent, JobSnapshot, WaitOptions } from "../src/jobs.js";
import {
  advanceJob,
  JobId,
  jobDetails,
  jobOutput,
  readSubmission,
  rejectedUrls,
  runningJobStatuses,
  startJob,
  waitForJob,
} from "../src/jobs.js";

const reply = (body: unknown, status = 200): Reply => ({
  body,
  headers: {},
  raw: new TextEncoder().encode(JSON.stringify(body)),
  status,
});

const jobId = "0b6f2c1e-9a4d-4e7b-8c3f-5d2a1b0c9e8f";
const submitted = reply({ success: true, id: jobId });

const v1: WaitOptions = {
  pathFor: (id) => `/v1/extract/${id}`,
  statusCommand: "crw-remote extract status",
  timeoutMs: 5000,
};
const v2: WaitOptions = {
  pathFor: (id) => `/v2/crawl/${id}`,
  pollPathFor: (id) => `/v2/crawl/${id}?limit=1`,
  statusCommand: "crw-remote crawl status",
  timeoutMs: 5000,
};
const recovery = (command: string) =>
  `it was not cancelled; run "crw-remote ${command} status ${jobId}" to inspect it`;

const server = (replies: readonly [Reply, ...Reply[]]) => {
  const paths: string[] = [];
  const get = (path: string) =>
    Effect.sync(() => {
      paths.push(path);
      return replies[Math.min(paths.length, replies.length) - 1] ?? replies[0];
    });
  return { paths, get };
};

const recordIds = () => {
  const ids: string[] = [];
  return {
    ids,
    onSubmitted: (id: string) =>
      Effect.sync(() => {
        ids.push(id);
      }),
  };
};

const noPoll = () => Effect.die("unexpected poll");

describe("job IDs", () => {
  const isJobId = Schema.is(JobId);

  it.each([jobId, jobId.toUpperCase(), "00000000-0000-0000-0000-000000000000"])(
    "accepts the UUID %s",
    (id) => {
      expect(isJobId(id)).toBeTruthy();
    }
  );

  it.each([
    "",
    "active",
    "job-1",
    "../escape",
    `${jobId}/errors`,
    `${jobId}?limit=1`,
    jobId.replaceAll("-", ""),
    `{${jobId}}`,
    "x".repeat(129),
  ])("rejects %j", (id) => {
    expect(isJobId(id)).toBeFalsy();
  });
});

const run = (events: readonly JobEvent[], from: JobSnapshot = startJob()) => {
  let snapshot = from;
  for (const event of events) {
    snapshot = advanceJob(snapshot, event);
  }
  return snapshot;
};

const acceptedJob = run([
  { type: "submission", ok: true, failed: false, id: jobId },
]);
const polling = (pagedResult: boolean) =>
  run([{ type: "poll", pagedResult }], acceptedJob);
const statusReply = (
  status: string | undefined,
  options: { readonly ok?: boolean; readonly failed?: boolean } = {}
): JobEvent => ({
  type: "reply",
  ok: options.ok ?? true,
  failed: options.failed ?? false,
  status,
});
const fetchingResult = run([statusReply("completed")], polling(true));

describe("job state machine", () => {
  it("starts by waiting for the submission reply", () => {
    const start = startJob();
    expect(start.value).toBe("submitted");
    expect(start.status).toBe("active");
  });

  it.each([
    { ok: false, failed: false, id: jobId, outcome: "http-error" },
    { ok: false, failed: true, id: undefined, outcome: "http-error" },
    { ok: true, failed: true, id: jobId, outcome: "application-failed" },
    { ok: true, failed: false, id: undefined, outcome: "invalid-submit" },
  ] as const)(
    "settles a submission with ok=$ok failed=$failed id=$id as $outcome",
    ({ ok, failed, id, outcome }) => {
      const settled = run([{ type: "submission", ok, failed, id }]);
      expect(settled.value).toBe(outcome);
      expect(settled.status).toBe("done");
      expect(jobOutput(settled)).toStrictEqual({ outcome });
    }
  );

  it("accepts a submission with an ID and then starts polling", () => {
    expect(acceptedJob.value).toBe("accepted");
    expect(acceptedJob.status).toBe("active");
    expect(polling(false).value).toBe("polling");
    expect(polling(true).context.pagedResult).toBeTruthy();
    expect(polling(false).context.pagedResult).toBeFalsy();
  });

  it.each(runningJobStatuses.map((status) => ({ status })))(
    "keeps polling while the job is $status",
    ({ status }) => {
      expect(run([statusReply(status)], polling(true)).value).toBe("polling");
    }
  );

  it.each([
    { reply: statusReply("completed"), paged: false, state: "completed" },
    { reply: statusReply("completed"), paged: true, state: "fetching-result" },
    { reply: statusReply("failed"), paged: true, state: "failed" },
    { reply: statusReply("cancelled"), paged: true, state: "cancelled" },
    { reply: statusReply("canceled"), paged: false, state: "cancelled" },
    {
      reply: statusReply("completed", { ok: false }),
      paged: true,
      state: "http-error",
    },
    {
      reply: statusReply("failed", { failed: true }),
      paged: true,
      state: "failed",
    },
    {
      reply: statusReply("canceled", { failed: true }),
      paged: true,
      state: "cancelled",
    },
    {
      reply: statusReply("completed", { failed: true }),
      paged: true,
      state: "application-failed",
    },
    {
      reply: statusReply("scraping", { failed: true }),
      paged: false,
      state: "application-failed",
    },
    {
      reply: statusReply("paused", { failed: true }),
      paged: false,
      state: "application-failed",
    },
    {
      reply: statusReply(undefined, { failed: true }),
      paged: false,
      state: "application-failed",
    },
  ])(
    "moves a poll reply $reply to $state (paged: $paged)",
    ({ reply: event, paged, state }) => {
      expect(run([event], polling(paged)).value).toBe(state);
    }
  );

  it.each([
    { status: undefined, detail: jobDetails.missingStatus },
    { status: "paused", detail: jobDetails.unexpectedStatus },
  ])(
    "leaves the job unsettled on status $status while polling",
    ({ status, detail }) => {
      const settled = run([statusReply(status)], polling(false));
      expect(settled.value).toBe("unsettled");
      expect(jobOutput(settled)).toStrictEqual({ detail });
    }
  );

  it.each([
    { reply: statusReply("completed"), output: { outcome: "completed" } },
    { reply: statusReply("failed"), output: { outcome: "failed" } },
    { reply: statusReply("canceled"), output: { outcome: "cancelled" } },
    {
      reply: statusReply("completed", { failed: true }),
      output: { outcome: "application-failed" },
    },
    {
      reply: statusReply("completed", { ok: false }),
      output: { outcome: "http-error" },
    },
    {
      reply: statusReply("scraping"),
      output: { detail: jobDetails.unfinishedResult },
    },
    {
      reply: statusReply(undefined),
      output: { detail: jobDetails.missingStatus },
    },
    {
      reply: statusReply("paused"),
      output: { detail: jobDetails.unexpectedStatus },
    },
  ])(
    "settles the result page reply $reply as $output",
    ({ reply: event, output }) => {
      const settled = run([event], fetchingResult);
      expect(settled.status).toBe("done");
      expect(jobOutput(settled)).toStrictEqual(output);
    }
  );

  it.each([
    { from: "polling", snapshot: polling(true) },
    { from: "fetching-result", snapshot: fetchingResult },
  ])(
    "times out and reports an unreachable server from $from",
    ({ snapshot }) => {
      const timedOut = run([{ type: "timed-out" }], snapshot);
      expect(timedOut.value).toBe("timeout");
      expect(jobOutput(timedOut)).toStrictEqual({
        detail: jobDetails.timedOut,
      });
      const unreachable = run(
        [{ type: "unreachable", message: "Could not reach the API server" }],
        snapshot
      );
      expect(unreachable.value).toBe("unsettled");
      expect(jobOutput(unreachable)).toStrictEqual({
        detail: "Could not reach the API server",
      });
    }
  );

  it("ignores events that do not belong to the current state", () => {
    expect(run([statusReply("completed")], startJob()).value).toBe("submitted");
    expect(run([{ type: "timed-out" }], acceptedJob).value).toBe("accepted");
    expect(
      run(
        [{ type: "submission", ok: true, failed: false, id: jobId }],
        polling(false)
      ).value
    ).toBe("polling");
    const completed = run([statusReply("completed")], polling(false));
    const after = run(
      [statusReply("failed"), { type: "timed-out" }],
      completed
    );
    expect(after.value).toBe("completed");
    expect(jobOutput(after)).toStrictEqual({ outcome: "completed" });
  });

  it("reaches every final state", () => {
    const finals = [
      run([{ type: "submission", ok: false, failed: false, id: jobId }]),
      run([{ type: "submission", ok: true, failed: true, id: jobId }]),
      run([{ type: "submission", ok: true, failed: false, id: undefined }]),
      run([statusReply("completed")], fetchingResult),
      run([statusReply("failed")], polling(false)),
      run([statusReply("cancelled")], polling(false)),
      run([{ type: "timed-out" }], polling(false)),
      run([statusReply("paused")], polling(false)),
    ];
    expect(finals.every((snapshot) => snapshot.status === "done")).toBeTruthy();
    expect(finals.map((snapshot) => snapshot.value).toSorted()).toStrictEqual(
      [
        "application-failed",
        "cancelled",
        "completed",
        "failed",
        "http-error",
        "invalid-submit",
        "timeout",
        "unsettled",
      ].toSorted()
    );
  });
});

describe("reading a submission", () => {
  it("accepts a valid ID", () => {
    expect(readSubmission(submitted)).toStrictEqual({
      reply: submitted,
      outcome: "completed",
      id: jobId,
    });
  });

  it.each([
    { body: { success: false, id: jobId }, outcome: "application-failed" },
    { body: { success: false }, outcome: "application-failed" },
    { body: { success: true }, outcome: "invalid-submit" },
    { body: { success: true, id: "active" }, outcome: "invalid-submit" },
  ])("classifies $body as $outcome without an ID", ({ body, outcome }) => {
    const accepted = reply(body);
    expect(readSubmission(accepted)).toStrictEqual({
      reply: accepted,
      outcome,
    });
  });
});

describe("reading rejected submission URLs", () => {
  it.each([
    {
      body: { id: jobId, invalidUrls: ["https://a.invalid"] },
      urls: ["https://a.invalid"],
    },
    { body: { id: jobId, invalidUrls: [] }, urls: [] },
    { body: { id: jobId }, urls: [] },
    { body: { id: jobId, invalidUrls: "https://a.invalid" }, urls: [] },
  ])("reads $urls from $body", ({ body, urls }) => {
    expect(rejectedUrls(reply(body))).toStrictEqual(urls);
  });
});

describe("waiting for jobs", () => {
  it.effect("returns a failed submit as an HTTP error without polling", () =>
    Effect.gen(function* () {
      const denied = reply({ error: "No access" }, 401);
      const { ids, onSubmitted } = recordIds();
      const result = yield* waitForJob(denied, v2, noPoll, onSubmitted);
      expect(result).toStrictEqual({ reply: denied, outcome: "http-error" });
      expect(ids).toStrictEqual([]);
    })
  );

  it.effect(
    "stops at a successful submit that reports an application failure, even with an ID",
    () =>
      Effect.gen(function* () {
        const failed = reply({ success: false, id: jobId, error: "Refused" });
        const { ids, onSubmitted } = recordIds();
        const result = yield* waitForJob(failed, v2, noPoll, onSubmitted);
        expect(result).toStrictEqual({
          reply: failed,
          outcome: "application-failed",
        });
        expect(ids).toStrictEqual([]);
      })
  );

  it.effect.each([
    { body: { success: true } },
    { body: { id: "../escape" } },
    { body: { id: "active", success: true } },
    { body: { id: "x".repeat(129), success: true } },
    { body: "not an object" },
    { body: null },
  ])("keeps a submit reply without a valid job ID: $body", ({ body }) =>
    Effect.gen(function* () {
      const accepted = reply(body);
      const { ids, onSubmitted } = recordIds();
      const result = yield* waitForJob(accepted, v2, noPoll, onSubmitted);
      expect(result).toStrictEqual({
        reply: accepted,
        outcome: "invalid-submit",
      });
      expect(ids).toStrictEqual([]);
    })
  );

  it.effect("reports the job ID before the first poll", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const result = yield* waitForJob(
        submitted,
        v1,
        (path) =>
          Effect.sync(() => {
            events.push(`get ${path}`);
            return reply({ status: "completed", data: [] });
          }),
        (id) =>
          Effect.sync(() => {
            events.push(`submitted ${id}`);
          })
      );
      expect(events).toStrictEqual([
        `submitted ${jobId}`,
        `get /v1/extract/${jobId}`,
      ]);
      expect(result.id).toBe(jobId);
      expect(result.outcome).toBe("completed");
    })
  );

  it.effect(
    "polls v2 jobs one document at a time, then fetches the first page once",
    () =>
      Effect.gen(function* () {
        const page = reply({
          status: "completed",
          data: [{ markdown: "a" }, { markdown: "b" }],
          next: `https://different.example/v2/crawl/${jobId}?skip=2`,
        });
        const { paths, get } = server([
          reply({ status: "scraping", data: [] }),
          reply({ status: "completed", data: [{ markdown: "a" }] }),
          page,
        ]);
        const fiber = yield* waitForJob(submitted, v2, get).pipe(
          Effect.forkChild
        );
        yield* TestClock.adjust(1000);
        expect(yield* Fiber.join(fiber)).toStrictEqual({
          reply: page,
          outcome: "completed",
          id: jobId,
        });
        expect(paths).toStrictEqual([
          `/v2/crawl/${jobId}?limit=1`,
          `/v2/crawl/${jobId}?limit=1`,
          `/v2/crawl/${jobId}`,
        ]);
      })
  );

  it.effect("returns the terminal v1 reply without a second fetch", () =>
    Effect.gen(function* () {
      const terminal = reply({ status: "completed", data: { title: "x" } });
      const { paths, get } = server([
        reply({ status: "processing" }),
        terminal,
      ]);
      const fiber = yield* waitForJob(submitted, v1, get).pipe(
        Effect.forkChild
      );
      yield* TestClock.adjust(1000);
      expect(yield* Fiber.join(fiber)).toStrictEqual({
        reply: terminal,
        outcome: "completed",
        id: jobId,
      });
      expect(paths).toStrictEqual([
        `/v1/extract/${jobId}`,
        `/v1/extract/${jobId}`,
      ]);
    })
  );

  it.effect.each(runningJobStatuses.map((status) => ({ status })))(
    "keeps polling once a second while the job is $status",
    ({ status }) =>
      Effect.gen(function* () {
        const terminal = reply({ status: "completed" });
        const { paths, get } = server([
          reply({ status }),
          reply({ status }),
          terminal,
        ]);
        const fiber = yield* waitForJob(submitted, v1, get).pipe(
          Effect.forkChild
        );
        yield* TestClock.adjust(999);
        expect(paths).toHaveLength(1);
        yield* TestClock.adjust(1);
        expect(paths).toHaveLength(2);
        yield* TestClock.adjust(1000);
        expect((yield* Fiber.join(fiber)).outcome).toBe("completed");
        expect(paths).toHaveLength(3);
      })
  );

  it.effect.each([
    { status: "failed", outcome: "failed" },
    { status: "cancelled", outcome: "cancelled" },
    { status: "canceled", outcome: "cancelled" },
  ] as const)(
    "retains the $status envelope and job ID without fetching a page",
    ({ status, outcome }) =>
      Effect.gen(function* () {
        const terminal = reply({
          status,
          error: "stopped",
          data: [{ markdown: "partial" }],
        });
        const { paths, get } = server([terminal]);
        const result = yield* waitForJob(submitted, v2, get);
        expect(result).toStrictEqual({ reply: terminal, outcome, id: jobId });
        expect(paths).toStrictEqual([`/v2/crawl/${jobId}?limit=1`]);
      })
  );

  it.effect.each([
    { body: { success: false, status: "failed" }, outcome: "failed" },
    { body: { success: false, status: "cancelled" }, outcome: "cancelled" },
    {
      body: { success: false, status: "scraping" },
      outcome: "application-failed",
    },
    {
      body: { success: false, status: "completed" },
      outcome: "application-failed",
    },
    { body: { success: false }, outcome: "application-failed" },
    {
      body: { success: false, status: "paused" },
      outcome: "application-failed",
    },
  ] as const)(
    "stops polling at an explicit failure $body",
    ({ body, outcome }) =>
      Effect.gen(function* () {
        const failure = reply(body);
        const { paths, get } = server([
          failure,
          reply({ status: "completed", success: true }),
        ]);
        const fiber = yield* waitForJob(submitted, v2, get).pipe(
          Effect.forkChild
        );
        yield* TestClock.adjust(5000);
        expect(yield* Fiber.join(fiber)).toStrictEqual({
          reply: failure,
          outcome,
          id: jobId,
        });
        expect(paths).toStrictEqual([`/v2/crawl/${jobId}?limit=1`]);
      })
  );

  it.effect("keeps an explicit failure from the final page fetch", () =>
    Effect.gen(function* () {
      const failure = reply({ success: false, status: "completed" });
      const { paths, get } = server([
        reply({ status: "completed", success: true }),
        failure,
      ]);
      expect(yield* waitForJob(submitted, v2, get)).toStrictEqual({
        reply: failure,
        outcome: "application-failed",
        id: jobId,
      });
      expect(paths).toStrictEqual([
        `/v2/crawl/${jobId}?limit=1`,
        `/v2/crawl/${jobId}`,
      ]);
    })
  );

  it.effect("stops at an HTTP error part-way through polling", () =>
    Effect.gen(function* () {
      const unavailable = reply({ error: "busy" }, 503);
      const { paths, get } = server([
        reply({ status: "scraping" }),
        unavailable,
        reply({ status: "completed" }),
      ]);
      const fiber = yield* waitForJob(submitted, v2, get).pipe(
        Effect.forkChild
      );
      yield* TestClock.adjust(5000);
      expect(yield* Fiber.join(fiber)).toStrictEqual({
        reply: unavailable,
        outcome: "http-error",
        id: jobId,
      });
      expect(paths).toHaveLength(2);
    })
  );

  it.effect("returns an HTTP error from the final page fetch", () =>
    Effect.gen(function* () {
      const missing = reply({ error: "gone" }, 404);
      const { get } = server([reply({ status: "completed" }), missing]);
      expect(yield* waitForJob(submitted, v2, get)).toStrictEqual({
        reply: missing,
        outcome: "http-error",
        id: jobId,
      });
    })
  );

  it.effect("names the job when a poll cannot reach the server", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        waitForJob(submitted, v2, () =>
          Effect.fail(new ClientError({ reason: "Transport" }))
        )
      );
      expect(Exit.isFailure(exit)).toBeTruthy();
      expect(String(exit)).toContain(
        `Could not reach the API server while waiting for job ${jobId}; ${recovery("crawl")}`
      );
    })
  );

  it.effect.each([
    {
      case: "missing status",
      body: { data: [] },
      message: "without a status",
    },
    {
      case: "non-string status",
      body: { status: 3 },
      message: "without a status",
    },
    { case: "non-object body", body: "ok", message: "without a status" },
    {
      case: "unknown status",
      body: { status: "paused" },
      message: "unexpected job status",
    },
  ])("fails with the job ID on a $case", ({ body, message }) =>
    Effect.gen(function* () {
      const { get } = server([reply(body)]);
      const exit = yield* Effect.exit(waitForJob(submitted, v2, get));
      expect(Exit.isFailure(exit)).toBeTruthy();
      expect(String(exit)).toContain(message);
      expect(String(exit)).toContain(recovery("crawl"));
    })
  );

  it.effect("fails if the completed page reports an unfinished job", () =>
    Effect.gen(function* () {
      const { get } = server([
        reply({ status: "completed" }),
        reply({ status: "scraping" }),
      ]);
      const exit = yield* Effect.exit(waitForJob(submitted, v2, get));
      expect(Exit.isFailure(exit)).toBeTruthy();
      expect(String(exit)).toContain(recovery("crawl"));
    })
  );

  it.effect("times out an in-flight poll and retains the job ID", () =>
    Effect.gen(function* () {
      const { ids, onSubmitted } = recordIds();
      const fiber = yield* Effect.exit(
        waitForJob(submitted, v1, () => Effect.never, onSubmitted)
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(5000);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBeTruthy();
      expect(String(exit)).toContain(
        `Timed out while waiting for job ${jobId}; ${recovery("extract")}`
      );
      expect(ids).toStrictEqual([jobId]);
    })
  );

  it.effect("includes the final page fetch in the deadline", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const fiber = yield* Effect.exit(
        waitForJob(submitted, v2, (path) => {
          paths.push(path);
          return path.endsWith("?limit=1")
            ? Effect.succeed(reply({ status: "completed" }))
            : Effect.never;
        })
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(5000);
      const exit = yield* Fiber.join(fiber);
      expect(String(exit)).toContain(
        `Timed out while waiting for job ${jobId}`
      );
      expect(paths).toStrictEqual([
        `/v2/crawl/${jobId}?limit=1`,
        `/v2/crawl/${jobId}`,
      ]);
    })
  );

  it.effect("times out a job that never finishes", () =>
    Effect.gen(function* () {
      const { paths, get } = server([reply({ status: "queued" })]);
      const fiber = yield* Effect.exit(waitForJob(submitted, v2, get)).pipe(
        Effect.forkChild
      );
      yield* TestClock.adjust(5000);
      const exit = yield* Fiber.join(fiber);
      expect(String(exit)).toContain(
        `Timed out while waiting for job ${jobId}`
      );
      expect(
        paths.every((path) => path === `/v2/crawl/${jobId}?limit=1`)
      ).toBeTruthy();
    })
  );
});
