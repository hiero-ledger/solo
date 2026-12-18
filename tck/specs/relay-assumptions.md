# What Solo assumes about the Relay

This inventory lists the chart values, environment, ports, paths and health signals Solo sets or reads when the
`relay` lane deploys a candidate. These are the things a Relay change can break by accident. The Relay team must
review it before caller adoption. Sources are `path:line` at Solo commit
`a87f29dbc777bccac5f6806d6eba11ef98b83739`; `RL` is `src/commands/relay.ts` and `OS` is
`src/commands/one-shot/orchestrator/deploy/default-one-shot-deploy-orchestrator.ts`.

## Chart and images

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Chart | Solo installs chart `hedera-json-rpc` as release `relay-1`. A `--relay-chart-dir X` installs `X/hedera-json-rpc` with `helm dependency update` and no `--version`; without it Solo installs the published chart at `--version <relay-version>`. | `src/core/constants.ts:149-150`; RL:511, 555-566; `src/integration/helm/model/chart.ts:25` |
| Subcharts | The umbrella's `relay` and `ws` aliases are the HTTP relay and the WebSocket server. Solo writes values under both keys and sets umbrella `nameOverride` to the release name. The dependency update also resolves the umbrella's `redis` dependency, which Solo keeps disabled. | RL:300-305; `resources/relay-values.yaml:1,40-41` |
| Base values | `resources/relay-values.yaml` is applied first. It enables `ws`, sets relay and ws config (no workers pool, no Redis, small caches, mirror keep-alive off), probe timings, and `relay` CPU and memory. It sets no `ws` resources, so the chart's defaults apply. | RL:56, 301; `resources/relay-values.yaml:1-56` |
| Record source | `relay.config.GET_RECORD_DEFAULT_TO_CONSENSUS_NODE: true`: after submitting, the relay reads the record from the consensus node, not the mirror. | `resources/relay-values.yaml:12` |
| Image | `--component-image` is one reference. Solo sets `relay.image.{registry,repository,tag}` and `ws.image.{registry,repository,tag}` to it, so both workloads run the same image. With an archive it also sets `pullPolicy: Never` on both. | RL:317-330 |
| Image load | With an archive Solo validates it holds `--component-image` and `kind load`s it before installing the chart. | RL:553; `src/commands/base.ts:388-414` |
| Version string | `--relay-version` is checked as semver and recorded in remote config. With a chart folder it is not passed to Helm. A version whose `major.minor.patch` is at least `0.78.0` (pre-release ignored) selects the operator-secret path below. | RL:192, 311-315, 439-452, 576-596 |
| Replicas | `--replica-count` defaults to 1, so Solo sets `relay.replicaCount` and `ws.replicaCount` to 1. | `src/commands/flags.ts:883`; RL:333-335 |
| Image cache | The one-shot image cache pulls `ghcr.io/hiero-ledger/hiero-json-rpc-relay:<relay-version>` from its published manifest; a version the manifest does not list is skipped, not fetched. | `resources/config/solo-cache-images-target.yaml:56-57`; `src/integration/cache/impl/image-cache-handler.ts:141` |

## Network wiring

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Consensus nodes | `relay.config.HEDERA_NETWORK` and `ws.config.HEDERA_NETWORK` are a JSON map from `<haproxy address>:<grpc port>` to node account ID, for example `{"10.96.1.2:50211":"0.0.3"}`. The address is the node's HAProxy load balancer IP if it has one, else its ClusterIP. | RL:359-363, 469-499 |
| Mirror REST | `relay.config.MIRROR_NODE_URL` and `ws.config.MIRROR_NODE_URL` are the mirror ingress controller, `http://<controller>.<namespace>.svc.cluster.local`, on port 80 through the Mirror Node chart's ingress routes. | RL:294-297, 303-305; `src/core/templates.ts:78` |
| Mirror web3 | `relay.config.MIRROR_NODE_URL_WEB3` is the web3 service, `http://mirror-1-web3.<namespace>.svc.cluster.local`. Solo sets no web3 URL for `ws`. | RL:298, 304; `src/core/templates.ts:99` |
| Chain ID | `relay.config.CHAIN_ID` and `ws.config.CHAIN_ID` are the decimal chain ID the consensus node uses, 298 unless overridden. One-shot rejects a `relayNode` chain ID that disagrees with the network's. | RL:307-309; `src/commands/flags.ts:985`; OS:1376-1388 |
| Ordering | One-shot deploys the Relay only after the Mirror Node is deployed and the consensus nodes have started. | OS:714-728 |

