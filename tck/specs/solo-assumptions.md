# Solo assumptions exercised by the solo lane

Every lane drives Solo through the same CLI surface, so a Solo change that breaks one of these rows breaks every
pinned kit, not only this lane. This inventory is what the solo lane protects. It lists what the kit calls and
reads, not the whole CLI.

| Surface | Kit assumption | Where the kit relies on it |
| --- | --- | --- |
| Package | `@hiero-ledger/solo` installs from its `npm pack` tarball with `npm install`, exposes a `solo` binary, and resolves `@hiero-ledger/sdk` from its own installation for both `require` and `import`. | `Packages.install`, `Packages.soloIdentity`, `Packages.sdk` (P3) |
| Isolation | `SOLO_HOME` relocates Solo's home, and logs are written to `$SOLO_HOME/logs/*.log`. `KUBECONFIG` selects the cluster. | `run.mjs` environment; collected `solo-logs/` |
| Deploy | `one-shot falcon deploy` accepts `--values-file`, `--deployment`, `--namespace`, `--deploy-explorer`, `--deploy-relay`, `--metrics-server`, `--quiet-mode`, `--consensus-node-version` and `--mirror-node-version`, and creates the Kind cluster `solo-cluster` when none exists. | P2 |
| Falcon sections | The values file's `mirrorNode` section takes `--pinger: false`, and companion sections take the flags in the README's companion table. | `Companions.falcon` |
| Rejected input | A rejected input exits with 2 (Solo 0.98.0 and later). | `Contract.classifyDeploy` |
| Endpoints | One-shot exposes consensus gRPC at `127.0.0.1:35211` for account `0.0.3`, Mirror REST at `127.0.0.1:38081`, and Explorer at `127.0.0.1:38080`. The preflight also requires ports 37546 and 30004 to be free. | P5, P6, preflight port checks |
| Chart record | The deployment's remote-config ConfigMap records chart and component versions as `<name>: <version>` lines. | `tck-result.json` `observed.soloConfiguration` |
| Accounts | `ledger account create --deployment <name> --hbar-amount <n>` prints the new `"accountId"` as JSON. `ledger account update --deployment <name> --account-id <id> --ed25519-private-key <DER>` installs that key. | P7 |
| Diagnostics and teardown | `deployment diagnostics all --deployment <name>` and `one-shot falcon destroy --deployment <name> --quiet-mode` run after a failure and at cleanup. | Cleanup; failure diagnostics |
| Kind configuration | The package ships `resources/kind-config.yaml`. | Local `--cluster-name` runs only |
