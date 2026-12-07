# crw-remote jobs

`crawl`, `batch`, and `extract` submit a native v1 job. Without `--wait`, the reply carries the job `id` and the CLI exits immediately. Each command has `status <id>` and `cancel <id>` subcommands. `crawl` and `batch` also have `page <id>` and `errors <id>`.

## Submit with a bounded wait

Use `--wait --wait-timeout-ms MILLISECONDS` (default 120000) to poll until the job finishes.

- When the server accepts the job, stderr prints `crw-remote: Submitted job <id>; ...` before polling starts. Record that ID right away, because a failed wait still leaves the job running.
- For `batch`, a following stderr line `... rejected <n> URL(s) ...` names URLs the server dropped. The job runs without them.
- A wait timeout or polling error exits `1` and leaves the job running on the server. Continue with `status <id>`.
- `crawl --wait` and `batch --wait` output only the **first v2 results page**, not the full result.
- `extract --wait` outputs the final v1 status, with results under `results[].data`. `--text` can't index arrays, so save it with `--output` and read `results` from the file.

## Read status honestly

- `status <id>` exits `0` for any 2xx reply, **including a `cancelled` job**. Read its `status` field.
- A `failed` job replies `"success": false` and exits `1`.
- With `--wait`, both `failed` and `cancelled` exit `1`.

## Page through crawl and batch results

`status <id>` returns the whole result unpaginated. For anything large, read one page at a time:

```sh
crw-remote crawl page <id> --skip 0 --limit 20 --output crawl-page-0.json
```

Each page's `next` field is an absolute URL. Take its `skip` value and pass it to the next `page --skip N`. The CLI only talks to the configured server, so continue through `page` rather than fetching `next` yourself. `next: null` means the end of a finished job's results.

## Servers that expose only v1

`page`, `errors`, `crawl active`, `parse`, and crawl/batch `--wait` use fastCRW's `/v2` routes, which some servers or proxies lack. A 404 from one of those means the server is v1-only:

- An already-submitted job continues through `status <id>`, which is v1.
- For new jobs, submit without `--wait`, then poll `status <id>`.
- Run `crw-remote openapi` to see which routes the server documents.
