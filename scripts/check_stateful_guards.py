#!/usr/bin/env python3
"""Argo prune/delete guards on objects that own persistent data (D8).

    check_stateful_guards.py --target DIR [--repo-root DIR] [--optout FILE]
                             [--repo-url URL] [--record FILE] [--strict]
                             < objects.jsonl
    check_stateful_guards.py --summary [--repo-root DIR] [--optout FILE]
                             [--targets FILE] [--strict] RECORD...

The rule: every rendered object that owns persistent data carries
`argocd.argoproj.io/sync-options` with both `Prune=false` and `Delete=false`,
unless .github/stateful-guard-optout.txt lists it with a reason. Prune=false
stops a rename, refactor or move between apps from pruning it; Delete=false
stops an app deletion (every wrapper app has the cascade finalizer).
`Replace=true` and `Force=true` (delete + recreate) are banned on them.

"Owns persistent data":
  - PersistentVolumeClaim, cdi.kubevirt.io DataVolume, postgresql.cnpg.io
    Cluster, kubevirt.io VirtualMachine with spec.dataVolumeTemplates;
  - every PVC a helm-source Application's inline values create: app-template
    persistence.<key> (PVC type, no existingClaim), gitea persistence,
    nextcloud persistence and persistence.nextcloudData. The guard goes in
    the item's `annotations`. Another chart with a `persistence` block is
    reported as an unknown chart (add a mapping below or an opt-out);
  - the Namespace those land in, when the same render holds that Namespace
    (deleting a namespace deletes everything in it, whatever their own
    annotations say).
Exempt by kind: StatefulSet volumeClaimTemplates, VolSync objects and their
caches, static PersistentVolumes.

Also reported: app-level `Replace=true` on an Application, and an
Application `source.path` in this repo that does not exist.

Per-target mode reads one render as JSON objects, one per line, with each
Application's inline helm values already parsed (scripts/validate_manifests.sh
pipes the render through yq). --record writes the matched opt-outs, the Argo
source paths and the finding count for --summary, which reports opt-outs that
matched nothing (stale) and Argo source paths that are not build targets
(their own render is checked only by the nightly --all run).

Without --strict, findings are printed and the exit status is 0; --strict
makes findings exit 1. Exit 2 = bad usage or unreadable input.
validate_manifests.sh passes --strict unless the repo carries the marker
file .github/stateful-guards-report-only (a repo still rolling the guards out).
Standard library only.
"""

import argparse
import json
import os
import sys

GUARD_KEY = "argocd.argoproj.io/sync-options"
REQUIRED = ("Prune=false", "Delete=false")
BANNED = ("Replace=true", "Force=true")
DEFAULT_OPTOUT = ".github/stateful-guard-optout.txt"
PREFIX = "stateful-guards:"

STATEFUL_KINDS = {
    ("", "PersistentVolumeClaim"),
    ("cdi.kubevirt.io", "DataVolume"),
    ("postgresql.cnpg.io", "Cluster"),
}


def group_kind(obj):
    api = str(obj.get("apiVersion") or "")
    return (api.split("/")[0] if "/" in api else "", str(obj.get("kind") or ""))


def options(annotations):
    raw = (annotations or {}).get(GUARD_KEY) or ""
    return [o.strip() for o in str(raw).split(",") if o.strip()]


def guard_problems(annotations):
    """Messages for a guard that is missing or carries a banned option."""
    opts = options(annotations)
    out = []
    missing = [r for r in REQUIRED if r not in opts]
    if missing:
        out.append(("UNGUARDED", f"sync-options lacks {','.join(missing)}"))
    banned = [b for b in BANNED if b in opts]
    if banned:
        out.append(("BANNED", f"sync-options has {','.join(banned)} (delete + recreate)"))
    return out


# --- helm charts: which values create a PVC, and where its annotations go ----

def app_template_items(values):
    for key, item in sorted((values.get("persistence") or {}).items()):
        if not isinstance(item, dict) or item.get("enabled") is False:
            continue
        if item.get("type", "persistentVolumeClaim") != "persistentVolumeClaim":
            continue
        if item.get("existingClaim"):
            continue
        yield f"persistence/{key}", item.get("annotations"), f"persistence.{key}.annotations"


def gitea_items(values):
    p = values.get("persistence") or {}
    # chart defaults: enabled true, create true
    if p.get("enabled", True) is False or p.get("create", True) is False:
        return
    yield "persistence", p.get("annotations"), "persistence.annotations"


def nextcloud_items(values):
    p = values.get("persistence") or {}
    if p.get("enabled") is not True:  # chart default: false
        return
    if not p.get("existingClaim"):
        yield "persistence", p.get("annotations"), "persistence.annotations"
    data = p.get("nextcloudData") or {}
    if data.get("enabled") is True and not data.get("existingClaim"):
        yield ("persistence/nextcloudData", data.get("annotations"),
               "persistence.nextcloudData.annotations")


CHARTS = {
    "app-template": app_template_items,
    "gitea": gitea_items,
    "nextcloud": nextcloud_items,
}


