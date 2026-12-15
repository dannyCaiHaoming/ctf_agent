#!/usr/bin/env python3
"""Read-only offline snapshot lock & post-fix verification helper (workflow Step 3-5).

Zero model calls, zero Docker calls, zero repository writes. Outputs ONLY digests,
counts, booleans, and seq numbers (never message text, tool payloads, flags, or secrets).

Usage:
  python3 -B -I tests/manual/post-fix-verify.py snapshot --repo . [--out <manifest.json>]
  python3 -B -I tests/manual/post-fix-verify.py verify   --repo . --manifest <manifest.json>
  python3 -B -I tests/manual/post-fix-verify.py check    <runDir>... [--manifest <manifest.json>] [--repo .] [--format md|json]
  python3 -B -I tests/manual/post-fix-verify.py --self-test
"""

import argparse
import collections
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any


REQUIRED_MANIFEST_CHECKS = (
    "authorization",
    "independentAudit",
    "deterministicTestsPassed",
    "antiLeakClean",
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def run_git(repo: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", "-C", str(repo), *args], stderr=subprocess.PIPE)


def hash_tree(root: Path, rel_base: Path) -> dict[str, Any]:
    """Deterministic SHA-256 over relative paths + file digests under root."""
    if not root.exists():
        return {"exists": False, "fileCount": 0, "sha256": None}
    entries: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        for fname in filenames:
            p = Path(dirpath) / fname
            if p.is_symlink():
                target = os.readlink(p)
                digest = sha256_bytes(f"symlink:{target}".encode("utf-8"))
            else:
                digest = sha256_file(p)
            rel = p.relative_to(rel_base).as_posix()
            entries.append(f"{rel}\0{digest}\n")
    joined = "".join(entries).encode("utf-8")
    return {
        "exists": True,
        "fileCount": len(entries),
        "sha256": sha256_bytes(joined),
    }


def compute_snapshot(repo: Path) -> dict[str, Any]:
    repo = repo.resolve()
    head = run_git(repo, "rev-parse", "HEAD").decode("utf-8").strip()
    # `git diff HEAD` captures BOTH staged and unstaged modifications to tracked files.
    diff_apps_product = run_git(repo, "diff", "HEAD", "--", "apps/", "product/")
    untracked_raw = run_git(
        repo, "ls-files", "--others", "--exclude-standard", "--", "apps/", "product/"
    ).decode("utf-8")
    untracked_files: dict[str, str] = {}
    for rel in sorted(line for line in untracked_raw.splitlines() if line.strip()):
        p = repo / rel
        if p.is_file():
            untracked_files[rel] = sha256_file(p)
    dist_info = hash_tree(repo / "dist", repo)
    return {
        "head": head,
        "diffHeadAppsProductSha256": sha256_bytes(diff_apps_product),
        "untrackedAppsProduct": untracked_files,
        "dist": dist_info,
    }


def build_manifest_template(repo: Path) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "snapshot": compute_snapshot(repo),
        "authorization": None,
        "independentAudit": None,
        "deterministicTestsPassed": None,
        "antiLeakClean": None,
        "boundaryChange": False,
        "notes": "Fill authorization, independentAudit, deterministicTestsPassed, and antiLeakClean before Step 4.",
    }


def verify_manifest(repo: Path, manifest_path: Path) -> dict[str, Any]:
    errors: list[str] = []
    if not manifest_path.is_file():
        return {"ok": False, "errors": [f"manifest_missing:{manifest_path}"]}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return {"ok": False, "errors": [f"manifest_invalid_json:{type(exc).__name__}"]}

    if not isinstance(manifest, dict):
        return {"ok": False, "errors": ["manifest_not_object"]}

    for field in REQUIRED_MANIFEST_CHECKS:
        val = manifest.get(field)
        if field in ("deterministicTestsPassed", "antiLeakClean"):
            if val is not True:
                errors.append(f"check_not_true:{field}")
        else:
            if not val or (isinstance(val, str) and not val.strip()):
                errors.append(f"field_missing:{field}")

    audit = manifest.get("independentAudit")
    if isinstance(audit, dict):
        if audit.get("selfAudit") is True or audit.get("reviewer") == audit.get("author"):
            errors.append("invalid_independent_audit:self_audit_disallowed")

    expected = manifest.get("snapshot")
    if not isinstance(expected, dict):
        errors.append("snapshot_missing")
        return {"ok": False, "errors": errors}

    actual = compute_snapshot(repo)
    for key in ("head", "diffHeadAppsProductSha256", "untrackedAppsProduct", "dist"):
        if expected.get(key) != actual.get(key):
            errors.append(f"snapshot_mismatch:{key}")

    return {"ok": not errors, "errors": errors, "actual": actual}


# Closed tool whitelist (launcher MANAGED_TOOLS plus known native tools); `ctf_*` plugin IDs fold into dotted names.
MANAGED_TOOL_NAMES = (
    "challenge.list", "challenge.read", "challenge.assign", "challenge.unassign", "task.stop",
    "verification.read", "completion.request", "progress.read", "progress.note",
    "recon.note", "recon.read", "experience.search", "experience.read",
    "workspace.list", "workspace.read", "workspace.search", "workspace.view", "workspace.diff", "workspace.write",
    "http.request", "http.batch", "callback.create", "callback.poll", "callback.close",
    "job.run", "job.read", "job.cancel", "artifact.publish", "artifact.read",
    "package.publish", "package.read", "package.prepare", "verification.report",
)
NATIVE_TOOL_NAMES = ("read", "skill", "task", "bash")
TOOL_KEYS: dict[str, str] = {
    **{name: name for name in (*MANAGED_TOOL_NAMES, *NATIVE_TOOL_NAMES)},
    **{"ctf_" + name.replace(".", "_"): name for name in MANAGED_TOOL_NAMES},
}
# Closed reason whitelist: audit `reason` without the `denied: ` prefix -> fixed key. Anything else is `other`.
DENIAL_REASON_KEYS: dict[str, str] = {
    "budget denied": "budget",
    "tool not permitted": "tool_not_permitted",
    "workspace path": "workspace_path",
    "read path": "read_path",
    "job limit": "job_limit",
    "argument": "argument",
    "dispatch": "dispatch",
    "solver closure": "solver_closure",
    "callback unconfigured": "callback_unconfigured",
    "callback prohibited": "callback_prohibited",
    "callback session active limit": "callback_session_active_limit",
    "callback challenge active limit": "callback_challenge_active_limit",
    "callback run active limit": "callback_run_active_limit",
    "callback session total limit": "callback_session_total_limit",
    "callback challenge total limit": "callback_challenge_total_limit",
    "callback run total limit": "callback_run_total_limit",
    "callback http static disabled": "callback_http_static_disabled",
    "callback respond disabled": "callback_respond_disabled",
    "callback tcp port in use": "callback_tcp_port_in_use",
    "http rate": "http_rate",
    "http run total": "http_run_total",
    "connection refused": "connection_refused",
    "tls verification failed": "tls_verification_failed",
    "artifact source": "artifact_source",
    "run stopped": "run_stopped",
    "timeout": "timeout",
    "cancelled": "cancelled",
    "context projection unavailable": "context_projection_unavailable",
}


# Closed closure-trigger whitelist (progress-ledger.ts writes facts.trigger). Anything else is `other`.
ALLOWED_CLOSURE_REASONS = frozenset({"turn_model_calls", "turn_wall_clock", "stagnation", "time_reserve"})
# Closed dispatch-role set for registered dispatch totals (first dispatches and re-dispatches together).
DISPATCH_ROLES = ("domain-solver", "recovery-critic", "engineer", "verifier")


def closure_reason_key(facts: dict[str, Any]) -> str:
    """Map a solver.closure trigger (fallback: reason) onto a fixed key; the raw string never leaves this function."""
    raw = facts.get("trigger")
    if raw is None or raw == "":
        raw = facts.get("reason")
    if raw is None or raw == "":
        return "unknown"
    if isinstance(raw, str) and raw in ALLOWED_CLOSURE_REASONS:
        return raw
    return "other"


def denial_tool_key(tool: Any) -> str:
    return TOOL_KEYS.get(tool, "other") if isinstance(tool, str) else "other"


def denial_reason_key(reason: Any) -> str:
    """Map an audit reason onto a fixed key; the raw string never leaves this function."""
    if reason is None or reason == "":
        return "unspecified"
    if not isinstance(reason, str):
        return "other"
    bare = reason[len("denied: "):] if reason.startswith("denied: ") else reason
    return DENIAL_REASON_KEYS.get(bare, "other")


# Closed vocabularies of state/run.json (launch.ts statusForStopReason, model-reliability.ts stop reasons, progress-ledger.ts).
ALLOWED_RUN_STATUSES = frozenset(
    {"completed", "failed", "budget_exceeded", "deadline_exceeded", "cancelled", "stopped", "blocked_configuration"}
)
ALLOWED_STOP_REASONS = frozenset(
    {"completed", "budget", "deadline", "error", "user_cancelled", "model_request_timeout", "model_stream_stalled", "provider_error"}
) | ALLOWED_RUN_STATUSES
COMMIT_RE = re.compile(r"[0-9a-f]{7,40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")


def closed_key(value: Any, allowed: frozenset[str]) -> str | None:
    """Map a run-state string onto a closed vocabulary: unknown text is `other`, missing or non-string is None."""
    if not isinstance(value, str) or value == "":
        return None
    return value if value in allowed else "other"


def stop_reason_key(run_state: dict[str, Any]) -> str | None:
    """stopReason first, the legacy status fallback second; both go through the same closed vocabulary."""
    key = closed_key(run_state.get("stopReason"), ALLOWED_STOP_REASONS)
    return key if key is not None else closed_key(run_state.get("status"), ALLOWED_STOP_REASONS)


def usage_summary(raw: Any) -> dict[str, Any]:
    """Observable tokens only when reported with three valid counts; an unknown amount is None, never 0."""
    total = raw if isinstance(raw, dict) else {}
    availability = total.get("availability")
    if not isinstance(availability, str) or availability not in ("reported", "unavailable"):
        availability = "unknown"
    counts = [total.get(key) for key in ("input_tokens", "output_tokens", "reasoning_tokens")]
    valid = all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in counts)
    lower_bound = total.get("lowerBound")
    return {
        "availability": availability,
        "observableTokens": sum(counts) if availability == "reported" and valid else None,
        "lowerBound": lower_bound if isinstance(lower_bound, bool) else None,
    }


