# What Solo assumes about the Mirror Node

This inventory lists the chart values, environment, ports, paths and health signals Solo sets or reads when the
`mirror-node` lane deploys a candidate. These are the things a Mirror Node change can break by accident. The Mirror
Node team must review it before caller adoption. Sources are `path:line` at Solo commit
`74ff6409cd8159e7a3a23c6cf566fb6d661e5529`; `MN` is `src/commands/mirror-node.ts`.

## Chart and images

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Chart | Solo installs chart `hedera-mirror` as release `mirror-1`. A `--mirror-node-chart-dir X` installs `X/hedera-mirror`, after a dependency update. | `src/core/constants.ts:152`; MN:1202-1207; `src/core/chart-manager.ts:386` |
| Base values | `resources/mirror-node-values.yaml` is applied first. It turns `graphql` and `rosetta` off, keeps `monitor` off, sets probe periods and failure thresholds, and sets memory limits per module. | MN:2021; `resources/mirror-node-values.yaml:8-20,31-51` |
| Hikari pools | One-shot adds `resources/mirror-node-hikari-limits.yaml`, which sets `<module>.config.spring.datasource.hikari.*`. | `resources/mirror-node-hikari-limits.yaml:1-32` |
| Module images | `--component-image` is a prefix. Solo appends `-importer`, `-grpc`, `-rest`, `-rest-java` (chart key `restjava`), `-web3` and `-monitor`. The pinger is not in this map. | `src/commands/mirror-node-module-images.ts:19-26` |
| Image values | Solo sets `<key>.image.registry`, `.repository` and `.tag`. With an archive it also sets `.pullPolicy: Never` for every module. | MN:718-741 |
| Version string | `--mirror-node-version` (the candidate version) is the Helm `--version` and passes the compatibility gate. Without a checkout chart it also selects the release-tagged init script. | MN:709-713, 920-930; `src/core/shared-resources/postgres.ts:115-137` |
| Pinger and monitor | The falcon `mirrorNode` section `--pinger: false` sets `monitor.enabled=false` and `pinger.enabled=false`. | MN:2117-2120 |
| Realm and shard | Solo sets `<module>.config.hiero.mirror.common.{realm,shard}`. | MN:2032-2037 |
| Address book | `importer.addressBook` is a base64 address book that Solo builds. | MN:1519-1522 |

## Database and cache

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Shared database | `stackgres.enabled=false` and `postgresql.enabled=false`. `db.name=mirror_node`. `db.host` is `solo-shared-resources-postgres.<namespace>.svc.cluster.local`. | MN:810-814, 847 |
| Init script | Solo creates the database with `importer/src/main/resources/db/scripts/init.sh`. When `--mirror-node-chart-dir` is a checkout's `charts` folder, Solo reads the checkout's own script next to it; otherwise it downloads the script from GitHub at tag `v<mirror-node-version>`. Either way it rewrites each `create role X;` line to be idempotent and runs the result in the shared Postgres pod, with each module's database user and password exported. | `src/core/shared-resources/postgres.ts`, `resolveMirrorNodeInitScript` and `initializeMirrorNode`; `src/core/templates.ts` |
| Users and secret | Database users `mirror_importer`, `mirror_rest`, `mirror_rest_java`, `mirror_grpc` and `mirror_web3`. Passwords come from the chart's `mirror-passwords` secret keys `HIERO_MIRROR_<MODULE>_DB_PASSWORD`. | `src/core/mirror-node-resource-names.ts:26-37`; `src/core/shared-resources/postgres.ts:160-185` |
| Prime install | Before the database exists, Solo installs the chart with every module disabled, only to render `mirror-passwords`. | MN:1433-1487 |
| Redis | `redis.enabled=false`. `redis.host`, `redis.port` and `redis.auth.password` come from Solo's shared Redis. | MN:1269-1284 |
| Prefixes | The env prefix is `HIERO` and the config namespace is `hiero`. | MN:259-260 |

## Record-stream ingestion (RECORD mode)

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Stream mode | Without a block node the consensus node writes record streams, and MinIO and the uploader stay on. | `src/core/helpers.ts:64-84`; `src/commands/network.ts:1125-1145` |
| Bucket | `importer.config.hiero.mirror.importer.downloader.bucketName: solo-streams`, `network: other`, `startDate` at the epoch, sidecar parsing on. | `resources/mirror-node-values.yaml:61-79` |
| Credentials | With MinIO, Solo sets no `HIERO_MIRROR_IMPORTER_DOWNLOADER_*` env. The importer reads the endpoint and keys through `envFrom` from the `uploader-mirror-secrets` secret. | MN:760-766; `resources/mirror-node-values.yaml:52-58` |
| No block node | Block-node integration values are empty: no `blocknode` profile and record download stays on. | MN:465-468 |

## Ports, routes and readiness

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Host port | The mirror ingress controller (haproxy) is a NodePort 30003, which Kind maps to host `127.0.0.1:38081`. | `resources/one-shot/mirror-ingress-controller-nodeport-values.yaml:7-21`; `resources/templates/small-memory/kind-config.yaml:37-42` |
| Ingress rules | Solo patches every `mirror-1*` ingress to class `mirror-ingress-class` with path type `prefix`. It then sets path type `regex` on `mirror-1-restjava` and `mirror-1-web3`. A missing ingress is skipped silently. The chart's own rules route each path. | MN:1103-1129 |
| gRPC | The gRPC ingress uses `backend-protocol: h2`. Solo never addresses port 5600; the kit port-forwards to the chart's `grpc` service port. | `resources/mirror-node-values.yaml:84-86` |
| Explorer | Explorer proxies `/api` through the mirror ingress controller whenever its service exists, which is always the case in one-shot. | `src/commands/explorer.ts:318-349` |
| Schema readiness | Solo treats a Ready importer pod (`component=importer`, `instance=mirror-1`) as "migrations done". | MN:1578-1628 |
| Pod readiness | Solo waits for every pod of the release to be Ready, by `app.kubernetes.io/component` and `name`. It never polls an HTTP health endpoint. | MN:1707-1809 |

## Version gates

| Gate | Effect | Source |
| --- | --- | --- |
| SHA-256 hashing | A consensus node `>= v0.79.0` requires a Mirror Node `>= v0.166.0-0`. The gate is checked against the candidate version. | `src/business/compatibility/component-compatibility.ts:69-76`; `version.ts:140` |
| Memory enhancements | Below `0.152.0` Solo switches to `gcr.io` images, the older memory limits and the monitor in place of the pinger. | `version.ts:99`; `src/commands/mirror-node.ts`, `addMirrorNodeMemoryOverrides` |
| JVM candidate | A `--component-image` of the JVM build (`gcr.io/mirrornode/hedera-mirror-<module>`, from `dockerBuild`) gets Solo's JVM memory limits at any version: importer 2000Mi, grpc and web3 1000Mi, rest-java 500Mi, rest 200Mi. Any other image gets the native limits from the base values. | `src/core/constants.ts:311-321`; `src/commands/mirror-node-module-images.ts`, `isJvmBuild` |
| Block-node endpoints | `0.157.0-0` selects the block-node config shape. It has no effect in RECORD mode. | MN:261, 545-547 |

## Checkout layout

The lane passes the checkout's `charts` folder, so the database init script is read from
`<checkout>/importer/src/main/resources/db/scripts/init.sh` at the candidate's own commit. Moving that file, changing
the environment variables it reads, or changing the `create role <name>[ in role <name>];` line format breaks the
deploy before any module starts.