def app_sources(app):
    spec = app.get("spec") or {}
    if spec.get("source"):
        return [spec["source"]]
    return list(spec.get("sources") or [])


# --- opt-outs -----------------------------------------------------------------

class OptOuts:
    """`<selector> <reason>` per line, `#` comments. Selectors:
    Kind:namespace/name, Namespace:name, Application:app[/item...] (a prefix
    covers the app's items), path:dir/ (every render target under dir)."""

    def __init__(self, entries, problems=()):
        self.entries = entries  # [(selector, reason, lineno)]
        self.problems = list(problems)
        self.matched = set()

    @classmethod
    def load(cls, path):
        entries, problems = [], []
        if not path or not os.path.exists(path):
            return cls(entries, problems)
        with open(path, encoding="utf-8") as fh:
            for n, line in enumerate(fh, 1):
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split(None, 1)
                if len(parts) < 2 or not parts[1].strip():
                    problems.append(f"OPTOUT-NO-REASON line {n}: {parts[0]} needs a reason")
                entries.append((parts[0], parts[1].strip() if len(parts) > 1 else "", n))
        return cls(entries, problems)

    def match(self, selector):
        for sel, _reason, _n in self.entries:
            if sel.startswith("path:"):
                continue
            if selector == sel or selector.startswith(sel + "/"):
                self.matched.add(sel)
                return sel
        return None

    def match_path(self, target_rel):
        t = target_rel.rstrip("/") + "/"
        for sel, _reason, _n in self.entries:
            if sel.startswith("path:"):
                p = sel[len("path:"):].strip("/") + "/"
                if t.startswith(p):
                    self.matched.add(sel)
                    return sel
        return None


def norm_repo(url):
    u = (url or "").strip().lower()
    for scheme in ("https://", "http://", "ssh://", "git://"):
        if u.startswith(scheme):
            u = u[len(scheme):]
    if "@" in u.split("/")[0]:
        u = u.split("@", 1)[1]
    u = u.replace(":", "/", 1) if ":" in u.split("/")[0] else u
    u = u.rstrip("/")
    return u[:-4] if u.endswith(".git") else u


# --- per-target check ---------------------------------------------------------

def check(objects, optouts, repo_root=None, repo_url=None):
    """Returns (findings, stats, source_paths). A finding is (code, message)."""
    findings = []
    stats = {"stateful": 0, "guarded": 0, "optout": 0}
    paths = set()
    data_namespaces = set()
    namespaces = []
    own_repo = norm_repo(repo_url) if repo_url else None

    def judge(label, selector, annotations, namespace, where=""):
        stats["stateful"] += 1
        if optouts.match(selector):
            stats["optout"] += 1
            return
        if namespace:
            data_namespaces.add(namespace)
        problems = guard_problems(annotations)
        if not any(code == "UNGUARDED" for code, _ in problems):
            stats["guarded"] += 1
        for code, msg in problems:
            findings.append((code, f"{label}{where}: {msg}"))

    for obj in objects:
        if not isinstance(obj, dict):
            continue
        gk = group_kind(obj)
        meta = obj.get("metadata") or {}
        name = meta.get("name", "?")
        ns = meta.get("namespace") or ""
        ann = meta.get("annotations") or {}
        kind = gk[1]
        if gk in STATEFUL_KINDS:
            judge(f"{kind} {ns}/{name}", f"{kind}:{ns}/{name}", ann, ns)
        elif gk == ("kubevirt.io", "VirtualMachine") and (obj.get("spec") or {}).get("dataVolumeTemplates"):
            judge(f"{kind} {ns}/{name} (has dataVolumeTemplates)", f"{kind}:{ns}/{name}", ann, ns)
        elif gk == ("", "Namespace"):
            namespaces.append(obj)
        elif gk == ("argoproj.io", "Application"):
            spec = obj.get("spec") or {}
            app_opts = [str(o) for o in (spec.get("syncPolicy") or {}).get("syncOptions") or []]
            bad = [b for b in BANNED if b in app_opts]
            if bad:
                findings.append(("BANNED", f"Application {name}: app-level syncOptions has "
                                           f"{','.join(bad)} (recreates every object it syncs)"))
            dest_ns = (spec.get("destination") or {}).get("namespace") or ""
            for src in app_sources(obj):
                if not isinstance(src, dict):
                    continue
                chart = src.get("chart")
                if src.get("path") is not None and not chart and own_repo \
                        and norm_repo(src.get("repoURL")) == own_repo:
                    p = str(src["path"]).strip("/")
                    paths.add(p)
                    if repo_root and not os.path.isdir(os.path.join(repo_root, p)):
                        findings.append(("MISSING-PATH", f"Application {name}: source.path {p} does not exist"))
                if not chart:
                    continue
                helm = src.get("helm") or {}
                values = helm.get("valuesObject")
                if values is None:
                    values = helm.get("values")
                if values is None:
                    values = {}
                if not isinstance(values, dict):
                    findings.append(("UNPARSED", f"Application {name}: helm values are not a mapping "
                                                 "(not expanded by yq?)"))
                    continue
                mapper = CHARTS.get(chart)
                if mapper is None:
                    if values.get("persistence") and not optouts.match(f"Application:{name}"):
                        findings.append(("UNKNOWN-CHART", f"Application {name}: chart {chart} has a persistence "
                                                          "block; add a mapping to check_stateful_guards.py "
                                                          "or an opt-out"))
                    continue
                for item, annotations, where in mapper(values):
                    judge(f"Application {name} {item.replace('/', ' ', 1)}", f"Application:{name}/{item}",
                          annotations, dest_ns, f" ({where})")

    for obj in namespaces:
        meta = obj.get("metadata") or {}
        name = meta.get("name", "?")
        if name in data_namespaces:
            judge(f"Namespace {name} (holds guarded data)", f"Namespace:{name}",
                  meta.get("annotations") or {}, "")
        else:
            for code, msg in guard_problems(meta.get("annotations") or {}):
                if code == "BANNED":
                    findings.append((code, f"Namespace {name}: {msg}"))
    return findings, stats, paths