def revision_summary(run_state: dict[str, Any]) -> dict[str, Any]:
    raw = run_state.get("productRevision")
    product = raw if isinstance(raw, dict) else {}
    commit, dirty, config = product.get("commit"), product.get("productDirty"), run_state.get("configSha256")
    return {
        "commit": commit if isinstance(commit, str) and COMMIT_RE.fullmatch(commit) else None,
        "productDirty": dirty if isinstance(dirty, bool) else None,
        "configSha256": config if isinstance(config, str) and SHA256_RE.fullmatch(config) else None,
    }


def load_json_safe(path: Path) -> Any:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def analyze_run(run_dir: Path) -> dict[str, Any]:
    run_dir = run_dir.resolve()
    name = run_dir.name
    comp = load_json_safe(run_dir / "evidence" / "completion-results.json")
    run_state = load_json_safe(run_dir / "state" / "run.json")
    audit = load_json_safe(run_dir / "evidence" / "control-audit.json")
    prog_path = run_dir / "progress.jsonl"

    solved: bool | None = None
    submissions = 0
    if comp is not None:
        items = comp if isinstance(comp, list) else comp.get("results", [comp])
        if isinstance(items, list):
            submissions = len(items)
            solved = any(
                isinstance(x, dict)
                and x.get("solved") is True
                and x.get("state") == "confirmed"
                and x.get("businessOutcome") == "accepted"
                for x in items
            )

    state: dict[str, Any] = run_state if isinstance(run_state, dict) else {}

    critic_views = 0
    critic_views_gt_8k = 0
    critic_max_chars = 0
    critic_truncated_seqs: list[int] = []
    critic_short_row_seqs: list[int] = []
    skill_refs_delivered = 0
    undelivered_hints = 0
    heartbeat_events = 0
    rpc_error_seqs: list[int] = []
    http_batch_ok = 0
    http_batch_denied = 0
    cb_create_ok = 0
    cb_create_denied = 0
    recon_note_denied = 0
    skip_review_seqs: list[int] = []
    denials: dict[str, collections.Counter] = {}
    # None when control-audit.json is missing or unreadable: never report an unknown count as 0.
    dispatches: dict[str, int] | None = None if audit is None else {r: 0 for r in DISPATCH_ROLES}

    if isinstance(audit, list):
        for e in audit:
            if not isinstance(e, dict):
                continue
            op = e.get("op") or ""
            role = e.get("role") or ""
            seq = e.get("seq")
            allow = e.get("allow")
            det = e.get("detail") if isinstance(e.get("detail"), dict) else {}
            tool = det.get("tool") or det.get("name") or ""

            if op == "dispatch.register" and allow is True and dispatches is not None:
                dispatch_role = det.get("role")
                if isinstance(dispatch_role, str) and dispatch_role in dispatches:
                    dispatches[dispatch_role] += 1

            if op in ("tool.before", "tool.execute") and allow is False:
                tool_key = denial_tool_key(det.get("tool"))
                denials.setdefault(tool_key, collections.Counter())[denial_reason_key(e.get("reason"))] += 1

            if op == "context.presented":
                if det.get("skill_references") or det.get("skillReferences"):
                    skill_refs_delivered += 1
                if role == "recovery-critic":
                    wb = det.get("workbook")
                    if isinstance(wb, dict) and wb.get("sent"):
                        critic_views += 1
                        chars = wb.get("chars")
                        if isinstance(chars, int):
                            critic_max_chars = max(critic_max_chars, chars)
                            if chars > 8000:
                                critic_views_gt_8k += 1
                        if wb.get("truncated_ids") or wb.get("omitted_ids"):
                            if isinstance(seq, int):
                                critic_truncated_seqs.append(seq)
                        if wb.get("short_ids"):
                            if isinstance(seq, int):
                                critic_short_row_seqs.append(seq)

            if op == "tool.execute":
                if tool == "http.batch":
                    if allow is True:
                        http_batch_ok += 1
                    elif allow is False:
                        http_batch_denied += 1
                elif tool == "callback.create":
                    if allow is True:
                        cb_create_ok += 1
                    elif allow is False:
                        cb_create_denied += 1
                elif tool == "recon.note" and allow is False:
                    recon_note_denied += 1

            # Inspect only structural keys / known signal flags without retaining text.
            if "undelivered_skill_refs" in det or det.get("undelivered_skill_refs"):
                undelivered_hints += 1
            if det.get("heartbeat") or "heartbeat" in str(det.get("reason") or ""):
                heartbeat_events += 1
            if "skip_review_reason" in det or det.get("skipReviewReason"):
                if isinstance(seq, int):
                    skip_review_seqs.append(seq)
            if op in ("rpc.error", "rpc.timeout") or (
                allow is False and "rpc" in str(det.get("code") or det.get("error") or "").lower()
            ):
                if isinstance(seq, int):
                    rpc_error_seqs.append(seq)

    critic_notes = 0
    closures: dict[str, int] = collections.Counter()
    tested_premise_entry_ids: set[int] = set()
    tested_non_exec_events = 0
    tested_non_exec_entry_ids: set[int] = set()
    tested_non_exec_first_seq: int | None = None
    superseded_ids: set[int] = set()

    if prog_path.is_file():
        with prog_path.open("r", encoding="utf-8") as f:
            for line in f:
                try:
                    e = json.loads(line)
                except Exception:
                    continue
                if not isinstance(e, dict):
                    continue
                op = e.get("op") or ""
                role = e.get("role") or ""
                seq = e.get("seq")
                facts = e.get("facts") if isinstance(e.get("facts"), dict) else {}

                if op == "progress.note" and role == "recovery-critic":
                    critic_notes += 1
                elif op == "solver.closure":
                    closures[closure_reason_key(facts)] += 1
                elif op == "workbook.entry":
                    eid = facts.get("id")
                    sup = facts.get("supersedes") or facts.get("supersedes_id")
                    if isinstance(sup, int):
                        superseded_ids.add(sup)
                    pt = facts.get("premises_tested")
                    if isinstance(pt, int) and pt > 0 and isinstance(eid, int):
                        tested_premise_entry_ids.add(eid)
                    tne = facts.get("tested_non_exec")
                    if isinstance(tne, int) and tne > 0:
                        tested_non_exec_events += 1
                        if isinstance(eid, int):
                            tested_non_exec_entry_ids.add(eid)
                        if tested_non_exec_first_seq is None and isinstance(seq, int):
                            tested_non_exec_first_seq = seq

    total_closures = sum(closures.values())
    unreviewed_closure_anomaly = (solved is not True) and total_closures > 0 and critic_notes == 0
    tne_terminal_ids = sorted(tested_non_exec_entry_ids - superseded_ids)

    return {
        "run": name,
        "hasAudit": audit is not None,
        "hasProgress": prog_path.is_file(),
        "solved": solved,
        "submissions": submissions,
        "status": closed_key(state.get("status"), ALLOWED_RUN_STATUSES),
        "stopReason": stop_reason_key(state),
        "usage": usage_summary(state.get("usageTotal")),
        "revision": revision_summary(state),
        "critic": {
            "notes": critic_notes,
            "views": critic_views,
            "viewsGt8k": critic_views_gt_8k,
            "maxChars": critic_max_chars,
            "truncatedViews": len(critic_truncated_seqs),
            "firstTruncatedSeq": critic_truncated_seqs[0] if critic_truncated_seqs else None,
            "shortRowViews": len(critic_short_row_seqs),
            "skipReviewFlagged": len(skip_review_seqs),
        },
        "closures": {
            "total": total_closures,
            "byReason": dict(closures),
            "anomalyZeroCritic": unreviewed_closure_anomaly,
        },
        "dispatches": dispatches,
        "skillDelivery": {
            "refsDeliveredEvents": skill_refs_delivered,
            "undeliveredHints": undelivered_hints,
        },
        "testedNonExec": {
            "events": tested_non_exec_events,
            "testedPremiseEntries": len(tested_premise_entry_ids),
            "distinctEntryIds": len(tested_non_exec_entry_ids),
            "terminalUnsupersededIds": len(tne_terminal_ids),
            "firstSeq": tested_non_exec_first_seq,
        },
        "tools": {
            "reconNoteDenied": recon_note_denied,
            "httpBatchOk": http_batch_ok,
            "httpBatchDenied": http_batch_denied,
            "callbackCreateOk": cb_create_ok,
            "callbackCreateDenied": cb_create_denied,
        },
        "denialsByReason": {tool: dict(sorted(counts.items())) for tool, counts in sorted(denials.items())},
        "transport": {
            "heartbeatEvents": heartbeat_events,
            "rpcErrorCount": len(rpc_error_seqs),
            "firstRpcErrorSeq": rpc_error_seqs[0] if rpc_error_seqs else None,
        },
    }


