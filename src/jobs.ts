import { Duration, Effect, Option, Schedule, Schema } from "effect";
import { createMachine, initialTransition, transition, types } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

import type { Reply } from "./client.js";

export class JobError extends Schema.TaggedError<
  JobError,
  { readonly brand: unique symbol }
>()("JobError", {
  message: Schema.String,
}) {}

export const runningJobStatuses = [
  "queued",
  "pending",
  "scraping",
  "processing",
  "running",
  "cancelling",
] as const;

export const terminalJobStatuses = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  canceled: "cancelled",
} as const;

type TerminalJobStatus = keyof typeof terminalJobStatuses;

const terminalStatusNames = Object.keys(
  terminalJobStatuses
) as TerminalJobStatus[];

export const JobStatusSchema = Schema.Literals([
  ...runningJobStatuses,
  ...terminalStatusNames,
]);
export type JobStatus = typeof JobStatusSchema.Type;

export const JobId = Schema.String.check(
  Schema.isGUID({ message: "Expected a job ID (UUID)" })
);

export type TerminalJobOutcome =
  (typeof terminalJobStatuses)[keyof typeof terminalJobStatuses];
export type JobOutcome =
  | TerminalJobOutcome
  | "application-failed"
  | "http-error"
  | "invalid-submit";

export interface WaitOptions {
  readonly pathFor: (id: string) => string;
  readonly pollPathFor?: ((id: string) => string) | undefined;
  readonly statusCommand: string;
  readonly timeoutMs: number;
  readonly intervalMs?: number | undefined;
}

export interface WaitResult {
  readonly reply: Reply;
  readonly outcome: JobOutcome;
  readonly id?: string | undefined;
}

const defaultIntervalMs = 1000;

const decodeSubmitted = Schema.decodeUnknownOption(
  Schema.Struct({ id: JobId })
);
const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.String })
);
const decodeInvalidUrls = Schema.decodeUnknownOption(
  Schema.Struct({ invalidUrls: Schema.Array(Schema.String) })
);
const isExplicitFailure = Schema.is(
  Schema.Struct({ success: Schema.Literal(false) })
);
const isJobStatus = Schema.is(JobStatusSchema);
const isTerminalStatus = Schema.is(Schema.Literals(terminalStatusNames));

export const successful = (reply: Reply) =>
  reply.status >= 200 && reply.status < 300;

export const unsettledJobMessage = (
  detail: string,
  id: string,
  statusCommand: string
) =>
  `${detail} while waiting for job ${id}; it was not cancelled; run "${statusCommand} ${id}" to inspect it`;

export interface SubmissionObservation {
  readonly ok: boolean;
  readonly failed: boolean;
  readonly id: string | undefined;
}

export interface StatusObservation {
  readonly ok: boolean;
  readonly failed: boolean;
  readonly status: string | undefined;
}

export type JobMachineOutput =
  | { readonly outcome: JobOutcome }
  | { readonly detail: string };

type Verdict = JobOutcome | "missing-status" | "running" | "unexpected-status";

const judge = (observation: StatusObservation): Verdict => {
  if (!observation.ok) {
    return "http-error";
  }
  const { status } = observation;
  const terminal =
    status !== undefined && isTerminalStatus(status)
      ? terminalJobStatuses[status]
      : undefined;
  if (observation.failed) {
    return terminal === undefined || terminal === "completed"
      ? "application-failed"
      : terminal;
  }
  if (status === undefined) {
    return "missing-status";
  }
  if (!isJobStatus(status)) {
    return "unexpected-status";
  }
  return terminal ?? "running";
};

export const jobDetails = {
  missingStatus: "Received a status response without a status",
  unexpectedStatus: "Received an unexpected job status",
  unfinishedResult: "The result page reported an unfinished job",
  timedOut: "Timed out",
} as const;

interface JobContext {
  readonly pagedResult: boolean;
  readonly detail: string;
}

export const jobMachine = createMachine({
  id: "job",
  schemas: {
    context: types<JobContext>(),
    events: {
      submission: types<SubmissionObservation>(),
      poll: types<{ readonly pagedResult: boolean }>(),
      reply: types<StatusObservation>(),
      unreachable: types<{ readonly message: string }>(),
      "timed-out": types<object>(),
    },
    output: types<JobMachineOutput>(),
  },
  context: { pagedResult: false, detail: "" },
  initial: "submitted",
  states: {
    submitted: {
      on: {
        submission: ({ event }) => {
          if (!event.ok) {
            return { target: "http-error" };
          }
          if (event.failed) {
            return { target: "application-failed" };
          }
          if (event.id === undefined) {
            return { target: "invalid-submit" };
          }
          return { target: "accepted" };
        },
      },
    },
    accepted: {
      on: {
        poll: ({ event }) => ({
          target: "polling",
          context: { pagedResult: event.pagedResult },
        }),
      },
    },
    polling: {
      on: {
        reply: ({ context, event }) => {
          const verdict = judge(event);
          switch (verdict) {
            case "running": {
              return { target: "polling" };
            }
            case "completed": {
              return context.pagedResult
                ? { target: "fetching-result" }
                : { target: "completed" };
            }
            case "missing-status": {
              return {
                target: "unsettled",
                context: { detail: jobDetails.missingStatus },
              };
            }
            case "unexpected-status": {
              return {
                target: "unsettled",
                context: { detail: jobDetails.unexpectedStatus },
              };
            }
            default: {
              return { target: verdict };
            }
          }
        },
        unreachable: ({ event }) => ({
          target: "unsettled",
          context: { detail: event.message },
        }),
        "timed-out": { target: "timeout" },
      },
    },
    "fetching-result": {
      on: {
        reply: ({ event }) => {
          const verdict = judge(event);
          switch (verdict) {
            case "running": {
              return {
                target: "unsettled",
                context: { detail: jobDetails.unfinishedResult },
              };
            }
            case "missing-status": {
              return {
                target: "unsettled",
                context: { detail: jobDetails.missingStatus },
              };
            }
            case "unexpected-status": {
              return {
                target: "unsettled",
                context: { detail: jobDetails.unexpectedStatus },
              };
            }
            default: {
              return { target: verdict };
            }
          }
        },
        unreachable: ({ event }) => ({
          target: "unsettled",
          context: { detail: event.message },
        }),
        "timed-out": { target: "timeout" },
      },
    },
    completed: { type: "final", output: { outcome: "completed" } },
    failed: { type: "final", output: { outcome: "failed" } },
    cancelled: { type: "final", output: { outcome: "cancelled" } },
    "application-failed": {
      type: "final",
      output: { outcome: "application-failed" },
    },
    "http-error": { type: "final", output: { outcome: "http-error" } },
    "invalid-submit": { type: "final", output: { outcome: "invalid-submit" } },
    timeout: { type: "final", output: { detail: jobDetails.timedOut } },
    unsettled: {
      type: "final",
      output: ({ context }: { readonly context: JobContext }) => ({
        detail: context.detail,
      }),
    },
  },
});

