# Aliyun ESA adapter

Entry point for the Aliyun ESA (边缘安全加速) edge-function runtime. This branch is
ESA-only: there is no runtime platform detection and no fallback to the Workers
code path.

## Entry signature

```js
export default {
  async fetch(request, context, env) {
    // -> handleRequest(request, env, ctx)
  }
}
```

ESA passes `context` **second** and `env` **third** — the opposite of Workers.
`context.waitUntil` may or may not exist; when it is absent the adapter supplies
a no-op so the pipeline never branches on it.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `SITE_NAME` | `Xget` | Service name shown on the landing page |
| `SOURCE_URL` | `https://github.com/Xi-Cloud-xitong/xget/tree/esa` | Corresponding-source link (AGPL-3.0) |
| `FORCE_DOWNLOAD` | `strict` | `strict` = every response is an attachment, `html` = only HTML |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-IP budget per 60 s fixed window, `0` disables limiting |
| `EDGEKV_NAMESPACE` | `xget-ratelimit` | EdgeKV namespace holding the counters |
| `ALLOWED_METHODS` | `GET,HEAD` | Methods accepted for non-protocol routes |
| `ALLOWED_ORIGINS` | `*` | CORS allow-list |
| `MAX_PATH_LENGTH` | `2048` | Rejected above this length |
| `TIMEOUT_SECONDS` | `30` | Upstream fetch timeout (the gateway cuts at 10 s anyway) |

`MAX_RETRIES` is ignored: it is clamped to 1 (`ESA_MAX_FETCH_ATTEMPTS`) because
ESA only allows 4 `fetch` subrequests per invocation.

## EdgeKV namespace

Create a namespace (default name `xget-ratelimit`) in the ESA console and point
`EDGEKV_NAMESPACE` at it. Without it — or if `EdgeKV` is missing from the
runtime — the limiter degrades to an in-process `Map` and answers
`X-RateLimit-Store: memory`.

## Subrequest budget

| Path | fetches | EdgeKV |
| --- | --- | --- |
| `GET /` landing page | 0 | 1 get + 1 put |
| `GET /gh/...`, `/https://...` | 1 (+1 if one redirect hop is followed) | 1 get + 1 put |
| `HEAD` without `Content-Length` | 2 (+1 hop) | 1 get + 1 put |
| Container registry with auth challenge | 4 (manifest + token + retry + hop) | 1 get + 1 put |

Redirects are followed manually, **one hop at most**, and each hop is validated
against the private-range guard before it is fetched.

## Packaging

ESA limits the code package to **4 MB** and the runtime has no Node built-ins,
so the tree must be bundled to a single ES module (esbuild is already available
through the repo's dev dependencies):

```bash
npx esbuild adapters/esa/index.js --bundle --format=esm --target=es2020 \
  --outfile=dist-esa/index.js
```

Check the result with `ls -l dist-esa/index.js`; the current source tree bundles
to well under 100 KB, far below the 4 MB limit.