## Operator credentials

| Surface | Solo assumption | Source |
| --- | --- | --- |
| Account | The operator is Solo's operator account (`0.0.2` by default). Its key comes from the namespace secret labelled `solo.hedera.com/account-id=<id>`, else Solo's default operator key. | RL:379-409 |
| Secret (`>= 0.78.0`) | Solo writes secret `relay-1-operator` with keys `OPERATOR_ID_MAIN` and `OPERATOR_KEY_MAIN`, and sets `relay.existingSecret` and `ws.existingSecret` to it. | RL:192, 341-342, 415-433, 515 |
| Values (`< 0.78.0`) | Solo sets `relay.config.OPERATOR_ID_MAIN`, `OPERATOR_KEY_MAIN` and the `ws` equivalents instead. | RL:343-353 |

## Ports, routes and readiness

| Surface | Solo assumption | Source |
| --- | --- | --- |
| HTTP port | The relay container serves JSON-RPC on port 7546. | `src/core/constants.ts:579` |
| Host port | Only in a Kind cluster one-shot created does it create service `one-shot-relay-nodeport`, NodePort 30006 on pod port 7546, which Kind maps to host `127.0.0.1:37546`. In any other cluster, such as the kit's, `relay add` keeps its persistent port-forward of the first `relay` pod to `127.0.0.1:37546` (`JSON_RPC_RELAY_LOCAL_PORT`). The lane uses neither: the kit forwards its own port to the chart's `jsonrpcrelay` service port. | `src/core/constants.ts:346-347,580`; OS:205-207, 1071-1149; DA:394-398; `src/commands/relay.ts:675-725` |
| WebSocket | Solo never addresses the `ws` service or port 8546; the kit port-forwards to the chart's `websocket` service port. | — |
| Pod selection | Solo finds relay pods by `app.kubernetes.io/instance=relay-<id>` and `app.kubernetes.io/name=relay`. The `ws` pods (`name=ws`) are not selected. | `src/core/templates.ts:531-535` |
| Readiness | Solo waits for the `relay` pods to be Running, then Ready (up to 900 one-second attempts each). It never waits for `ws` and never polls an HTTP health endpoint; the chart's `/health/readiness` and `/health/liveness` probes decide readiness, with Solo's timings. | RL:609-651; `src/core/constants.ts:543-544`; `resources/relay-values.yaml:19-32,55-56` |

## Version gates

| Gate | Effect | Source |
| --- | --- | --- |
| Compatibility | The Relay version takes part in Solo's component tuple, but no rule constrains it. | `src/business/compatibility/component-compatibility.ts:111,119` |
| Operator secret | `0.78.0` selects the secret path above. | RL:192 |

## Checkout layout

The lane passes the checkout's `charts` folder. Solo installs `charts/hedera-json-rpc`, whose `relay` and `ws`
subcharts it reaches through `file://../hedera-json-rpc-relay` and `file://../hedera-json-rpc-relay-websocket`.
Renaming either subchart folder or alias, removing the `ws` subchart, or changing the `relay.*`, `ws.*`,
`existingSecret`, `config.*` or `image.*` value keys Solo sets breaks the deploy or the lane's identity check. The
dependency update also needs the umbrella's other dependencies reachable, including the disabled `redis` from
`charts.bitnami.com`.