export type JobSnapshot = SnapshotFrom<typeof jobMachine>;
export type JobEvent = EventFromLogic<typeof jobMachine>;

export const startJob = (): JobSnapshot => initialTransition(jobMachine)[0];

export const advanceJob = (snapshot: JobSnapshot, event: JobEvent) =>
  transition(jobMachine, snapshot, event)[0];

export const jobOutput = (snapshot: JobSnapshot): JobMachineOutput =>
  snapshot.status === "done"
    ? snapshot.output
    : { detail: jobDetails.unfinishedResult };

const observeSubmission = (reply: Reply) =>
  ({
    type: "submission",
    ok: successful(reply),
    failed: isExplicitFailure(reply.body),
    id: Option.getOrUndefined(decodeSubmitted(reply.body))?.id,
  }) as const;

const observeStatus = (reply: Reply) =>
  ({
    type: "reply",
    ok: successful(reply),
    failed: isExplicitFailure(reply.body),
    status: Option.getOrUndefined(decodeStatus(reply.body))?.status,
  }) as const;

const outcomeOf = (snapshot: JobSnapshot): JobOutcome => {
  const output = jobOutput(snapshot);
  return "outcome" in output ? output.outcome : "invalid-submit";
};

const submit = (reply: Reply) => {
  const event = observeSubmission(reply);
  const snapshot = advanceJob(startJob(), event);
  return snapshot.matches("accepted") && event.id !== undefined
    ? { snapshot, id: event.id }
    : { snapshot, id: undefined };
};

export const rejectedUrls = (reply: Reply): readonly string[] =>
  Option.match(decodeInvalidUrls(reply.body), {
    onNone: () => [],
    onSome: ({ invalidUrls }) => invalidUrls,
  });

export const readSubmission = (reply: Reply): WaitResult => {
  const { snapshot, id } = submit(reply);
  return id === undefined
    ? { reply, outcome: outcomeOf(snapshot) }
    : { reply, outcome: "completed", id };
};

interface Progress {
  readonly snapshot: JobSnapshot;
  readonly reply: Reply;
}

export const waitForJob = Effect.fn("waitForJob")(function* <
  E extends { readonly message: string },
  R,
  E2 = never,
  R2 = never,
>(
  initial: Reply,
  options: WaitOptions,
  get: (path: string) => Effect.Effect<Reply, E, R>,
  onSubmitted?: (id: string) => Effect.Effect<void, E2, R2>
): Effect.fn.Return<WaitResult, E2 | JobError, R | R2> {
  const { snapshot: accepted, id } = submit(initial);
  if (id === undefined) {
    return { reply: initial, outcome: outcomeOf(accepted) };
  }
  if (onSubmitted !== undefined) {
    yield* onSubmitted(id);
  }
  const { statusCommand } = options;
  const resultPath = options.pathFor(id);
  const pollPath = options.pollPathFor?.(id) ?? resultPath;
  const polling = advanceJob(accepted, {
    type: "poll",
    pagedResult: pollPath !== resultPath,
  });
  const fetch = (from: Progress, path: string) =>
    get(path).pipe(
      Effect.match({
        onFailure: (error): Progress => ({
          snapshot: advanceJob(from.snapshot, {
            type: "unreachable",
            message: error.message,
          }),
          reply: from.reply,
        }),
        onSuccess: (reply): Progress => ({
          snapshot: advanceJob(from.snapshot, observeStatus(reply)),
          reply,
        }),
      })
    );
  const start: Progress = { snapshot: polling, reply: initial };
  const settle = fetch(start, pollPath).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(
        Duration.millis(options.intervalMs ?? defaultIntervalMs)
      ),
      while: (progress) => progress.snapshot.matches("polling"),
    }),
    Effect.filterOrElse(
      (progress) => !progress.snapshot.matches("fetching-result"),
      (progress) => fetch(progress, resultPath)
    )
  );
  const settled = yield* settle.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(options.timeoutMs),
      orElse: () =>
        Effect.succeed<Progress>({
          snapshot: advanceJob(polling, { type: "timed-out" }),
          reply: initial,
        }),
    })
  );
  const output = jobOutput(settled.snapshot);
  if ("outcome" in output) {
    return { reply: settled.reply, outcome: output.outcome, id };
  }
  return yield* new JobError({
    message: unsettledJobMessage(output.detail, id, statusCommand),
  });
});