def read_objects(stream):
    objs = []
    for n, line in enumerate(stream, 1):
        line = line.strip()
        if not line or line == "null":
            continue
        try:
            objs.append(json.loads(line))
        except json.JSONDecodeError as exc:
            print(f"{PREFIX} line {n} of the input is not JSON: {exc}", file=sys.stderr)
            raise SystemExit(2) from None
    return objs


def rel(path, root):
    return os.path.relpath(os.path.abspath(path), root) if root else path


def run_target(args, optouts):
    target = rel(args.target, args.repo_root)
    hit = optouts.match_path(target)
    if hit:
        print(f"{PREFIX} {target}: skipped (opt-out {hit})")
        findings, stats, paths = [], None, set()
    else:
        objects = read_objects(sys.stdin)
        findings, stats, paths = check(objects, optouts, args.repo_root, args.repo_url)
        for code, msg in findings:
            print(f"{PREFIX} {target}: {code} {msg}")
        if stats["stateful"] or findings:
            print(f"{PREFIX} {target}: {stats['stateful']} stateful, {stats['guarded']} guarded, "
                  f"{stats['optout']} opted out, {len(findings)} findings")
    if args.record:
        with open(args.record, "w", encoding="utf-8") as fh:
            for sel in sorted(optouts.matched):
                fh.write(f"OPTOUT\t{sel}\n")
            for p in sorted(paths):
                fh.write(f"PATH\t{p}\n")
            fh.write(f"FINDINGS\t{len(findings)}\t{target}\n")
    return len(findings)


def run_summary(args, optouts):
    matched, paths, total, with_findings = set(), set(), 0, 0
    for rec in args.records:
        if not os.path.exists(rec):
            continue
        with open(rec, encoding="utf-8") as fh:
            for line in fh:
                f = line.rstrip("\n").split("\t")
                if f[0] == "OPTOUT":
                    matched.add(f[1])
                elif f[0] == "PATH":
                    paths.add(f[1])
                elif f[0] == "FINDINGS" and int(f[1]):
                    total += int(f[1])
                    with_findings += 1
    problems = list(optouts.problems)
    for sel, _reason, n in optouts.entries:
        if sel not in matched:
            problems.append(f"STALE-OPTOUT line {n}: {sel} matches nothing in the rendered tree")
    if args.targets and paths:
        targets = set()
        with open(args.targets, encoding="utf-8") as fh:
            for line in fh:
                f = line.rstrip("\n").split("\t")
                if len(f) == 2:
                    targets.add(rel(f[1], args.repo_root))
        for p in sorted(paths - targets):
            print(f"{PREFIX} note: Argo source.path {p} is rendered only through a parent target; "
                  "its own render is checked by the nightly --all run")
    for p in problems:
        print(f"{PREFIX} {p}")
    total += len(problems)
    print(f"{PREFIX} summary: {total} findings ({with_findings} targets with findings, "
          f"{len(problems)} opt-out problems)")
    return total


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--target", help="render target directory (per-target mode)")
    ap.add_argument("--summary", action="store_true", help="aggregate --record files")
    ap.add_argument("--repo-root", default=None)
    ap.add_argument("--optout", default=None, help=f"default: <repo-root>/{DEFAULT_OPTOUT}")
    ap.add_argument("--repo-url", default=None, help="this repo's URL, for the source.path check")
    ap.add_argument("--record", default=None)
    ap.add_argument("--targets", default=None, help="validate_manifests targets file (--summary)")
    ap.add_argument("--strict", action="store_true", help="exit 1 on findings")
    ap.add_argument("records", nargs="*")
    args = ap.parse_args(argv[1:])
    if bool(args.target) == bool(args.summary):
        ap.print_usage(sys.stderr)
        return 2
    if args.repo_root:
        args.repo_root = os.path.abspath(args.repo_root)
    optout_path = args.optout or (os.path.join(args.repo_root, DEFAULT_OPTOUT) if args.repo_root else None)
    optouts = OptOuts.load(optout_path)
    n = run_summary(args, optouts) if args.summary else run_target(args, optouts)
    return 1 if (args.strict and n) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
