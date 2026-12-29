# PrintBench

PrintBench is a local library for 3D projects: immutable revisions, recorded check evidence, linked multi-part STL and 3MF previews, revision comparison, model annotations, physical print history, and hash-verified downloads. It does not generate models, run slicers, or control printers. This checkout includes source, tests, a synthetic example and the optional [PrintBench Agent Skill](#printbench-agent-skill). You supply the project library.

## Run locally

Requires Python 3.11+ on Linux. No package install or frontend build. Run from the checkout root:

```sh
library="$HOME/3d-projects/printbench-data"
python3 -m printbench --data "$library" serve --port 8765
```

`--data` is a global option and goes before the command. It names the library directory, not this checkout or an artifact source. If omitted, it defaults to the path shown above. Prefer an explicit path, especially when writing. Use an owned directory with no symlink components. Listing a missing library returns an empty list; a successful first publish creates it. Serving an empty or missing library does not seed it.

Open the printed URL on the machine running PrintBench. HTTP binds to `127.0.0.1` and management is disabled by default. Browser reads are **not authenticated**: other local processes can read the artifacts and manifests, including recorded source paths. If the port is busy, choose another port or use `--port 0` and read the assigned URL; do not stop an unrelated listener. Press Ctrl+C to stop the server you started.

### Enable local browser uploads

For a trusted machine, start PrintBench with the existing anonymous management option on loopback. This allows **any local client** to manage the library, including archiving and restoring projects. Keep the default read-only mode on shared machines.

```sh
PRINTBENCH_MANAGEMENT_ANONYMOUS=1 python3 -m printbench --data "$library" serve --port 8765
```

Open the printed loopback URL and choose **New project**. [Upload files or add a revision](#upload-files-or-add-a-revision) without a ZIP. To return to read-only mode, stop this server and start it without the management option.

## Container

The dependency-free image runs as UID/GID 10001 and serves read-only HTTP on container loopback by default. Supply a writable volume at `/data` for that identity; the startup command creates `/data/library` with mode `0700` on first boot. Keep writers on the same filesystem and UID; `--data /data/library` is the container library. Browser and `/api/` routes remain GET/HEAD-only even if management is enabled. The image does not contain any library or demo artifacts.

For a trusted private proxy only, opt in with `serve --host bench.example` or set `PRINTBENCH_HOST=bench.example` (including in the container). This binds IPv4 `0.0.0.0`. Forward the exact configured lowercase DNS `Host` without a port; forwarded host headers are ignored. Loopback health probes still work. Host checking is not authentication: anyone who can reach the listener and send that Host can read artifacts and manifests. Do not expose it to untrusted clients.

### Publish to GHCR

A push to `main` starts **Test PrintBench**. CI [determines the version](#software-releases), tests the resulting source, and verifies the Git commit again in a fresh checkout. The publisher builds that exact commit for `linux/amd64` and pushes it to `ghcr.io/whzy1314/printbench`. Pull requests and other branches run tests only.

Every image has a full Git SHA tag and an application version label. A tagged release also gets the matching image tag, such as `ghcr.io/whzy1314/printbench:0.6.0`. Later builds at the same version keep their own SHA tags. CI checks the tags against the digest, pulls by digest anonymously and checks the platform, source SHA and version label. The package owner must set GHCR visibility to Public separately.

After verification, CI advances `release.json` on the existing `deploy/image` branch. It contains three fields.

| Field | Meaning |
| --- | --- |
| `version` | Shared application, agent skill, chart, Helm appVersion and image version, such as `0.6.0` |
| `sourceSha` | Full 40-character Git commit built and tested by CI |
| `imageDigest` | Exact OCI image digest, with the `sha256:` prefix |

Only a build of the current `main` commit can advance the pointer. When CI stamps a version, `sourceSha` is the tested release commit whose parent is that `main` commit. A rerun for the same source leaves it unchanged. The publisher also accepts the previous two-field format when reading an existing pointer.

To deploy the chart and image together, configure the Argo CD ApplicationSet to watch this file. Use `sourceSha` as the Git revision for `charts/printbench` and pin the image to `ghcr.io/whzy1314/printbench:<sourceSha>@<imageDigest>`. Keep private deployment values on their own reviewed revision. Argo CD can follow a new build commit even when its release number stays the same.

Set the repository Actions variable `IMAGE_PROMOTION_PAUSED` to `true` to pause pointer updates while keeping tests and publishing active. Manual **Publish PrintBench image** dispatch on `main` publishes the current SHA tag only. It skips versioning, public verification and promotion.

### Helm chart

`charts/printbench` deploys one loopback-only replica with a `ReadWriteOnce` claim by default; it creates no Service or Ingress. Set `ingressHost` to opt in to a ClusterIP Service and one host-specific Traefik Ingress. The chart does not provide TLS or network access restrictions; arrange those before exposing the route. Supply `image` (reviewed `linux/amd64` image with `@sha256:…`, built with host opt-in support when using ingress). For a public image, omit `imagePullSecret` or set it to `""`; for a private image, supply the name of an existing pull Secret in the release namespace. The namespace is assumed to exist unless `createNamespace` is set for a dedicated namespace. The claim uses the default StorageClass unless `storageClass.name` selects another one. To create a dedicated retained StorageClass, also supply `storageClass.provisioner` and any driver-specific `storageClass.parameters` as string values. Verify the provisioner, mount and data retention before use; the chart cannot check that the claim is bound or that credentials work.

Offline chart and delivery regression tests require Helm, PyYAML and `jq`: `python3 -m unittest discover -s tests/deployment -v`.

For Helm CLI upgrades, use `helm upgrade RELEASE ./charts/printbench --reset-values -f desired-values.yaml` with the **complete desired values**, including the image and every override to retain. Do not use `--reuse-values` or `--reset-then-reuse-values` for these security settings. In Helm 3.18.3, `--reuse-values` can discard an explicit `null` and retain the previous `management.shutdownProbe` or `management.tokenSecret` before the chart can validate it. Argo CD renders fresh from the full declarative values, not from Helm release history. For either supported path, omit `management` to disable management entirely, or keep `tokenSecret` and omit `shutdownProbe` (or set it to `false`) to disable only the probe. `null` is not a disable value.

## Optional private management API

Management is disabled unless explicitly configured. It uses `/manage/v1/` on the existing HTTP listener and shares the existing store and locks. All modes check the actual Host; forwarded headers never establish identity, authorization, or transport security. The old separate-listener settings must not be reused.

For bearer mode use `serve --management-token-file FILE` or `PRINTBENCH_MANAGEMENT_TOKEN_FILE` (path only), or set `management: {tokenSecret: ...}` in Helm. The chart adds only a read-only Secret projection and path variable to the same Deployment. `tokenSecret` must have key `token` (a dedicated, random 32-byte token encoded as 64 lowercase hex characters, with at most one trailing LF). Verify effective projected permissions: root:10001 `0440`; local client/server token files must be regular owner-only `0400` or `0600`. Missing, malformed, or unsafe credentials prevent enabled startup. The app checks the bearer before processing each management body, including on direct requests, and rechecks it after upload. Never place credential contents in values, env vars, CLI arguments, logs, shell output or the browser. Use synthetic credentials for isolated tests.

Use the hosted CLI only with an approved, certificate-verified private HTTPS edge. **TLS at the edge does not protect the bearer on a plaintext backend hop: an observer there can capture and reuse it, including on the direct HTTP app path.** Independently verify the private transport/logging assumptions and revocation before activation. The edge must not log credential headers or bodies, cache management responses, or retry mutations. See [the bundled skill](skills/printbench/SKILL.md) for client commands. `python3 -m printbench.client --url ...` verifies HTTPS, never follows redirects, and attaches the bearer only to management calls. The browser remains credential-free.

### Anonymous management for trusted private networks only

Set `PRINTBENCH_MANAGEMENT_ANONYMOUS=1` when running `serve`, or set `management: {anonymous: true}` in Helm. Omit the environment variable or omit chart `management` to disable it (`management: {anonymous: false}` also disables it). Other environment values and non-boolean chart values are rejected. Do not combine `anonymous` with token, proof or shutdown probe settings. Helm sets the opt-in environment variable and a 90-second Pod termination grace, without adding a Secret or route.

**Anyone who can reach the enabled listener and send the exact Host can manage the library**, including on direct backend paths. Restrict reachability to trusted clients before enabling it. Host checks are not authentication. Cross-origin browser writes still require preflight for the upload or conditional headers, and the server does not grant CORS access. A simple form POST lacks the required precondition. Ordinary browser/API reads are unchanged.

Use the approved HTTPS origin with `--anonymous` before any management subcommand, instead of `--token-file`:

```sh
python3 -m printbench.client --url "$management_origin" --anonymous create --spec "$spec" --source "$source"
python3 -m printbench.client --url "$management_origin" --anonymous state "$project"
python3 -m printbench.client --url "$management_origin" --anonymous append --spec "$spec" --source "$source" --match "$etag"
python3 -m printbench.client --url "$management_origin" --anonymous archive "$project" --match "$etag"
python3 -m printbench.client --url "$management_origin" --anonymous restore "$project" --match "$etag"
```

Use a new revision ID for append. Set `etag` to the exact quoted value from a fresh `state` for each intended change; do not reuse a stale tag or blindly replay an uncertain write. Ordinary `list`, `get`, `history` and `download` still need neither flag. TLS verification remains mandatory for the hosted CLI.

### Management protocol and rollback

| Request in writer mode | Effect |
| --- | --- |
| `GET /manage/v1/projects/ID/state` | Current revision ID, optional recommended revision ID, archive flag and strong state `ETag`; no manifest or artifacts |
| `PUT /manage/v1/projects/ID` with `If-None-Match: *` | Create with first immutable revision only |
| Same `PUT` with the last observed `If-Match: "…"` | Append a new immutable revision only |
| `PUT /manage/v1/projects/ID/revisions/REV/attempts` with the last observed `If-Match` | Append one physical print report and invalidate the previous project ETag for all writes |
| `PUT /manage/v1/projects/ID/revisions/REV/annotations` with the last observed `If-Match` | Append a model pin. The spec contains a unique `id`, model `file`, `point` as [X,Y,Z] in millimetres and `text` up to 2,000 characters. Send an empty sizes array |
| `POST /manage/v1/projects/ID/revisions/REV/recommend` or `/unrecommend` with the last observed `If-Match` | Choose one recommended revision or clear that specific recommendation. Send no body |
| `POST /manage/v1/projects/ID/archive` or `/restore` with `If-Match` | Atomically change visibility without moving the current revision or rewriting history |

The `PUT` frame is `Content-Type: application/octet-stream` with one exact decimal `Content-Length`: 4-byte big-endian JSON byte count, then UTF-8 JSON `{"spec": {...}, "sizes": [...]}`, then full artifact bytes in `spec.artifacts` order (for print reports, use `spec.attachments` order or an empty sizes array if omitted). Only for conditional revision appends, use a `null` size and omit the corresponding bytes to copy a same-named artifact from the current revision. The server verifies its length and SHA-256 while copying, preserves provenance and enforces the 256 MiB revision limit. A zero size still uploads an empty file. JSON is limited to 1 MiB and combined uploaded bytes to 64 MiB. Malformed framing, unsafe filenames, encodings, duplicate JSON keys, chunked bodies and `Expect` are rejected. The local CLI publication limit is unchanged. Each successful write invalidates the previous project ETag. State-only requests have no body. A stale precondition returns `412`, missing precondition `428`, duplicate revision or conflicting state `409`. No write is automatically retried. A lost response is ambiguous: re-read state and verify the exact revision, statuses and hashes; never refresh a precondition and replay a stale operation automatically. An archived project is absent from ordinary list, detail, history, revision and download/HEAD paths; the management state endpoint exists for restore. Archiving is not recall of previously downloaded files or a read already in flight. No purge is provided.

Reads do not wait for the writer lock: each project is read from one committed index snapshot and its immutable revision files. An overlapping read can finish from its earlier snapshot; requests started after archive commits cannot read the project. A list takes one snapshot per project, not a library-wide transaction. State ETags bind the complete committed index and project ID, including legacy indexes (not rewritten on read).

Rollback: first pause clients and local CLI writers and close off new management writes, including direct backend paths. For bearer mode use the revocation and receipt procedure below. For anonymous mode, SIGTERM or Ctrl+C stops accepting connections, closes the listener and waits for request threads to finish before exiting. The 90-second Pod grace covers the unchanged 60-second upload deadline with time for a normal commit and response, but storage lock or I/O stalls can outlast it. A forced stop is not proof of settlement. Reconcile ambiguous outcomes against committed state before proceeding; a quiet edge or temporarily free writer lock alone is not settlement. Restart read-only with the opt-in omitted (omit chart `management`) and verify management dispatch is disabled. Keep the same claim, history, read route and an archive-aware reader; verify archived IDs still fail direct reads/downloads and are absent from the list. Never restore archives or downgrade to an archive-unaware reader as part of rollback.

### Same-process writer shutdown evidence

Opt in on the writer at startup with `PRINTBENCH_MANAGEMENT_SHUTDOWN_PROBE=1` (in Helm, set `management.shutdownProbe: true` alongside `management.tokenSecret`; incompatible with sentinel proof mode). Before rotation, use the exact app Host and a bodyless `GET /manage/v1/projects/ID/state` for a known project, with exactly one `Authorization` header carrying the current bearer A and `X-PrintBench-Shutdown-Arm: 1`. Require the normal `200` state response. The first qualified, accepted arm holds one process-private equality verifier for ten minutes; it cannot be refreshed or rebound. Restarting loses the arm.

Pause writers and replace the existing projected token with a fresh valid B, withheld from **every** writer. Keep B projected and the same writer running. Repeat the bodyless state GET with A and the same Host and pathname over each required path, omitting the arm header. Require the ordinary `401`, `WWW-Authenticate: Bearer realm="PrintBench"`, JSON `Credential required`, `Cache-Control: no-store`, and exactly one fresh `X-PrintBench-Shutdown-Receipt` (32 lowercase hex characters). If A is still current the GET remains a normal `200`. Do not send B or use an untrusted hop for A.

The receipt means this writer saw A, denied it against the replacement, and held both app management permits at the fresh credential check. A bare denial is not evidence: a proxy could strip A, the projection could be unavailable, or an earlier handler could still be uploading or waiting to commit. Require positive settlement of upstream and local CLI work and reconcile every uncertain outcome without replay. If any evidence is missing or ambiguous, keep admissions closed and do not replace the writer.

### Non-writing LAN auth proof

For a separately authorized proof on the existing LAN HTTPS route, use **only** `management: {proofSecret: printbench-p5-lan-proof}` (omit `tokenSecret`). The chart references an existing namespace-local Secret with key `sentinel`; it adds only a read-only `0440` projection and `PRINTBENCH_MANAGEMENT_PROOF_FILE=/run/printbench/token/sentinel` to the Deployment. The file must contain a freshly generated **synthetic** 32-byte sentinel in the same lowercase hex format as above, never an issued writer credential. For local loopback, set that environment variable to the protected file path. A missing, malformed or unsafe file prevents startup; proof and writer settings together are an error.

A bodyless `GET /manage/v1/projects/ID/state` with the exact configured Host and exactly one `Authorization: Bearer …` returns `401`. An exact match to the currently nominated sentinel adds `X-PrintBench-Proof-Receipt` (fresh random 32 lowercase hex characters). No state is returned, and no request data is echoed in the receipt. Require `Cache-Control: no-store`, the PrintBench challenge and exactly one fresh receipt on the response to that specific request; use one request per connection without redirects or retries. Missing, wrong, ambiguous and malformed requests never get receipts. All management mutations are rejected without consuming their bodies, even with the sentinel. Ordinary reads are unchanged; the local publish CLI is not disabled.

For the reload control, rotate from startup sentinel A to a different synthetic sentinel B, verify the intended projection generation, then send only A. For five minutes from startup, an exact match to A against a valid, different current nomination returns the same denial with `X-PrintBench-Retired-Proof-Receipt` instead. The app retains its startup copy of A only in process memory. Require exactly one new receipt and a fresh matching JSON line (`receipt` and fixed `verdict: retired` only) from that same process's stderr for this exchange. A cached/replayed response, missing event, or event from an earlier request is not proof. A process started with B cannot receipt retired A.

This proves what the app observed and denied **in proof mode only**. A bare `401`, `503`, missing receipt, or proxy failure does not establish what reached the app. Verify native forwarding, no header logging/caching, and direct/off-LAN controls separately before relying on the LAN result. This mode does not prove revocation or in-flight settlement on a running writer; writer rollback needs separate app-attributed old-credential denial before replacing that writer, plus the settlement checks above. Do not switch to proof mode as a substitute for that gate.

## Try a synthetic project

Run from the checkout root. This uses a new disposable library, not your default library:

```sh
demo=$(mktemp -d) || exit 1
mkdir "$demo/source"
printf '%s\n' 'Synthetic PrintBench download example.' > "$demo/source/sample.txt"
python3 -m printbench --data "$demo/library" publish \
  --spec examples/sample.json --source "$demo/source"
python3 -m printbench --data "$demo/library" get sample --revision r1
python3 -m printbench --data "$demo/library" list
python3 -m printbench --data "$demo/library" serve --port 0
```

The example has no model or test pass claims. After stopping that server, you can remove the disposable directory you just created. To import your own project, adapt the JSON spec: `id`, `revision`, `name`, `requirements`, `dimensions_mm` (positive finite X/Y/Z), `notes`, and `artifacts` are required. `thumbnail` may name a supplied PNG/JPEG. `status` records `mesh`, `slicer`, and `physical` independently; each defaults to `unknown`. `passed` and `failed` require a matching `status_evidence` entry naming a supplied artifact. This is recorded evidence, not validation by PrintBench.

Artifacts must be regular files with safe basenames (letters, digits, dots, underscores, or hyphens; start with a letter or digit). `manifest.json` is reserved. Limits: 64 MiB/file, 256 MiB/publish, and 1 MiB per input spec, serialized manifest, or project index. Input files are copied, never executed or moved. Browser previews support binary and ASCII STL and compatible 3MF models up to 50 MiB. The viewer assumes STL coordinates are in millimetres and converts 3MF units to millimetres. Other artifact types remain available for download.

CLI successes are JSON on stdout; validation/filesystem failures are JSON on stderr with a nonzero exit. New content needs a new revision ID. If a write fails or is interrupted, check the exact revision with `get` before retrying; the commit may already be visible. Do not edit manifests or turn an existing revision into a different one.

## Explore the workspace

Start in **All projects**. Switch between grid and list, star a project, or download the current revision ZIP directly from its card. **Dashboard** summarizes current projects. **Collections** groups them by tag. **Recently updated** shows the twelve latest projects.

Press **/** to focus search or **⌘K** (**Ctrl+K** on Windows and Linux) to find a project or jump to a workspace section. Use the arrow keys and Enter to choose a result. On narrow screens, the menu button opens navigation.

**Settings** controls light, dark or system appearance and the library view. The viewer remembers grid, wireframe, material and color choices. **Printers** saves named build volumes for the viewer's **Printer fit** check. Editing the volume in the viewer can create a custom volume. Profiles never connect to a printer.

Preferences, saved filters, stars and printer profiles use local browser storage for this origin. The UI works without a CDN or a build step. Inter, Lucide and Three.js ship locally with their [licenses](web/licenses.txt).

## Find a project

The library searches current project names, IDs, revision IDs, tags, requirements and notes. Every word must match somewhere in the project. Combine the tag and published check filters with **Needs testing**, **Favorites** or sorting. Recent activity uses the later file modification time of the current revision manifest and its latest print report. Restoring files without preserving timestamps may reorder projects.

Include an optional `"tags": ["functional", "electronics"]` in a publish spec. A revision accepts up to 24 unique tags using the project ID format. Publish a new revision to change them. The **Filters** dialog lets you save one filter combination (including search text and sort order) and load it again. You can also bookmark the URL. Remove an individual filter using its chip or choose **Clear filters**.

**Printed & Passed** means the current revision has a successful physical print and no explicit mesh or slicer failure. Missing digital checks are shown separately, not counted as passes. The latest print report takes precedence over the published physical check; an unreadable latest report counts as incomplete. **Needs testing** includes projects without a physical pass or with a failed check. Filters labeled **Published** always use the original revision evidence.

A supplied PNG or JPEG takes priority. Otherwise, as a card comes into view the browser verifies and draws an isometric thumbnail of the first STL within the preview size limit, falling back to a 3MF when no STL qualifies. A failed preview leaves the project accessible. `GET /api/catalog?q=hinge` returns compact summaries and warnings. A damaged manifest can be skipped without losing the other cards. The original `list` command and `/api/projects` still return full current manifests and fail on unreadable entries.

## Inspect parts and compare revisions

Open a project to see **Overview**. **Files** has individual downloads, hashes and source paths. **Revisions** shows the timeline and comparison links. **Validation** opens geometry analysis alongside published check evidence. Each tab has a shareable URL.

In a writable library, use **Revisions → Recommend** on the version you would print again. You can switch the recommendation to another revision or choose **Remove recommendation**. The library still opens and downloads the latest revision by default. The project page links to the recommendation, which stays in place when you publish newer work. Recommending a revision leaves its checks and print reports unchanged.

Choose an STL or 3MF with the part selector or open **Parts**. Use the preset views, drag or press the arrow keys to orbit, and press Home to reset. The grid shows millimetres at the current zoom. Wireframe also shows rear edges. Fullscreen appears in supported browsers. Preview verification requires HTTPS or a secure local context such as localhost. Files, notes and reports remain accessible while the preview loads.

With WebGL 2, PrintBench draws all the triangles in an individual STL or 3MF, including every part on a 3MF plate. Three.js uses a depth buffer, requests antialiasing and smooths shading across shallow angles while keeping sharp edges distinct. Without WebGL 2, the browser draws a **Simplified preview** for files over 50,000 triangles. Small features can disappear in that view.

When a preview has multiple pieces, click one or use **Select piece** to highlight it and see its size. Turn on **Move** and drag a piece, or use the arrow keys with the canvas focused. **Isolate** centers the selected piece for inspection. Switch pieces in the menu, or choose **Show all** to see the layout again. **Reset pieces** restores every position. Moves are temporary and never change the file, published dimensions or printer fit.

Piece controls are available in WebGL previews for projects and imports with up to 256 pieces. Each placed 3MF mesh is a piece. For an STL or a single-mesh 3MF, PrintBench separates disconnected shells. Shells sharing a vertex stay together. Revision comparisons keep the original layout.

### Annotate a model

Open an individual STL or 3MF in a writable library with WebGL 2. Choose **Add pin**, then tap a surface or move the crosshair with the arrow keys and press Enter. Enter feedback and choose **Save annotation**. For example, pin a mounting hole and write “Increase the diameter by 0.2 mm, then retest with the same screw.”

Numbered markers follow the camera and remain visible through the model. Select a marker or its note to highlight it. Use **Reset pieces** to return moved or isolated pieces to their original positions before placing pins. Combined assemblies and revision comparisons have no pin controls. The note list for an individual file stays readable without WebGL 2.

Pins are permanent observations on the selected file and revision. A revision can have up to 500 pins across its files. Each stores the original position in millimetres, with 3MF build transforms applied. Anyone with library read access can read them. They stay with the source revision, even when a later revision reuses the file. The `brief` command and `GET /api/projects/ID/revisions/REV/annotations` return the notes and coordinates. If a pin is unreadable, the viewer lists its ID and `brief` includes it in `unavailable_annotations`. Other pins stay available.

### Assemblies and comparisons

Choose **Assembly (all parts)** to preview separate files together at their original coordinates. Files must share an origin. The combined preview can draw up to 50,000 triangles across 50 MiB of files and may simplify dense parts. An unreadable part stops the assembly preview.

Dimensions and printer fit always use the original geometry. Downloads preserve the original files. Browser surface area and mesh checks are limited to 50,000 source triangles.

The viewer reports measured bounds in millimetres. It checks the declared dimensions within 0.1 mm on each axis, including reordered axes. A single part in a multi-part revision may differ from the whole project. Use **Check mesh** for edge, vertex and winding checks. The volume estimate requires one connected, closed, consistently wound shell and assumes no self-intersections. Exact vertex coordinates are used. **Printer fit** checks six axis permutations against the usable build volume you enter. It cannot account for diagonal placement, clearance, supports or slicing. These calculations never change published evidence.

**Download revision ZIP** exports the exact manifest and every listed revision artifact, including recorded source paths, at `/api/projects/ID/revisions/REV/archive.zip`. Print reports, attachments, annotations and project recommendations remain separate. The server checks all sizes and hashes before sending the ZIP. Allow approximately 258 MiB of temporary disk per simultaneous export. Each server accepts two at a time and closes stalled transfers after a 10-second socket write timeout. The Helm chart mounts a 600 MiB temporary volume at `/tmp`.

With two or more published revisions, choose **Compare revisions**. Use **From** and **To** to select the pair, or swap the order. **Split** shows both views. Once both models load, **Wipe** lets you drag a divider, and **Overlay** superimposes them in two colors. The model deltas show changes in measured bounds along each axis. The two panes start on the first shared model filename when possible. Select parts independently and rotate or zoom either view to inspect both at the same scale. Parts are centered individually, so their relative assembly positions are not shown.

The comparison highlights changes to declared dimensions, requirements, notes, check results and evidence. Files match by exact name and are compared by recorded SHA-256. Renames appear as a removal and an addition. The comparison does not infer geometric equivalence. Each revision's physical reports appear below the file comparison.

## Upload files or add a revision

Choose **New project** in the library or **Import project** in the sidebar. Drop individual files together or select **Choose files** several times. Review the list and remove unwanted files. Spaces in filenames become hyphens. Each upload can contain up to 100 files and 64 MiB combined.

1. Review the suggested name and ID. Enter a description, revision ID and optional comma-separated tags. List any requirements on separate lines.
2. Check the measured dimensions beside each STL or 3MF. For multiple models, **Assembly (all parts)** uses their combined bounding box in the original coordinates. Adding or removing models recalculates that size. If the parts use independent origins, pick a model under **Dimension source** or enter the overall size manually. Manual edits persist until you choose a different source.
3. Choose **Publish project** to send the files and open the saved revision. A new project requires an unused ID. For an existing project, open it and choose **Add revision**. The form starts from the current revision, including its files, name, tags, requirements and declared size. Drop a same-named file to replace it, use **Replace** to pick a replacement, or remove files you no longer need. Review the file and metadata changes before publishing. **Restore** brings back an original file. Only new and changed bytes upload. The server verifies and copies the rest, including the thumbnail if retained. **Files & provenance** links each reused file to its source revision. Earlier revisions stay available and new validation checks start as unknown.

You can publish a description or metadata change without picking files again. Changing the model set recalculates dimensions unless you explicitly chose a source. To keep an existing finished size, choose **Current revision** under **Dimension source**.

Click a filename to preview a part without changing the project size. Choose **Use these dimensions** to apply the previewed size. The form measures supported models even when the file or assembly exceeds the 50 MiB drawing limit, up to the 64 MiB upload limit. For multi-plate 3MF files, measurements include the spacing between plates. Enter the finished object's dimensions yourself if you want those instead. If any model cannot be measured, choose a working model or enter the size manually. STEP files and supporting documents can be included but do not contribute to measurements.

If another write changes the project, the browser keeps your draft. When the base revision is still current, review the draft and publish again. If someone published a newer revision, start a new draft from that revision. If the connection fails during publication, check the project history before retrying.

Browser publishing uses the existing same-origin management API. It requires HTTPS or a secure loopback context, [anonymous management](#anonymous-management-for-trusted-private-networks-only) on a trusted network, and a route that allows management requests. The browser never requests a management token. In default, bearer and proof modes choose **Prepare project** and **Prepare spec** to preview files locally and generate a spec for the CLI or agent.

The 3MF viewer handles core meshes, components and build transforms in stored or deflated packages. It also supports Production Extension assemblies such as Bambu Studio exports that store parts in separate `.model` files inside the same package. All parts must use the same units and their decompressed model XML must fit within 50 MiB combined. The reader also limits models to 400,000 stored vertices, 650,000 stored triangles and 1,000,000 triangles after placing all instances. The viewer does not fetch external geometry. Other required extensions or unusually complex documents may prevent preview. You can still store the original file.

## Inspect or restore an exported project

Choose **Import ZIP** to open a PrintBench revision export. The browser checks the flat, uncompressed format, ZIP checksums and artifact SHA-256 values against the included manifest. Verify the source separately. With browser publishing enabled, **Restore project** creates a new project from that one revision, preserving its files, metadata and published checks. Choose an unused project ID. Other revisions, print reports, annotations and recommendations are separate. For larger exports or read-only access, use the displayed spec and local CLI instructions.

## Record physical print attempts

**Print history** in the sidebar scans projects and their revisions in batches. Use **Load more reports** to continue. The success rate includes only readable reports loaded so far. Choose **Compare** on two reports to see photos, settings and feedback side by side.

In a writable library, open the revision you printed and choose **Record print** on **Overview** or **Print history**. Choose **Passed** or **Failed**, add feedback and confirm the printer, material and optional settings. The form starts with the most recent readable settings for that revision. Use **Reuse settings** to select another loaded report or **Start fresh**. **Take photo** requests the camera on supported phones. **Choose files** also accepts existing photos and supporting files. Check attachments before saving. Each saved report is permanent and visible to all library readers. Overview shows the latest physical result separately from the original published checks.

You can also use the CLI to append a report to any visible revision. The project's **Print history** tab shows 20 reports at a time, newest first. Choose **Load older reports** to continue. A damaged report appears under its ID as unreadable alongside healthy reports. Each report has its own ID and UTC recording time. Appending a report changes the project ETag while preserving the current revision, all revision manifests and their published physical checks.

For a disposable library created with the synthetic example above, run:

```sh
python3 -m printbench --data "$demo/library" record-attempt sample --revision r1 --spec examples/attempt.json
python3 -m printbench --data "$demo/library" attempts sample --revision r1
```

For your own report, adapt [examples/attempt.json](examples/attempt.json). Supply a unique `id` within that revision (1–64 lowercase letters, digits or hyphens, starting with a letter or digit), `printer`, `material`, `result` (`passed` or `failed`) and `feedback`. Optional fields are positive `layer_height_mm`, `infill_percent` from 0 to 100 and `attachments`, for example `["fit.jpg", "profile.ini"]`. For attachments, add `--source "$source"` pointing at the directory containing the files. The same safe basename rules apply, with up to 100 files and 64 MiB total per report. Photos and reports are readable by anyone with library read access. Archiving a project hides them too.

Hosted clients use a fresh project ETag from `state` and the configured management mode. For example, in bearer mode:

```sh
python3 -m printbench.client --url "$management_origin" --token-file "$protected_file" record-attempt "$project" --revision "$revision" --match "$etag" --spec "$spec" --source "$source"
python3 -m printbench.client --url "$read_origin" attempts "$project" --revision "$revision"
python3 -m printbench.client --url "$read_origin" download "$project" --revision "$revision" --attempt "$attempt" fit.jpg --output "$new_file"
```

The full `attempts` command requires every report to be readable. The hosted client limits each response to 16 MiB. For a large history or to isolate damage, run `attempts "$project" --revision "$revision" --page` with the hosted client. The response contains `reports` in newest-first order and a `before` cursor. Pass the returned ID as `--page "$before"` to read the next 20 older records. Stop at a null cursor. The corresponding read paths are `GET /api/projects/ID/revisions/REV/attempt-pages` and `…/attempt-pages/BEFORE`. An unreadable report has only its indexed ID and `unavailable: true`.

Read `GET /api/projects/ID/revisions/REV/attempts` for reports in commit order, `GET /api/projects/ID/revisions/REV/attempts/ATTEMPT` for one report, and `GET /api/projects/ID/revisions/REV/attempts/ATTEMPT/files/NAME` for a verified attachment. After an ambiguous write, inspect the exact report ID, fields and hashes before any new write. Reports cannot be overwritten. If an interrupted commit leaves an unindexed directory, PrintBench preserves its files and rejects reuse of that ID. Back up and inspect the store before deciding how to reconcile it.

## Review and verify a library

Run these read-only commands with the project and revision IDs from your library.

```sh
python3 -m printbench --data "$library" tasks
python3 -m printbench --data "$library" diff "$project" --from r1 --to r2
python3 -m printbench --data "$library" brief "$project" --revision r2
python3 -m printbench --data "$library" verify
```

The first three also work with `python3 -m printbench.client --url "$read_origin"` and return JSON for scripts and agents. `tasks` lists every outstanding check, including missing digital evidence on projects marked **Printed & Passed**. For physical triage, the latest print report takes precedence over the published check when present. An unreadable latest report needs investigation. `diff` compares declared fields, check results, evidence and file hashes. `brief` collects requirements, model pins, failed reports, the latest pass, unavailable IDs and follow-up checks. Its `model_files` list includes both STL and 3MF files. Its `evidence_files` field includes each published check’s evidence filename, byte count and SHA-256. Review the observations before attributing a failure to the design.

Run local `verify` on an idle library or restored copy. It takes a shared lock, checks every indexed revision, report and annotation including archives, hashes the files and flags unexpected entries. It never repairs or deletes anything. The command reports JSON on stdout and exits nonzero on issues, including a missing or busy library. New writers wait while verification holds the lock. Verification checks consistency with the stored manifests, so keep a separate trusted backup.

## Back up and restore

The library's `project.json` indexes, `revisions/`, `attempts/` and `annotations/` directories, manifests, and artifacts belong together. Back up the **whole library**, separately from this source checkout. Stop or otherwise quiesce all writers before copying. Use a new owned path on trusted backup storage; for example, after setting `backup_dir` to an unused absolute directory path:

```sh
mkdir -m 700 -- "$backup_dir" && cp -a -- "$library" "$backup_dir/library"
```

To verify or restore, copy the backup to a separate new directory (never on top of an active library), then use `--data` to inspect it before switching readers or writers:

```sh
mkdir -m 700 -- "$restore_dir" && cp -a -- "$backup_dir/library" "$restore_dir/library"
python3 -m printbench --data "$restore_dir/library" verify
python3 -m printbench --data "$restore_dir/library" list
python3 -m printbench --data "$restore_dir/library" get YOUR_PROJECT --revision YOUR_REVISION
```

Set `restore_dir` to an unused absolute path first. Compare the restored project/revision list and verify important downloads against their manifest hashes; `list` alone does not verify artifact bytes. Stop and inspect if copying or verification fails. Revisions are immutable through PrintBench, not protected from OS-level edits. Unindexed remnants after a crash are not published; do not remove them without inspecting and backing up the library.

## PrintBench Agent Skill

The [PrintBench Agent Skill](skills/printbench/SKILL.md) follows the [Agent Skills format](https://agentskills.io/specification). Its folder contains a standard-library HTTPS client and example project and print report files. Once installed, it needs Python 3.11+ on Linux or macOS, permission to run shell commands and access to an approved PrintBench HTTPS origin. No repository checkout, package installation or agent-specific plugin is required at runtime.

### Install

Use the complete `printbench/` folder from the skill ZIP or copy `skills/printbench/` from a reviewed checkout. Keep `SKILL.md`, `scripts/` and `assets/` together. Review the scripts and check for any existing or disabled skill of the same name before installing. Avoid overwriting an existing copy without approval.

| Agent | Installation and discovery |
| --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | Copy the folder to `~/.agents/skills/printbench/` for personal use or `.agents/skills/printbench/` in a project. Open a fresh session and invoke `$printbench`. |
| [Claude Code](https://code.claude.com/docs/en/skills) | Use `~/.claude/skills/printbench/` or the project's `.claude/skills/printbench/`. Invoke `/printbench`. |
| [Hermes](https://hermesagent.com/docs/user-guide/features/skills) | Check `hermes -p YOUR_PROFILE skills list` first. Use the intended profile's skill installation tools. For a local skill in the default profile, the usual folder is `~/.hermes/skills/printbench/`. Verify with `skill_view(name="printbench")` in that profile. |
| Other compatible agents | Import the complete folder into the host's skills directory and confirm it exposes the linked scripts and assets to the execution environment. |

For example, from the checkout root, this installs a personal copy for Codex and refuses to merge into an existing directory. Change `destination` to the appropriate path above for another agent. From an extracted ZIP, use `./printbench` as the source.

```sh
destination="$HOME/.agents/skills/printbench"
python3 -I -c 'import shutil, sys; shutil.copytree(sys.argv[1], sys.argv[2], ignore=shutil.ignore_patterns("__pycache__"))' skills/printbench "$destination"
```

For a published version that includes the complete bundle, Hermes can also install the GitHub directory with `hermes -p YOUR_PROFILE skills install whzy1314/printbench/skills/printbench`. Review the installer prompts and verify the installed version. Follow the profile's controls for updates.

### Verify and use

From any directory, set `skill` to the installed folder. Run the help check offline, then supply the approved origin for a read-only request.

```sh
skill="$HOME/.agents/skills/printbench"
python3 -I -S -B "$skill/scripts" --help
python3 -I -S -B "$skill/scripts" --url "$read_origin" tasks
```

Try asking the agent to list unfinished checks or summarize the failed prints for a specific revision. Installation grants no write access. Management operations require explicit authorization, a confirmed management origin and the configured access mode. For bearer access, give the agent the protected file path only. See [management setup](#optional-private-management-api).

### Maintain the bundle

Edit the Python sources under `printbench/` and example specs under `examples/`. Run `python3 tools/sync_skill.py` to refresh the checked-in copies. The test suite checks for drift and runs the isolated client against a disposable HTTPS server. To create a portable ZIP with a single top-level `printbench/` directory, use a new output path.

```sh
python3 tools/sync_skill.py --check --zip dist/printbench.zip
```

## Software releases

Check **Settings** for the application version and, on CI images, the first seven characters of the build commit. Run `python3 -m printbench --version` for the local app. Version numbers are independent of revision IDs and tags in your 3D project library.

### Choosing a version

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) in commit subjects. For a squash merge, put the prefix in the final squash subject. For an ordinary merge, the original commits count too. Preview the result for committed changes in a full checkout with `python3 tools/version.py`.

| Commit or footer | Change from 0.6.0 |
| --- | --- |
| `fix(viewer): align pin markers` | Patch → 0.6.1 |
| `feat: compare print settings` | Minor → 0.7.0 |
| `feat(api)!: remove a field` or a `BREAKING CHANGE:` footer | Major → 1.0.0 |
| `docs:`, `test:`, `ci:`, `chore:` or an unrecognized subject without a breaking change or chart change | Stays at 0.6.0 |

CI looks at all commits since the mainline commit used for the latest reachable release tag. The highest applicable change wins once. A breaking change takes precedence even before 1.0. An explicit app version above the last release already accounts for that merge.

PrintBench ships one chart per software release. Helm [identifies a package by its name and version](https://helm.sh/docs/topics/charts/#charts-and-versioning). A change under `charts/printbench/` triggers at least a patch release even without a conventional prefix. Use `feat(chart):` for new capabilities and `feat(chart)!:` for incompatible chart changes. The app, skill, image version label, Helm `version` and `appVersion` advance together. An unrelated documentation or CI merge only changes the build SHA.

### How CI tags a release

1. CI checks out the exact commit merged into `main` and reads the existing `vX.Y.Z` tags. If the source already declares the new version, CI tests that commit directly. Otherwise it creates a detached child commit that updates just the app and skill versions, Helm metadata and release notes.
2. A separate job reproduces the tested commit and checks the SHA. It creates the new `vX.Y.Z` tag without moving `main` or overwriting any tag. The workflow token needs permission to create tags and advance `deploy/image`. Branch protection on `main` stays in effect.
3. The publisher independently reproduces the source from the triggering commit before building the image. A later non-release build can still need the current version stamped into its files. CI retains that build under `build/<main-sha>` and leaves the existing version tag alone.
4. After image verification, CI advances the [deployment pointer](#publish-to-ghcr) if the triggering commit is still current. [GitHub's workflow token rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) prevent these pushes from starting another build.

For example, a fix after 0.6.0 can produce `v0.6.1` while the version files on `main` still say 0.6.0. Use the release tag to package the chart or skill. Use the deployed `sourceSha` to reproduce the exact running build. A full checkout with `git fetch --tags` is required to preview the next version.

To prepare a specific release in a PR, set `__version__` in `printbench/__init__.py`, run `python3 tools/sync_skill.py`, match both `version` and `appVersion` in `charts/printbench/Chart.yaml`, and write `releases/vX.Y.Z.md`. CI will tag this version without another bump.

### Publishing downloadable packages

[GitHub Releases](https://github.com/whzy1314/printbench/releases) is a separate publishing step. After the main build passes, use a clean checkout of the CI-created tag with Helm, Python, shasum and the GitHub CLI installed.

```sh
set -e
tag=v$(python3 -c 'from printbench import __version__; print(__version__)')
test "$(git rev-parse HEAD)" = "$(git rev-parse "$tag^{commit}")"
out=$(mktemp -d)/assets
tools/package_release.sh "$tag" "$out"
gh release create "$tag" --verify-tag --title "PrintBench $tag" \
  --notes-file "releases/$tag.md" "$out"/*
```

## Updating the bundled renderer

Only maintainers updating Three.js need to regenerate `web/three.mjs`. The following commands reproduce the checked-in module. Keep the version and MIT notice in `web/licenses.txt` in sync.

```sh
deps=$(mktemp -d) || exit 1
out="$PWD/web/three.mjs"
(
  set -e
  cd "$deps"
  npm install --ignore-scripts --no-save three@0.188.0 esbuild@0.27.7
  echo 'export {AmbientLight, BufferAttribute, BufferGeometry, DirectionalLight, DoubleSide, Group, Mesh,
    MeshBasicMaterial, MeshPhongMaterial, OrthographicCamera, Ray, Scene, SRGBColorSpace, Vector3, WebGLRenderer} from "three"' > exports.js
  node_modules/.bin/esbuild exports.js --bundle --format=esm --minify --outfile="$out" \
    --banner:js="// Three.js 0.188.0 (MIT). See licenses.txt."
)
```

## Tests

The Test PrintBench workflow runs the Python, Node, Chromium and Helm suites on Linux for pushes and pull requests.

```sh
python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
node --check web/app.js
python3 -m compileall -q printbench
```

Node.js 22 is sufficient for these checks; it is not a runtime dependency. Tests use temporary files and ephemeral loopback ports, not the default library.

The optional Chromium integration test exercises the real local CLI and HTTP server using a disposable library. Install its test-only dependencies outside the checkout:

```sh
deps=$(mktemp -d) || exit 1
npm install --prefix "$deps" playwright@1.61.0
"$deps/node_modules/.bin/playwright" install chromium
NODE_PATH="$deps/node_modules" node --test tests/browser/*.test.cjs
```
