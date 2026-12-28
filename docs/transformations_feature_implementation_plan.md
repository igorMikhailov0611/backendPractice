# File Transformation Feature — Implementation Plan

## Context

Eighth feature, and the start of "Part 2" (spec §5). An active user uploads a file and gets it back in another format:
12 text directions (CSV, JSON, XML, YAML) and 4 image directions (PNG↔JPEG, SVG→PNG/JPEG). Every conversion is recorded
in a `transformations` table without any file content. Nothing for this exists yet, apart from places left for it in
the RBAC seed and the deletion eraser list.

**One plan, three parts**, because both endpoints share one pipeline: **A** shared foundation (doc 4.2.0), **B** text
(4.2.1), **C** images (4.2.2). Each part can be reviewed and merged on its own.

**Source of truth.** The mentor's three docs win over [technical_specification.md](technical_specification.md) §5.

> 4.2.0 §1.3.2: "Check the `permission@action` pair for this operation. On denial, return **403** before the file is
> parsed." … "If the history write fails, the result is not returned. Temporary data is deleted, and **503** is returned."

### Decided with you

| Topic | Decision |
| --- | --- |
| Scope | Convert + record history. No history/download endpoints. `save` accepts `true`/`false`, but `true` → 400 until doc 2.4 arrives |
| Isolation | A limited number of short-lived child processes, not worker threads |
| JSON/YAML → XML | Needs an object with exactly one top-level key (the root element), otherwise 400 |

### Where we depart from spec §5 and the project rules

| Topic | Spec / rule | Decision |
| --- | --- | --- |
| Memory | never load the full payload | The API process only streams (upload → temp file → response). JSON/XML/YAML/images are loaded whole inside the child, which the docs allow because input size is capped |
| File I/O | only through `StorageAdapter` | Still true for permanent objects. Temp files get their own small `TempWorkspace` class, the only other place that uses `fs` |
| RBAC seed | bootstrap seeds everything | The module seeds `transformations` itself, once |
| JPEG background | white | White by default, `options.background` can change it |

## Request flow (both endpoints)

```
global guards:  Throttler → RouteDeclaration → AccessToken (401) → Csrf (403) → Permission transformations@convert (403)
handler:        1 stream the multipart file into a private temp dir, counting bytes          400 / 413 / 415
                2 check extension, MIME, targetFormat, options, save; find the registered pair    400 / 415
                3 ConversionRunner: wait for a slot → fork child(input path, output path) → result or safe code
                4 INSERT into transformations (success or error)                             failure → 503
                5 success → stream the finished file; error → mapped status
finally:        delete the temp dir (success, error, timeout, client disconnect)
```

Headers are sent only after steps 3 and 4, so a client can never receive half a file.

**When a history row is written:** from the moment the source/target pair is known (after step 2). Earlier rejections have
no valid formats to store, so they only get an audit log line.

## Part A — Shared foundation

```
src/core/temp/temp-workspace.ts             random dir (0700), cleanup, sweep of leftovers at startup
src/core/http/multipart-upload.ts           stream one file + a whitelist of text fields, any order
src/modules/transformations/
├── transformations.module.ts
├── transformations.service.ts              the flow above; knows no format
├── transformer-registry.ts                 (source, target) → transformer; also builds both /formats lists
├── transformer.ts                          the interface + SafeErrorCode → HTTP status map
├── engine/conversion-runner.ts             slots, queue, fork, deadline, kill
├── engine/conversion-child.ts              child entry: open streams, run one transformer, report by IPC
├── history/                                entity, recorder, eraser (own small module, see "Eraser")
├── permissions/                            one-time permission seed + readiness indicator
├── text/   …Part B
└── images/ …Part C
```

- **Transformer interface:** `transform(input: Readable, params, output: Writable)` → `{contentType, extension, size}` or
  a safe code. No JWT, HTTP or history knowledge. A new format = one class + one registry entry.
- **Runner:** one child per conversion, at most `TRANSFORM_MAX_CONCURRENCY` at once, then a bounded queue; a full queue →
  503. One 30 s deadline covers waiting and running; on expiry → `SIGKILL` → 504. The child gets an **empty env** (no
  JWT/HMAC/DB secrets near an untrusted parser) and a heap cap. A crash → 503. The output stream counts bytes → 413.
  Under Jest the child is a `.ts` file, so the runner adds the `ts-node` hook there; `dist` runs plain JS.
