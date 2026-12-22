---
paths:
  - "components-apps/gitea/gitea-actions-chart-app.yaml"
  - "components-apps/gitea-runners-sakaar/**"
---

# Gitea Actions runners

Workflow side (labels, mise-action, cache, required checks): `~/projects/infra-ops/.claude/rules/gitea-actions.md`.

- **altus** (ns `gitea`, chart `actions`): labels `ubuntu-*`, `altus`; the only pool with Docker. **altus-artifactbuddy**: capacity 1, label `altus-artifactbuddy`, registered to `jonas/artifactbuddy` only; its pod layout copies the altus pool's, so change both files together.
- **sakaar** (ns `gitea-runners`): labels `ubuntu-*`, `sakaar`; no Docker socket, NetworkPolicy blocks private ranges. It reaches Gitea over a tailnet relay (DERP, ~1.3 MB/s): keep big uploads off sakaar. The relay address is hand-edited in `/data/.runner`; a fresh registration lands back on Cloudflare and needs the same edit. Plan: infra-ops `docs/agents/sakaar-gitea-direct-plan-2026-12-06.md`.
- A non-empty `runner.labels` replaces the registration's labels on every start. Preference between pools comes only from `fetch_interval`.
- **Mount the whole dind socket dir** (`DOCKER_HOST=unix:///docker-sock/docker.sock`), never the `subPath` socket (a dind restart leaves the runner on a dead socket; jobs fail in 0 s). Stopgap: delete the runner pod.
- **altus dind storage stays off node root and off `vfs`**: per-pod ephemeral volume on `lvms-vg1` (the root SSD holds etcd). dockerd needs the MTU flags and `--dns-opt=ndots:1`.
