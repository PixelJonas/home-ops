---
paths:
  - "components-apps/gitea/gitea-actions-chart-app.yaml"
  - "components-apps/gitea-runners-sakaar/**"
---

# Gitea Actions runners

Workflow side (which label to pick, mise-action, cache, required checks): `~/projects/infra-ops/.claude/rules/gitea-actions.md`.

## Pools

- **altus**: ns `gitea`, chart `actions`, 3 replicas, runner 5.2.3 (the chart's default image). Labels `ubuntu-*` and `altus`.
- **altus-artifactbuddy**: ns `gitea`, chart `actions` as release `gitea-actions-artifactbuddy`, 1 replica with `capacity: 1`, label `altus-artifactbuddy` only, registered at repo level to `jonas/artifactbuddy` (artifactbuddy #106). Its CI runs queue here one at a time: two browser suites side by side failed both runs, and a Gitea 1.27 concurrency group cancels pending runs instead of queueing them.
  - Token: Secret `gitea-actions-artifactbuddy-runner-token`, written by `bootstrap-job.yaml` from `POST /repos/jonas/artifactbuddy/actions/runners/registration-token`. Check it registered: `GET /repos/jonas/artifactbuddy/actions/runners` (the instance pool isn't listed there).
  - Pod layout copies the altus pool's (dind, socket dir, flags, prune sidecar); a change to one belongs in both files.
  - While it is down, artifactbuddy's jobs wait (Gitea abandons a waiting job after 24 h); no other runner takes them.
- **sakaar**: ns `gitea-runners` (`components-apps/gitea-runners-sakaar`), 2 replicas (4 saturated sakaar's CPU, 2026-12-05), runner 5.4.1, polls every 1-2 s. Labels `ubuntu-*` and `sakaar`; heavy jobs say `runs-on: sakaar` so they never run on altus.
  - Job containers get no Docker socket (`container.docker_host: "-"`), and a NetworkPolicy blocks private ranges. Anything needing `docker` (image builds, registry pushes) runs on altus.
  - It reaches Gitea over the tailnet since 2026-12-06: the egress Service `gitea-runners/gitea` (ProxyGroup `gitea-egress`) to `gitea/gitea-actions-tailnet` on altus, plain HTTP on 3000. Cloudflare challenged every artifact chunk upload (Bot Fight Mode, inferred).
    - The address is the registered one in `/data/.runner`, edited by hand; `/data/.runner.public.bak` holds the public one. `giteaRootURL` stays public, so a fresh registration lands back on Cloudflare and needs the same edit.
    - Runner 5.4.1 takes `github.server_url` and `api_url` from that address too: checkout, API calls, artifacts and the runner protocol all use the relay. Only `uses:` actions (github.com) and images skip it.
    - All tailnet traffic from sakaar goes over a DERP relay (no UDP through the Robot firewall), about 1.3 MB/s. Keep big uploads off sakaar.
    - Plan, measurements and rollback: infra-ops `docs/agents/sakaar-gitea-direct-plan-2026-12-06.md`.
- Gitea gives a job to the first runner that polls. Preference comes only from `fetch_interval` (sakaar short, altus long from phase B).
- A non-empty `runner.labels` in the runner config replaces the registration's labels on every start.

## dind

- **Mount the whole socket dir** (`DOCKER_HOST=unix:///docker-sock/docker.sock`, #620), not the chart's `subPath` socket. With the `subPath` mount, a dind-only restart left the runner on a dead socket: every job failed in 0s with `Cannot connect to the Docker daemon at unix:///var/run/docker.sock`, while dind was healthy and the pod `2/2 Ready`.
  - Tell: runner `startedAt` older than dind's "API listen" log. dind restarts show under `initContainerStatuses`.
  - Stopgap: `oc delete pod -n gitea gitea-actions-app-runner-N` (the registration on the PVC survives).
  - The runner image has no `docker`/`curl`/unix-socket `nc`, so `oc exec ... docker info` isn't a valid check.
  - The chart's dind `test -S` probe (1s) isn't configurable via values.
- **altus runner storage** (#1009/#1012, 2026-10-21): dind `/var/lib/docker` is a per-pod 250Gi generic ephemeral volume on `lvms-vg1`, NOT node root. The altus root SSD also holds etcd, and the old emptyDir + `vfs` store at ~130G/runner stalled etcd. Keep it off emptyDir and `vfs`.
  - Driver is `overlay2` (xfs, d_type ok). The MTU flags are still required and verified with overlay2.
  - A `docker-prune` sidecar prunes unused objects daily (>7d) or at ≥70 % full (>24h).
- dockerd `--dns-opt=ndots:1` fixes musl/Alpine DNS failures in dind (#625).