- **Table `transformations`** (new migration): the 12 columns from 4.2.0; enums for `type` and `status`; FK to `users`;
  CHECKs that `success` ⇔ `output_size` set and `error_code` null, and that `error_code` has the safe-code format;
  index `(user_id, created_at, id)`.
- **History insert vs. deletion:** the insert transaction locks the user row (`FOR SHARE`) and requires `status = active`,
  otherwise 401 and no result. Without this, a slow conversion could add a row after the eraser had finished.
- **Eraser:** `TransformationsEraser` deletes the user's rows; repeated calls succeed. It lives in a small
  `TransformationHistoryModule` that `UsersModule` imports, so there is no import cycle. Add it to the `USER_DATA_ERASERS`
  factory in [users.module.ts](../src/modules/users/users.module.ts) and to `REQUIRED_ERASERS` in
  [user-data-eraser.ts](../src/modules/users/deletion/user-data-eraser.ts). With no stored files yet, it deletes rows only.
- **Permission seed:** runs after `RbacBootstrapService` (Nest starts imported modules first; an e2e test pins this). In
  one transaction: `PolicyWriter.lock()` → does `transformations` exist? stop → else create 5 actions, grant `user`
  `convert/history/download` and `admin` (if present) everything → `bumpVersion()`.
- **Readiness:** new indicator in [health.service.ts](../src/core/health/health.service.ts), down while the permission is not
  seeded. The probe retries the seed, so it recovers without a restart.

> **Behaviour change to know about:** on a fresh database `/health/ready` stays 503 until the RBAC bootstrap has created the
> `user` role (doc 4.2.0 §1.1). The API still answers, so you can register the first user, set
> `RBAC_BOOTSTRAP_ADMIN_USER_ID` and restart. Existing readiness e2e tests need a seeding step.

### Safe error codes

| `error_code` (history, logs) | HTTP |
| --- | --- |
| `invalid_syntax`, `invalid_encoding`, `structure_mismatch`, `unsafe_content`, `invalid_image`, `invalid_dimensions` | 400 `bad_request` |
| `output_too_large` | 413 `payload_too_large` |
| `content_mismatch` | 415 `unsupported_media_type` |
| `engine_failed`, `engine_busy` | 503 `service_unavailable` |
| `timeout` | 504 `gateway_timeout` |
| `client_aborted` | none, the client has gone |

Library messages never leave the child.

### Config (types + Joi + `.env.example`)

`TRANSFORM_MAX_INPUT_BYTES_{CSV,JSON,XML,YAML,PNG,JPEG,SVG}` = 10 MiB each · `TRANSFORM_MAX_OUTPUT_BYTES` = 50 MiB ·
`TRANSFORM_TIMEOUT_MS` = 30000 (also the maximum) · `TRANSFORM_MAX_CONCURRENCY` = 2 · `TRANSFORM_QUEUE_LIMIT` = 20 ·
`TRANSFORM_TEMP_DIR` = a folder in the OS temp dir. The docs set no output cap for images, so the 50 MiB one applies.

## Part B — Text: `POST /api/convert`, `GET /api/convert/formats`

Each format has one reader and one writer around a shared data model, so 12 directions need 4 + 4 pieces.

| Format | Library | Rules |
| --- | --- | --- |
| all | `TextDecoder` (fatal) | UTF-8 only, BOM allowed at the start; nesting depth limit |
| CSV | `csv-parse`, `csv-stringify` | Header required, non-empty and unique; equal field counts; values stay strings (`001`). Rows are streamed for CSV → JSON/XML/YAML |
| JSON | built-in + existing [duplicate-json-keys.ts](../src/core/http/duplicate-json-keys.ts) | Duplicate keys, `NaN`, trailing data → 400. Integers beyond JS's safe range keep their digits |
| YAML | `yaml` | Core schema, one document, custom tags and duplicate keys → 400, alias limit ("billion laughs") |
| XML | `saxes` as a strict gate, then `fast-xml-parser` | Any DOCTYPE → 400, so no DTD, entities or XXE. `@attr`, `#text`, repeated elements → array; all values stay strings |

- **→ CSV:** a non-empty array of flat objects with the same keys; nested values → 400; `null` → empty cell.
- **CSV ↔ XML:** `<rows><row><field name="…">`. Any other XML shape → CSV is 400.
- **→ XML:** one root key, valid element names; empty or nested arrays → 400, because they would silently disappear.
- **400 or 415:** binary content (NUL bytes, PNG/PDF/ZIP signature) under a text extension → 415; broken syntax → 400.
- MIME allowlist per extension, plus `application/octet-stream`, which many clients send for `.yaml` and `.csv`.