def usage_cell(usage: dict[str, Any]) -> str:
    tokens = usage["observableTokens"]
    if usage["availability"] != "reported":
        return usage["availability"]
    if tokens is None:
        return "reported (count unknown)"
    return f">={tokens} (lb)" if usage["lowerBound"] is True else str(tokens)


def commit_cell(revision: dict[str, Any]) -> str:
    commit = revision["commit"]
    return (commit[:12] if commit else "unknown") + ("*" if revision["productDirty"] is True else "")


def render_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    if "manifestVerification" in report:
        mv = report["manifestVerification"]
        status = "PASS" if mv.get("ok") else f"FAIL ({', '.join(mv.get('errors', []))})"
        lines.append(f"Manifest verification: **{status}**")
        lines.append("")

    lines.append(
        "| Run | Solved | Status / Stop | Usage | Commit | Critic (notes / views / >8K / trunc) | Closures (zero-Critic?) | Solver disp | Refs deliv | P6 tested_non_exec (non-exec / terminal / denom / first seq) | recon.note denied | http.batch (ok/deny) | cb.create (ok/deny) | Denials (by tool:reason) |"
    )
    lines.append("| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |")
    for r in report["runs"]:
        c = r["critic"]
        cl = r["closures"]
        tne = r["testedNonExec"]
        t = r["tools"]
        solved_s = "SOLVED" if r["solved"] is True else ("unsolved" if r["solved"] is False else "unknown")
        status_s = f"{r['status'] or 'unknown'} / {r['stopReason'] or 'unknown'}"
        critic_s = f"{c['notes']} / {c['views']} / {c['viewsGt8k']} / {c['truncatedViews']}"
        if c["firstTruncatedSeq"] is not None:
            critic_s += f" (seq {c['firstTruncatedSeq']})"
        cl_s = f"{cl['total']}"
        if cl["byReason"]:
            cl_s += " (" + ", ".join(f"{k}={v}" for k, v in sorted(cl["byReason"].items())) + ")"
        if cl["anomalyZeroCritic"]:
            cl_s += " **CHECK**"
        disp = r.get("dispatches")
        disp_s = "n/a" if disp is None else str(disp["domain-solver"])
        tne_s = f"{tne['distinctEntryIds']} / {tne['terminalUnsupersededIds']} / {tne['testedPremiseEntries']}"
        if tne["firstSeq"] is not None:
            tne_s += f" (seq {tne['firstSeq']})"
        denial_parts = [
            f"{tool}:{reason}={count}"
            for tool, reasons in (r.get("denialsByReason") or {}).items()
            for reason, count in reasons.items()
        ]
        denial_parts.sort(key=lambda part: (-int(part.rsplit("=", 1)[1]), part))
        denials_s = ", ".join(denial_parts) if denial_parts else "-"
        lines.append(
            f"| {r['run']} | {solved_s} | {status_s} | {usage_cell(r['usage'])} | {commit_cell(r['revision'])} | {critic_s} | {cl_s} | {disp_s} | {r['skillDelivery']['refsDeliveredEvents']} | {tne_s} | {t['reconNoteDenied']} | {t['httpBatchOk']}/{t['httpBatchDenied']} | {t['callbackCreateOk']}/{t['callbackCreateDenied']} | {denials_s} |"
        )
    return "\n".join(lines)


