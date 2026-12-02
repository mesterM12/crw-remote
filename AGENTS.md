# Development

Before writing Effect code, read `node_modules/effect/AGENTS.md` completely and follow its task-specific links. Use the installed library source when the guide does not cover an API.

Keep code comment-free. Put explanations in the README or other documentation rather than inline comments or lint directives.

Use `pnpm check`, `pnpm typecheck`, `pnpm test`, and `pnpm build` before submitting changes. `pnpm check` and `pnpm typecheck` (Effect-patched tsrs from `@effect/tsgo`) are authoritative; `pnpm typecheck:fast` is a quick check without Effect diagnostics, and `pnpm typecheck:tsc` is a parity check to run only when bumping a checker. Keep tests offline with synthetic credentials. Never put a private API URL or key in a tracked file.

Add or change fastCRW endpoints in `src/capabilities.ts` and derive the CLI from it. Use Effect services for files, paths, clocks, and HTTP, and `Schema.TaggedError` for errors. Job state transitions belong to the XState machine in `src/jobs.ts`; Effect performs the I/O and timing. XState `6.0.0-beta.7` is a prerelease pinned exactly.

Write Effect tests with `it.effect` or `it.layer` from `@effect/vitest`; never call `Effect.runPromise`, `runSync`, `runFork`, or `runCallback` in tests. Use `TestClock.withLive` when a test needs the real clock, and only loopback networking.

Declare every environment variable in `.env.schema`, mark secrets `@sensitive`, and keep values only in the gitignored `.env.local`. `pnpm check` needs a POSIX shell.

## Ultracite

Read [the Ultracite skill](.agents/skills/ultracite/SKILL.md) when writing or reviewing JavaScript or TypeScript, changing lint configuration, or troubleshooting lint and format failures. This repository's comment-free rule takes precedence over generic advice in the skill. Use `pnpm fix` for deliberate fixes and `pnpm exec ultracite doctor` to diagnose setup problems. pnpm links that skill from the installed `ultracite` package after `pnpm install`, so it updates with the pinned Ultracite version.