Known limits, to be stated in OpenAPI: a single repeated XML element is indistinguishable from a plain value, and the
position of text mixed between elements is lost.

## Part C — Images: `POST /api/images/convert`, `GET /api/images/convert/formats`

- **PNG ↔ JPEG** with `sharp` (already installed): signature must match extension and MIME (415); header size checked before
  decoding (≤ 4096 per side, ≤ 16,777,216 px); EXIF orientation applied; metadata dropped; JPEG flattened onto
  `background` with `quality`. Move `sniffFormat` out of
  [photo-processor.ts](../src/modules/users/photo/photo-processor.ts) into `src/core/images/` and use it from both places.
- **SVG** in two steps, **check then rebuild**: `saxes` reads the file and writes a new, clean SVG, so the renderer sees exactly
  what was checked. Rejected with 400: DOCTYPE, `script`, `foreignObject`, `on*` attributes, `xml-stylesheet`, any `href`
  other than `#id` (embedded `data:` images too), CSS `@import`, external `url()` and CSS escapes, too many elements.
  Then `@resvg/resvg-js` renders it (no network) and `sharp` encodes it.
- **SVG size:** `width`/`height` options → else the SVG's own size (or its `viewBox`) → else 1024×1024. One side keeps the
  ratio. Both sides give exactly that canvas with the drawing centred, not stretched. Over the limits → 400.
- **`options`:** JSON object ≤ 1 KiB; unknown or inapplicable keys → 400 (e.g. `quality` for PNG, `width` for a raster source).

New dependencies: `csv-parse`, `csv-stringify`, `yaml`, `saxes`, `fast-xml-parser`, `@resvg/resvg-js` (all load in our
CommonJS build). `saxes` has had no release since 2022; I use it because it is strict about well-formed XML, which
`fast-xml-parser` alone is not known for.

## Audit

`transformation.finished requestId transformationId userId type source target inputSize outputSize [width height] result
errorCode durationMs`, and `transformation.rejected` for step 1–2 failures. Never the file name, content, options or temp path.

## Steps

After each step: `npm run build`, related tests, a manual check, and a per-file explanation.

| # | Step | Verify |
| --- | --- | --- |
| A1 | Save the 3 docs and this plan in `docs/`; add the CLAUDE.md exception | links open |
| A2 | Config keys | `config.validation.spec.ts` |
| A3 | Migration + entity + recorder | `migration:run` / `revert`; CHECKs reject bad rows |
| A4 | Eraser + registry | deletion e2e: rows gone, repeat succeeds; no insert for a `deleting` user |
| A5 | Permission seed + readiness | e2e: first run seeds; removed grants are not restored; no `user` role → 503, then recovers |
| A6 | `TempWorkspace` + multipart reader | unit: fields before/after the file, extra field, two files, 413 mid-stream |
| A7 | Interface, registry, runner, child | unit with fake transformers: success, crash, endless loop killed, queue full, no secrets in env |
| B1 | CSV + JSON, service and controller: first working endpoint | `curl` CSV → JSON; e2e 401/403/413/415/503/504 |
| B2 | YAML | unit: tags, aliases, duplicate keys |
| B3 | XML | unit: XXE, DTD, conventions, root rule |
| B4 | `/formats`, OpenAPI | e2e: all 12 directions, exact list from the doc |
| C1 | PNG ↔ JPEG, options, `/formats` | alpha, EXIF rotation, GPS gone, oversized header |
| C2 | SVG checker | unit: one test per forbidden construct |
| C3 | SVG rendering | e2e: both SVG directions, all sizing rules |
| C4 | Hardening | temp dir empty after every outcome; no content in logs; `test:cov` ≥ 80% |

## End-to-end check

```bash
docker compose up -d && npm run migration:run && npm run start:dev
# cookies.txt comes from a normal POST /auth/login
curl -b cookies.txt -F file=@people.csv -F targetFormat=json localhost:3000/api/convert
curl -b cookies.txt -F file=@logo.svg -F targetFormat=jpeg -F 'options={"width":512}' localhost:3000/api/images/convert -o out.jpeg
curl -b cookies.txt localhost:3000/api/convert/formats
# psql: SELECT type, source_format, target_format, status, error_code, duration_ms FROM transformations;
npm run lint && npm run test:cov && npm run test:e2e
```

## Out of scope

`save=true`, history and download endpoints, the retention worker (docs 2.3/2.4 needed); a per-user conversion rate limit
(the docs set none; the slot limit and the global IP limit apply); raster → SVG.