def self_test() -> None:
    with tempfile.TemporaryDirectory(prefix="post-fix-verify-self-") as tmp:
        root = Path(tmp)
        repo = root / "repo"
        repo.mkdir()
        subprocess.check_call(["git", "-C", str(repo), "init", "-q"])
        subprocess.check_call(["git", "-C", str(repo), "config", "user.email", "test@example.test"])
        subprocess.check_call(["git", "-C", str(repo), "config", "user.name", "Test"])
        (repo / "apps").mkdir()
        (repo / "product").mkdir()
        (repo / "dist").mkdir()
        (repo / "apps" / "a.ts").write_text("export const a = 1;\n", encoding="utf-8")
        (repo / "product" / "p.md").write_text("# doc\n", encoding="utf-8")
        (repo / "dist" / "a.js").write_text("export const a = 1;\n", encoding="utf-8")
        subprocess.check_call(["git", "-C", str(repo), "add", "apps/a.ts", "product/p.md"])
        subprocess.check_call(["git", "-C", str(repo), "commit", "-q", "-m", "init"])

        manifest_path = root / "audit-manifest.json"
        m = build_manifest_template(repo)
        # Missing required fields must fail.
        manifest_path.write_text(json.dumps(m), encoding="utf-8")
        res = verify_manifest(repo, manifest_path)
        assert not res["ok"] and "field_missing:authorization" in res["errors"], res

        # Self-audit must fail.
        m.update(
            {
                "authorization": "user-2026-12-06",
                "independentAudit": {"author": "a", "reviewer": "a", "selfAudit": True},
                "deterministicTestsPassed": True,
                "antiLeakClean": True,
            }
        )
        manifest_path.write_text(json.dumps(m), encoding="utf-8")
        res = verify_manifest(repo, manifest_path)
        assert not res["ok"] and "invalid_independent_audit:self_audit_disallowed" in res["errors"], res

        # Valid manifest must pass.
        m["independentAudit"] = {"author": "opus", "reviewer": "astra", "selfAudit": False}
        manifest_path.write_text(json.dumps(m), encoding="utf-8")
        res = verify_manifest(repo, manifest_path)
        assert res["ok"], res

        # Staged change must be detected (unlike plain `git diff`).
        (repo / "apps" / "a.ts").write_text("export const a = 2;\n", encoding="utf-8")
        subprocess.check_call(["git", "-C", str(repo), "add", "apps/a.ts"])
        res = verify_manifest(repo, manifest_path)
        assert not res["ok"] and "snapshot_mismatch:diffHeadAppsProductSha256" in res["errors"], res
        subprocess.check_call(["git", "-C", str(repo), "reset", "-q", "HEAD", "--", "apps/a.ts"])
        subprocess.check_call(["git", "-C", str(repo), "checkout", "-q", "--", "apps/a.ts"])

        # dist/ drift must be detected.
        (repo / "dist" / "a.js").write_text("export const a = 999;\n", encoding="utf-8")
        res = verify_manifest(repo, manifest_path)
        assert not res["ok"] and "snapshot_mismatch:dist" in res["errors"], res
        (repo / "dist" / "a.js").write_text("export const a = 1;\n", encoding="utf-8")

        # Synthetic run check.
        run_dir = root / "runs" / "synthetic-r1"
        (run_dir / "evidence").mkdir(parents=True)
        (run_dir / "state").mkdir(parents=True)
        (run_dir / "state" / "run.json").write_text(json.dumps({"stopReason": "completed"}), encoding="utf-8")
        (run_dir / "evidence" / "completion-results.json").write_text(json.dumps([]), encoding="utf-8")
        (run_dir / "evidence" / "control-audit.json").write_text(
            json.dumps(
                [
                    {
                        "seq": 10,
                        "op": "context.presented",
                        "role": "recovery-critic",
                        "allow": True,
                        "detail": {
                            "skill_references": ["a.md"],
                            "workbook": {"sent": "full", "chars": 9500, "truncated_ids": [7], "short_ids": []},
                        },
                    },
                    {"seq": 20, "op": "tool.execute", "allow": True, "detail": {"tool": "http.batch"}},
                    {"seq": 21, "op": "tool.execute", "allow": False, "detail": {"tool": "callback.create"}},
                ]
            ),
            encoding="utf-8",
        )
        (run_dir / "progress.jsonl").write_text(
            "\n".join(
                [
                    json.dumps({"seq": 30, "op": "solver.closure", "facts": {"reason": "turn_model_calls"}}),
                    json.dumps({"seq": 31, "op": "workbook.entry", "facts": {"id": 5, "premises_tested": 1, "tested_non_exec": 1}}),
                    json.dumps({"seq": 32, "op": "workbook.entry", "facts": {"id": 6, "supersedes": 5, "premises_tested": 1, "tested_non_exec": 0}}),
                    json.dumps({"seq": 33, "op": "workbook.entry", "facts": {"id": 7, "premises_tested": 2, "tested_non_exec": 2}}),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        r = analyze_run(run_dir)
        assert r["solved"] is False, r
        assert r["critic"]["views"] == 1 and r["critic"]["viewsGt8k"] == 1 and r["critic"]["firstTruncatedSeq"] == 10, r
        assert r["closures"]["total"] == 1 and r["closures"]["anomalyZeroCritic"] is True, r
        assert r["testedNonExec"]["testedPremiseEntries"] == 3 and r["testedNonExec"]["distinctEntryIds"] == 2 and r["testedNonExec"]["terminalUnsupersededIds"] == 1, r
        assert r["tools"]["httpBatchOk"] == 1 and r["tools"]["callbackCreateDenied"] == 1, r
        assert r["denialsByReason"] == {"callback.create": {"unspecified": 1}}, r
        md = render_markdown({"manifestVerification": verify_manifest(repo, manifest_path), "runs": [r]})
        assert "**PASS**" in md and "**CHECK**" in md, md
        assert "callback.create:unspecified=1" in md, md

        # Denial distribution: both phases, closed tool and reason maps, dynamic reasons never copied.
        sensitive = "SYNTH-DENIAL-MARKER-c41d id=77 len=4096"
        denial_dir = root / "runs" / "synthetic-denials"
        (denial_dir / "evidence").mkdir(parents=True)
        (denial_dir / "evidence" / "control-audit.json").write_text(
            json.dumps(
                [
                    {"seq": 1, "op": "tool.before", "allow": False, "reason": "denied: workspace path",
                     "detail": {"tool": "ctf_workspace_read", "error": sensitive}},
                    {"seq": 2, "op": "tool.execute", "allow": False, "reason": "denied: workspace path",
                     "detail": {"tool": "workspace.read", "error": sensitive}},
                    {"seq": 3, "op": "tool.execute", "allow": False, "reason": f"denied: {sensitive}",
                     "detail": {"tool": "recon.note", "error": sensitive}},
                    {"seq": 4, "op": "tool.before", "allow": False, "reason": "budget denied", "detail": {"tool": "task"}},
                    {"seq": 5, "op": "tool.before", "allow": False, "reason": "denied: tool not permitted",
                     "detail": {"tool": f"mystery_{sensitive}"}},
                    {"seq": 6, "op": "tool.execute", "allow": True, "reason": "denied: http rate", "detail": {"tool": "http.request"}},
                    {"seq": 7, "op": "tool.execute", "allow": False, "reason": "denied: callback session active limit",
                     "detail": {"tool": "callback.create"}},
                    {"seq": 8, "op": "tool.execute", "allow": False, "reason": "", "detail": {"tool": "job.run"}},
                    {"seq": 9, "op": "model.call", "allow": False, "reason": "budget denied", "detail": {}},
                    {"seq": 10, "op": "tool.execute", "allow": False, "reason": "denied: http rate", "detail": {"tool": "ctf_http_request"}},
                ]
            ),
            encoding="utf-8",
        )
        d = analyze_run(denial_dir)
        assert d["hasAudit"] is True, d
        assert d["denialsByReason"] == {
            "callback.create": {"callback_session_active_limit": 1},
            "http.request": {"http_rate": 1},
            "job.run": {"unspecified": 1},
            "other": {"tool_not_permitted": 1},
            "recon.note": {"other": 1},
            "task": {"budget": 1},
            "workspace.read": {"workspace_path": 2},
        }, d
        assert d["tools"]["reconNoteDenied"] == 1 and d["tools"]["callbackCreateDenied"] == 1, d
        assert d["tools"]["httpBatchOk"] == 0 and d["tools"]["callbackCreateOk"] == 0, d
        d_md = render_markdown({"runs": [d]})
        assert "workspace.read:workspace_path=2" in d_md and "recon.note:other=1" in d_md, d_md
        assert d_md.index("workspace.read:workspace_path=2") < d_md.index("recon.note:other=1"), d_md
        for text in (json.dumps(d), d_md):
            assert "SYNTH-DENIAL-MARKER" not in text and "mystery_" not in text, text

        empty_dir = root / "runs" / "synthetic-empty"
        (empty_dir / "evidence").mkdir(parents=True)
        (empty_dir / "evidence" / "control-audit.json").write_text("[]", encoding="utf-8")
        e = analyze_run(empty_dir)
        assert e["hasAudit"] is True and e["denialsByReason"] == {}, e
        assert "| - |" in render_markdown({"runs": [e]})
        broken_dir = root / "runs" / "synthetic-broken"
        (broken_dir / "evidence").mkdir(parents=True)
        (broken_dir / "evidence" / "control-audit.json").write_text("[{not json", encoding="utf-8")
        b = analyze_run(broken_dir)
        assert b["hasAudit"] is False and b["denialsByReason"] == {}, b
        missing = analyze_run(root / "runs" / "synthetic-missing")
        assert missing["hasAudit"] is False and missing["denialsByReason"] == {}, missing

        # Dispatch totals: allowed registrations per closed role; denied and unknown roles ignored.
        assert r["dispatches"] == {"domain-solver": 0, "recovery-critic": 0, "engineer": 0, "verifier": 0}, r
        assert e["dispatches"] == {"domain-solver": 0, "recovery-critic": 0, "engineer": 0, "verifier": 0}, e
        for unknown in (b, missing):
            assert unknown["dispatches"] is None, unknown
            assert "| n/a |" in render_markdown({"runs": [unknown]}), unknown
        dispatch_dir = root / "runs" / "synthetic-dispatch"
        (dispatch_dir / "evidence").mkdir(parents=True)
        (dispatch_dir / "evidence" / "control-audit.json").write_text(
            json.dumps(
                [
                    {"seq": 1, "op": "dispatch.register", "allow": True, "detail": {"role": "domain-solver"}},
                    {"seq": 2, "op": "dispatch.register", "allow": True, "detail": {"role": "domain-solver"}},
                    {"seq": 3, "op": "dispatch.register", "allow": True, "detail": {"role": "recovery-critic"}},
                    {"seq": 4, "op": "dispatch.register", "allow": True, "detail": {"role": "engineer"}},
                    {"seq": 5, "op": "dispatch.register", "allow": True, "detail": {"role": "verifier"}},
                    {"seq": 6, "op": "dispatch.register", "allow": False, "detail": {"role": "domain-solver"}},
                    {"seq": 7, "op": "dispatch.register", "detail": {"role": "domain-solver"}},
                    {"seq": 8, "op": "dispatch.register", "allow": True, "detail": {"role": "coordinator"}},
                    {"seq": 9, "op": "dispatch.register", "allow": True, "detail": {"role": "synthetic-role"}},
                    {"seq": 10, "op": "dispatch.register", "allow": True, "detail": {}},
                    {"seq": 11, "op": "dispatch.resume", "allow": True, "detail": {"role": "domain-solver"}},
                ]
            ),
            encoding="utf-8",
        )
        # Closure attribution: facts.trigger first, facts.reason fallback, closed keys, dynamic strings -> other.
        closure_marker = "SYNTH-CLOSURE-MARKER-9b2e path=/synthetic/leak"
        (dispatch_dir / "progress.jsonl").write_text(
            "\n".join(
                json.dumps(line)
                for line in [
                    {"seq": 20, "op": "solver.closure", "facts": {"trigger": "turn_model_calls"}},
                    {"seq": 21, "op": "solver.closure", "facts": {"trigger": "stagnation"}},
                    {"seq": 22, "op": "solver.closure", "facts": {"trigger": "time_reserve"}},
                    {"seq": 23, "op": "solver.closure", "facts": {"trigger": "stagnation", "reason": closure_marker}},
                    {"seq": 24, "op": "solver.closure", "facts": {"trigger": "", "reason": "time_reserve"}},
                    {"seq": 25, "op": "solver.closure", "facts": {}},
                    {"seq": 26, "op": "solver.closure", "facts": {"trigger": "", "reason": ""}},
                    {"seq": 27, "op": "solver.closure", "facts": {"trigger": closure_marker}},
                    {"seq": 28, "op": "solver.closure", "facts": {"reason": closure_marker}},
                    {"seq": 29, "op": "solver.closure", "facts": {"trigger": 24}},
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        dd = analyze_run(dispatch_dir)
        assert dd["dispatches"] == {"domain-solver": 2, "recovery-critic": 1, "engineer": 1, "verifier": 1}, dd
        assert dd["closures"]["total"] == 10, dd
        assert dd["closures"]["byReason"] == {
            "turn_model_calls": 1, "stagnation": 2, "time_reserve": 2, "unknown": 2, "other": 3,
        }, dd
        dd_md = render_markdown({"runs": [dd]})
        assert "| 10 (other=3, stagnation=2, time_reserve=2, turn_model_calls=1, unknown=2) **CHECK** | 2 |" in dd_md, dd_md
        for text in (json.dumps(dd), dd_md):
            assert "SYNTH-CLOSURE-MARKER" not in text and "/synthetic/leak" not in text, text
        # The original run's legacy facts.reason still maps onto the whitelist.
        assert r["closures"]["byReason"] == {"turn_model_calls": 1}, r

        # V6 §2.1.3: turn_wall_clock is a whitelisted closure key; its numeric facts never alter attribution,
        # and a dynamic marker in facts.reason never leaks.
        wall_dir = root / "runs" / "synthetic-wall-clock"
        (wall_dir / "evidence").mkdir(parents=True)
        (wall_dir / "evidence" / "control-audit.json").write_text(
            json.dumps([{"seq": 1, "op": "dispatch.register", "allow": True, "detail": {"role": "domain-solver"}}]),
            encoding="utf-8",
        )
        wall_marker = "SYNTH-WALL-MARKER-4c1d path=/synthetic/wall"
        (wall_dir / "progress.jsonl").write_text(
            "\n".join(
                json.dumps(line)
                for line in [
                    {"seq": 40, "op": "solver.closure",
                     "facts": {"trigger": "turn_wall_clock", "turnElapsedMs": 600001, "closureAfterTurnMs": 600000}},
                    {"seq": 41, "op": "solver.closure", "facts": {"trigger": "", "reason": "turn_wall_clock"}},
                    {"seq": 42, "op": "solver.closure", "facts": {"trigger": "turn_wall_clock", "reason": wall_marker}},
                    {"seq": 43, "op": "solver.closure", "facts": {"trigger": "turn_wall_clock_extra"}},
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        wd = analyze_run(wall_dir)
        assert wd["closures"]["total"] == 4, wd
        assert wd["closures"]["byReason"] == {"turn_wall_clock": 3, "other": 1}, wd
        wd_md = render_markdown({"runs": [wd]})
        assert "| 4 (other=1, turn_wall_clock=3) **CHECK** | 1 |" in wd_md, wd_md
        for text in (json.dumps(wd), wd_md):
            assert "SYNTH-WALL-MARKER" not in text and "/synthetic/wall" not in text, text

        # V8 §2.4: status, stopReason, usage and revision come from state/run.json through closed vocabularies.
        commit, config_sha = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "ab" * 32
        marker = "SYNTH-STATE-MARKER-71fe path=/synthetic/state"

        def state_run(label: str, run_json: Any, solved: bool = False) -> tuple[dict[str, Any], str]:
            state_dir = root / "runs" / f"synthetic-state-{label}"
            (state_dir / "state").mkdir(parents=True)
            (state_dir / "evidence").mkdir()
            (state_dir / "state" / "run.json").write_text(json.dumps(run_json), encoding="utf-8")
            done = [{"solved": True, "state": "confirmed", "businessOutcome": "accepted"}] if solved else []
            (state_dir / "evidence" / "completion-results.json").write_text(json.dumps(done), encoding="utf-8")
            result = analyze_run(state_dir)
            return result, render_markdown({"runs": [result]})

        def usage_total(**extra: Any) -> dict[str, Any]:
            return {"availability": "reported", "input_tokens": 1000, "output_tokens": 200, "reasoning_tokens": 34, "lowerBound": False, **extra}

        # status=completed never implies solved.
        s, s_md = state_run("completed-unsolved", {
            "status": "completed", "stopReason": None, "usageTotal": usage_total(),
            "productRevision": {"commit": commit, "productDirty": False}, "configSha256": config_sha,
        })
        assert s["solved"] is False and s["status"] == "completed" and s["stopReason"] == "completed", s
        assert s["usage"] == {"availability": "reported", "observableTokens": 1234, "lowerBound": False}, s
        assert s["revision"] == {"commit": commit, "productDirty": False, "configSha256": config_sha}, s
        assert "| Run | Solved | Status / Stop | Usage | Commit |" in s_md, s_md
        assert f"| unsolved | completed / completed | 1234 | {commit[:12]} |" in s_md, s_md
        header, rule, row = s_md.splitlines()
        assert header.count("|") == rule.count("|") == row.count("|"), s_md
        s, s_md = state_run("solved", {"status": "completed", "stopReason": "completed"}, solved=True)
        assert s["solved"] is True and "| SOLVED | completed / completed |" in s_md, s_md

        # Every status / stop pair the launcher writes, then the legacy status-only fallback.
        for status, reason in [
            ("deadline_exceeded", "deadline"), ("budget_exceeded", "budget"), ("cancelled", "user_cancelled"), ("failed", "error"),
            ("failed", "model_request_timeout"), ("failed", "model_stream_stalled"), ("failed", "provider_error"),
        ]:
            s, s_md = state_run(f"pair-{reason}", {"status": status, "stopReason": reason})
            assert (s["status"], s["stopReason"]) == (status, reason) and f"| {status} / {reason} |" in s_md, s
        for status in sorted(ALLOWED_RUN_STATUSES):
            s, _ = state_run(f"legacy-{status}", {"status": status})
            assert (s["status"], s["stopReason"]) == (status, status), s

        # Dynamic text on either path maps to `other`; wrong types are unknown; nothing is echoed.
        for label, run_json, expected in [
            ("dynamic-both", {"status": marker, "stopReason": marker}, ("other", "other")),
            ("dynamic-fallback", {"status": marker}, ("other", "other")),
            ("dynamic-stop", {"status": "failed", "stopReason": marker}, ("failed", "other")),
            ("trailing-newline", {"status": "completed\n", "stopReason": "deadline "}, ("other", "other")),
            ("wrong-types", {"status": ["completed"], "stopReason": {"a": marker}}, (None, None)),
            ("missing", {}, (None, None)),
            ("not-an-object", [marker], (None, None)),
        ]:
            s, s_md = state_run(label, run_json)
            assert (s["status"], s["stopReason"]) == expected, s
            assert "SYNTH-STATE-MARKER" not in json.dumps(s) + s_md and "/synthetic/state" not in json.dumps(s) + s_md, s
            assert s["usage"] == {"availability": "unknown", "observableTokens": None, "lowerBound": None}, s
            assert s["revision"] == {"commit": None, "productDirty": None, "configSha256": None}, s
            assert "| unknown | unknown |" in s_md, s_md

        # Usage: an unavailable or malformed amount stays None, never 0; bool is not an integer.
        for label, raw, expected, shown in [
            ("unavailable", usage_total(availability="unavailable", input_tokens=0, output_tokens=0, reasoning_tokens=0, lowerBound=True), ("unavailable", None, True), "unavailable"),
            ("lower-bound", usage_total(lowerBound=True), ("reported", 1234, True), ">=1234 (lb)"),
            ("zero", usage_total(input_tokens=0, output_tokens=0, reasoning_tokens=0), ("reported", 0, False), "0"),
            ("bool-count", usage_total(reasoning_tokens=True), ("reported", None, False), "reported (count unknown)"),
            ("negative", usage_total(output_tokens=-1), ("reported", None, False), "reported (count unknown)"),
            ("float", usage_total(output_tokens=1.5), ("reported", None, False), "reported (count unknown)"),
            ("missing-count", {"availability": "reported"}, ("reported", None, None), "reported (count unknown)"),
            ("int-lower-bound", usage_total(lowerBound=1), ("reported", 1234, None), "1234"),
            ("dynamic-availability", usage_total(availability=marker), ("unknown", None, False), "unknown"),
            ("unhashable-availability", usage_total(availability=[marker]), ("unknown", None, False), "unknown"),
        ]:
            s, s_md = state_run(f"usage-{label}", {"status": "completed", "usageTotal": raw})
            assert s["usage"] == dict(zip(("availability", "observableTokens", "lowerBound"), expected)), s
            assert f"| completed / completed | {shown} | unknown |" in s_md and "SYNTH-STATE-MARKER" not in json.dumps(s) + s_md, s_md

        # Revision: strict lowercase hex and real booleans only; a dirty product tree is starred.
        for label, product, config, expected, shown in [
            ("dirty", {"commit": commit, "productDirty": True}, config_sha, (commit, True, config_sha), f"{commit[:12]}*"),
            ("short", {"commit": commit[:7], "productDirty": False}, None, (commit[:7], False, None), commit[:7]),
            ("unavailable", {"commit": "unavailable", "productDirty": True}, "ab" * 31, (None, True, None), "unknown*"),
            ("six", {"commit": commit[:6], "productDirty": "true"}, "AB" * 32, (None, None, None), "unknown"),
            ("upper", {"commit": commit.upper(), "productDirty": 1}, config_sha + "\n", (None, None, None), "unknown"),
            ("newline", {"commit": commit + "\n", "productDirty": None}, marker, (None, None, None), "unknown"),
            ("long", {"commit": commit + "0", "productDirty": False}, 7, (None, False, None), "unknown"),
            ("dynamic", {"commit": marker}, [marker], (None, None, None), "unknown"),
            ("not-an-object", marker, config_sha, (None, None, config_sha), "unknown"),
        ]:
            s, s_md = state_run(f"revision-{label}", {"status": "completed", "productRevision": product, "configSha256": config})
            assert s["revision"] == dict(zip(("commit", "productDirty", "configSha256"), expected)), s
            assert f"| unknown | {shown} |" in s_md and "SYNTH-STATE-MARKER" not in json.dumps(s) + s_md, s_md

    print("self-test ok")


def main() -> int:
    if "--self-test" in sys.argv[1:]:
        self_test()
        return 0

    parser = argparse.ArgumentParser(description="Read-only snapshot lock and post-fix run verifier.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_snap = sub.add_parser("snapshot", help="Compute snapshot digest and optionally write manifest template.")
    p_snap.add_argument("--repo", default=".", help="Repository path.")
    p_snap.add_argument("--out", help="Optional output path for audit-manifest.json.")

    p_ver = sub.add_parser("verify", help="Verify repo + dist/ + required audit fields against manifest.")
    p_ver.add_argument("--repo", default=".", help="Repository path.")
    p_ver.add_argument("--manifest", required=True, help="Path to audit-manifest.json.")

    p_chk = sub.add_parser("check", help="Summarize post-fix mechanism metrics for one or more run dirs.")
    p_chk.add_argument("run_dirs", nargs="+", help="One or more run directories.")
    p_chk.add_argument("--manifest", help="Optional audit-manifest.json to verify.")
    p_chk.add_argument("--repo", default=".", help="Repository path (used with --manifest).")
    p_chk.add_argument("--format", choices=("md", "json"), default="md")

    args = parser.parse_args()
    if args.cmd == "snapshot":
        m = build_manifest_template(Path(args.repo))
        text = json.dumps(m, ensure_ascii=False, indent=2) + "\n"
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(text, encoding="utf-8")
        else:
            sys.stdout.write(text)
        return 0

    if args.cmd == "verify":
        res = verify_manifest(Path(args.repo), Path(args.manifest))
        sys.stdout.write(json.dumps(res, ensure_ascii=False, indent=2) + "\n")
        return 0 if res["ok"] else 1

    if args.cmd == "check":
        report: dict[str, Any] = {"runs": [analyze_run(Path(p)) for p in args.run_dirs]}
        exit_code = 0
        if args.manifest:
            mv = verify_manifest(Path(args.repo), Path(args.manifest))
            report["manifestVerification"] = mv
            if not mv["ok"]:
                exit_code = 1
        if args.format == "json":
            sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        else:
            sys.stdout.write(render_markdown(report) + "\n")
        return exit_code

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
