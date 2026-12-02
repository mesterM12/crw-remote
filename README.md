<p align="center">
  <img src="docs/logo.svg" width="112" height="112" alt="crw-remote logo: a terminal prompt sending a signal">
</p>

<h1 align="center">crw-remote</h1>

<p align="center">
  <strong>Drive a self-hosted <a href="https://github.com/fastcrw/crw">fastCRW</a> server from your terminal or agent. No local scraper, browser, MCP, or SSH required.</strong>
</p>

<p align="center">
  <a href="https://github.com/mesterM12/crw-remote/actions/workflows/ci.yml"><img src="https://github.com/mesterM12/crw-remote/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%5E22.22.2%20%7C%7C%20%3E%3D24.15.0-339933?logo=node.js&amp;logoColor=white" alt="Node.js ^22.22.2 || >=24.15.0"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript 7.0"></a>
  <a href="https://effect.website/"><img src="https://img.shields.io/badge/Effect-4.2-black" alt="Effect 4.2"></a>
  <a href="https://github.com/fastcrw/crw"><img src="https://img.shields.io/badge/fastCRW-v0.50.0-0f766e" alt="Targets fastCRW v0.50.0"></a>
</p>

`crw-remote` is a command-line client for an authenticated, self-hosted [fastCRW](https://github.com/fastcrw/crw) REST server. It targets the native operations in fastCRW **v0.50.0**. Scraping, crawling, rendering, search, and document parsing run on the configured server, not on your machine. You don't need the native `crw` binary, MCP, or SSH.

## Contents

- [Why crw-remote](#why-crw-remote)
- [Quickstart](#quickstart)
- [Features](#features)
- [Command reference](#command-reference)
- [How it works](#how-it-works)
- [Install](#install)
- [Connect to fastCRW](#connect-to-fastcrw)
- [Input and output](#input-and-output)
- [Background jobs](#background-jobs)
- [Agent skill](#agent-skill)
- [Development](#development)
- [License](#license)

## Why crw-remote

A fastCRW server already does the heavy work: headless renderers, a search backend, PDF parsing, and LLM extraction. To use it from a laptop, a CI job, or a coding agent, you usually need the native `crw` binary, an MCP bridge, or an SSH session to the server. `crw-remote` is a small Node.js CLI that calls the server's REST API directly:

- **Thin client.** Every operation runs on the server. Your machine only sends HTTPS requests and writes the responses.
- **Safe credentials.** A bearer key is sent only to the URL it's configured with, requests never follow redirects, and diagnostics never print keys, arguments, or request bodies.
- **Script- and agent-friendly.** Response bytes pass through unchanged, exit codes are stable, there are no interactive prompts, and the package ships an agent skill.

## Quickstart

```sh
# 1. Download the release tarball and its checksum, then verify it
release='https://github.com/mesterM12/crw-remote/releases/download/v0.1.1'
curl --fail --location --remote-name "$release/crw-remote-0.1.1.tgz" &&
  curl --fail --location --remote-name "$release/crw-remote-0.1.1.tgz.sha256" &&
  shasum -a 256 --check crw-remote-0.1.1.tgz.sha256

# 2. Install it globally
pnpm add -g ./crw-remote-0.1.1.tgz

# 3. Point it at your server
export CRW_API_URL='https://crw.example.com'
export CRW_API_KEY='<your bearer key>'

# 4. Use it
crw-remote capabilities
crw-remote scrape 'https://example.com' --text data.markdown --output page.md
```

See [Install](#install) for project installs and [Connect to fastCRW](#connect-to-fastcrw) to use a config file instead of environment variables.

## Features

- **Every native fastCRW v0.50.0 operation:** scrape, search, map, crawl, batch scrape, extract, enrich, screen, diff, PDF parse, and paper and GitHub research.
- **Background jobs** with `status`, `cancel`, `page`, and `errors` subcommands, plus a bounded `--wait` that polls to a terminal status and reports the job ID even when the wait fails.
- **Official config file support.** Reads the same `[client]` TOML file as the official fastCRW client, with environment and flag overrides.
- **URL-bound bearer keys.** A key is never sent to a server it isn't bound to, and redirects are never followed.
- **Precise output.** Use `--text` to extract a string field, `--decode` to write base64 payloads such as screenshots, and `--output` to write files atomically without overwriting anything.
- **Raw access** through `crw-remote api METHOD PATH` for routes that don't have a named command.
- **Stable exit codes:** `0` success, `1` request or job failure, `2` usage error with no request sent.
- **Hard limits** on input, upload, and response sizes, and on HTTP and wait timeouts.
- **Agent skill** in [`skills/crw-remote/SKILL.md`](skills/crw-remote/SKILL.md), which pnpm can link into your agent's skill directory.

## Command reference

Run `crw-remote <command> --help` for arguments, flags, and request options.

| Command | Description |
| --- | --- |
| `scrape [<url>]` | Fetch and process a web page |
| `search [<query>]` | Search the web using the server's search backend |
| `map [<url>]` | Discover URLs on a site without returning page content |
| `crawl [<url>]` | Submit a native v1 crawl; `--wait` returns only the first v2 page |
| `batch [<urls>...]` | Submit a native v1 batch scrape; `--wait` returns only the first v2 page |
| `extract [<urls>...]` | Submit a native v1 structured extraction job |
| `crawl` / `batch` / `extract` `status <id>` | Get native v1 job status and results |
| `crawl` / `batch` / `extract` `cancel <id>` | Cancel a running job using the native v1 API |
| `crawl` / `batch` `page <id>` | Get one page of job results (v2 only) |
| `crawl` / `batch` `errors <id>` | Get job and per-URL errors (v2 only) |
| `crawl active` | List active crawl job IDs (v2 only) |
| `enrich` | Fill table cells with data from the web |
| `screen` | Check search results against server safety rules |
| `diff` | Compare content snapshots |
| `parse <file>` | Upload and parse a local PDF (v2 only) |
| `research papers <query>` | Search for papers |
| `research paper <id>` | Get paper metadata or find matching passages in its abstract |
| `research similar <id>` | Find similar papers, references, or citing papers |
| `research github <query>` | Search GitHub repositories and READMEs |
| `health` | Check server liveness |
| `ready` | Check whether the server is ready |
| `capabilities` | List this server's available features |
| `openapi` | Get the server's OpenAPI document |
| `api <method> <path>` | Call any exposed REST route on the configured server |

Global flags, accepted by every command:

| Flag | Description |
| --- | --- |
| `--api-url URL` | Server URL; overrides the environment and config file |
| `--config FILE` | Path to an official `crw` client TOML file |
| `--output FILE` | Create an output file instead of writing to stdout |
| `--text FIELD` | Print a string field from the response, for example `data.markdown` |
| `--decode FIELD` | Decode a base64 response field; requires `--output` |
| `--timeout SECONDS` | Seconds allowed for each HTTP request, 1-1800 (default: 330); doesn't limit `--wait` |
| `--completions SHELL` | Print a completion script for `bash`, `zsh`, `fish`, or `powershell`. `pwsh` aliases `powershell`; `sh` aliases `bash` and does not generate POSIX `sh` syntax. |
| `--help`, `-h` / `--version`, `-v` | Show help or version information |

## How it works

`crw-remote` resolves a server URL and a bearer key, then sends one HTTPS request per operation (or a bounded series of polls with `--wait`). All the work happens on the fastCRW server.

```mermaid
flowchart LR
    caller["Agent or terminal"] -->|"crw-remote command"| cli

    subgraph cli["crw-remote (your machine)"]
        direction TB
        config["Resolve URL<br/>--api-url, then CRW_API_URL,<br/>then [client].api_url"]
        key["Attach bearer key<br/>only if bound to that URL"]
        http["Send HTTPS request<br/>redirects never followed"]
        config --> key --> http
    end

    http -->|"HTTPS + Bearer key<br/>/v1 and /v2 routes"| server["Self-hosted fastCRW v0.50.0 server"]
    server --> search["Search backend"]
    server --> renderers["Renderers<br/>(HTTP, LightPanda, Chrome, ...)"]
    server --> llm["LLM<br/>(extraction)"]
    server -->|"response bytes"| http
```

## Install

Requires Node.js `^22.22.2 || >=24.15.0` and pnpm. Each release on GitHub ships a pnpm package tarball and its SHA-256 checksum.

### Download and verify

```sh
release='https://github.com/mesterM12/crw-remote/releases/download/v0.1.1'
curl --fail --location --remote-name "$release/crw-remote-0.1.1.tgz" &&
  curl --fail --location --remote-name "$release/crw-remote-0.1.1.tgz.sha256" &&
  shasum -a 256 --check crw-remote-0.1.1.tgz.sha256
```

The checksum is produced after a clean `pnpm pack` with `shasum -a 256 crw-remote-0.1.1.tgz > crw-remote-0.1.1.tgz.sha256`. It verifies that the download is intact; because it is published beside the tarball, it isn't independent proof of who published it. Only install the tarball after the checksum matches.

### Install globally

```sh
pnpm add -g ./crw-remote-0.1.1.tgz
crw-remote --help
```

This needs pnpm's global bin directory on your `PATH`; run `pnpm setup` if pnpm reports that it isn't.

### Install in a project

```sh
pnpm add ./crw-remote-0.1.1.tgz
pnpm exec crw-remote --help
```

In a project install, pnpm can also link the bundled [agent skill](#agent-skill) once you run `pnpm approve` (or `pnpm approve --all`).

### Dependency notes

pnpm's minimum-release-age policy may reject the Effect 4.2.0 packages until they mature (2026-12-03 04:39 UTC under a 24-hour policy). This repository's workspace exclusions don't carry into your project. A default pnpm install records the exceptions automatically; a strict install fails, so wait or add your own exclusion deliberately. Your project resolves transitive dependencies itself; this repository's lockfile doesn't fix them. The package also depends on the prerelease `xstate@6.0.0-beta.7`, pinned exactly.

### Run from a checkout

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --help
```

To try the packaged CLI from a checkout, run `pnpm pack` in a clean checkout (`prepack` rebuilds `dist/` but doesn't remove stale files). Then run the following in a separate pnpm project, substituting the absolute path to your tarball:

```sh
pnpm add /absolute/path/to/crw-remote-0.1.1.tgz
pnpm exec crw-remote --help
```

The examples in this README assume `crw-remote` is on your `PATH`. From a checkout, replace it with `node dist/cli.js`.

## Connect to fastCRW

Use the official fastCRW client file. The CLI reads `--config FILE` when given; otherwise `$CRW_USER_CONFIG_DIR/config.toml`; otherwise `~/.config/crw/config.toml` (`%USERPROFILE%\.config\crw\config.toml` on Windows). `XDG_CONFIG_HOME` is not used. The file must be a regular file of at most 1 MiB; a symlink to one is fine.

```toml
[client]
api_url = "https://crw.example.com"
api_key = "<your bearer key>"
```

Use the server's HTTPS base URL, not a route such as `/v1/scrape`. Plain HTTP is allowed only on loopback; `localhost` depends on system name resolution, so prefer `127.0.0.1` or `[::1]`. Keep the file private (mode `0600` on Unix) and outside version control. For an environment-based setup, provide `CRW_API_URL` and `CRW_API_KEY` together. Empty variables count as unset.

### URL precedence and key binding

URL precedence is `--api-url URL`, then `CRW_API_URL`, then `[client].api_url`. A bearer key is sent only to the URL it is bound to:

| Key source | Bound to |
| --- | --- |
| `CRW_API_KEY` | `CRW_API_URL` when that is set, otherwise the saved `[client].api_url` |
| `[client].api_key` | The saved `[client].api_url` |

A key that isn't bound to the effective URL is never sent. If the server then answers HTTP 401, the diagnostic names the key source that was not sent (`CRW_API_KEY` or `[client].api_key`), never its value. This is stricter than the official client, which applies `CRW_API_KEY` to any URL. When changing servers, select that server's client file or provide a matching environment URL and key. Requests do not follow redirects.

```sh
crw-remote capabilities
crw-remote scrape 'https://example.com'
crw-remote scrape 'https://example.com' --text data.markdown --output page.md
```

`capabilities` reports what the server actually supports. Operations such as web search, LLM extraction, and screenshot capture may depend on services enabled on that server.

## Input and output

| Task | Commands |
| --- | --- |
| Read a page, discover site URLs, or search the web | `scrape`, `map`, `search` |
| Submit, inspect, or cancel a job | `crawl`, `batch`, `extract`; each has `status ID` and `cancel ID` subcommands |
| Page through crawl or batch results, inspect errors, or list active crawls | `crawl page`, `batch page`, `crawl errors`, `batch errors`, `crawl active` |
| Parse a local PDF, enrich rows, screen search results, or compare snapshots | `parse`, `enrich`, `screen`, `diff` |
| Find papers, citation links, or GitHub repositories | `research papers`, `research paper`, `research similar`, `research github` |
| Check the server or read its API schema | `health`, `ready`, `capabilities`, `openapi` |

- **Full request:** `--data` accepts inline JSON, `@FILE` reads JSON from a file, and `--data -` reads JSON from a pipe. Explicit command arguments and request flags override matching fields in the JSON object. For example: `crw-remote scrape --data '{"url":"https://example.com","formats":["markdown"]}'`. For `parse`, supply a local PDF for upload; optional `--data` becomes the multipart parsing options: `crw-remote parse report.pdf --data '{"formats":["markdown"]}'`. `parse` uploads the file, so make sure it may be sent to the configured server. Like fastCRW, the CLI accepts only files that start with `%PDF-` (after an optional UTF-8 BOM or whitespace); any other file fails with exit `1` before upload.
- **Default response:** On success, stdout receives the server's response bytes unchanged, including the JSON envelope. Use `--output FILE` to write them to a new file (mode `0600`) instead. If the path already exists, even as a dangling symlink, the command exits `2` before sending a request. Existing files are never overwritten: the CLI writes a temporary file in the same directory, then links it into place only when it is complete, so a failed or interrupted write leaves no partial output. The directory's filesystem must support hard links. If the process is killed outright, a hidden `.crw-remote-*.tmp` file may remain.
- **Text and bytes:** `--text FIELD` selects a string at a dotted path of object keys such as `data.markdown`; array indexes aren't supported. `--decode FIELD --output FILE` writes decoded bytes from a base64 string or a data URL marked `;base64,` (for example `data:image/png;base64,...`). Other data URLs and empty payloads are rejected. To save a screenshot when the server supports it:

  ```sh
  crw-remote scrape 'https://example.com' --format screenshot --renderer chrome \
    --decode data.screenshot --output screenshot.png
  ```

- **Raw request:** Use `api METHOD PATH` for a route or wire variant without a named command. Supply a path beginning with `/`, not an absolute URL. `--data` is checked as JSON and sent as written, so large integers aren't rounded. The response is passed through even when it isn't JSON. For example: `crw-remote api GET '/v1/capabilities'`. `api` can call any route the server permits, including routes without a named command, so put access restrictions on the server.
- **Paper IDs:** `research paper` and `research similar` accept DOIs and other paper IDs that contain punctuation, for example `doi:10.1234/example`.
- **HTTP timeout:** `--timeout SECONDS` limits each HTTP request, from 1 to 1800 (default: 330). It is separate from the job wait deadline and from server-side request options.

### Exit status, stdout, and stderr

| Exit | Meaning | stdout | stderr |
| --- | --- | --- | --- |
| `0` | HTTP 2xx and no `"success": false` in the body | Response bytes, or the `--text` value | Empty, except the `--wait` job line |
| `1` | HTTP error, `"success": false`, failed or cancelled job during `--wait`, wait timeout, network, config (including an invalid `CRW_API_URL` or saved URL), or file error | The server's error body, if there was one (see below) | One `crw-remote: ...` diagnostic |
| `2` | Invalid usage; no request is sent | Empty | `crw-remote: ...` and, for parse errors, a `--help` hint |

- When the server returns an error body, it is kept intact and never projected. With `--output FILE` alone, the error body goes to that file. With `--text` or `--decode`, it goes to stdout and the output file is not created, so a text or binary artifact never contains JSON. If the selected field is missing or not a string, the command exits `1` without creating the file.
- Invalid usage includes invalid arguments or flags, an invalid `--api-url`, an unsupported `api` method, a body for a method that takes none, an invalid API path, an existing `--output` path, and required input that is still missing after merging `--data`.
- Diagnostics do not repeat argument values, rejected command or flag names, the API key, or request bodies. They name the kind of problem, for example `crw-remote: Invalid value for argument <url>`, and only suggest the CLI's own command and flag names.
- `api` passes 2xx bodies through with exit `0`, even when they contain `"success": false`, because raw routes don't share an envelope.
- `--help` and `--version` print to stdout. Running `crw-remote` or `research` without a subcommand prints help and exits `2`. `crawl`, `batch`, and `extract` without input exit `2` with a `Provide ...` diagnostic instead, because they submit jobs themselves. Interactive wizard mode (`--wizard`) and `--log-level` are disabled, so scripts never wait on a prompt.

### Limits

| Item | Limit |
| --- | --- |
| `--data` JSON (inline, file, or stdin) | 8 MiB |
| `parse` PDF upload | 50 MiB |
| Response body | 64 MiB |
| Job ID accepted by `status`, `cancel`, `page`, and `errors` | A UUID, as fastCRW issues. Route words such as `active` are rejected. |
| `--timeout` | 1-1800 seconds per HTTP request |
| `--wait-timeout-ms` | Default 120000. Requires `--wait`. |

The response cap limits the body, not total process memory: the CLI buffers, decodes, and parses the body, so peak memory can be several times its size. The input caps don't guarantee that the server accepts a request; multipart encoding adds overhead, and the server enforces its own limits.

## Background jobs

`crawl`, `batch`, and `extract` submit a native v1 job and, by default, print the submission response without polling. Submit with the command itself, such as `crw-remote crawl URL`; no subcommand is needed. fastCRW v0.50.0 answers with HTTP 200 and `{"success": true, "id": "<uuid>"}`. `batch` adds `invalidUrls`, and `extract` adds `status` and `urls`. Save the `id` for the matching `status`, `cancel`, `page`, or `errors` subcommand.

- A submission reply with `"success": false`, or without a valid job ID, is output as the error body with exit `1`.
- If the job is accepted but the output can't be written, the diagnostic includes the job ID.
- `status ID` prints the server's reply. It exits `0` for any 2xx reply that doesn't report `"success": false`, including a job whose `status` is `cancelled`, so inspect `status` yourself. fastCRW marks a failed job with `"success": false`, so its `status ID` exits `1` with `The server reported an application failure` and still outputs the reply. With `--wait`, both `failed` and `cancelled` exit `1`.

### Bounded `--wait`

Add `--wait` to poll until the job reaches a terminal status. Add `--wait-timeout-ms MILLISECONDS` to change the deadline, which covers polling and the final fetch together.

```mermaid
stateDiagram-v2
    state "http-error" as http_error
    state "application-failed" as application_failed
    state "invalid-submit" as invalid_submit
    state "fetching-result" as fetching_result

    [*] --> submitted
    submitted --> accepted: 2xx with a job ID
    submitted --> http_error: non-2xx reply
    submitted --> application_failed: success false
    submitted --> invalid_submit: no valid job ID

    accepted --> polling: print job ID to stderr
    polling --> polling: still running, poll again in 1s
    polling --> completed: completed (extract)
    polling --> fetching_result: completed (crawl, batch)
    polling --> failed
    polling --> cancelled
    polling --> application_failed: success false
    polling --> http_error: non-2xx reply
    polling --> timeout: deadline passed
    polling --> unsettled: network error or unknown status

    fetching_result --> completed: first v2 page reports completed
    fetching_result --> failed
    fetching_result --> cancelled
    fetching_result --> application_failed
    fetching_result --> http_error
    fetching_result --> timeout
    fetching_result --> unsettled: still running or unknown status

    classDef success fill:#dcfce7,stroke:#15803d,color:#14532d
    classDef failure fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d
    classDef pending fill:#fef9c3,stroke:#a16207,color:#713f12
    class completed success
    class failed, cancelled, application_failed, http_error, invalid_submit failure
    class timeout, unsettled pending
```

| Final state | Exit | Output |
| --- | --- | --- |
| `completed` (green) | `0` | The first v2 results page (`crawl`, `batch`) or the final v1 status response (`extract`) |
| `failed`, `cancelled`, `application-failed`, `http-error`, `invalid-submit` (red) | `1` | The server's reply, as an error body |
| `timeout`, `unsettled` (yellow) | `1` | No output; the diagnostic names the job ID and says the job was not cancelled |

1. After the server accepts the job, stderr gets `crw-remote: Submitted job <id>; waiting for it to finish`. This line is written before polling starts, so you have the ID even if the wait fails. `--wait` doesn't print the submission response, so when a `batch` submission lists `invalidUrls` (URLs the server rejected before the job started), the next stderr line names them: `crw-remote: The server rejected <n> URL(s) before the job started (invalidUrls): <urls>`. The job runs without them and the exit status is unaffected.
2. Once a second, `crawl` and `batch` fetch a one-item v2 page, `GET /v2/crawl/<id>?limit=1` or `GET /v2/batch/scrape/<id>?limit=1`, and read its `status`. Each poll may download one result document. `extract` polls the native v1 `GET /v1/extract/<id>`.
3. On `completed`, `crawl` and `batch` fetch the first v2 page once, without `limit`, and output its bytes unchanged. `extract` outputs its final v1 status response, with extracted data under `results[].data`. `--text` and `--decode` apply to that response; because they don't index arrays, save an extract response with `--output` and read `results` from it.
4. On `failed` or `cancelled`, or on any reply with `"success": false`, polling stops at once. The CLI exits `1` and outputs that reply as the error body. No results page is fetched. Error handling follows the earlier rules: with plain `--output`, the response goes to the file; with `--text` or `--decode`, it goes to stdout and no artifact is created.
5. If the deadline passes, the CLI exits `1` with `Timed out while waiting for job <id>; it was not cancelled; run "crw-remote crawl status <id>" to inspect it` (naming the matching `batch` or `extract` command for those jobs) and writes no output. The job keeps running on the server. An HTTP error while polling, or a status the CLI doesn't recognize, also stops the wait. Every failure after acceptance names the job ID. Check the job with `status ID` instead of submitting it again.

`--wait` on `crawl` or `batch` returns only the first v2 page, not a full export.

### Pages and status

- `crawl status ID` and `batch status ID` read the unpaginated native v1 status response. For larger jobs, prefer `crawl page ID` or `batch page ID`, which read one v2 page each.
- fastCRW reports `next` as an absolute URL on its own host, for example `https://crw.example.com/v2/crawl/<id>?skip=10`. To continue, pass that `skip` value to `page --skip N`. `--limit` sets the page size. `next: null` marks the end of a finished job's results. The CLI never follows `next` and never uses the host in it. Every request goes to the configured server.
- `extract status ID` and `extract --wait` use the native v1 response, which is not paginated.

For a paginated crawl, submit first so you have the ID, then read pages as they become available:

```sh
crw-remote crawl 'https://example.com' --depth 1 --limit 10
crw-remote crawl page '<job-id>' --skip 0 --limit 5 --output crawl-page.json
```

For a separate, one-shot crawl, wait up to a minute after submission for its first results page. The job ID appears on stderr:

```sh
crw-remote crawl 'https://example.com' --depth 1 --limit 10 \
  --wait --wait-timeout-ms 60000 --output crawl-first-page.json
```

### Native v2 compatibility risk

The named commands target fastCRW v0.50.0. Submission, `status`, and `cancel` use native `/v1` routes. These commands use fastCRW's `/v2` routes instead: `page`, `errors`, `crawl active`, `parse`, and `crawl --wait` and `batch --wait`, which poll and read a v2 page. Those v2 routes are not a stable contract. They may be missing, renamed, or shaped differently on another fastCRW version or behind a proxy that forwards only `/v1`. If a v2 route returns 404 or a different shape while `--wait` is polling, the job was already accepted: use the job ID printed on stderr with `status ID`, which uses v1. Don't submit it again. For a new job on such a server, submit without `--wait` and check it with `status ID`, or call the route your server exposes through `api`. Run `crw-remote openapi` to see which routes your server documents.

## Agent skill

The package ships one skill, [`skills/crw-remote/SKILL.md`](skills/crw-remote/SKILL.md). Point your agent at that directory using your harness's skill-loading mechanism. In a pnpm project with the package installed, the path is `node_modules/crw-remote/skills/crw-remote/`.

pnpm 12 can link the skill for you after you approve it in your project: run `pnpm approve` and select `crw-remote`, or `pnpm approve --all` if it is the only pending request. For a tarball install, pnpm records the approval under the tarball specifier (`crw-remote@file:...`) in your `pnpm-workspace.yaml`, so `pnpm approve crw-remote` alone doesn't match it. The approval is project-scoped, and pnpm then links the skill into your agent skill directories, such as `.claude/skills/crw-remote`. Skill installation does not configure credentials.

## Development

The CLI uses TypeScript 7.0.2 and Effect 4.2.0, with pnpm, Ultracite, and Vitest with `@effect/vitest`. Tests run offline with synthetic credentials.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm typecheck
pnpm test
pnpm build
```

| Script | What it does |
| --- | --- |
| `pnpm check` | Validates the environment against `.env.schema` with varlock, runs `ultracite check`, then runs `pnpm typecheck` |
| `pnpm typecheck` | Authoritative type check with TypeScript and Effect diagnostics (`effect-tsgo tsrs`) |
| `pnpm typecheck:fast` | Fast tsrs type check without Effect diagnostics |
| `pnpm typecheck:tsc` | Parity check with `tsc` patched by `@effect/tsgo` |
| `pnpm test` | Unit tests and the offline end-to-end suite |
| `pnpm build` | Emits `dist/` without Effect diagnostics |
| `pnpm fix` | Applies safe lint fixes and formatting |

### Architecture

`src/capabilities.ts` describes each fastCRW endpoint the CLI uses exactly once: command path, HTTP method, native path template, path and query parameters, request body type, job routes, and description. The commands in `src/operations.ts` take their method, path, encoding, and help text from it, and a test checks that every runnable command maps to exactly one capability. `--wait` decides each job's state with an XState machine used as a pure transition table (`initialTransition` and `transition`), while Effect runs the HTTP requests, polling interval, and deadline. XState is pinned to `6.0.0-beta.7`; v6 is a prerelease, so check its changelog before you upgrade.

### Checks and type checking

- `pnpm check` validates the environment against `.env.schema` with varlock without printing values, runs `ultracite check`, then runs `pnpm typecheck`. Its `env:check` step uses POSIX shell syntax, so run it from macOS, Linux, or WSL rather than Windows `cmd`.
- `pnpm typecheck` runs `effect-tsgo tsrs --noEmit`, the Effect-patched tsrs that ships with `@effect/tsgo`, without modifying `node_modules`. TypeScript errors and Effect errors and warnings fail it, because `tsconfig.json` sets `ignoreEffectWarningsInTscExitCode` to `false`. It uses the newest tsrs build that `@effect/tsgo` supports, which can trail the `tsrs` devDependency. `pnpm typecheck` and `pnpm check` are authoritative.
- `pnpm typecheck:fast` runs tsrs, a fast TypeScript type check without Effect diagnostics. Use it for quick feedback only.
- `pnpm typecheck:tsc` runs `tsc` patched by `@effect/tsgo`, with Effect warnings counted in the exit code. It's a parity check: run it when you bump `typescript`, `@effect/tsgo`, or `tsrs`. CI runs it only in the manual or dependency-change "Checker parity" workflow. `pnpm install` applies the patch through `prepare` and fails if `@effect/tsgo` doesn't support the installed TypeScript; pnpm skips `prepare` when `node_modules` is already current, so run `pnpm run prepare` to re-patch. `pnpm build` emits `dist/` without Effect diagnostics.

### Linting and formatting

Ultracite runs Oxlint and Oxfmt with its core and Vitest presets, plus this repository's rules from `lint/crw-remote.mjs`: `crw-remote/no-code-comments` everywhere, and `crw-remote/no-effect-run-in-tests` in test files, which rejects `Effect.runPromise`, `runSync`, `runFork`, `runCallback`, and their variants. Write Effect tests with `it.effect` or `it.layer`, and use `TestClock.withLive` when a test needs the real clock. `pnpm fix` applies safe fixes and formatting, and `pnpm exec ultracite doctor` checks the setup.

Claude Code and Codex hooks run a check-only `ultracite check` after edits; Codex runs its hook only after you approve it with `/hooks` in a trusted checkout. Pi and OpenCode have no hooks and follow `AGENTS.md`. `pnpm-workspace.yaml` approves the agent skills that the `ultracite` and `varlock` packages provide. On install, pnpm links them into `.agents/skills` and `.claude/skills`, for example the Ultracite skill at `.agents/skills/ultracite`, and keeps those links out of Git with its own `.gitignore` entries. The links follow the pinned package versions, so the skills update when you bump Ultracite or varlock, and they aren't shipped in this package.

### Environment

`.env.schema` declares every environment variable the CLI and tests read; `CRW_API_URL` and `CRW_API_KEY` are sensitive, and nothing is required. Put real values only in the gitignored `.env.local`, and inspect them with `pnpm exec varlock load`, which redacts sensitive values. `.varlock/config.json` turns off varlock telemetry for this project.

### Tests

`pnpm test` runs the unit tests and `tests/e2e.test.ts`. The end-to-end suite builds `dist/`, then runs the compiled CLI under the current Node.js binary against a throwaway HTTP server bound to `127.0.0.1` on an ephemeral port. Each test gets an empty temporary home directory and a synthetic key, so no real config file, key, or fastCRW server is involved. Its fixtures follow fastCRW v0.50.0 response shapes: HTTP 200 submissions with `success` and a UUID `id` (plus `invalidUrls` for batch, and `status` and `urls` for extract), native search results under `data.results`, extract results under `results[].data`, and absolute `next` URLs. To run only that suite, use `pnpm test tests/e2e.test.ts`. Don't point tests at a live endpoint.

### Releasing

Build the release assets from a clean checkout so no stale `dist/` files are packed:

```sh
pnpm pack
shasum -a 256 crw-remote-0.1.1.tgz > crw-remote-0.1.1.tgz.sha256
```

Attach both files to the GitHub release for the matching tag, for example `v0.1.1`.

## License

[MIT](LICENSE)
