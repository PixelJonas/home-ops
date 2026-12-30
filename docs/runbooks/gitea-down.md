# Gitea is down, or its mirror is stuck

home-ops and private-ops live on Gitea (`jonas/home-ops`, `jonas/private-ops`).
Gitea pushes every branch to the GitHub copies on each commit and every 10
minutes, and Argo CD on both clusters reads GitHub. So the clusters keep
running and syncing without Gitea; only new changes need another way in.

In the clones, `origin` is Gitea and `github` is the copy. Never commit to
GitHub while Gitea is up.

## A change has to go out while Gitea is down

1. Work from what the clusters run, and check it locally (no CI on GitHub):

   ```bash
   git fetch github && git switch -c emergency/<what> github/main
   # edit, commit
   VERIFY_BASE=github/main mise run verify
   git push github HEAD:main
   ```

2. Argo CD picks it up on its next refresh, like any merge.
3. **First thing once Gitea is back**, before anyone merges there:

   ```bash
   git fetch origin && git fetch github
   git push origin github/main:main
   ```

   If that is refused because Gitea's `main` moved on, merge `github/main` into
   it on a branch and open a PR.

What happens in between:

- **home-ops:** GitHub refuses force-pushes to `main`, so the returning mirror
  can't overwrite the emergency commit. Its sync fails until step 3 is done.
- **private-ops:** GitHub offers no branch protection for it. The mirror
  replaces `main` within 10 minutes of Gitea's return and Argo CD goes back to
  the old state until step 3. The commit is still in your clone.

## The mirror is stuck

Wong's main-red watch posts when a sync failed or none ran for 45 minutes.
Merges on Gitea then don't reach the clusters.

```bash
tea api repos/jonas/<repo>/push_mirrors | jq '.[]|{last_update,last_error}'
tea api -X POST repos/jonas/<repo>/push_mirrors-sync
```

- `main` rejected as non-fast-forward: someone committed on GitHub, do step 3.
- Keep auto-merge and Actions off on both GitHub copies: when the required
  checks were dropped there, queued Renovate PRs merged at once and put
  GitHub's `main` ahead of Gitea's.
- Authentication failed: the token is gone. It is a fine-grained GitHub token
  for exactly these two repos (Contents and Workflows: write), kept in OpenBao
  `kv-root/github/takeover`, field `ops_mirror_pat` (takeover level: no app or
  agent policy names it). After replacing it there, delete the
  push mirror in Gitea and create it again with the new token.
- Until it works again, `git push github origin/main:main` from a clone deploys
  what is merged.
