# What the kit assumes of Solo

In the `solo` lane Solo is the candidate, so this inventory lists the Solo interfaces the kit relies on: the contract
a Solo change must keep, or change together with a verified kit release and a transition (design §13). The kit uses
Solo only through its npm package and CLI; it imports nothing from Solo's `src/`.

| Surface | Kit assumption | Observable check |
| --- | --- | --- |
| Package | `npm pack` produces one `@hiero-ledger/solo` tarball that installs with `npm install`, provides the `solo` binary and resolves one `@hiero-ledger/sdk` for both `require` and `import`. | Lock integrity and SDK resolution (P3). |
| Isolation | Solo keeps its state under `SOLO_HOME` and uses the cluster in `KUBECONFIG`, both of which the kit sets per run. | Every run starts from an empty home and kubeconfig. |
| Deploy | `one-shot falcon deploy` takes `--values-file`, `--deployment`, `--namespace`, `--deploy-explorer`, `--deploy-relay`, `--metrics-server` and `--quiet-mode`, and a values file with a `mirrorNode` section that sets `--pinger false`. It creates the Kind cluster and returns zero once deployed. | P2. |
| Rejected input | A rejected input exits with 2 (#6415). | Deploy attribution. |
| Ports | One-shot exposes consensus gRPC on `127.0.0.1:35211` for node account `0.0.3` and Mirror REST on `127.0.0.1:38081`. | P5, P6 and P8 reach the network only there. |
| Accounts | `ledger account create --deployment <name> --hbar-amount <n>` prints the new account as JSON with an `accountId` field. `ledger account update --account-id <id> --ed25519-private-key <DER>` installs that key. | P7. |
| Configuration | Solo records the deployed chart versions in a ConfigMap whose name contains `remote-config`. | `observed.soloConfiguration` in the result. |
| Diagnostics and cleanup | `deployment diagnostics all --deployment <name>` and `one-shot falcon destroy --deployment <name> --quiet-mode` work on a deployment the kit made. | Collected logs and the cleanup record. |

A change to any of these surfaces turns the released-kit check red until a kit release that knows the new interface
is verified and pinned.
