---
paths:
  - "components-apps/gitea/gitea-actions-chart-app.yaml"
  - "components-apps/gitea-runners-sakaar/**"
---

# Gitea Actions runners

Workflow side (labels, mise-action, cache, required checks): `~/projects/infra-ops/.claude/rules/gitea-actions.md`.

- **altus** (ns `gitea`, chart `actions`): labels `ubuntu-*`, `altus`; the only pool with Docker. **altus-artifactbuddy**: capacity 1, label `altus-artifactbuddy`, registered to `jonas/artifactbuddy` only; its pod layout copies the altus pool's, so change both files together.
- **sakaar** (ns `gitea-runners`): labels `ubuntu-*`, `sakaar`; no Docker socket, NetworkPolicy blocks private ranges. It reaches Gitea over a tailnet relay (DERP, ~1.3 MB/s) at `https://gitea-actions-https.<tailnet>.ts.net` (altus' Tailscale Ingress, TLS 1.3 with X25519MLKEM768): keep big uploads off sakaar. The address sits in `/data/.runner` and in `giteaRootURL`, so a fresh registration lands on it too. Only sakaar's cluster DNS resolves that name (single-name forward zone to the operator's nameserver). Plan: infra-ops `docs/agents/sakaar-gitea-direct-plan-2026-12-06.md`.
- A non-empty `runner.labels` replaces the registration's labels on every start. Preference between pools comes only from `fetch_interval`.
- **Mount the whole dind socket dir** (`DOCKER_HOST=unix:///docker-sock/docker.sock`), never the `subPath` socket (a dind restart leaves the runner on a dead socket; jobs fail in 0 s). Stopgap: delete the runner pod.
- **altus dind storage stays off node root and off `vfs`**: per-pod ephemeral volume on `lvms-vg1` (the root SSD holds etcd). dockerd needs the MTU flags and `--dns-opt=ndots:1`.
- **sakaar runners idle with `deadline_exceeded`**: check altus' `ts-gitea-actions-https-*` Ingress proxy (ns `tailscale`) first, not the runners or sakaar's `gitea-egress`. On 2026-12-19 a tailscale-operator update left the then plain-HTTP proxy without a pod for 3 h (SCC on the per-proxy ServiceAccount, fixed by #1801); runners reconnect within seconds once it is Ready.
- **Daily prune** (`docker-prune` sidecar, all three pools): `until=168h` compares image creation time, so it skips images labelled `ci.prune.keep` (the infra-ops ci-tools job image); the ≥70 %-full prune ignores the label.
- **`runner-images:ubuntu-latest` stays without `ci.prune.keep` on purpose**: the runners only pull missing images, so the daily 168h prune is what refreshes it (it's never more than ~8 days behind upstream, which rebuilds about weekly). A re-pull costs ~680 MB from docker.gitea.com: 25-33 s on altus, ~60 s on sakaar (measured 2026-12-23).
