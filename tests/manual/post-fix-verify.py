#!/usr/bin/env python3
"""Read-only offline snapshot lock & post-fix verification helper (workflow Step 3-5).

Zero model calls, zero Docker calls, zero repository writes. Outputs ONLY digests,
counts, booleans, and seq numbers (never message text, tool payloads, flags, or secrets).

`snapshot` / `verify` lock the actual bytes, file set and owner-executable bits of SNAPSHOT_PATHS and `dist/`, plus HEAD
(V28 §2.3). Both assume that nothing else writes to the workspace while they run: each file is compared before and after
it is read, but the tree as a whole is not captured at one instant. Group and other permissions and timestamps are not
recorded. NOT_COVERED lists what a passing snapshot does not prove. Entries whose executed content cannot be proven
(symlinks, special or unreadable files) fail the whole snapshot. This catches accidental drift after review; it does not
resist someone who can rewrite the manifest or this script.

Usage:
  python3 -B -I tests/manual/post-fix-verify.py snapshot --repo . [--out <manifest.json>]
  python3 -B -I tests/manual/post-fix-verify.py verify   --repo . --manifest <manifest.json>
  python3 -B -I tests/manual/post-fix-verify.py check    <runDir>... [--manifest <manifest.json>] [--repo .] [--format md|json] [--diagnostics] [--replay-metrics]
  python3 -B -I tests/manual/post-fix-verify.py --self-test
"""

import argparse
import collections
import hashlib
import json
import math
import os
import re
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any


MANIFEST_SCHEMA_VERSION = 2
# 執行入口會載入或據以產生批次的路徑。改這份清單時，下一份也要跟著改：自測要求每個受版本控制的路徑恰好落在其中一份。
SNAPSHOT_PATHS = (
    "apps/", "packages/", "product/", "config/", "docker/", "tests/manual/",
    "package.json", "package-lock.json", "tsconfig.json",
)
SNAPSHOT_NOT_EXECUTED = (
    ".claude/", ".github/", "docs/", "fixtures/", "scripts/", "tests/bootstrap/", "tests/contract/", "tests/eval/",
    ".env.example", ".gitignore", ".nvmrc", "AGENTS.md", "CLAUDE.md", "README.md", "tsconfig.build.json", "vitest.config.ts",
)
# 原樣寫入 manifest，讓讀者看到快照沒有證明什麼。
NOT_COVERED = ("node_modules", "environment_variables", "env_files", "tool_image", "node_version", "batch_directory")
SKIPPED_DIRS = frozenset({"__pycache__", "node_modules"})
GIT_EVIDENCE_KINDS = ("staged", "unstaged", "untracked")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
HEAD_RE = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")


class SnapshotError(Exception):
    """快照無法證明內容；訊息是固定碼，必要時附倉庫相對路徑。呼叫端不得輸出部分結果。"""

    def __init__(self, code: str, rel: str | None = None) -> None:
        # 檔名可含換行等控制字元，跳脫後才不會在 markdown 報告裡偽造出另一行。
        shown = "" if rel is None else ":" + re.sub(r"[\x00-\x1f\x7f]", lambda m: f"\\x{ord(m.group()):02x}", rel)
        super().__init__(code + shown)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def run_git(repo: Path, *args: str) -> bytes:
    # 繼承的 GIT_DIR、GIT_WORK_TREE、GIT_INDEX_FILE 等會讓 git 看向別的倉庫或 index。
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    try:
        return subprocess.check_output(["git", "-C", str(repo), *args], stderr=subprocess.PIPE, env=env)
    except (OSError, subprocess.CalledProcessError):
        raise SnapshotError("snapshot_git_failed") from None


def file_identity(st: os.stat_result) -> tuple[int, ...]:
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns)


def hash_regular_file(path: Path, rel: str, before: os.stat_result) -> list[Any]:
    """[相對路徑, 可執行與否, 大小, 內容摘要]。讀取期間檔案被改寫或替換時失敗，因為讀到的可能不是任何一個完整版本。"""
    digest, size = hashlib.sha256(), 0
    try:
        # O_NONBLOCK：lstat 之後若被換成 FIFO，開啟不會卡住，隨後由身份比對擋下。
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            opened = os.fstat(fd)
            while file_identity(opened) == file_identity(before) and (chunk := os.read(fd, 1 << 20)):
                digest.update(chunk)
                size += len(chunk)
            after = (os.fstat(fd), os.lstat(path))
        finally:
            os.close(fd)
    except OSError:
        raise SnapshotError("snapshot_unreadable", rel) from None
    if any(file_identity(st) != file_identity(before) for st in (opened, *after)) or size != before.st_size:
        raise SnapshotError("snapshot_unstable", rel)
    return [rel, bool(before.st_mode & stat.S_IXUSR), size, digest.hexdigest()]


def walk_entry(path: Path, rel: str, records: list[list[Any]]) -> None:
    """把一個項目及其子項目加入 records；不能證明內容的項目一律拋出，不略過也不記為不存在。"""
    try:
        st = os.lstat(path)
    except OSError:
        raise SnapshotError("snapshot_unreadable", rel) from None
    name = path.name
    if stat.S_ISLNK(st.st_mode):
        raise SnapshotError("snapshot_unsupported_entry:symlink", rel)
    if stat.S_ISREG(st.st_mode):
        if name == ".DS_Store":
            return
        if name == ".env" or (name.startswith(".env.") and name != ".env.example"):
            raise SnapshotError("snapshot_unsupported_entry:credential_file", rel)
        records.append(hash_regular_file(path, rel, st))
        return
    if not stat.S_ISDIR(st.st_mode):
        raise SnapshotError("snapshot_unsupported_entry:special", rel)
    if name in SKIPPED_DIRS:
        return
    try:
        names = os.listdir(path)
    except OSError:
        raise SnapshotError("snapshot_unreadable", rel) from None
    for child in sorted(names, key=os.fsencode):
        try:
            # Python 以替代字元表示無效 UTF-8 的檔名而不報錯，所以主動檢查；錯誤只附上層目錄。
            child.encode("utf-8", "strict")
        except UnicodeEncodeError:
            raise SnapshotError("snapshot_unsupported_entry:name_encoding", rel) from None
        walk_entry(path / child, f"{rel}/{child}", records)


def hash_path(repo: Path, listed: str) -> dict[str, Any]:
    """清單中一個路徑的存在與否、檔案數與內容摘要。直接讀檔案系統，不靠 Git 列舉。"""
    parts = listed.rstrip("/").split("/")
    for depth in range(1, len(parts) + 1):
        rel = "/".join(parts[:depth])
        try:
            # 不可用 Path.exists()：它跟隨連結，失效連結會被誤記為「不存在」。
            st = os.lstat(repo / rel)
        except FileNotFoundError:
            return {"exists": False, "fileCount": 0, "sha256": None}
        except OSError:
            raise SnapshotError("snapshot_unreadable", rel) from None
        if stat.S_ISLNK(st.st_mode):
            raise SnapshotError("snapshot_unsupported_entry:symlink", rel)
    records: list[list[Any]] = []
    walk_entry(repo / rel, rel, records)
    records.sort(key=lambda record: record[0].encode("utf-8"))
    # 每筆以 JSON 編碼，檔名含空格、換行或引號也不會產生歧義。
    lines = "".join(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n" for record in records)
    return {"exists": True, "fileCount": len(records), "sha256": sha256_bytes(lines.encode("utf-8"))}


def git_evidence(repo: Path) -> dict[str, Any]:
    """受審當時的暫存狀態，只作說明；內容是否一致只由位元組摘要決定。"""
    raw = run_git(repo, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "-z",
                  "--untracked-files=all", "--no-renames", "--", *SNAPSHOT_PATHS)
    paths: dict[str, list[bytes]] = {kind: [] for kind in GIT_EVIDENCE_KINDS}
    for entry in raw.split(b"\0"):
        kind = entry[:2]
        if kind == b"? ":
            paths["untracked"].append(entry[2:])
        elif kind in (b"1 ", b"u "):
            # `1 XY …` 在路徑前有 8 個欄位，未合併的 `u XY …` 有 10 個；路徑本身可含空格。
            path = entry.split(b" ", 8 if kind == b"1 " else 10)[-1]
            if entry[2:3] != b".":
                paths["staged"].append(path)
            if entry[3:4] != b".":
                paths["unstaged"].append(path)
        elif entry:
            raise SnapshotError("snapshot_git_failed")
    return {kind: {"count": len(found), "sha256": sha256_bytes(b"".join(p + b"\0" for p in sorted(found)))} for kind, found in paths.items()}


def compute_snapshot(repo: Path) -> dict[str, Any]:
    repo = repo.resolve()
    return {
        "head": run_git(repo, "rev-parse", "HEAD").decode("utf-8").strip(),
        "content": {listed: hash_path(repo, listed) for listed in SNAPSHOT_PATHS},
        "dist": hash_path(repo, "dist"),
        "gitEvidence": git_evidence(repo),
        "notCovered": list(NOT_COVERED),
    }


def build_manifest_template(repo: Path) -> dict[str, Any]:
    return {
        "schemaVersion": MANIFEST_SCHEMA_VERSION,
        "snapshot": compute_snapshot(repo),
        "authorization": None,
        "independentAudit": None,
        "deterministicTestsPassed": None,
        "antiLeakClean": None,
        "boundaryChange": False,
        "notes": "Fill authorization, independentAudit, deterministicTestsPassed, and antiLeakClean before Step 4.",
    }


MANIFEST_FIELDS = frozenset({"schemaVersion", "snapshot", "authorization", "independentAudit", "deterministicTestsPassed", "antiLeakClean", "boundaryChange", "notes"})
SNAPSHOT_FIELDS = frozenset({"head", "content", "dist", "gitEvidence", "notCovered"})


def is_count(value: Any) -> bool:
    return type(value) is int and value >= 0


def is_digest(value: Any) -> bool:
    return isinstance(value, str) and SHA256_RE.fullmatch(value) is not None


def is_tree_record(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) != {"exists", "fileCount", "sha256"}:
        return False
    if value["exists"] is True:
        return is_count(value["fileCount"]) and is_digest(value["sha256"])
    return value["exists"] is False and is_count(value["fileCount"]) and value["fileCount"] == 0 and value["sha256"] is None


def is_blank(value: Any) -> bool:
    return not isinstance(value, str) or not value.strip()


def snapshot_structure_errors(snapshot: Any) -> list[str]:
    if not isinstance(snapshot, dict):
        return ["snapshot_missing"]
    errors: list[str] = []
    head, content, evidence = snapshot.get("head"), snapshot.get("content"), snapshot.get("gitEvidence")
    if not isinstance(head, str) or not HEAD_RE.fullmatch(head):
        errors.append("manifest_invalid:snapshot.head")
    if not isinstance(content, dict):
        errors.append("manifest_invalid:snapshot.content")
    else:
        for listed in SNAPSHOT_PATHS:
            if listed not in content:
                errors.append(f"manifest_invalid:snapshot.content.missing:{listed}")
            elif not is_tree_record(content[listed]):
                errors.append(f"manifest_invalid:snapshot.content.type:{listed}")
        if not set(content) <= set(SNAPSHOT_PATHS):
            errors.append("manifest_invalid:snapshot.content.unknown")
    if not is_tree_record(snapshot.get("dist")):
        errors.append("manifest_invalid:snapshot.dist")
    if not isinstance(evidence, dict) or set(evidence) != set(GIT_EVIDENCE_KINDS) or any(
        not isinstance(item, dict) or set(item) != {"count", "sha256"} or not is_count(item["count"]) or not is_digest(item["sha256"])
        for item in evidence.values()
    ):
        errors.append("manifest_invalid:snapshot.gitEvidence")
    if snapshot.get("notCovered") != list(NOT_COVERED):
        errors.append("manifest_invalid:snapshot.notCovered")
    return errors


def audit_errors(audit: Any) -> tuple[list[str], list[str]]:
    """(結構錯誤, 審查錯誤)。字串一律是結構錯誤：它說不出作者與審計者，等於繞過自審檢查。"""
    if audit is None or audit == {}:
        return [], ["field_missing:independentAudit"]
    if not isinstance(audit, dict):
        return ["manifest_invalid:independentAudit"], []
    author, reviewer = audit.get("author"), audit.get("reviewer")
    named = not is_blank(author) and not is_blank(reviewer)
    valid = (named and set(audit) <= {"author", "reviewer", "selfAudit", "reference"}
             and isinstance(audit.get("selfAudit", False), bool) and isinstance(audit.get("reference", ""), str))
    same = named and author.strip().casefold() == reviewer.strip().casefold()
    return ([] if valid else ["manifest_invalid:independentAudit"],
            ["invalid_independent_audit:self_audit_disallowed"] if same or audit.get("selfAudit") is True else [])


def manifest_errors(manifest: dict[str, Any]) -> tuple[list[str], list[str]]:
    """(結構錯誤, 審查錯誤)。有結構錯誤時 manifest 的內容不可信，呼叫端不得再拿它比對。"""
    snapshot, authorization = manifest.get("snapshot"), manifest.get("authorization")
    structure = snapshot_structure_errors(snapshot)
    review: list[str] = []
    if authorization is None or authorization == {} or (isinstance(authorization, str) and not authorization.strip()):
        review.append("field_missing:authorization")
    elif not isinstance(authorization, (str, dict)):
        structure.append("manifest_invalid:authorization")
    audit_structure, audit_review = audit_errors(manifest.get("independentAudit"))
    structure += audit_structure
    review += audit_review
    review += [f"check_not_true:{field}" for field in ("deterministicTestsPassed", "antiLeakClean") if manifest.get(field) is not True]
    if not isinstance(manifest.get("boundaryChange"), bool):
        structure.append("manifest_invalid:boundaryChange")
    if not isinstance(manifest.get("notes"), str):
        structure.append("manifest_invalid:notes")
    if not set(manifest) <= MANIFEST_FIELDS or (isinstance(snapshot, dict) and not set(snapshot) <= SNAPSHOT_FIELDS):
        structure.append("manifest_invalid:unknown_field")
    return structure, review


def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate key")
    return result


def verify_manifest(repo: Path, manifest_path: Path) -> dict[str, Any]:
    if not manifest_path.is_file():
        return {"ok": False, "errors": [f"manifest_missing:{manifest_path}"]}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    except Exception as exc:
        return {"ok": False, "errors": [f"manifest_invalid_json:{type(exc).__name__}"]}
    if not isinstance(manifest, dict):
        return {"ok": False, "errors": ["manifest_not_object"]}
    version = manifest.get("schemaVersion")
    # 第 1 版沒有涵蓋範圍的證據，不讀取；True 與 2.0 在 Python 會等於整數，所以比對型別。
    if type(version) is not int or version != MANIFEST_SCHEMA_VERSION:
        return {"ok": False, "errors": ["manifest_schema_unsupported"]}

    structure, errors = manifest_errors(manifest)
    if structure:
        return {"ok": False, "errors": structure + errors}

    expected = manifest["snapshot"]
    try:
        actual = compute_snapshot(repo)
    except SnapshotError as exc:
        return {"ok": False, "errors": [*errors, str(exc)]}
    if expected["head"] != actual["head"]:
        errors.append("snapshot_mismatch:head")
    errors += [f"snapshot_mismatch:content:{listed}" for listed in SNAPSHOT_PATHS if expected["content"][listed] != actual["content"][listed]]
    if expected["dist"] != actual["dist"]:
        errors.append("snapshot_mismatch:dist")
    result = {"ok": not errors, "errors": errors, "actual": actual}
    if expected["gitEvidence"] != actual["gitEvidence"]:
        # `git add` 不改變執行內容，所以只提示，不算失敗。
        result["gitEvidenceChanged"] = True
    return result


# Closed tool whitelist (current launcher MANAGED_TOOLS, legacy host-only intake tools for old records, and known native tools); `ctf_*` plugin IDs fold into dotted names.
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
ALLOWED_CLOSURE_REASONS = frozenset({"turn_model_calls", "turn_wall_clock", "stagnation", "time_reserve", "context_pressure", "checkpoint_grace_exhausted"})
# V22 closed vocabularies of the checkpoint and heavy-reasoning events; anything else is `other`.
ALLOWED_CHECKPOINT_REASONS = frozenset({"turn_wall_clock", "turn_model_calls", "post_compaction", "heavy_reasoning_streak", "heavy_reasoning_total_ms"})
ALLOWED_HEAVY_TRIGGERS = frozenset({"tokens", "duration", "both"})
ALLOWED_TIMEOUT_SOURCES = frozenset({"none", "overall_deadline", "request_timeout", "stream_idle_timeout", "reasoning_timeout", "provider_retry_limit"})
# Closed dispatch-role set for registered dispatch totals (first dispatches and re-dispatches together).
DISPATCH_ROLES = ("domain-solver", "recovery-critic", "engineer", "verifier")


def vocabulary_key(raw: Any, allowed: frozenset[str]) -> str:
    """Map a fact onto a closed vocabulary; the raw value never leaves this function."""
    if raw is None or raw == "":
        return "unknown"
    return raw if isinstance(raw, str) and raw in allowed else "other"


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


# The only files a report reads, relative to the run directory.
RUN_FILES = {
    "state": "state/run.json",
    "completion": "evidence/completion-results.json",
    "audit": "evidence/control-audit.json",
    "progress": "progress.jsonl",
}
# V18 `--replay-metrics` only: the two further structured files of the fixed six-source set.
REPLAY_FILES = {
    "modelCalls": "evidence/model-calls.json",
    "toolResources": "evidence/tool-resources.json",
}
# Areas a fixed source must never resolve into, even through a link that stays inside the run: transcripts and solving data.
# `engine/` is the engine working directory (`opencode/` in runs recorded before the Pi engine); `pi/` holds the Pi session state.
LEGACY_ENGINE_DIR = "open" + "code"
FORBIDDEN_TOP_DIRS = frozenset({"workspace", "engine", LEGACY_ENGINE_DIR, "pi", "learning"})
FORBIDDEN_ANY_DIRS = frozenset({"materials", "transcripts"})
TRANSCRIPT_NAME_RE = re.compile(r"(?:messages-.*|.*transcript.*)", re.IGNORECASE)


def forbidden_target(run_dir: Path, real: Path) -> bool:
    """True when a resolved source path lies in a transcript or solving-data area of the run."""
    parts = real.relative_to(run_dir).parts
    return bool(parts) and (parts[0] in FORBIDDEN_TOP_DIRS or any(part in FORBIDDEN_ANY_DIRS for part in parts[:-1])
                            or TRANSCRIPT_NAME_RE.fullmatch(parts[-1]) is not None)


def read_run_file(run_dir: Path, rel: str) -> tuple[str, bytes | None]:
    """Reads one file of an already resolved run directory once: `ok`, `missing`, `escaped` (a link out of the run),
    `forbidden` (a link into a transcript or solving-data area of the run) or `unreadable`."""
    try:
        real = (run_dir / rel).resolve(strict=True)
        if not real.is_relative_to(run_dir):
            return "escaped", None
        if forbidden_target(run_dir, real):
            return "forbidden", None
        if not real.is_file():
            return "missing", None
    except (FileNotFoundError, NotADirectoryError):
        return "missing", None
    except (OSError, RuntimeError):
        return "unreadable", None
    try:
        return "ok", real.read_bytes()
    except OSError:
        return "unreadable", None


class RunSnapshot:
    """One read of the fixed structured files; the report and its diagnostics see the same bytes."""

    def __init__(self, run_dir: Path, replay: bool = False) -> None:
        self.status: dict[str, str] = {}
        raw: dict[str, bytes | None] = {}
        for key, rel in {**RUN_FILES, **(REPLAY_FILES if replay else {})}.items():
            self.status[key], raw[key] = read_run_file(run_dir, rel)
        self.state, self.completion, self.audit = (parse_json(raw[key]) for key in ("state", "completion", "audit"))
        # Read only for `--replay-metrics`; None otherwise.
        self.model_calls, self.tool_resources = (parse_json(raw.get(key)) for key in REPLAY_FILES)
        # Invalid UTF-8 or JSON costs its own line only.
        self.progress: list[Any] = []
        self.progress_bad_lines = 0
        for line in (raw["progress"] or b"").split(b"\n"):
            if not line.strip():
                continue
            row = parse_json(line)
            if row is None:
                self.progress_bad_lines += 1
            else:
                self.progress.append(row)


def parse_json(raw: bytes | None) -> Any:
    if raw is None:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None


def analyze_run(
    run_dir: Path,
    diagnostics: bool = False,
    replay: bool = False,
    replay_version: int = 1,
) -> dict[str, Any]:
    if type(replay_version) is not int or replay_version not in (1, 2):
        raise ValueError("unsupported replay_version")
    if not replay and replay_version != 1:
        raise ValueError("replay_version requires replay=True")
    run_dir = run_dir.resolve()
    name = run_dir.name
    snap = RunSnapshot(run_dir, replay)
    comp, run_state, audit = snap.completion, snap.state, snap.audit
    has_progress = snap.status["progress"] in ("ok", "unreadable")

    solved: bool | None = None
    submissions = 0
    if isinstance(comp, (list, dict)):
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
    checkpoints_due: dict[str, int] = collections.Counter()
    checkpoints_presented = 0
    heavy_reasoning: dict[str, int] = collections.Counter()
    timeout_sources: dict[str, int] = collections.Counter()
    tested_premise_entry_ids: set[int] = set()
    tested_non_exec_events = 0
    tested_non_exec_entry_ids: set[int] = set()
    tested_non_exec_first_seq: int | None = None
    superseded_ids: set[int] = set()

    for e in snap.progress:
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
        elif op == "solver.checkpoint":
            checkpoints_due[vocabulary_key(facts.get("reason"), ALLOWED_CHECKPOINT_REASONS)] += 1
        elif op == "solver.checkpoint.presented":
            checkpoints_presented += 1
        elif op == "model.heavy_reasoning":
            heavy_reasoning[vocabulary_key(facts.get("trigger"), ALLOWED_HEAVY_TRIGGERS)] += 1
        elif op == "model.settled":
            timeout_sources[vocabulary_key(facts.get("timeoutSource"), ALLOWED_TIMEOUT_SOURCES)] += 1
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
    # Only a run that produced a V22 event gets this block, so every other report keeps its shape.
    reasoning_governed = bool(checkpoints_due or checkpoints_presented or heavy_reasoning or timeout_sources["reasoning_timeout"])

    return {
        "run": name,
        "hasAudit": audit is not None,
        "hasProgress": has_progress,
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
        **({"checkpoints": {
            "due": dict(checkpoints_due),
            "presented": checkpoints_presented,
            "heavyReasoning": dict(heavy_reasoning),
            "timeoutSources": {key: count for key, count in timeout_sources.items() if key != "none" and count},
        }} if reasoning_governed else {}),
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
        **({"diagnostics": diagnose_run(snap)} if diagnostics else {}),
        **({"replayMetrics": replay_metrics(snap, replay_version)} if replay else {}),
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
    for position, r in enumerate(report["runs"], 1):
        if "diagnostics" in r:
            lines += ["", *render_diagnostics(position, r["diagnostics"])[:-1]]
    for position, r in enumerate(report["runs"], 1):
        if "replayMetrics" in r:
            lines += ["", *render_replay(position, r["replayMetrics"])[:-1]]
    return "\n".join(lines)


# ---------------------------------------------------------------- V13 `check --diagnostics`
#
# One closed builder per section. Only fixed keys, closed enums, booleans, counts, milliseconds, ratios and sequence numbers leave it:
# raw ids, refs, paths, reasons and argument text are used as in-memory join keys and then dropped.
# Conventions: an unknown value is None, never 0; a zero is reported only when its source stream lost nothing; a problem that touches a
# section makes it `partial`; a section without its source is `unavailable`.

DIAGNOSTICS_VERSION = 2
MAX_SAFE_INTEGER = 2**53 - 1
RUN_ROLES = ("coordinator", "intake", "recon", "reference", "strategy", "domain-solver", "engineer", "verifier", "recovery-critic",
             "static-analyst")
LIFECYCLE_ROLES = ("domain-solver", "recovery-critic", "recon", "engineer", "verifier", "static-analyst", "other")
NOTE_ROLE = "recovery-critic"
CLOSURE_ROLE = "domain-solver"
MODEL_OUTCOMES = frozenset({"completed", "request_timeout", "stream_stalled", "provider_error", "cancelled", "deadline_exceeded",
                            "budget_exceeded", "local_error", "incomplete"})
# Run-level reliability stops (model-reliability.ts) and the call outcome that locks each of them.
PROVIDER_STOP_OUTCOMES = {"provider_error": "provider_error", "model_request_timeout": "request_timeout", "model_stream_stalled": "stream_stalled"}
CHILD_TIMEOUT_OUTCOMES = frozenset({"request_timeout", "stream_stalled"})
CHILD_TIMEOUT_REASONS = frozenset({"child_model_request_timeout", "child_model_stream_stalled"})
INTERRUPTIONS = ("provider_path", "global_deadline", "child_timeout_observed", "none", "unknown")
EXPOSURE_KEYS = ("solverExecution", "criticReview", "solverClosure", "closureCap", "providerRetry", "childIsolation")
EXPOSURE_CLASSES = {"valid": "valid", "not_exposed": "notExposed", "unknown": "unknown", "interrupted": "interrupted"}
SECTIONS = ("timing", "lifecycle", "tools", "termination", "concurrency")
PROBLEM_CODES = frozenset({
    # sources and identity
    "state_missing", "audit_missing", "progress_missing", "completion_missing", "source_invalid", "source_escaped", "empty_stream",
    "run_id_missing", "run_id_mismatch", "audit_unbound",
    # streams
    "malformed_event", "out_of_order", "time_reversed", "duplicate_event", "conflicting_event", "seq_gap", "tail_missing", "unpaired_event",
    "stream_conflict", "invalid_number",
    # model calls and the observation window
    "duplicate_admission", "unsettled_call", "duplicate_settlement", "settled_without_admission", "pair_mismatch", "interval_inverted",
    "duration_mismatch", "unknown_outcome", "interval_out_of_window", "tool_duration_missing", "window_truncated", "window_unverified",
    "launcher_close_missing", "launcher_close_conflict",
    # executions
    "malformed_execution", "duplicate_execution", "dispatch_unmatched", "dispatch_without_execution", "binding_conflict", "binding_unconfirmed",
    "session_scope_ambiguous", "execution_end_unknown", "unknown_execution_ref", "unattributed_note", "duplicate_isolation",
    "isolation_ref_missing", "isolation_unattributed", "cap_facts_invalid",
    # tools and termination
    "duplicate_registration", "settled_without_registration", "settle_status_conflict", "unlinked_denial", "job_result_conflict",
    "stop_reason_conflict", "terminal_role_unresolved", "unconfirmed_retry", "diagnostics_failed",
})


def safe_int(value: Any, minimum: int = 0) -> int | None:
    """A JSON integer in [minimum, 2^53-1]; bool, float, negative and out-of-range values are None."""
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= MAX_SAFE_INTEGER:
        return None
    return value


def safe_ms(value: Any) -> int | float | None:
    """A finite, non-negative number of milliseconds; integral floats become integers, fractions are kept."""
    if isinstance(value, float):
        if not math.isfinite(value) or not 0 <= value <= MAX_SAFE_INTEGER:
            return None
        return int(value) if value.is_integer() else value
    return safe_int(value)


def tidy(value: int | float | None) -> int | float | None:
    return int(value) if isinstance(value, float) and value.is_integer() else value


def text_key(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def obj(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def canonical_row(value: Any) -> str | None:
    try:
        return json.dumps(value, sort_keys=True, ensure_ascii=True)
    except (TypeError, ValueError, RecursionError):
        return None


class SectionQuality:
    """Closed problem codes with a count and the first affected seq; the only place a section's completeness is decided."""

    def __init__(self) -> None:
        self.problems: dict[str, dict[str, int | None]] = {}

    def note(self, code: str, seq: int | None = None, count: int = 1) -> None:
        if code not in PROBLEM_CODES:
            raise ValueError("problem code outside the closed set")
        entry = self.problems.setdefault(code, {"count": 0, "firstSeq": None})
        entry["count"] = (entry["count"] or 0) + count
        if seq is not None and (entry["firstSeq"] is None or seq < entry["firstSeq"]):
            entry["firstSeq"] = seq

    def absorb(self, problems: list[tuple[str, int | None, int]]) -> None:
        for code, seq, count in problems:
            self.note(code, seq, count)

    def shape(self, available: bool) -> dict[str, Any]:
        return {"status": "unavailable" if not available else "partial" if self.problems else "complete",
                "problems": dict(sorted(self.problems.items()))}


class Stream:
    """One seq-ordered event stream. `lossy`: at least one event is missing or contested, so a zero count proves nothing."""

    def __init__(self, available: bool) -> None:
        self.available = available
        self.events: list[dict[str, Any]] = []
        self.problems: list[tuple[str, int | None, int]] = []
        self.lossy = not available
        self.clock_ok = True

    def problem(self, code: str, seq: int | None = None, count: int = 1, lossy: bool = False) -> None:
        self.problems.append((code, seq, count))
        self.lossy = self.lossy or lossy

    def last_seq(self) -> int | None:
        return self.events[-1]["seq"] if self.events else None


def normalize_stream(rows: list[Any], well_formed: Any) -> Stream:
    """Reports raw order, duplicates, conflicts, gaps and clock reversals, then keeps each uncontested event once, ordered by seq.

    `well_formed(row)` returns the normalized event or None. Streams start at seq 1 (control-service.ts `record`).
    """
    stream = Stream(True)
    by_seq: dict[int, list[tuple[str | None, dict[str, Any]]]] = {}
    seen: set[int] = set()
    previous: int | None = None
    for row in rows:
        seq = safe_int(row.get("seq"), 1) if isinstance(row, dict) else None
        event = well_formed(row) if seq is not None else None
        if seq is not None:
            seen.add(seq)
        if event is None:
            stream.problem("malformed_event", seq, lossy=True)
            continue
        if previous is not None and seq < previous:
            stream.problem("out_of_order", seq)
        previous = seq
        by_seq.setdefault(seq, []).append((canonical_row(row), event))
    if not seen and not stream.problems:
        stream.problem("empty_stream", lossy=True)
    expected = 1
    for seq in sorted(seen):
        if seq > expected:
            stream.problem("seq_gap", expected, seq - expected, lossy=True)
        expected = seq + 1
    last_t: int | float | None = None
    for seq in sorted(by_seq):
        variants = by_seq[seq]
        first = variants[0][0]
        if len(variants) > 1:
            if first is not None and all(text == first for text, _ in variants):
                stream.problem("duplicate_event", seq, len(variants) - 1)
            else:
                stream.problem("conflicting_event", seq, lossy=True)
                continue
        event = variants[0][1]
        if last_t is not None and event["t"] < last_t:
            stream.problem("time_reversed", seq)
            stream.clock_ok = False
        last_t = event["t"]
        stream.events.append(event)
    return stream


def audit_event(row: dict[str, Any]) -> dict[str, Any] | None:
    t, op, session, allow = safe_ms(row.get("t")), text_key(row.get("op")), row.get("sessionID"), row.get("allow")
    if t is None or op is None or not isinstance(session, str) or not isinstance(allow, bool):
        return None
    return {"seq": row["seq"], "t": t, "op": op, "session": session, "allow": allow, "role": text_key(row.get("role")),
            "reason": row.get("reason"), "detail": obj(row.get("detail"))}


def progress_event(row: dict[str, Any]) -> dict[str, Any] | None:
    t, op, session, status = safe_ms(row.get("elapsedMs")), text_key(row.get("op")), row.get("sessionId"), text_key(row.get("status"))
    if t is None or op is None or not isinstance(session, str) or status is None:
        return None
    return {"seq": row["seq"], "t": t, "op": op, "session": session, "status": status, "role": text_key(row.get("role")),
            "detail": obj(row.get("facts"))}


class RunIndex:
    """One event index per run, built once from the snapshot and shared by every section."""

    def __init__(self, snap: RunSnapshot) -> None:
        self.snap = snap
        self.identity: list[tuple[str, int | None, int]] = []
        self.state_problems: list[tuple[str, int | None, int]] = []
        self.state = snap.state if isinstance(snap.state, dict) else None
        if self.state is None:
            self.state_problems.append((source_problem(snap.status["state"], "state_missing"), None, 1))
        self.run_id = text_key((self.state or {}).get("runId"))
        if self.run_id is None:
            self.identity.append(("run_id_missing", None, 1))
        self.progress = self._progress_stream()
        self.audit = self._audit_stream()
        self._bind_streams()
        timeline = (self.state or {}).get("timeline")
        self.timeline = [item for item in timeline if isinstance(item, dict)] if isinstance(timeline, list) else []
        self.budget = obj((self.state or {}).get("budget"))
        self.by_op: dict[str, list[dict[str, Any]]] = {}
        self.by_session: dict[str, list[dict[str, Any]]] = {}
        for event in self.audit.events:
            self.by_op.setdefault(event["op"], []).append(event)
            self.by_session.setdefault(event["session"], []).append(event)
        self.call_problems: list[tuple[str, int | None, int]] = []
        self.calls = self._pair_model_calls()
        self.stop = next(iter(self.ops("stop_marked")), None)

    def ops(self, op: str, allow: bool | None = True) -> list[dict[str, Any]]:
        return [e for e in self.by_op.get(op, []) if allow is None or e["allow"] is allow]

    def _progress_stream(self) -> Stream:
        snap = self.snap
        if snap.status["progress"] != "ok":
            stream = Stream(False)
            stream.problem(source_problem(snap.status["progress"], "progress_missing"))
            return stream
        # `root.continuation` is written by the launcher on its own clock and repeats the last audit seq (launch.ts): not a service event.
        rows = [row for row in snap.progress if not (isinstance(row, dict) and row.get("op") == "root.continuation")]
        ids = {row["runId"] for row in rows if isinstance(row, dict) and text_key(row.get("runId"))}
        reference = self.run_id if self.run_id is not None else next(iter(ids)) if len(ids) == 1 else None
        if self.run_id is None:
            self.run_id = reference
        foreign: list[int | None] = []
        missing: list[int | None] = []
        kept: list[Any] = []
        for row in rows:
            if not isinstance(row, dict):
                kept.append(row)
                continue
            run = text_key(row.get("runId"))
            if run is None:
                missing.append(safe_int(row.get("seq"), 1))
            elif run != reference:
                foreign.append(safe_int(row.get("seq"), 1))
                continue
            kept.append(row)
        stream = normalize_stream(kept, progress_event)
        if snap.progress_bad_lines:
            stream.problem("malformed_event", None, snap.progress_bad_lines, lossy=True)
        for seq in foreign:
            stream.problem("run_id_mismatch", seq, lossy=True)
        for seq in missing:
            stream.problem("run_id_missing", seq)
        return stream

    def _audit_stream(self) -> Stream:
        if not isinstance(self.snap.audit, list):
            stream = Stream(False)
            stream.problem(source_problem(self.snap.status["audit"], "audit_missing"))
            return stream
        return normalize_stream(self.snap.audit, audit_event)

    def _bind_streams(self) -> None:
        """The audit carries no run id: it is bound through the same seq, op, session, role, clock and admission in progress.jsonl.

        A contested event is dropped from both streams; an event only one stream has is reported against the sections that join them.
        """
        self.join_problems: list[tuple[str, int | None, int]] = []
        audit, progress = self.audit, self.progress
        if not audit.available:
            return
        if not progress.available:
            self.identity.append(("audit_unbound", None, 1))
            return
        left = {e["seq"]: e for e in audit.events}
        right = {e["seq"]: e for e in progress.events}
        contested = {seq for seq in left.keys() & right.keys() if any(left[seq][k] != right[seq][k] for k in ("op", "session", "role", "t"))
                     or left[seq]["allow"] is (right[seq]["status"] in ("denied", "unknown"))}
        if not (left.keys() & right.keys()) - contested:
            self.identity.append(("audit_unbound", None, 1))
        if contested:
            for stream in (audit, progress):
                stream.problem("stream_conflict", min(contested), len(contested), lossy=True)
                stream.events = [e for e in stream.events if e["seq"] not in contested]
        only = left.keys() ^ right.keys()
        if only:
            self.join_problems.append(("unpaired_event", min(only), len(only)))
        ends = max(left, default=0), max(right, default=0)
        for stream, own, other in ((audit, *ends), (progress, *reversed(ends))):
            if own < other:
                stream.problem("tail_missing", own + 1, other - own, lossy=True)

    def _pair_model_calls(self) -> dict[int, dict[str, Any]]:
        """admitNo -> one admission with its unique settlement (same session and role), or the admission alone with `settled` None."""
        note = lambda code, seq: self.call_problems.append((code, seq, 1))
        admissions: dict[int, list[dict[str, Any]]] = {}
        settlements: dict[int, list[dict[str, Any]]] = {}
        for op, groups in (("model.call", admissions), ("model.settled", settlements)):
            for event in self.ops(op):
                number = safe_int(event["detail"].get("admitNo"), 1)
                if number is None:
                    note("invalid_number", event["seq"])
                else:
                    groups.setdefault(number, []).append(event)
        calls: dict[int, dict[str, Any]] = {}
        for number, events in admissions.items():
            start = events[0]
            call = {"no": number, "start": start, "settled": None, "durationMs": None, "outcome": None, "unique": len(events) == 1}
            calls[number] = call
            if len(events) > 1:
                note("duplicate_admission", events[1]["seq"])
                continue
            ends = settlements.get(number, [])
            if not ends:
                note("unsettled_call", start["seq"])
                continue
            if len(ends) > 1:
                note("duplicate_settlement", ends[1]["seq"])
                continue
            end = ends[0]
            if end["session"] != start["session"] or end["role"] != start["role"]:
                note("pair_mismatch", end["seq"])
                continue
            if end["seq"] < start["seq"] or end["t"] < start["t"]:
                note("interval_inverted", end["seq"])
                continue
            duration, outcome = safe_ms(end["detail"].get("durationMs")), end["detail"].get("outcome")
            if duration is None:
                note("invalid_number", end["seq"])
            elif abs((end["t"] - start["t"]) - duration) > 1:
                note("duration_mismatch", end["seq"])
            if not isinstance(outcome, str) or outcome not in MODEL_OUTCOMES:
                note("unknown_outcome", end["seq"])
                outcome = None
            call.update(settled=end, durationMs=duration, outcome=outcome)
        for number, events in settlements.items():
            if number not in admissions:
                note("settled_without_admission", events[0]["seq"])
        return calls


def source_problem(status: str, missing_code: str) -> str:
    return {"missing": missing_code, "escaped": "source_escaped", "forbidden": "source_escaped"}.get(status, "source_invalid")


def known(count: int, lossy: bool) -> int | None:
    """A zero from a stream that lost events is unknown, never 0."""
    return None if lossy and count == 0 else count


def tally(values: list[bool | None]) -> int | None:
    """Number of True facts; 0 only when every fact is known."""
    hits = sum(1 for v in values if v is True)
    return None if hits == 0 and any(v is None for v in values) else hits


def merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    merged: list[tuple[float, float]] = []
    for start, end in sorted(intervals):
        if end <= start:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def covered(merged: list[tuple[float, float]]) -> int | float:
    return sum(end - start for start, end in merged)


def overlap(left: list[tuple[float, float]], right: list[tuple[float, float]]) -> int | float:
    total, i, j = 0, 0, 0
    while i < len(left) and j < len(right):
        total += max(0, min(left[i][1], right[j][1]) - max(left[i][0], right[j][0]))
        if left[i][1] <= right[j][1]:
            i += 1
        else:
            j += 1
    return total


def exclusive_quantile(sorted_values: list[int | float], numerator: int, denominator: int) -> int | float | None:
    """Linear interpolation at the exclusive rank (n+1)*p; None when that rank falls outside 1..n."""
    rank, remainder = divmod((len(sorted_values) + 1) * numerator, denominator)
    if rank < 1 or rank > len(sorted_values) or (rank == len(sorted_values) and remainder):
        return None
    low = sorted_values[rank - 1]
    return tidy(low if not remainder else low + (sorted_values[rank] - low) * remainder / denominator)


# The launcher books this once its engine has closed; runs recorded before the Pi engine say opencode_closed.
ENGINE_CLOSED_EVENTS = ("engine_closed", "opencode_closed")


def window_truncated(index: RunIndex) -> bool | None:
    """False only for a fully recorded end: terminal state, matching stop_marked, the stop sequence in both streams and the engine close.

    A deadline or provider stop recorded to its end is a complete window. None: a source needed to judge it is absent.
    """
    if index.state is None or not index.audit.available or not index.progress.available:
        return None
    reason = closed_key(index.state.get("stopReason"), ALLOWED_STOP_REASONS)
    stop = index.stop
    ended = stop is not None and any(e["seq"] > stop["seq"] for e in index.ops("stop_enumerated"))
    recorded = ended and any(e["op"] == "stop_enumerated" for e in index.progress.events) and index.progress.last_seq() == index.audit.last_seq()
    closed = any(item.get("event") in ENGINE_CLOSED_EVENTS for item in index.timeline)
    return not (closed_key(index.state.get("status"), ALLOWED_RUN_STATUSES) not in (None, "other") and reason not in (None, "other")
                and recorded and stop["detail"].get("reason") == index.state.get("stopReason") and closed)


def diagnose_timing(index: RunIndex, q: SectionQuality) -> dict[str, Any]:
    q.absorb(index.identity + index.state_problems + index.audit.problems + index.progress.problems + index.join_problems + index.call_problems)
    audit, progress = index.audit, index.progress
    # The launcher books `model.usage` once the engine has closed and learning is done, so the run of them at the very end is no service time.
    # Every other event counts, also one after the close: leaving those out would hide it. Truncation still compares the whole streams.
    window = next((e["t"] for e in reversed(progress.events) if e["op"] != "model.usage"), None)
    truncated = window_truncated(index)
    if truncated is not False:
        q.note("window_truncated" if truncated else "window_unverified")
    closes = [item for item in index.timeline if item.get("event") in ENGINE_CLOSED_EVENTS]
    closed_ms = safe_ms(closes[0].get("t")) if len(closes) == 1 else None
    if index.state is not None and closed_ms is None:
        q.note("launcher_close_missing" if not closes else "launcher_close_conflict" if len(closes) > 1 else "invalid_number")

    calls = list(index.calls.values())
    paired = [c for c in calls if c["settled"] is not None]
    durations = [c["durationMs"] for c in paired]
    durations_known = all(d is not None for d in durations) and bool(paired or not calls and not audit.lossy)
    completed = sorted(c["durationMs"] for c in paired if c["outcome"] == "completed" and c["durationMs"] is not None)
    completed_known = durations_known and all(c["outcome"] is not None for c in paired)

    spans = [(c["start"]["t"], c["settled"]["t"]) for c in paired]
    union = None if len(paired) != len(calls) or audit.lossy or not audit.clock_ok else covered(merge_intervals(spans))
    tools: list[tuple[float, float]] | None = [] if not progress.lossy and progress.clock_ok else None
    in_window = window is not None
    if window is not None:
        late = [c["settled"]["seq"] for c in paired if c["settled"]["t"] > window]
        if late:
            q.note("interval_out_of_window", min(late), len(late))
            in_window = False
    for event in progress.events:
        if event["op"] != "tool.settled":
            continue
        raw = event["detail"].get("durationMs")
        duration = safe_ms(raw)
        if duration is None:
            q.note("tool_duration_missing" if raw is None else "invalid_number", event["seq"])
            tools = None
        elif duration > event["t"]:
            q.note("interval_out_of_window", event["seq"])
            tools = None
        elif tools is not None:
            tools.append((event["t"] - duration, event["t"]))
    tool_only = None
    if tools is not None and union is not None:
        merged = merge_intervals(tools)
        tool_only = covered(merged) - overlap(merged, merge_intervals(spans))
    exact = in_window and union is not None
    return {
        "serviceWindowMs": window,
        "launcherClosedMs": closed_ms,
        "windowTruncated": truncated,
        "admitted": known(len(calls), audit.lossy),
        "paired": known(len(paired), audit.lossy),
        "sumDurationMs": tidy(sum(durations)) if durations_known else None,
        "unionMs": tidy(union),
        "coverageRatio": union / window if exact and window and truncated is False else None,
        "toolOnlyMs": tidy(tool_only),
        "residualMs": tidy(window - union - tool_only) if exact and tool_only is not None else None,
        "completedCount": known(len(completed), audit.lossy) if completed_known else None,
        "completedP50Ms": exclusive_quantile(completed, 1, 2) if completed_known else None,
        "completedP90ExclusiveMs": exclusive_quantile(completed, 9, 10) if completed_known else None,
        "completedMaxMs": completed[-1] if completed_known and completed else None,
        "allMaxMs": max(durations) if durations_known and durations else None,
    }


# Host events that end one execution. `sync.result` and a last settled model call are deliberately absent: neither proves an end.
EXECUTION_END_OPS = ("task.completion", "sync.settled", "task.start.failed", "task.cancel", "solver.closure.cap", "static_analyst.cap")
# Local call limits: these two events name their execution under `execution`, the other ones under `ref`.
CAP_OPS = ("solver.closure.cap", "static_analyst.cap")


def lifecycle_role(value: Any) -> str:
    return value if isinstance(value, str) and value in LIFECYCLE_ROLES else "other"


def collect_executions(index: RunIndex, q: SectionQuality) -> tuple[list[dict[str, Any]], bool]:
    """Main index of the lifecycle section: one entry per `task.execution`, with its dispatch, child session and end."""
    lossy = index.audit.lossy
    executions: list[dict[str, Any]] = []
    refs: set[str] = set()
    for event in index.ops("task.execution"):
        d = event["detail"]
        ref, call = text_key(d.get("ref")), text_key(d.get("callID"))
        if ref is None or call is None or d.get("parent") != event["session"]:
            q.note("malformed_execution", event["seq"])
            lossy = True
            continue
        run = text_key(d.get("run"))
        if run is None:
            q.note("run_id_missing", event["seq"])
        elif index.run_id is not None and run != index.run_id:
            q.note("run_id_mismatch", event["seq"])
            lossy = True
            continue
        if ref in refs:
            q.note("duplicate_execution", event["seq"])
            continue
        refs.add(ref)
        executions.append({"ref": ref, "call": call, "parent": event["session"], "seq": event["seq"], "t": event["t"], "role": lifecycle_role(d.get("role")),
                           "mode": d.get("mode") if d.get("mode") in ("sync", "background") else None, "resumed": text_key(d.get("childID")),
                           "dispatch": None, "child": None, "bound": None, "end": None, "endKind": None})

    registers: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for event in index.ops("dispatch.register"):
        registers.setdefault((event["session"], str(event["detail"].get("callID"))), []).append(event)
    resumes: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for event in index.ops("dispatch.resume"):
        resumes.setdefault((event["session"], str(event["detail"].get("taskId")), lifecycle_role(event["detail"].get("role"))), []).append(event)
    resumed: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    used: set[int] = set()
    for e in executions:
        if e["resumed"]:
            resumed.setdefault((e["parent"], e["resumed"], e["role"]), []).append(e)
            continue
        found = registers.get((e["parent"], e["call"]), [])
        if len(found) == 1 and found[0]["seq"] < e["seq"] and lifecycle_role(found[0]["detail"].get("role")) == e["role"]:
            e["dispatch"] = found[0]
            used.add(found[0]["seq"])
    # A resume has no callID: it is matched only when resumes and executions of that session alternate one to one.
    for key, group in resumed.items():
        found = resumes.get(key, [])
        if len(found) == len(group) and all(r["seq"] < e["seq"] and (i + 1 == len(found) or e["seq"] < found[i + 1]["seq"])
                                            for i, (r, e) in enumerate(zip(found, group))):
            for r, e in zip(found, group):
                e["dispatch"] = r
                used.add(r["seq"])
    for e in executions:
        if e["dispatch"] is None:
            q.note("dispatch_unmatched", e["seq"])
    for event in index.ops("dispatch.register") + index.ops("dispatch.resume"):
        if event["seq"] not in used:
            q.note("dispatch_without_execution", event["seq"])

    binds = [b for b in index.ops("bind") if b["detail"].get("via") == "dispatch"]
    by_call: dict[tuple[Any, Any], set[str]] = {}
    bind_of: dict[str, dict[str, Any]] = {}
    for b in binds:
        by_call.setdefault((text_key(b["detail"].get("sdkParentID")), text_key(b["detail"].get("callID"))), set()).add(b["session"])
        bind_of.setdefault(b["session"], b)
    for c in index.ops("task.correlate"):
        child = text_key(c["detail"].get("childSessionID"))
        if child and c["detail"].get("childBoundToCaller") is True:
            by_call.setdefault((c["session"], text_key(c["detail"].get("callID"))), set()).add(child)
    ends: dict[str, dict[str, Any]] = {}
    for op in EXECUTION_END_OPS:
        for event in index.ops(op):
            ref = event["detail"].get("execution" if op in CAP_OPS else "ref")
            if isinstance(ref, str) and (ref not in ends or event["seq"] < ends[ref]["seq"]):
                ends[ref] = event
    for e in executions:
        if e["resumed"]:
            bind = bind_of.get(e["resumed"])
            if bind and bind["seq"] < e["seq"] and bind["detail"].get("sdkParentID") == e["parent"] and lifecycle_role(bind["detail"].get("role")) == e["role"]:
                e["child"], e["bound"] = e["resumed"], True
            else:
                q.note("binding_unconfirmed", e["seq"])
        else:
            found_children = by_call.get((e["parent"], e["call"]), set())
            bind = bind_of.get(next(iter(found_children))) if len(found_children) == 1 else None
            if len(found_children) > 1 or bind and lifecycle_role(bind["detail"].get("role")) != e["role"]:
                q.note("binding_conflict", e["seq"])
            elif found_children:
                e["child"], e["bound"] = next(iter(found_children)), True
            elif not lossy:
                e["bound"] = False
        end = ends.get(e["ref"])
        if end is not None and text_key(end["detail"].get("childID")) and e["child"] and end["detail"]["childID"] != e["child"]:
            q.note("binding_conflict", e["seq"])
            e["child"], e["bound"] = None, None
        if end is not None and (index.stop is None or end["seq"] < index.stop["seq"]):
            e["end"] = end
            state = end["detail"].get("state")
            e["endKind"] = {"solver.closure.cap": "closure_cap", "static_analyst.cap": "static_analyst_cap", "task.start.failed": "start_failed",
                            "task.cancel": "task_stopped"}.get(end["op"]) \
                or (state if state in ("completed", "failed", "cancelled") else None)
        elif index.stop is not None:
            e["end"], e["endKind"] = index.stop, "global_stop"
        if e["endKind"] is None:
            q.note("execution_end_unknown", e["seq"])
    return executions, lossy


def scope_executions(index: RunIndex, executions: list[dict[str, Any]], q: SectionQuality) -> None:
    """Splits the events of a session among the executions that reused it; `events` stays None when the ranges are not provably disjoint."""
    by_child: dict[str, list[dict[str, Any]]] = {}
    for e in executions:
        e["events"] = None
        if e["child"]:
            by_child.setdefault(e["child"], []).append(e)
    for child, group in by_child.items():
        group.sort(key=lambda e: e["seq"])
        if any(a["end"] is None or a["end"]["seq"] > b["seq"] or not b["resumed"] for a, b in zip(group, group[1:])):
            q.note("session_scope_ambiguous", group[1]["seq"], len(group))
            continue
        for e in group:
            e["events"] = []
        position = -1
        for event in index.by_session.get(child, []):
            while position + 1 < len(group) and group[position + 1]["seq"] < event["seq"]:
                position += 1
            if position >= 0:
                group[position]["events"].append(event)


def attribute_isolations(index: RunIndex, executions: list[dict[str, Any]], lossy: bool, q: SectionQuality) -> list[dict[str, Any]]:
    """Counts one isolation per child session and ties it to an execution by ref, or by the launcher's own record of the failed call."""
    by_ref = {e["ref"]: e for e in executions}
    for e in executions:
        e["isolated"], e["isolationRefs"], e["isolatedByRef"] = (None if lossy else False), None, False
    isolations: list[dict[str, Any]] = []
    seen: set[str] = set()
    launcher: dict[str, list[dict[str, Any]]] = {}
    for item in index.timeline:
        detail = obj(item.get("detail"))
        if item.get("event") == "child_reliability_isolated" and text_key(detail.get("sessionID")):
            launcher.setdefault(detail["sessionID"], []).append(detail)
    for event in index.ops("model.child_isolated"):
        if event["session"] in seen:
            q.note("duplicate_isolation", event["seq"])
            continue
        seen.add(event["session"])
        isolations.append(event)
        d, owner = event["detail"], None
        session_executions = [e for e in executions if e["child"] == event["session"]]
        if text_key(d.get("ref")):
            owner = by_ref.get(d["ref"])
            if owner is not None and owner["child"] not in (None, event["session"]):
                owner = None
            if owner is not None:
                owner["isolationRefs"], owner["isolatedByRef"] = safe_int(d.get("refs")), True
                if owner["endKind"] == "task_stopped":
                    owner["endKind"] = "isolated"
        else:
            # Host default for a missing execution is refs=0: no statement about what the session published.
            q.note("isolation_ref_missing", event["seq"])
            records = launcher.get(event["session"], [])
            numbers = {safe_int(r.get("admitNo"), 1) for r in records if f"child_{r.get('reason')}" == d.get("reason")}
            call = index.calls.get(next(iter(numbers))) if len(numbers) == 1 and None not in numbers else None
            if call is not None and call["unique"] and call["start"]["session"] == event["session"]:
                owners = [e for e in session_executions if e["events"] is not None and any(x["seq"] == call["start"]["seq"] for x in e["events"])]
                owner = owners[0] if len(owners) == 1 else None
            stops = {s["detail"].get("executionRef") for s in index.by_session.get(event["session"], []) if s["op"] == "task.stop.result"} - {None}
            if owner is not None and stops and stops != {owner["ref"]}:
                owner = None
        if owner is None:
            q.note("isolation_unattributed", event["seq"])
            for e in session_executions or [e for e in executions if e["child"] is None]:
                e["isolated"] = None
        else:
            owner["isolated"] = True
    return isolations


def closure_phase(index: RunIndex, e: dict[str, Any], closure: dict[str, Any] | None, cap: dict[str, Any] | None, calls: list[dict[str, Any]] | None,
                  lossy: bool, q: SectionQuality) -> str | None:
    """How the turn and grace limits ended for one Solver execution; limits are admission checks, so an in-flight call can outlast them."""
    if cap is not None:
        d = cap["detail"]
        pairs = [(safe_ms(d.get("closureCalls")), safe_ms(d.get("graceCalls"))), (safe_ms(d.get("closureElapsedMs")), safe_ms(d.get("graceMs")))]
        by_calls, by_time = (v is not None and limit is not None and v >= limit for v, limit in pairs)
        if not by_calls and not by_time:
            q.note("cap_facts_invalid", cap["seq"])
            return None
        return "cap_both" if by_calls and by_time else "cap_calls" if by_calls else "cap_time"
    if index.state is None or e["end"] is None or calls is None or (closure is None and lossy):
        return None
    limit = safe_ms(index.budget.get("solverClosureGraceMs" if closure else "solverClosureAfterTurnMs"))
    if limit is None:
        return "uncapped" if closure else "not_entered"
    due = (closure or e)["t"] + limit
    if e["end"]["t"] < due:
        return "within_grace" if closure else "not_entered"
    in_flight = any(c["start"]["t"] <= due and (c["settled"] is None or due < c["settled"]["t"]) for c in calls)
    if lossy and not in_flight:
        return None
    return ("grace" if closure else "turn") + ("_elapsed_in_flight" if in_flight else "_elapsed_idle")


def diagnose_lifecycle(index: RunIndex, q: SectionQuality) -> dict[str, Any]:
    q.absorb(index.identity + index.state_problems + index.audit.problems)
    # 本節的模型毫秒加總取自 model.settled 的 durationMs，不受 audit 時戳差影響，故不因 duration_mismatch 降級。
    q.absorb([p for p in index.call_problems if p[0] != "duration_mismatch"])
    if not index.audit.available:
        return {"byRole": None, "isolationCount": None, "executions": None}
    executions, lossy = collect_executions(index, q)
    scope_executions(index, executions, q)
    isolations = attribute_isolations(index, executions, lossy, q)
    by_ref = {e["ref"]: e for e in executions}

    def first_by_ref(op: str, key: str, accept: Any = lambda d: True) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for event in index.ops(op):
            ref = text_key(event["detail"].get(key))
            if not accept(event["detail"]):
                continue
            if ref is None or ref not in by_ref:
                q.note("unknown_execution_ref", event["seq"])
            else:
                out.setdefault(ref, event)
        return out

    closures = first_by_ref("solver.closure", "execution")
    caps = {ref: event for op in CAP_OPS for ref, event in first_by_ref(op, "execution").items()}
    stops = first_by_ref("task.stop.result", "executionRef", lambda d: d.get("state") == "stopped")
    wakes = {**first_by_ref("solver.closure.cap.wake", "ref", lambda d: d.get("outcome") == "sent"),
             **first_by_ref("static_analyst.cap.wake", "ref", lambda d: d.get("outcome") == "sent"),
             **first_by_ref("model.child_isolated.wake", "ref", lambda d: d.get("outcome") == "sent")}
    delivered = first_by_ref("task.delivered", "ref")
    calls_by_seq = {c["start"]["seq"]: c for c in index.calls.values() if c["unique"]}
    attributed_notes: set[int] = set()
    fact = lambda hit: True if hit else None if lossy else False

    rows: list[dict[str, Any]] = []
    for e in executions:
        events = e["events"]
        calls = [calls_by_seq[x["seq"]] for x in events or [] if x["seq"] in calls_by_seq]
        notes = [x for x in events or [] if x["op"] == "progress.note" and x["allow"]]
        attributed_notes.update(x["seq"] for x in notes)
        first = notes[0] if notes else None
        before = [c for c in calls if first is not None and c["start"]["seq"] < first["seq"]]
        count = lambda op: None if events is None else known(sum(1 for x in events if x["allow"] and x["op"] in op), lossy)
        model_ms = lambda group: tidy(sum(c["durationMs"] for c in group)) if all(c["durationMs"] is not None for c in group) else None
        notes_apply = e["role"] == NOTE_ROLE and events is not None
        closure, cap = closures.get(e["ref"]), caps.get(e["ref"])
        e["hasNote"] = fact(first) if events is not None else None
        e["row"] = {
            "dispatchSeq": e["dispatch"]["seq"] if e["dispatch"] else None,
            "executionSeq": e["seq"],
            "role": e["role"],
            "dispatchKind": "resume" if e["resumed"] else "register",
            "mode": e["mode"],
            "bound": e["bound"],
            "calls": None if events is None else known(len(calls), lossy),
            "completedCalls": None if events is None else known(sum(1 for c in calls if c["outcome"] == "completed"), lossy),
            "modelMs": model_ms(calls) if events is not None and (calls or not lossy) else None,
            "observedMs": tidy(e["end"]["t"] - e["t"]) if e["endKind"] is not None and e["end"]["t"] >= e["t"] else None,
            "endKind": e["endKind"],
            # First-note facts describe the review hand-over, so they exist for the Recovery Critic only.
            "firstNoteReached": e["hasNote"] if notes_apply else None,
            "callsToFirstNote": len(before) if notes_apply and first is not None else None,
            "modelMsToFirstNote": model_ms(before) if notes_apply and first is not None else None,
            "msToFirstNote": tidy(first["t"] - e["t"]) if notes_apply and first is not None else None,
            "closureEntered": fact(closure),
            "closurePhase": closure_phase(index, e, closure, cap, None if events is None else calls, lossy, q) if e["role"] == CLOSURE_ROLE else None,
            "capDenied": fact(cap),
            "stopConfirmed": fact(e["ref"] in stops),
            # Only a background execution stopped by the host with a known ref gets a wake; a sync one returns through its own call.
            "wakeExpected": None if e["mode"] is None else e["mode"] == "background" and (cap is not None or e["isolatedByRef"]),
            "wakeSent": fact(e["ref"] in wakes),
            "deliveryObserved": fact(e["ref"] in delivered),
            "isolated": e["isolated"],
            "isolationRefCount": e["isolationRefs"],
            "toolSettledCount": count(("tool.settled",)),
            "workbookWriteCount": count(("workbook.entry",)),
            "publicationCount": count(("artifact.published", "package.published")),
        }
        rows.append(e["row"])
    note_events: dict[str, int] = {}
    for event in index.ops("progress.note"):
        if event["role"] == "coordinator":
            continue
        role = lifecycle_role(event["role"])
        note_events[role] = note_events.get(role, 0) + 1
        if event["seq"] not in attributed_notes:
            q.note("unattributed_note", event["seq"])

    by_role: dict[str, dict[str, int | None]] = {}
    for role in LIFECYCLE_ROLES:
        group = [e for e in executions if e["role"] == role]
        column = lambda key: tally([e["row"][key] for e in group]) if group else known(0, lossy)
        cut = [None if e["hasNote"] is None or e["endKind"] is None else e["hasNote"] is False and e["endKind"] == "global_stop" for e in group]
        by_role[role] = {
            "dispatched": known(len(group), lossy),
            "resumed": known(sum(1 for e in group if e["resumed"]), lossy),
            "bound": column("bound"),
            "notesAccepted": known(note_events.get(role, 0), lossy),
            "executionsWithNote": tally([e["hasNote"] for e in group]) if group else known(0, lossy),
            # Not a fact about roles that never write notes.
            "noNoteBeforeGlobalStop": (tally(cut) if group else known(0, lossy)) if role == NOTE_ROLE else None,
            "closureEntered": column("closureEntered"),
            "capDenied": column("capDenied"),
            "stopConfirmed": column("stopConfirmed"),
            "wakeSent": column("wakeSent"),
            "deliveryObserved": column("deliveryObserved"),
            "isolationCount": known(sum(1 for i in isolations if lifecycle_role(i["detail"].get("role")) == role), lossy),
        }
    rows.sort(key=lambda r: (r["dispatchSeq"] if r["dispatchSeq"] is not None else r["executionSeq"], r["executionSeq"]))
    return {"byRole": by_role, "isolationCount": known(len(isolations), lossy), "executions": rows}


# Exact audit reasons (without `denied: `) -> diagnostics cause. Separate from DENIAL_REASON_KEYS, whose keys and meaning stay unchanged.
DENIAL_CAUSES = ("policy", "closure", "transport", "validation", "artifact_source", "other")
DENIAL_CAUSE_REASONS: dict[str, tuple[str, ...]] = {
    "policy": (
        "budget denied", "tool not permitted", "dispatch", "agent mismatch", "read path", "workspace path", "scope", "address",
        "job limit", "job limit; remainingJobs=0", "session job limit", "challenge job limit", "http rate", "http run total", "http limit",
        "http batch disabled", "http body pacing disabled", "http body pacing not allowed in batch", "http body pacing concurrency", "async jobs disabled",
        "static-analyst: model-call budget exhausted",
        "callback unconfigured", "callback prohibited", "callback http static disabled", "callback respond disabled",
        "callback session active limit", "callback challenge active limit", "callback run active limit",
        "callback session total limit", "callback challenge total limit", "callback run total limit",
        "challenge outside run", "candidate entries are written by the Domain Solver only", "the Coordinator can only write questions entries",
        "challenge is bound by the host; only the Coordinator names it", "workbook disabled for this run",
    ),
    "closure": (
        "solver closure", "solver closure: grace budget exhausted",
        "solver closure: exploration disabled — publish needed materials, update workbook, and hand back to Coordinator",
        "recon closure: exploration disabled — publish needed materials and hand off", "recon closure: model-call budget exhausted",
    ),
    "transport": ("connection refused", "connection reset", "tls verification failed", "network"),
    "validation": (
        "argument", "argv", "body", "body_path", "body_pacing", "header", "method", "url", "operation", "http batch", "call id", "duplicate tool call",
        "cursor", "stream", "job handle", "job not settled", "job arguments", "artifact arguments", "prepare arguments", "preparation",
        "content", "content size", "encoding", "needle", "needles", "view arguments", "image size", "image type", "write target", "diff output size",
        "progress stage", "progress route", "progress summary", "progress blocker", "progress repeatedRoute", "progress nextAction",
        "progress capability gap", "progress challenge must be a non-empty challenge id of at most 128 characters",
        "progress reviewed_ids must be at most 32 positive workbook entry ids",
        "progress required_checks must be at most 3 non-empty checks of at most 160 characters", "invalid skip_review_reason",
        "solver notes must be workbook entries with slot", "the Coordinator must name a challenge of this run",
    ),
    "artifact_source": ("artifact source",),
}
DENIAL_CAUSE_OF = {reason: cause for cause, reasons in DENIAL_CAUSE_REASONS.items() for reason in reasons}
HTTP_TOOL_KEYS = frozenset({"http.request", "http.batch"})


def denial_cause(tool: str, reason: Any) -> str:
    """Whole-reason match only; `timeout` is a transport fact for the managed HTTP tools and unclassified elsewhere."""
    if not isinstance(reason, str):
        return "other"
    bare = reason[len("denied: "):] if reason.startswith("denied: ") else reason
    if bare == "timeout" and tool in HTTP_TOOL_KEYS:
        return "transport"
    return DENIAL_CAUSE_OF.get(bare, "other")


def settle_class(detail: dict[str, Any]) -> str | None:
    """progress-ledger.ts `statusFor` on the closed result: `exited` succeeds only with exitCode 0."""
    result = detail.get("result")
    if not isinstance(result, str) or not result:
        return None
    if result == "cleanup_unknown":
        return "unknown"
    code = detail.get("exitCode")
    return "ok" if result == "completed" or (result == "exited" and isinstance(code, int) and not isinstance(code, bool) and code == 0) else "failed"


def intact_ref(detail: dict[str, Any]) -> str | None:
    """The registered artifact ref when it is provably whole: present, below the ledger's cut length and not redacted."""
    ref = obj(detail.get("safeArgs")).get("ref")
    return ref if isinstance(ref, str) and 0 < len(ref) < 300 and "<redacted" not in ref else None


TOOL_COUNTS = ("beforeDenied", "executeDenied", "executeDeniedAfterRegistration", "distinctDeniedCalls", "registered", "settledOk", "settledFailed",
               "cleanupUnknown", "unsettled")


def diagnose_tools(index: RunIndex, q: SectionQuality) -> dict[str, Any]:
    q.absorb(index.identity + index.audit.problems + index.progress.problems + index.join_problems)
    audit, progress = index.audit, index.progress
    if not audit.available and not progress.available:
        return {"totals": None, "byTool": None, "artifactSourceDenials": None}
    rows: dict[str, dict[str, Any]] = {}

    def row(tool: str) -> dict[str, Any]:
        return rows.setdefault(tool, {**{key: 0 for key in TOOL_COUNTS}, "beforeCauses": {}, "executeCauses": {}, "calls": set(), "contested": False})

    # Registrations and settlements: the audit when present, otherwise the ledger's copy of the same host facts.
    source = audit if audit.available else progress
    status_of = {e["seq"]: e["status"] for e in progress.events if e["op"] == "tool.settled"}
    registered: dict[tuple[str, str], dict[str, Any]] = {}
    settled: dict[tuple[str, str], dict[str, Any]] = {}
    unknown: set[tuple[str, str]] = set()
    jobs: dict[str, list[dict[str, Any]]] = {}
    for event in source.events:
        if event["op"] not in ("tool.registered", "tool.settled"):
            continue
        d, call = event["detail"], text_key(event["detail"].get("callID"))
        if call is None:
            q.note("malformed_event", event["seq"])
            continue
        key, tool = (event["session"], call), denial_tool_key(d.get("tool"))
        if event["op"] == "tool.registered":
            if key in registered:
                q.note("duplicate_registration", event["seq"])
                continue
            registered[key] = event
            row(tool)["registered"] += 1
            continue
        if key not in registered:
            q.note("settled_without_registration", event["seq"])
        elif denial_tool_key(registered[key]["detail"].get("tool")) != tool:
            q.note("pair_mismatch", event["seq"])
            continue
        outcome, ledger = settle_class(d), status_of.get(event["seq"])
        if outcome is None or ledger is not None and ledger != {"ok": "succeeded", "failed": "failed", "unknown": "unknown"}[outcome]:
            q.note("settle_status_conflict", event["seq"])
            row(tool)["contested"] = True
            continue
        if outcome == "unknown":
            # A later confirmed settlement of the same call is the same call, not a second attempt.
            if key not in unknown:
                unknown.add(key)
                row(tool)["cleanupUnknown"] += 1
            continue
        if key in settled:
            q.note("duplicate_settlement", event["seq"])
            continue
        settled[key] = event
        row(tool)["settledOk" if outcome == "ok" else "settledFailed"] += 1
        if tool == "job.run" and text_key(d.get("job")):
            jobs.setdefault(d["job"], []).append(event)
    for key, event in registered.items():
        if key not in settled:
            row(denial_tool_key(event["detail"].get("tool")))["unsettled"] += 1

    denied_calls: set[tuple[str, str]] = set()
    refs: set[str] = set()
    artifact = {"events": 0, "distinctRefs": 0, "unresolvedRefEvents": 0, "priorExitedJobMatches": 0}
    for event in audit.events:
        if event["op"] not in ("tool.before", "tool.execute") or event["allow"]:
            continue
        tool, call = denial_tool_key(event["detail"].get("tool")), text_key(event["detail"].get("callID"))
        cause, target, phase = denial_cause(tool, event["reason"]), row(tool), "before" if event["op"] == "tool.before" else "execute"
        target[phase + "Denied"] += 1
        target[phase + "Causes"][cause] = target[phase + "Causes"].get(cause, 0) + 1
        start = None
        if call is None:
            q.note("unlinked_denial", event["seq"])
        else:
            key = (event["session"], call)
            target["calls"].add(key)
            denied_calls.add(key)
            start = registered.get(key)
            if start is not None and (start["seq"] > event["seq"] or denial_tool_key(start["detail"].get("tool")) != tool):
                start = None
            if phase == "execute" and start is not None:
                target["executeDeniedAfterRegistration"] += 1
        if cause != "artifact_source" or tool != "artifact.read":
            continue
        artifact["events"] += 1
        ref = intact_ref(start["detail"]) if start is not None else None
        if ref is None:
            artifact["unresolvedRefEvents"] += 1
            continue
        refs.add(ref)
        # A historical association only: an exited job settled before this read was registered. It says nothing about read rights.
        prior = [j for j in jobs.get(ref, []) if j["seq"] < start["seq"]]
        if len(prior) > 1:
            q.note("job_result_conflict", event["seq"])
        elif prior and prior[0]["detail"].get("result") == "exited":
            artifact["priorExitedJobMatches"] += 1
    artifact["distinctRefs"] = len(refs)

    denial_keys = ("beforeDenied", "executeDenied", "executeDeniedAfterRegistration", "distinctDeniedCalls")
    lossy = lambda key: audit.lossy if key in denial_keys else source.lossy
    by_tool: dict[str, dict[str, Any]] = {}
    for tool in sorted(rows):
        r = rows[tool]
        r["distinctDeniedCalls"] = len(r["calls"])
        by_tool[tool] = {key: None if r["contested"] and key in ("settledOk", "settledFailed", "unsettled") else known(r[key], lossy(key)) for key in TOOL_COUNTS}
        for causes in ("beforeCauses", "executeCauses"):
            by_tool[tool][causes] = {c: r[causes][c] for c in DENIAL_CAUSES if c in r[causes]}
    totals = {key: None if any(t[key] is None for t in by_tool.values()) else known(sum(t[key] for t in by_tool.values()), lossy(key)) for key in TOOL_COUNTS}
    totals["distinctDeniedCalls"] = known(len(denied_calls), audit.lossy)
    return {"totals": totals, "byTool": by_tool, "artifactSourceDenials": {key: known(value, audit.lossy) for key, value in artifact.items()}}


# Facts about a settlement's duration or outcome: concurrency uses only the two timestamps of a call.
CALL_PROBLEMS_WITHOUT_SPAN = frozenset({"duration_mismatch", "unknown_outcome"})
DELIVERY_OPS = {"completed": ("task.completion",), "resultObserved": ("task.result",), "delivered": ("task.delivered",), "ignoredCompletions": ("task.completion.ignored",),
                "stopped": ("model.child_isolated", *CAP_OPS, "task.cancel"),
                "wakeSent": ("model.child_isolated.wake", "solver.closure.cap.wake", "static_analyst.cap.wake")}
DELIVERY_KEYS = ("dispatched", *DELIVERY_OPS)
CLEANUP_KEYS = ("settledOk", "settledFailed", "cleanupUnknownEvents", "cleanupUnknownFinal")


def overlap_counts(spans: list[tuple[float, float]]) -> tuple[int, int]:
    """(peak, strictly overlapping pairs) of half-open intervals: a zero-length one covers nothing and an end precedes a start at the same time."""
    edges = sorted(edge for start, end in spans if end > start for edge in ((start, 1), (end, 0)))
    active = peak = pairs = 0
    for _, opens in edges:
        if opens:
            pairs += active
            active += 1
            peak = max(peak, active)
        else:
            active -= 1
    return peak, pairs


def model_spans(index: RunIndex) -> list[tuple[float, float]]:
    """One [admission, settlement) interval per admitNo. A repeated record counts once, as its first occurrence; the repetition is in `call_problems`."""
    first: dict[str, dict[int, dict[str, Any]]] = {}
    for op in ("model.call", "model.settled"):
        first[op] = {}
        for event in index.ops(op):
            number = safe_int(event["detail"].get("admitNo"), 1)
            if number is not None:
                first[op].setdefault(number, event)
    spans = []
    for number, start in first["model.call"].items():
        end = first["model.settled"].get(number)
        if end is not None and (end["session"], end["role"]) == (start["session"], start["role"]) and end["seq"] > start["seq"] and end["t"] >= start["t"]:
            spans.append((start["t"], end["t"]))
    return spans


def tool_overlaps(progress: Stream, q: SectionQuality) -> tuple[int | None, int | None]:
    """(sessions, pairs) of tool calls that ran at the same time in one session. Durations exist only in progress.jsonl, so the audit is never read here."""
    spans: dict[str, list[tuple[float, float]]] = {}
    seen: set[tuple[str, str]] = set()
    usable = progress.available and progress.clock_ok
    for event in progress.events:
        if event["op"] != "tool.settled":
            continue
        call = text_key(event["detail"].get("callID"))
        if call is None:
            q.note("malformed_event", event["seq"])
            usable = False
            continue
        if (event["session"], call) in seen:
            continue  # A late cleanup confirmation, or a duplicate reported by `resource_cleanup`: never a second interval of the same call.
        seen.add((event["session"], call))
        raw = event["detail"].get("durationMs")
        duration = safe_ms(raw)
        if duration is None or duration > event["t"]:
            q.note("interval_out_of_window" if duration is not None else "tool_duration_missing" if raw is None else "invalid_number", event["seq"])
            usable = False
            continue
        spans.setdefault(event["session"], []).append((event["t"] - duration, event["t"]))
    if not usable:
        return None, None
    pairs = [overlap_counts(group)[1] for group in spans.values()]
    return known(sum(1 for n in pairs if n), progress.lossy), known(sum(pairs), progress.lossy)


def background_deliveries(index: RunIndex, q: SectionQuality) -> dict[str, int | None]:
    """Background executions that reached each host event, counted by execution ref and never by session order: a resumed session has several."""
    modes: dict[str, Any] = {}
    for event in index.ops("task.execution"):
        ref = text_key(event["detail"].get("ref"))
        if ref is None or event["detail"].get("mode") not in ("sync", "background"):
            q.note("malformed_execution", event["seq"])
        elif ref in modes:
            q.note("duplicate_execution", event["seq"])
        else:
            modes[ref] = event["detail"]["mode"]
    reached: dict[str, set[str]] = {"dispatched": {ref for ref, mode in modes.items() if mode == "background"}}
    for key, ops in DELIVERY_OPS.items():
        reached[key] = set()
        for op in ops:
            for event in index.ops(op):
                d = event["detail"]
                if key == "wakeSent" and d.get("outcome") != "sent":
                    continue
                ref = text_key(d.get("execution" if op in CAP_OPS else "ref"))
                if ref is None:
                    q.note("isolation_ref_missing" if op == "model.child_isolated" else "malformed_event", event["seq"])
                elif ref not in modes:
                    q.note("unknown_execution_ref", event["seq"])
                elif modes[ref] == "background":
                    reached[key].add(ref)
    return {key: known(len(reached[key]), index.audit.lossy) for key in DELIVERY_KEYS}


def resource_cleanup(source: Stream, q: SectionQuality) -> dict[str, int | None]:
    """Final settlements, and unknown cleanups twice: every one that occurred, and those that no later settlement of the same call confirmed."""
    counts = dict.fromkeys(CLEANUP_KEYS, 0)
    settled: set[tuple[str, str]] = set()
    unknown: set[tuple[str, str]] = set()
    for event in source.events:
        if event["op"] != "tool.settled":
            continue
        call, outcome = text_key(event["detail"].get("callID")), settle_class(event["detail"])
        if call is None or outcome is None:
            q.note("malformed_event", event["seq"])
            continue
        key = (event["session"], call)
        if key in settled or outcome == "unknown" and key in unknown:
            q.note("duplicate_settlement", event["seq"])
        elif outcome == "unknown":
            unknown.add(key)
            counts["cleanupUnknownEvents"] += 1
        else:
            settled.add(key)
            counts["settledOk" if outcome == "ok" else "settledFailed"] += 1
    counts["cleanupUnknownFinal"] = len(unknown - settled)
    return {key: known(value, source.lossy) for key, value in counts.items()}


def diagnose_concurrency(index: RunIndex, q: SectionQuality) -> dict[str, Any]:
    q.absorb(index.identity + index.audit.problems + index.progress.problems + index.join_problems)
    q.absorb([p for p in index.call_problems if p[0] not in CALL_PROBLEMS_WITHOUT_SPAN])
    audit, progress = index.audit, index.progress
    spans = model_spans(index) if audit.available and audit.clock_ok else None
    total = union = peak = None
    if spans is not None:
        total, union, peak = sum(end - start for start, end in spans), covered(merge_intervals(spans)), overlap_counts(spans)[0]
    exact = not audit.lossy and all(c["settled"] is not None for c in index.calls.values())
    sessions, pairs = tool_overlaps(progress, q)
    return {
        "modelSpanSumMs": None if total is None else known(tidy(total), audit.lossy),
        "modelSpanUnionMs": None if union is None else known(tidy(union), audit.lossy),
        "modelAvgInFlight": total / union if exact and total is not None and union else None,
        "modelPeakInFlight": None if peak is None else known(peak, audit.lossy),
        "modelOverlapMs": None if total is None or union is None else known(tidy(max(0, total - union)), audit.lossy),
        "toolSessionsWithOverlap": sessions,
        "toolOverlapPairs": pairs,
        # No record of the host carries the native messageID of a tool call, and closeness in time does not prove one model turn.
        "sameTurnAttribution": "unknown",
        "backgroundDeliveries": background_deliveries(index, q) if audit.available else None,
        "resourceCleanup": resource_cleanup(audit if audit.available else progress, q) if audit.available or progress.available else None,
    }


def authoritative_result(snap: RunSnapshot) -> str:
    """Closed view of completion-results.json; the report's `solved` stays the only verdict and is never derived from this."""
    comp = snap.completion
    items = comp if isinstance(comp, list) else comp.get("results", [comp]) if isinstance(comp, dict) else None
    if not isinstance(items, list):
        return "unavailable"
    rows = [obj(item) for item in items]
    if any(r.get("solved") is True and r.get("state") == "confirmed" and r.get("businessOutcome") == "accepted" for r in rows):
        return "confirmed_accepted"
    if any(r.get("solved") is True for r in rows):
        return "unconfirmed_claim"
    if any(r.get("state") in ("intent", "sent", "unknown") for r in rows):
        return "outcome_unknown"
    return "not_accepted" if rows else "no_submission"


def terminal_role(index: RunIndex, reason: str | None, isolated_calls: set[int], isolated_sessions: set[str]) -> str | None:
    """The role the run ended in, only when one recorded call or the root lifecycle proves it; never the role that logged stop_marked."""
    stop = index.stop
    if stop is None or index.audit.lossy:
        return None
    settled = [c for c in index.calls.values() if c["settled"] is not None and c["settled"]["seq"] < stop["seq"]]
    if reason in ("deadline", "deadline_exceeded"):
        found = [c for c in settled if c["outcome"] == "deadline_exceeded" and c["settled"]["detail"].get("timeoutSource") == "overall_deadline"]
    elif reason in PROVIDER_STOP_OUTCOMES:
        # `output_length` settles as provider_error without ever stopping a run.
        found = [c for c in settled if c["outcome"] == PROVIDER_STOP_OUTCOMES[reason] and c["settled"]["detail"].get("providerErrorClass") != "output_length"
                 and c["no"] not in isolated_calls and c["start"]["session"] not in isolated_sessions]
    elif reason == "completed":
        root = text_key((index.state or {}).get("rootSessionId"))
        bound = any(b["session"] == root and b["role"] == "coordinator" and b["detail"].get("via") == "root" for b in index.ops("bind"))
        idle = any(item.get("event") == "root_idle" for item in index.timeline)
        return "coordinator" if root and bound and idle and stop["session"] == root and stop["detail"].get("reason") == "completed" else None
    else:
        return None
    role = found[0]["start"]["role"] if len(found) == 1 else None
    return role if role in RUN_ROLES else None


def diagnose_termination(index: RunIndex, lifecycle: dict[str, Any], q: SectionQuality) -> dict[str, Any]:
    q.absorb(index.identity + index.state_problems + index.audit.problems)
    q.absorb([p for p in index.call_problems if p[0] != "duration_mismatch"])
    state, audit = index.state or {}, index.audit
    result = authoritative_result(index.snap)
    if result == "unavailable":
        q.note(source_problem(index.snap.status["completion"], "completion_missing"))
    status, reason = closed_key(state.get("status"), ALLOWED_RUN_STATUSES), stop_reason_key(state)
    agreed = True
    recorded = closed_key(state.get("stopReason"), ALLOWED_STOP_REASONS)
    if recorded is not None and index.stop is not None and index.stop["detail"].get("reason") != state.get("stopReason"):
        q.note("stop_reason_conflict", index.stop["seq"])
        agreed = False

    root = text_key(state.get("rootSessionId"))
    isolations = {e["session"]: e for e in index.ops("model.child_isolated")}
    launcher_isolated = [obj(item.get("detail")) for item in index.timeline if item.get("event") == "child_reliability_isolated"]
    isolated_calls = {n for n in (safe_int(d.get("admitNo"), 1) for d in launcher_isolated) if n is not None}
    child_timeouts = any(e["detail"].get("reason") in CHILD_TIMEOUT_REASONS for e in isolations.values()) or any(
        c["outcome"] in CHILD_TIMEOUT_OUTCOMES and (c["start"]["session"] != root if root else c["start"]["role"] != "coordinator")
        for c in index.calls.values())
    role = terminal_role(index, reason, isolated_calls, set(isolations)) if agreed else None
    if role is None and (reason in ("deadline", "deadline_exceeded", "completed") or reason in PROVIDER_STOP_OUTCOMES):
        q.note("terminal_role_unresolved")

    found: set[str] = set()
    if reason in PROVIDER_STOP_OUTCOMES:
        found.add("provider_path")
    if reason in ("deadline", "deadline_exceeded"):
        found.add("global_deadline")
    if child_timeouts:
        found.add("child_timeout_observed")
    run_level_known = bool(found & {"provider_path", "global_deadline"}) or (reason == "completed" and status == "completed")
    if not run_level_known or not agreed:
        found.add("unknown")
    elif not found:
        found.add("none" if not audit.lossy else "unknown")

    retries = index.ops("model.retry")
    retried: set[int] = set()
    for event in retries:
        call = index.calls.get(safe_int(event["detail"].get("admitNo"), 1) or 0)
        if call is not None and call["unique"] and call["start"]["session"] == event["session"] and call["start"]["seq"] < event["seq"]:
            retried.add(call["no"])
        else:
            q.note("unconfirmed_retry", event["seq"])
    calls_with_retry = None if retries and not retried else known(len(retried), audit.lossy)
    usage = usage_summary(state.get("usageTotal"))

    roles = lifecycle["byRole"] or {}
    solver = roles.get(CLOSURE_ROLE, {})
    cut_short = reason != "completed" or status != "completed"

    def exposure(observed: int | None, interrupted: int | None = 0) -> str:
        """valid: seen to its own end; interrupted: cut by the run stop, or absent from a run that ended early; not_exposed: a full run without it."""
        if observed:
            return "valid"
        if interrupted or observed == 0 and cut_short and index.state is not None:
            return "interrupted"
        return "not_exposed" if observed == 0 and index.state is not None else "unknown"

    def concluded(role: str) -> str:
        """Executions of a role that ended on their own or wrote their note, against those the run stop cut off."""
        rows = [e for e in lifecycle["executions"] or [] if e["role"] == role]
        done = tally([True if e["firstNoteReached"] else None if e["endKind"] is None else e["endKind"] != "global_stop" for e in rows])
        return exposure(done if rows else known(0, audit.lossy), len(rows) if done == 0 else 0)

    exposures = dict(zip(EXPOSURE_KEYS, (
        concluded(CLOSURE_ROLE),
        concluded(NOTE_ROLE),
        exposure(solver.get("closureEntered")),
        exposure(solver.get("capDenied")),
        exposure(known(len(retries), audit.lossy)),
        exposure(lifecycle["isolationCount"]),
    )))
    return {
        "runStatus": status,
        "stopReason": reason,
        "terminalRole": role,
        "interruption": [value for value in INTERRUPTIONS if value in found],
        "retryEvents": known(len(retries), audit.lossy),
        "callsWithRetry": calls_with_retry,
        "isolatedChildren": known(len(isolations), audit.lossy),
        "usageAvailability": usage["availability"],
        "lowerBound": usage["lowerBound"],
        "authoritativeResult": result,
        "exposure": exposures,
        "exposureCounts": {name: sum(1 for v in exposures.values() if v == key) for key, name in EXPOSURE_CLASSES.items()},
    }


def diagnose_run(snap: RunSnapshot) -> dict[str, Any]:
    """The `diagnostics` object of one run. It never changes another field of the report and never raises with run data in the message."""
    qualities = {section: SectionQuality() for section in SECTIONS}
    try:
        index = RunIndex(snap)
        lifecycle = diagnose_lifecycle(index, qualities["lifecycle"])
        sections = {"timing": diagnose_timing(index, qualities["timing"]), "lifecycle": lifecycle, "tools": diagnose_tools(index, qualities["tools"]),
                    "termination": diagnose_termination(index, lifecycle, qualities["termination"]),
                    "concurrency": diagnose_concurrency(index, qualities["concurrency"])}
        either = index.audit.available or index.progress.available
        available = {"timing": either, "lifecycle": index.audit.available, "tools": either,
                     "termination": index.state is not None or index.audit.available, "concurrency": either}
    except Exception:  # A shape nobody foresaw: reported by its fixed code only, the exception text may quote run data.
        qualities = {section: SectionQuality() for section in SECTIONS}
        for q in qualities.values():
            q.note("diagnostics_failed")
        sections, available = {section: None for section in SECTIONS}, {section: False for section in SECTIONS}
    return {"version": DIAGNOSTICS_VERSION, "quality": {s: qualities[s].shape(available[s]) for s in SECTIONS}, **sections}


def scalar_cell(value: Any) -> str:
    """Fixed enums, booleans and numbers only; None is `n/a`."""
    if value is None:
        return "n/a"
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, float):
        return f"{value:.3f}".rstrip("0").rstrip(".")
    return str(value)


def counts_cell(counts: dict[str, int]) -> str:
    return ", ".join(f"{key}={value}" for key, value in counts.items()) or "-"


def table(headers: list[str], rows: list[list[Any]]) -> list[str]:
    return ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |",
            *("| " + " | ".join(scalar_cell(cell) for cell in row) + " |" for row in rows), ""]


def render_diagnostics(position: int, diag: dict[str, Any]) -> list[str]:
    """Markdown of one run, named by its position in the input; printed after the whole main table."""
    lines = [f"### Diagnostics: run #{position}", ""]
    lines += table(["Section", "Quality", "Problems (code=count, first seq)"], [
        [s, diag["quality"][s]["status"], ", ".join(f"{code}={p['count']}" + (f" (seq {p['firstSeq']})" if p["firstSeq"] is not None else "")
                                                    for code, p in diag["quality"][s]["problems"].items()) or "-"] for s in SECTIONS])
    timing, lifecycle, tools, termination, concurrency = (diag[s] for s in SECTIONS)
    if timing is not None:
        lines += table(["Timing", "Value"], [[key, f"{value:.2%}" if key == "coverageRatio" and value is not None else value] for key, value in timing.items()])
    if lifecycle is not None and lifecycle["byRole"] is not None:
        columns = list(lifecycle["byRole"][CLOSURE_ROLE])
        lines += table(["Role", *columns], [[role, *counts.values()] for role, counts in lifecycle["byRole"].items()])
        if lifecycle["executions"]:
            columns = list(lifecycle["executions"][0])
            lines += table(columns, [list(e.values()) for e in lifecycle["executions"]])
    if tools is not None and tools["byTool"] is not None:
        rows = [[name, *(r[key] for key in TOOL_COUNTS), counts_cell(r.get("beforeCauses", {})), counts_cell(r.get("executeCauses", {}))]
                for name, r in [*tools["byTool"].items(), ("total", tools["totals"])]]
        lines += table(["Tool", *TOOL_COUNTS, "beforeCauses", "executeCauses"], rows)
        lines += table(["Artifact source denials", "Value"], [[k, v] for k, v in tools["artifactSourceDenials"].items()])
    if termination is not None:
        cells = {**termination, "interruption": ", ".join(termination["interruption"]), "exposure": counts_cell(termination["exposure"]),
                 "exposureCounts": counts_cell(termination["exposureCounts"])}
        lines += table(["Termination", "Value"], [[k, v] for k, v in cells.items()])
    if concurrency is not None:
        rows = []
        for key, value in concurrency.items():
            rows += [[f"{key}.{name}", count] for name, count in value.items()] if isinstance(value, dict) else [[key, value]]
        lines += table(["Concurrency", "Value"], rows)
    return lines


# ---------------------------------------------------------------- V18 `check --replay-metrics`
#
# Offline failure indicators over the six fixed structured sources only (state/run.json, evidence/completion-results.json,
# evidence/control-audit.json, progress.jsonl, evidence/model-calls.json, evidence/tool-resources.json); transcripts, workspace and
# materials are never read. Output keys are fixed names and closed enums; ids, refs, paths, roles outside the closed set, reasons and
# exception text are used as in-memory join keys at most and never leave. An unknown value is None, never 0. Each section carries its own
# quality: `unavailable` (its source is absent), `partial` (a closed code explains what is missing) or `complete`.
# Host events this reads when present (older runs lack them and report `unavailable`/`field_absent` instead of guessing from text):
#   `stop.readiness` detail {status, remainingMs, activeChannels, skipReviewUsedWithActiveChannels, blockers: {code: count}},
#   `knowledge.funnel` detail (knowledge-funnel/v1, apps/launcher/src/knowledge-funnel.ts), and `workbook.entry` detail fields
#   `scope_present` and `provenance_tier`.

REPLAY_SCHEMA = "replay-metrics/v1"
REPLAY_SCHEMA_V2 = "replay-metrics/v2"
REPLAY_SECTIONS = ("truncation", "jobBurn", "evidenceReadability", "scopeAndProvenance", "postCriticWrites", "stopReadiness", "knowledgeFunnel")
REPLAY_SECTIONS_V2 = (*REPLAY_SECTIONS, "contextPressure")
CONTEXT_PRESSURE_KEYS = (
    "maxPromptTokens",
    "totalCacheReadTokens",
    "callsWithPromptUsage",
    "promptUsageUnavailableCalls",
    "minEffectiveMaxTokens",
    "maxTokensUnavailableCalls",
    "invalidEngineMaxTokensCalls",
    "compactionCalls",
    "contextPressureEvents",
)
PROMPT_USAGE_KEYS = ("availability", "promptTokens", "cacheRead", "cacheWrite")
REQUEST_MAX_TOKENS_KEYS = ("availability", "hostCap", "engineMaxTokens", "effectiveMaxTokens")
REPLAY_SOURCE_KEYS = ("state", "completion", "audit", "progress", "modelCalls", "toolResources")
REPLAY_ROLES = (*RUN_ROLES, "other")
REPLAY_CODES = frozenset({
    "state_missing", "completion_missing", "audit_missing", "progress_missing", "model_calls_missing", "tool_resources_missing",
    "source_invalid", "source_escaped", "source_forbidden", "audit_lossy", "duplicate_event", "duplicate_record", "conflicting_record",
    "malformed_record", "usage_unavailable", "execution_unlinked", "ref_unlinked", "field_absent", "event_absent", "repeated_snapshot",
    "invalid_aggregate", "replay_failed",
})
SOURCE_MISSING_CODES = {"state": "state_missing", "completion": "completion_missing", "audit": "audit_missing", "progress": "progress_missing",
                        "modelCalls": "model_calls_missing", "toolResources": "tool_resources_missing"}
READINESS_STATUSES = frozenset({"ready", "blocked", "exempt"})
STOP_BLOCKERS = ("unreviewed_refutations", "post_critic_entries", "post_critic_closed_questions", "no_critic_review", "critic_redirect_unexecuted",
                 "open_hypotheses", "open_questions", "proposed_candidates", "latest_critic_zero_note")
FUNNEL_COUNTS = ("installedRefs", "suggested", "delivered", "read", "suggestedDelivered", "suggestedRead")
FUNNEL_POST = ("newToolFamilies", "workbookEntries", "hypothesesWithTest")
CLOSED_QUESTION = frozenset({"answered", "dropped"})


class ReplayQuality:
    def __init__(self) -> None:
        self.codes: set[str] = set()
        self.available = True

    def code(self, code: str) -> None:
        if code not in REPLAY_CODES:
            raise ValueError("quality code outside the closed set")
        self.codes.add(code)

    def unavailable(self, code: str) -> None:
        self.code(code)
        self.available = False

    def shape(self) -> dict[str, Any]:
        return {"status": "unavailable" if not self.available else "partial" if self.codes else "complete", "codes": sorted(self.codes)}


def replay_source_status(snap: RunSnapshot, key: str) -> str:
    """Closed state of one fixed source: ok, missing, escaped, forbidden or invalid (unreadable, not JSON or of the wrong shape)."""
    status = snap.status.get(key, "missing")
    if status != "ok":
        return status if status in ("missing", "escaped", "forbidden") else "invalid"
    if key == "progress":
        return "ok"
    value = {"state": snap.state, "completion": snap.completion, "audit": snap.audit, "modelCalls": snap.model_calls, "toolResources": snap.tool_resources}[key]
    shape_ok = isinstance(value, dict) if key == "state" else isinstance(value, (list, dict)) if key == "completion" else isinstance(value, list)
    return "ok" if shape_ok else "invalid"


def replay_source_code(key: str, status: str) -> str:
    return {"missing": SOURCE_MISSING_CODES[key], "escaped": "source_escaped", "forbidden": "source_forbidden"}.get(status, "source_invalid")


def unique_records(rows: Any, key_of: Any) -> tuple[dict[Any, dict[str, Any]] | None, set[str], bool]:
    """key -> one record; identical repeats are reported once, differing repeats are dropped. Returns (records, codes, lossy)."""
    if not isinstance(rows, list):
        return None, set(), True
    seen: dict[Any, tuple[str | None, dict[str, Any]]] = {}
    contested: set[Any] = set()
    codes: set[str] = set()
    lossy = False
    for row in rows:
        key = key_of(row) if isinstance(row, dict) else None
        if key is None:
            codes.add("malformed_record")
            lossy = True
            continue
        text = canonical_row(row)
        if key in seen:
            if seen[key][0] is not None and seen[key][0] == text:
                codes.add("duplicate_record")
            else:
                codes.add("conflicting_record")
                contested.add(key)
                lossy = True
            continue
        seen[key] = (text, row)
    return {key: row for key, (_, row) in seen.items() if key not in contested}, codes, lossy


class ReplayContext:
    """The shared, normalized view of one run for every replay section."""

    def __init__(self, snap: RunSnapshot) -> None:
        self.snap = snap
        self.sources = {key: replay_source_status(snap, key) for key in REPLAY_SOURCE_KEYS}
        self.index = RunIndex(snap)
        audit = self.index.audit
        self.audit_ok = audit.available
        self.audit_codes: set[str] = set()
        if not audit.available:
            self.audit_codes.add(replay_source_code("audit", self.sources["audit"]))
        else:
            if audit.lossy:
                self.audit_codes.add("audit_lossy")
            if any(code == "duplicate_event" for code, _, _ in audit.problems):
                self.audit_codes.add("duplicate_event")
            # progress.jsonl is the cross-check of the audit: without it the audit stays usable but unverified.
            if self.sources["progress"] != "ok":
                self.audit_codes.add(replay_source_code("progress", self.sources["progress"]))
        self.lossy = audit.lossy
        self.events = audit.events
        self.state = self.index.state
        # (session, callID) of the first registration of each call; a repeated registration of the same call counts once.
        self.registered: dict[tuple[str, str], dict[str, Any]] = {}
        for event in self.events:
            call = text_key(event["detail"].get("callID"))
            if event["op"] == "tool.registered" and event["allow"] and call is not None:
                self.registered.setdefault((event["session"], call), event)
        self.model_calls, self.model_codes, self.model_lossy = unique_records(
            snap.model_calls if self.sources["modelCalls"] == "ok" else None, lambda row: safe_int(row.get("admitNo"), 1))
        self.resources, self.resource_codes, _ = unique_records(
            snap.tool_resources if self.sources["toolResources"] == "ok" else None,
            lambda row: (row["sessionID"], row["callID"]) if text_key(row.get("sessionID")) and text_key(row.get("callID")) else None)

    def ops(self, op: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["op"] == op and e["allow"]]

    def use_audit(self, q: ReplayQuality) -> bool:
        for code in self.audit_codes:
            q.code(code)
        if not self.audit_ok:
            q.available = False
        return self.audit_ok

    def known(self, count: int) -> int | None:
        return known(count, self.lossy)


def replay_role(value: Any) -> str:
    return value if isinstance(value, str) and value in RUN_ROLES else "other"


def replay_truncation(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"totalCalls": None, "lengthCalls": None, "emptyOutputLengthCalls": None, "byRole": None, "emptyChildCompletions": None}
    calls = ctx.model_calls
    if calls is None:
        q.unavailable(replay_source_code("modelCalls", ctx.sources["modelCalls"]))
    else:
        for code in ctx.model_codes:
            q.code(code)
        lossy = ctx.model_lossy
        length = [c for c in calls.values() if c.get("finish") == "length"]
        empty = unknown = 0
        for c in length:
            usage = obj(c.get("observedUsage"))
            output = safe_int(usage.get("output"))
            if usage.get("availability") == "reported" and output is not None:
                empty += output == 0
            else:
                unknown += 1
        if unknown:
            q.code("usage_unavailable")
        by_role: dict[str, dict[str, int]] = {}
        for c in calls.values():
            row = by_role.setdefault(replay_role(c.get("role")), {"total": 0, "length": 0})
            row["total"] += 1
            row["length"] += c.get("finish") == "length"
        out.update(totalCalls=known(len(calls), lossy), lengthCalls=known(len(length), lossy),
                   emptyOutputLengthCalls=None if empty == 0 and (unknown or lossy) else empty,
                   byRole={role: by_role[role] for role in REPLAY_ROLES if role in by_role})
    # Only child results whose facts the host confirmed: a known completeness and an integer text length of zero.
    if ctx.audit_ok:
        for code in ctx.audit_codes:
            q.code(code)
        facts: dict[str, bool] = {}
        for event in ctx.ops("task.result"):
            ref, f = text_key(event["detail"].get("ref")), obj(event["detail"].get("resultFacts"))
            chars = safe_int(f.get("textChars"))
            if ref is not None and f.get("completeness") in ("complete", "incomplete") and chars is not None:
                facts[ref] = chars == 0
        out["emptyChildCompletions"] = ctx.known(sum(facts.values()))
    else:
        q.code(replay_source_code("audit", ctx.sources["audit"]))
    return out


def replay_job_burn(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"admitted": None, "maxToolJobs": None, "exhaustedAtElapsedMs": None, "maxSingleExecutionShare": None, "postExhaustionHttpCalls": None}
    if ctx.state is None:
        q.code(replay_source_code("state", ctx.sources["state"]))
    max_jobs = safe_int(obj((ctx.state or {}).get("budget")).get("maxToolJobs"), 1)
    out["maxToolJobs"] = max_jobs
    if not ctx.use_audit(q):
        return out
    jobs = sorted((e for e in ctx.registered.values() if denial_tool_key(e["detail"].get("tool")) == "job.run"), key=lambda e: e["seq"])
    out["admitted"] = ctx.known(len(jobs))
    exhausted = jobs[max_jobs - 1] if max_jobs is not None and len(jobs) >= max_jobs else None
    if exhausted is not None:
        out["exhaustedAtElapsedMs"] = tidy(exhausted["t"])
        settled = {(e["session"], e["detail"].get("callID")) for e in ctx.events
                   if e["op"] == "tool.settled" and e["seq"] > exhausted["seq"] and denial_tool_key(e["detail"].get("tool")) in HTTP_TOOL_KEYS}
        out["postExhaustionHttpCalls"] = ctx.known(len(settled))
    elif max_jobs is not None:
        out["postExhaustionHttpCalls"] = ctx.known(0)
    if jobs:
        if ctx.resources is None:
            q.code(replay_source_code("toolResources", ctx.sources["toolResources"]))
        else:
            for code in ctx.resource_codes:
                q.code(code)
            executions = [text_key(obj(ctx.resources.get((e["session"], e["detail"]["callID"]))).get("execution")) for e in jobs]
            if any(x is None for x in executions):
                q.code("execution_unlinked")
            else:
                out["maxSingleExecutionShare"] = round(max(collections.Counter(executions).values()) / len(jobs), 4)
    return out


def replay_evidence_readability(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"criticArtifactSourceDenials": None, "criticLaterRecoveredReads": None, "workspacePathDenials": None, "beforeExecuteMismatches": None}
    if not ctx.use_audit(q):
        return out
    denials = [e for e in ctx.events if e["op"] in ("tool.before", "tool.execute") and not e["allow"]]
    critic = [e for e in denials if e["role"] == NOTE_ROLE and denial_tool_key(e["detail"].get("tool")) == "artifact.read"
              and denial_cause("artifact.read", e["reason"]) == "artifact_source"]
    # Clean critic reads, by the ref of their own registration.
    read_ok: list[tuple[int, str]] = []
    for e in ctx.events:
        call = text_key(e["detail"].get("callID"))
        start = ctx.registered.get((e["session"], call)) if call is not None else None
        if e["op"] == "tool.settled" and e["allow"] and e["role"] == NOTE_ROLE and start is not None and settle_class(e["detail"]) == "ok" \
                and denial_tool_key(start["detail"].get("tool")) == "artifact.read":
            ref = intact_ref(start["detail"])
            if ref is not None:
                read_ok.append((e["seq"], ref))
    recovered = unresolved = 0
    for e in critic:
        call = text_key(e["detail"].get("callID"))
        start = ctx.registered.get((e["session"], call)) if call is not None else None
        ref = intact_ref(start["detail"]) if start is not None and start["seq"] <= e["seq"] else None
        if ref is None:
            unresolved += 1
        elif any(seq > e["seq"] and r == ref for seq, r in read_ok):
            recovered += 1
    if unresolved:
        q.code("ref_unlinked")
    before_ok: dict[tuple[str, str], dict[str, Any]] = {}
    for e in ctx.events:
        call = text_key(e["detail"].get("callID"))
        if e["op"] == "tool.before" and e["allow"] and call is not None:
            before_ok.setdefault((e["session"], call), e)
    mismatched: set[tuple[str, str]] = set()
    for e in denials:
        call = text_key(e["detail"].get("callID"))
        before = before_ok.get((e["session"], call)) if e["op"] == "tool.execute" and call is not None else None
        if before is not None and before["seq"] < e["seq"] and denial_tool_key(before["detail"].get("tool")) == denial_tool_key(e["detail"].get("tool")):
            mismatched.add((e["session"], call))
    workspace = sum(1 for e in denials if isinstance(e["reason"], str) and e["reason"].removeprefix("denied: ") == "workspace path")
    out.update(criticArtifactSourceDenials=ctx.known(len(critic)), criticLaterRecoveredReads=None if recovered == 0 and (unresolved or ctx.lossy) else recovered,
               workspacePathDenials=ctx.known(workspace), beforeExecuteMismatches=ctx.known(len(mismatched)))
    return out


def _parse_workbook_invalidates(detail: dict[str, Any], self_id: int) -> list[int]:
    """V19 B2b whole-field parser for stored invalidates (mirrors parseStoredWorkbookInvalidates): any violation returns []."""
    slot, status = detail.get("slot"), detail.get("status")
    if not (slot == "facts" or (slot == "hypotheses" and status == "supported")):
        return []
    raw = detail.get("invalidates")
    if not isinstance(raw, list) or not 1 <= len(raw) <= 4:
        return []
    ids: list[int] = []
    for value in raw:
        parsed = safe_int(value, 1)
        if parsed is None:
            return []
        ids.append(parsed)
    if len(set(ids)) != len(ids):
        return []
    if self_id in ids:
        return []
    supersedes = safe_int(detail.get("supersedes"), 1)
    if supersedes is not None and supersedes in ids:
        return []
    return sorted(ids)


def workbook_entries(ctx: ReplayContext) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """(all admitted non-Critic entries in seq order, live terminal entries with folded invalidates state and effective_seq)."""
    entries = []
    for e in ctx.ops("workbook.entry"):
        d = e["detail"]
        if e["role"] == NOTE_ROLE or safe_int(d.get("id"), 1) is None or not text_key(d.get("challenge")):
            continue
        entries.append({"seq": e["seq"], "key": (d["challenge"], d["id"]), "challenge": d["challenge"], "id": d["id"], "d": d})
    live: dict[tuple[str, int], dict[str, Any]] = {}
    invalidators: dict[tuple[str, int], dict[int, int]] = {}
    restored: dict[tuple[str, int], int] = {}
    entry_seq: dict[tuple[str, int], int] = {}
    dead: set[tuple[str, int]] = set()

    def remove_live(key: tuple[str, int], affected: set[tuple[str, int]]) -> None:
        old = live.pop(key, None)
        if old is None:
            return
        for target_id in old["invalidates"]:
            target_key = (old["challenge"], target_id)
            sources = invalidators.get(target_key)
            if sources is not None and old["id"] in sources:
                del sources[old["id"]]
                affected.add(target_key)
        invalidators.pop(key, None)
        restored.pop(key, None)

    for x in sorted(entries, key=lambda row: row["seq"]):
        d, challenge, entry_id = x["d"], x["challenge"], safe_int(x["id"], 1)
        if entry_id is None:
            continue
        key = (challenge, entry_id)
        slot = d.get("slot") if isinstance(d.get("slot"), str) else ""
        status = d.get("status") if isinstance(d.get("status"), str) else None
        supersedes = safe_int(d.get("supersedes"), 1)
        clean_inv = _parse_workbook_invalidates(d, entry_id)
        affected: set[tuple[str, int]] = set()
        if supersedes is not None:
            old_key = (challenge, supersedes)
            dead.add(old_key)
            if old_key in live:
                remove_live(old_key, affected)
        entry_seq[key] = x["seq"]
        # A superseded key stays dead permanently, matching the SQLite fold and the historical terminal rule; its
        # supersedes removal still settles affected live refutations atomically before it is skipped.
        if key in dead:
            for target_key in affected:
                if target_key in live and len(invalidators.get(target_key, {})) == 0:
                    restored[target_key] = x["seq"]
            continue
        if key in live:
            remove_live(key, affected)
        live[key] = {"seq": x["seq"], "key": key, "challenge": challenge, "id": entry_id, "slot": slot, "status": status,
                     "supersedes": supersedes, "invalidates": clean_inv, "d": d}
        for target_id in clean_inv:
            target_key = (challenge, target_id)
            target = live.get(target_key)
            if target is not None and (target["slot"] == "refuted" or (target["slot"] == "hypotheses" and target["status"] == "refuted")) \
                    and x["seq"] > target["seq"]:
                invalidators.setdefault(target_key, {})[entry_id] = x["seq"]
        for target_key in affected:
            if target_key in live and len(invalidators.get(target_key, {})) == 0:
                restored[target_key] = x["seq"]

    terminal: list[dict[str, Any]] = []
    for key, entry in live.items():
        sources = sorted(invalidators.get(key, {}).items())
        terminal.append({"seq": entry["seq"], "key": entry["key"], "challenge": entry["challenge"], "id": entry["id"], "d": entry["d"],
                         "invalidated_by": [(source_id, source_seq) for source_id, source_seq in sources],
                         "effective_seq": max(entry_seq.get(key, entry["seq"]), restored.get(key, 0))})
    return entries, terminal


def replay_scope_provenance(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"refutationsMissingScope": None, "testedNonExecEntries": None, "supportedHypothesesFileOnly": None,
                           "openHypothesesWithoutTest": None, "staticAnalystZeroRefCaps": None}
    if not ctx.use_audit(q):
        return out
    _, terminal = workbook_entries(ctx)
    # V19 B2b: refutations invalidated by a current live source leave the active statistics; superseding the last source restores them.
    active = [x for x in terminal if not x["invalidated_by"]]

    def flagged(rows: list[dict[str, Any]], field: str, hit: Any) -> int | None:
        """Count of rows whose host field satisfies `hit`; rows without the field (older runs) are never guessed."""
        present = [x for x in rows if field in x["d"]]
        if len(present) < len(rows):
            q.code("field_absent")
        count = sum(1 for x in present if hit(x["d"][field]))
        return None if count == 0 and len(present) < len(rows) else ctx.known(count)

    refutations = [x for x in active if x["d"].get("slot") == "refuted" or x["d"].get("slot") == "hypotheses" and x["d"].get("status") == "refuted"]
    hypotheses = [x for x in active if x["d"].get("slot") == "hypotheses"]
    supported = [x for x in hypotheses if x["d"].get("status") == "supported"]
    caps = [e for e in ctx.ops("static_analyst.cap") if safe_int(e["detail"].get("refs")) == 0]
    out.update(refutationsMissingScope=flagged(refutations, "scope_present", lambda v: v is False),
               testedNonExecEntries=ctx.known(sum(1 for x in active if (safe_int(x["d"].get("tested_non_exec")) or 0) > 0)),
               supportedHypothesesFileOnly=flagged(supported, "provenance_tier", lambda v: v == "static_only"),
               openHypothesesWithoutTest=ctx.known(sum(1 for x in hypotheses if x["d"].get("status", "open") == "open" and x["d"].get("has_test") is not True)),
               staticAnalystZeroRefCaps=ctx.known(len(caps)))
    return out


def critic_reviews(ctx: ReplayContext) -> list[dict[str, Any]]:
    reviews = []
    for e in ctx.ops("progress.note"):
        if e["role"] != NOTE_ROLE:
            continue
        challenge, ids, mode = e["detail"].get("challenge"), e["detail"].get("reviewed_ids"), e["detail"].get("review_mode")
        # R2-MF-03 (progress-ledger.ts criticReviewOf): with a review mode only listed ids count, so an absent list covers none.
        reviews.append({"seq": e["seq"], "challenge": challenge if isinstance(challenge, str) else None,
                        "ids": {i for i in ids if safe_int(i, 1) is not None} if isinstance(ids, list) else set() if mode in ("triage", "stop_review") else None})
    return reviews


def replay_post_critic(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"lastCriticSeqCount": None, "postCriticEntryIds": None, "postCriticClosedQuestionIds": None, "skipReviewUsedWithActiveChannels": None}
    if not ctx.use_audit(q):
        return out
    reviews = critic_reviews(ctx)
    _, terminal = workbook_entries(ctx)
    applies = lambda r, challenge: r["challenge"] is None or r["challenge"] == challenge
    # Each terminal entry keeps its effective baseline: an invalidated refutation needs a Critic note before it, and is cleared only by
    # a review at/after max(effective_seq, source seq) covering the source id or the refutation id (legacy notes cover all).
    pending = []
    for x in terminal:
        invs = x["invalidated_by"]
        baseline = max(x["effective_seq"], min(inv_seq for _, inv_seq in invs)) if invs else x["effective_seq"]
        if not any(r["seq"] < baseline and applies(r, x["challenge"]) for r in reviews):
            continue
        if not invs:
            cleared = any(r["seq"] > baseline and applies(r, x["challenge"]) and (r["ids"] is None or x["id"] in r["ids"]) for r in reviews)
        else:
            cleared = any(r["seq"] >= max(x["effective_seq"], inv_seq) and applies(r, x["challenge"]) and
                          (r["ids"] is None or inv_id in r["ids"] or x["id"] in r["ids"]) for inv_id, inv_seq in invs for r in reviews)
        if not cleared:
            pending.append(x)
    challenges = {x["challenge"] for x in terminal} | {r["challenge"] for r in reviews if r["challenge"] is not None}
    readiness = ctx.ops("stop.readiness")
    skip = [e["detail"].get("skipReviewUsedWithActiveChannels") for e in readiness]
    if not readiness or any(not isinstance(v, bool) for v in skip):
        q.code("event_absent" if not readiness else "field_absent")
        skip_value = True if any(v is True for v in skip) else None
    else:
        skip_value = any(skip)
    out.update(lastCriticSeqCount=ctx.known(sum(1 for c in challenges if any(applies(r, c) for r in reviews))),
               postCriticEntryIds=ctx.known(len(pending)),
               postCriticClosedQuestionIds=ctx.known(sum(1 for x in pending if x["d"].get("slot") == "questions" and x["d"].get("status") in CLOSED_QUESTION)),
               skipReviewUsedWithActiveChannels=skip_value)
    return out


def replay_stop_readiness(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any]:
    out: dict[str, Any] = {"status": None, "stopReason": None, "remainingMsAtStop": None, "observableTokensUsed": None, "maxObservableTokens": None,
                           "zeroCandidateEarlyStop": None, "activeChannelsAtStop": None, "blockers": None}
    state = ctx.state
    if state is None:
        q.code(replay_source_code("state", ctx.sources["state"]))
    else:
        out.update(stopReason=stop_reason_key(state), observableTokensUsed=usage_summary(state.get("usageTotal"))["observableTokens"],
                   maxObservableTokens=safe_int(obj(state.get("budget")).get("maxObservableTokens"), 1))
    if not ctx.use_audit(q):
        # The state-derived fields stand on their own; without the state as well, nothing does.
        q.available = state is not None
        return out
    readiness = ctx.ops("stop.readiness")
    if not readiness:
        q.code("event_absent")
    else:
        if len(readiness) > 1:
            q.code("repeated_snapshot")
        d = readiness[-1]["detail"]
        status, channels, blockers = d.get("status"), d.get("activeChannels"), obj(d.get("blockers"))
        out.update(status=status if isinstance(status, str) and status in READINESS_STATUSES else "other" if isinstance(status, str) else None,
                   remainingMsAtStop=tidy(safe_ms(d.get("remainingMs"))), activeChannelsAtStop=channels if isinstance(channels, bool) else None,
                   blockers={code: n for code in STOP_BLOCKERS for n in [safe_int(blockers.get(code))] if n is not None})
        if out["status"] is None or out["remainingMsAtStop"] is None or out["activeChannelsAtStop"] is None:
            q.code("field_absent")
    result = authoritative_result(ctx.snap)
    if result == "unavailable":
        q.code(replay_source_code("completion", ctx.sources["completion"]))
    if out["stopReason"] is not None and result != "unavailable":
        # An ordinary completion without an accepted result and without a single candidate entry; a lossy audit cannot prove "none".
        if out["stopReason"] != "completed" or result == "confirmed_accepted":
            out["zeroCandidateEarlyStop"] = False
        elif any(e["detail"].get("slot") == "candidate" for e in ctx.ops("workbook.entry")):
            out["zeroCandidateEarlyStop"] = False
        else:
            out["zeroCandidateEarlyStop"] = None if ctx.lossy else True
    return out


def replay_knowledge_funnel(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any] | None:
    """The host's fixed `knowledge.funnel` aggregate, read as is: never recomputed here."""
    if not ctx.use_audit(q):
        return None
    events = ctx.ops("knowledge.funnel")
    if not events:
        q.unavailable("event_absent")
        return None
    if len(events) > 1:
        q.code("repeated_snapshot")
    d = events[-1]["detail"]
    counts = {key: safe_int(d.get(key)) for key in FUNNEL_COUNTS}
    post = {key: safe_int(obj(d.get("postDeliveryEvents")).get(key)) for key in FUNNEL_POST}
    rates_raw = obj(d.get("rates"))
    rate = lambda v: tidy(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and 0 <= v <= 1 else None
    rates = {key: rate(rates_raw.get(key)) for key in ("delivery", "read")}
    proxy = d.get("appliedProxyObserved")
    if d.get("schema") != "knowledge-funnel/v1" or any(v is None for v in (*counts.values(), *post.values())) or not isinstance(proxy, bool):
        q.unavailable("invalid_aggregate")
        return None
    return {**counts, "rates": rates, "postDeliveryEvents": post, "appliedProxyObserved": proxy}


def pressure_budget_state(state: Any) -> tuple[bool, bool]:
    """(enabled, invalid) of the Batch 4a context-pressure thresholds in state/run.json budget."""
    if not isinstance(state, dict):
        return False, False
    if "budget" not in state:
        return False, False
    budget = state.get("budget")
    if not isinstance(budget, dict):
        return False, True
    enabled = False
    invalid = False
    if "contextPressureWarnRatio" in budget:
        ratio = budget["contextPressureWarnRatio"]
        if isinstance(ratio, bool) or not isinstance(ratio, (int, float)):
            invalid = True
        elif isinstance(ratio, int):
            if 0.5 < ratio <= 0.99:
                enabled = True
            else:
                invalid = True
        elif not math.isfinite(ratio) or not (0.5 < ratio <= 0.99):
            invalid = True
        else:
            enabled = True
    if "contextPressureMinMaxTokens" in budget:
        minimum = budget["contextPressureMinMaxTokens"]
        if isinstance(minimum, bool) or not isinstance(minimum, int) or not (256 <= minimum <= 16384):
            invalid = True
        else:
            enabled = True
    if invalid:
        return False, True
    return enabled, False


def is_valid_pressure_budget(state: Any) -> bool:
    enabled, invalid = pressure_budget_state(state)
    return enabled and not invalid


def audit_progress_admission_conflict(ctx: ReplayContext) -> bool:
    """True when a paired audit/progress allow model.call event is missing or disagrees on admitNo."""
    if not ctx.audit_ok or ctx.sources["progress"] != "ok" or not ctx.index.progress.available:
        return False
    progress_by_seq = {event["seq"]: event for event in ctx.index.progress.events}
    for event in ctx.events:
        if event["op"] != "model.call" or not event["allow"]:
            continue
        peer = progress_by_seq.get(event["seq"])
        if peer is None or peer["op"] != "model.call":
            continue
        left = safe_int(event["detail"].get("admitNo"), 1)
        right = safe_int(peer["detail"].get("admitNo"), 1)
        if left is None or right is None or left != right:
            return True
    return False


def duplicate_audit_admissions(ctx: ReplayContext) -> bool:
    """True when two different audit model.call events reuse one admitNo."""
    if not ctx.audit_ok:
        return False
    seen: set[int] = set()
    for event in ctx.ops("model.call"):
        number = safe_int(event["detail"].get("admitNo"), 1)
        if number is None:
            continue
        if number in seen:
            return True
        seen.add(number)
    return False


def admission_record_conflict(ctx: ReplayContext, calls: dict[int, dict[str, Any]] | None) -> bool:
    """True when a model-calls record and an audit/progress admission for the same admitNo disagree on session/role."""
    if calls is None:
        return False
    audit_by_no: dict[int, list[tuple[Any, Any]]] = {}
    if ctx.audit_ok:
        for event in ctx.ops("model.call"):
            number = safe_int(event["detail"].get("admitNo"), 1)
            if number is not None:
                audit_by_no.setdefault(number, []).append((event["session"], event["role"]))
    progress_by_no: dict[int, list[tuple[Any, Any]]] = {}
    if ctx.sources["progress"] == "ok" and ctx.index.progress.available:
        for event in ctx.index.progress.events:
            if event["op"] != "model.call" or event["status"] in ("denied", "unknown"):
                continue
            number = safe_int(event["detail"].get("admitNo"), 1)
            if number is not None:
                progress_by_no.setdefault(number, []).append((event["session"], event["role"]))
    for number, record in calls.items():
        if not isinstance(record, dict):
            continue
        rec_session = text_key(record.get("sessionID"))
        rec_role = text_key(record.get("role"))
        for session, role in (*audit_by_no.get(number, []), *progress_by_no.get(number, [])):
            if rec_session is not None and session is not None and rec_session != session:
                return True
            if rec_role is not None and role is not None and rec_role != role:
                return True
    return False


def raw_admission_conflict(ctx: ReplayContext) -> bool:
    """Detect admission identity conflicts or same-seq variants that stream binding removed before later checks saw them."""
    audit_raw = ctx.snap.audit if isinstance(ctx.snap.audit, list) else []
    progress_raw = ctx.snap.progress if isinstance(ctx.snap.progress, list) else []
    run_id = ctx.index.run_id

    def audit_candidate(row: Any) -> bool:
        return isinstance(row, dict) and row.get("op") == "model.call" and row.get("allow") is not False

    def progress_candidate(row: Any) -> bool:
        if not isinstance(row, dict) or row.get("op") != "model.call":
            return False
        return row.get("status") not in ("denied", "unknown")

    def scan(rows: list[Any], progress: bool) -> tuple[dict[int, list[dict[str, Any]]], bool]:
        by_seq: dict[int, list[tuple[str | None, bool, dict[str, Any] | None]]] = {}
        conflict = False
        for row in rows:
            if not isinstance(row, dict):
                continue
            if progress:
                if row.get("op") == "root.continuation":
                    continue
                run = row.get("runId")
                if isinstance(run, str) and run and run_id is not None and run != run_id:
                    continue
            candidate = progress_candidate(row) if progress else audit_candidate(row)
            seq = safe_int(row.get("seq"), 1)
            if seq is None:
                if candidate:
                    conflict = True
                continue
            event = progress_event(row) if progress else audit_event(row)
            if event is None and candidate:
                conflict = True
            # Keep every raw row of this seq (even malformed non-admission variants) for same-seq variant comparison.
            by_seq.setdefault(seq, []).append((canonical_row(row), candidate, event))
        parsed: dict[int, list[dict[str, Any]]] = {}
        for seq, variants in by_seq.items():
            events = [event for _, _, event in variants if event is not None]
            if events:
                parsed[seq] = events
            if len(variants) > 1:
                is_admission = any(
                    candidate or (event is not None and (progress_candidate(event) if progress else audit_candidate(event)))
                    for _, candidate, event in variants
                )
                first = variants[0][0]
                if is_admission and (first is None or any(text != first for text, _, _ in variants)):
                    conflict = True
        return parsed, conflict

    audit_by_seq, audit_conflict = scan(audit_raw, False)
    progress_by_seq, progress_conflict = scan(progress_raw, True)
    if audit_conflict or progress_conflict:
        return True
    if not audit_raw or not progress_raw:
        return False
    for seq in set(audit_by_seq) & set(progress_by_seq):
        audit_ev = audit_by_seq[seq][0]
        progress_ev = progress_by_seq[seq][0]
        if not (audit_candidate(audit_ev) or progress_candidate(progress_ev)):
            continue
        if (audit_ev["op"] != progress_ev["op"] or audit_ev["session"] != progress_ev["session"]
                or audit_ev["role"] != progress_ev["role"] or audit_ev["t"] != progress_ev["t"]
                or audit_ev["allow"] != (progress_ev["status"] not in ("denied", "unknown"))):
            return True
    return False


def admission_stream_conflict(ctx: ReplayContext) -> bool:
    return (
        audit_progress_admission_conflict(ctx)
        or duplicate_audit_admissions(ctx)
        or admission_record_conflict(ctx, ctx.model_calls)
        or raw_admission_conflict(ctx)
    )


def admission_facts(ctx: ReplayContext) -> dict[str, Any]:
    """Admission coverage over state, model-calls, audit and progress without allocating ranges from untrusted numbers."""
    calls = ctx.model_calls
    state = ctx.state if isinstance(ctx.state, dict) else None
    state_admitted: int | None = None
    admission_invalid = False
    if state is not None and "admittedModelCalls" in state:
        state_admitted = safe_int(state.get("admittedModelCalls"), 0)
        if state_admitted is None:
            admission_invalid = True
    audit_call_events = ctx.ops("model.call") if ctx.audit_ok else []
    audit_has_call = bool(audit_call_events)
    audit_admits = [safe_int(event["detail"].get("admitNo"), 1) for event in audit_call_events]
    audit_invalid_admit = any(number is None for number in audit_admits)
    audit_numbers = {number for number in audit_admits if number is not None}
    audit_call_seqs = {event["seq"] for event in audit_call_events}
    audit_duplicate = duplicate_audit_admissions(ctx)
    progress_available = ctx.sources["progress"] == "ok" and ctx.index.progress.available
    progress_events = ctx.index.progress.events if progress_available else []
    progress_call_events = [
        event for event in progress_events if event["op"] == "model.call" and event["status"] == "observed"
    ]
    progress_bad_call_status = any(
        event["op"] == "model.call" and event["status"] not in ("observed", "denied", "unknown")
        for event in progress_events
    )
    progress_has_call = bool(progress_call_events)
    progress_admits = [safe_int(event["detail"].get("admitNo"), 1) for event in progress_call_events]
    progress_invalid_admit = any(number is None for number in progress_admits)
    progress_numbers = {number for number in progress_admits if number is not None}
    progress_admit_counts: dict[int, int] = {}
    for number in progress_admits:
        if number is not None:
            progress_admit_counts[number] = progress_admit_counts.get(number, 0) + 1
    progress_duplicate_admit = any(count > 1 for count in progress_admit_counts.values())
    progress_call_seqs = {event["seq"] for event in progress_call_events}
    call_numbers = set(calls) if calls is not None else set()
    call_contiguous = not call_numbers or len(call_numbers) == max(call_numbers)
    call_state_ok = True
    if state_admitted is not None:
        call_state_ok = len(call_numbers) == state_admitted and (max(call_numbers) if call_numbers else 0) == state_admitted
    audit_contiguous = not audit_numbers or len(audit_numbers) == max(audit_numbers)
    audit_over_state = state_admitted is not None and max(audit_numbers, default=0) > state_admitted
    missing_admit = calls is not None and any(number is not None and number not in calls for number in audit_admits)
    audit_call_gap = audit_has_call and calls is not None and audit_numbers != call_numbers
    progress_call_gap = progress_has_call and calls is not None and progress_numbers != call_numbers
    seq_mismatch = (
        ctx.audit_ok and progress_available and (audit_has_call or progress_has_call)
        and audit_call_seqs != progress_call_seqs
    )
    conflict = admission_stream_conflict(ctx)
    coverage_lossy = (
        conflict
        or admission_invalid
        or not call_contiguous
        or not call_state_ok
        or (ctx.audit_ok and (
            audit_invalid_admit or audit_duplicate or missing_admit or audit_call_gap
            or not audit_contiguous or audit_over_state or (audit_has_call and calls == {})
        ))
        or (progress_available and (
            progress_invalid_admit or progress_duplicate_admit or progress_call_gap or seq_mismatch or progress_bad_call_status
        ))
    )
    return {
        "state_admitted": state_admitted, "admission_invalid": admission_invalid,
        "audit_call_events": audit_call_events, "audit_has_call": audit_has_call,
        "audit_admits": audit_admits, "audit_invalid_admit": audit_invalid_admit,
        "audit_numbers": audit_numbers, "audit_duplicate": audit_duplicate,
        "missing_admit": missing_admit, "conflict": conflict, "coverage_lossy": coverage_lossy,
        "progress_has_call": progress_has_call, "progress_bad_call_status": progress_bad_call_status,
    }


def replay_streams_verifiable(ctx: ReplayContext) -> bool:
    """Audit and progress are complete, bound to one run and cross-checkable without loss."""
    if not ctx.audit_ok or ctx.index.audit.lossy or ctx.audit_codes:
        return False
    progress = ctx.index.progress
    if ctx.sources["progress"] != "ok" or not progress.available or progress.lossy:
        return False
    if any(code == "run_id_missing" for code, _, _ in progress.problems):
        return False
    if ctx.index.identity or ctx.index.join_problems or ctx.index.run_id is None:
        return False
    if admission_stream_conflict(ctx):
        return False
    return True


def replay_context_pressure(ctx: ReplayContext, q: ReplayQuality) -> dict[str, Any] | None:
    """V19 context pressure observation over model-calls and context.pressure audit events only."""
    out: dict[str, Any] = {key: None for key in CONTEXT_PRESSURE_KEYS}
    calls = ctx.model_calls
    audit_ok = ctx.audit_ok
    pressure_events = ctx.ops("context.pressure") if audit_ok else []
    budget_enabled, budget_invalid = pressure_budget_state(ctx.state)
    admission = admission_facts(ctx)
    admission_conflict = admission["conflict"]
    coverage_lossy = admission["coverage_lossy"]
    model_lossy_active = calls is not None and ctx.model_lossy
    admission_ready = (
        not admission_conflict and not coverage_lossy and not admission["admission_invalid"] and not model_lossy_active
    )
    verifiable = replay_streams_verifiable(ctx)

    event_count: int | None
    if budget_invalid:
        event_count = None
    elif audit_ok and pressure_events:
        event_count = ctx.known(len(pressure_events))
    elif audit_ok and not pressure_events and verifiable and admission_ready and ctx.state is not None and budget_enabled:
        event_count = 0
    else:
        event_count = None

    has_model_v19 = calls is not None and any(
        "promptUsage" in c or "requestMaxTokens" in c or "requestKind" in c for c in calls.values()
    )

    def add_common_codes(include_admission: bool = True) -> None:
        if not audit_ok:
            q.code(replay_source_code("audit", ctx.sources["audit"]))
        else:
            for code in ctx.audit_codes:
                q.code(code)
            if not verifiable and not ctx.audit_codes and not admission_conflict:
                q.code("audit_lossy")
        if ctx.sources["progress"] != "ok":
            q.code(replay_source_code("progress", ctx.sources["progress"]))
        if ctx.state is None:
            q.code(replay_source_code("state", ctx.sources["state"]))
        if budget_invalid or (include_admission and (admission_conflict or coverage_lossy or admission["admission_invalid"])):
            q.code("malformed_record")

    # Step 1: availability of the whole section is decided after the event result is known.
    if calls is None and event_count is None:
        q.unavailable(replay_source_code("modelCalls", ctx.sources["modelCalls"]))
        add_common_codes(False)
        return out
    if calls == {} and ctx.model_lossy and event_count is None:
        for code in ctx.model_codes:
            q.code(code)
        add_common_codes(False)
        q.available = False
        return out
    if calls is not None and not has_model_v19 and event_count is None:
        admission_signal = (
            admission["audit_has_call"] or admission["progress_has_call"] or admission["conflict"]
            or admission["progress_bad_call_status"] or admission["state_admitted"] not in (None, 0)
        )
        if calls == {} and admission_signal and (budget_enabled or budget_invalid or bool(pressure_events)):
            for code in ctx.model_codes:
                q.code(code)
            add_common_codes(True)
            return out
        for code in ctx.model_codes:
            q.code(code)
        add_common_codes(False)
        q.unavailable("field_absent")
        return out

    out["contextPressureEvents"] = event_count

    # Event-side quality: source defects are never allowed to look complete.
    add_common_codes()
    if audit_ok and not pressure_events and not budget_invalid and not budget_enabled and has_model_v19:
        q.code("event_absent")

    if calls is None:
        q.code(replay_source_code("modelCalls", ctx.sources["modelCalls"]))
        return out

    for code in ctx.model_codes:
        q.code(code)

    state_admitted = admission["state_admitted"]
    admission_invalid = admission["admission_invalid"]
    audit_has_call = admission["audit_has_call"]
    reliable_zero = (
        calls == {} and isinstance(ctx.state, dict) and state_admitted == 0
        and verifiable and not audit_has_call and not coverage_lossy and not admission_invalid and not model_lossy_active
    )
    unconfirmed_empty = calls == {} and not reliable_zero

    reported_pts: list[int] = []
    reported_crs: list[int] = []
    effective_vals: list[int] = []
    prompt_absent = prompt_unavail = prompt_invalid = 0
    mt_absent = mt_unobserved = mt_invalid = invalid_engine_count = 0
    kind_absent = kind_unknown = kind_invalid = compaction_count = 0

    for c in calls.values():
        if "promptUsage" not in c:
            prompt_absent += 1
        else:
            pu = c.get("promptUsage")
            if not isinstance(pu, dict) or any(key not in pu for key in PROMPT_USAGE_KEYS):
                prompt_invalid += 1
                q.code("malformed_record")
            elif pu.get("availability") == "unavailable":
                if pu.get("promptTokens") is None and pu.get("cacheRead") is None and pu.get("cacheWrite") is None:
                    prompt_unavail += 1
                else:
                    prompt_invalid += 1
                    q.code("malformed_record")
            elif pu.get("availability") == "reported":
                pt = safe_int(pu.get("promptTokens"), 0)
                cr = safe_int(pu.get("cacheRead"), 0)
                cache_write = pu.get("cacheWrite")
                cache_write_ok = cache_write is None or safe_int(cache_write, 0) is not None
                obs = c.get("observedUsage")
                obs_input = safe_int(obs.get("input"), 0) if isinstance(obs, dict) else None
                obs_ok = isinstance(obs, dict) and obs.get("availability") == "reported" and obs_input is not None
                if (pt is not None and cr is not None and pt >= cr and cache_write_ok and obs_ok
                        and pt - cr == obs_input):
                    reported_pts.append(pt)
                    reported_crs.append(cr)
                else:
                    prompt_invalid += 1
                    q.code("malformed_record")
            else:
                prompt_invalid += 1
                q.code("malformed_record")

        if "requestMaxTokens" not in c:
            mt_absent += 1
        else:
            rmt = c.get("requestMaxTokens")
            if not isinstance(rmt, dict) or any(key not in rmt for key in REQUEST_MAX_TOKENS_KEYS):
                mt_invalid += 1
                q.code("malformed_record")
            else:
                availability = rmt.get("availability")
                host = safe_int(rmt.get("hostCap"), 1)
                engine = rmt.get("engineMaxTokens")
                engine_pos = safe_int(engine, 1)
                effective = safe_int(rmt.get("effectiveMaxTokens"), 1)
                if availability == "reported":
                    if host is not None and engine_pos is not None and effective is not None and effective == min(engine_pos, host):
                        effective_vals.append(effective)
                    else:
                        mt_invalid += 1
                        q.code("malformed_record")
                elif availability in ("host_cap_only", "invalid_engine_value"):
                    if host is not None and effective is not None and engine is None and effective == host:
                        effective_vals.append(effective)
                        if availability == "invalid_engine_value":
                            invalid_engine_count += 1
                    else:
                        mt_invalid += 1
                        q.code("malformed_record")
                elif availability == "unobserved":
                    host_ok = rmt.get("hostCap") is None or host is not None
                    if engine is None and rmt.get("effectiveMaxTokens") is None and host_ok:
                        mt_unobserved += 1
                    else:
                        mt_invalid += 1
                        q.code("malformed_record")
                else:
                    mt_invalid += 1
                    q.code("malformed_record")

        if "requestKind" not in c:
            kind_absent += 1
        else:
            kind = c.get("requestKind")
            if kind == "compaction":
                compaction_count += 1
            elif kind == "primary":
                pass
            elif kind == "unknown":
                kind_unknown += 1
            else:
                kind_invalid += 1
                q.code("malformed_record")

    prompt_incomplete = (
        ctx.model_lossy or coverage_lossy or admission_invalid or prompt_absent > 0 or prompt_invalid > 0
    )
    mt_incomplete = (
        ctx.model_lossy or coverage_lossy or admission_invalid or mt_absent > 0 or mt_invalid > 0
    )
    kind_incomplete = (
        ctx.model_lossy or coverage_lossy or admission_invalid or kind_absent > 0 or kind_invalid > 0 or kind_unknown > 0
    )
    if unconfirmed_empty:
        prompt_incomplete = mt_incomplete = kind_incomplete = True

    if prompt_absent > 0 or mt_absent > 0 or kind_absent > 0 or kind_unknown > 0:
        q.code("field_absent")
    if prompt_unavail > 0 or mt_unobserved > 0:
        q.code("usage_unavailable")
    if prompt_invalid > 0 or mt_invalid > 0 or kind_invalid > 0:
        q.code("malformed_record")
    if coverage_lossy or admission_invalid or admission_conflict:
        q.code("malformed_record")
    if unconfirmed_empty and not coverage_lossy and not admission_invalid and verifiable:
        q.code("field_absent")

    cache_total = sum(reported_crs)
    if reported_crs and cache_total > MAX_SAFE_INTEGER:
        q.code("invalid_aggregate")

    # Observed max/min survive partial data, but they may come from different admissions and must not be combined
    # into a single-request pressure judgement; Batch 4a execution correlation owns that.
    out["maxPromptTokens"] = max(reported_pts) if reported_pts else None
    out["totalCacheReadTokens"] = (
        None if prompt_incomplete or prompt_unavail > 0 or not reported_crs or cache_total > MAX_SAFE_INTEGER else cache_total
    )
    out["callsWithPromptUsage"] = known(len(reported_pts), prompt_incomplete)
    out["promptUsageUnavailableCalls"] = known(prompt_unavail, prompt_incomplete)
    out["minEffectiveMaxTokens"] = min(effective_vals) if effective_vals else None
    out["maxTokensUnavailableCalls"] = known(mt_unobserved, mt_incomplete)
    out["invalidEngineMaxTokensCalls"] = known(invalid_engine_count, mt_incomplete)
    out["compactionCalls"] = known(compaction_count, kind_incomplete)
    return out


REPLAY_BUILDERS = {"truncation": replay_truncation, "jobBurn": replay_job_burn, "evidenceReadability": replay_evidence_readability,
                   "scopeAndProvenance": replay_scope_provenance, "postCriticWrites": replay_post_critic, "stopReadiness": replay_stop_readiness,
                   "knowledgeFunnel": replay_knowledge_funnel}
REPLAY_BUILDERS_V2 = {**REPLAY_BUILDERS, "contextPressure": replay_context_pressure}


def replay_metrics(snap: RunSnapshot, version: int = 1) -> dict[str, Any]:
    """The `replayMetrics` object of one run. It never changes another field of the report and never raises with run data in the message."""
    if type(version) is not int or version not in (1, 2):
        raise ValueError("unsupported replay_version")
    schema = REPLAY_SCHEMA if version == 1 else REPLAY_SCHEMA_V2
    section_names = REPLAY_SECTIONS if version == 1 else REPLAY_SECTIONS_V2
    qualities = {section: ReplayQuality() for section in section_names}
    sources = {key: "missing" for key in REPLAY_SOURCE_KEYS}
    try:
        ctx = ReplayContext(snap)
        sources = ctx.sources
        sections = {section: REPLAY_BUILDERS[section](ctx, qualities[section]) for section in REPLAY_SECTIONS}
        if version == 2:
            try:
                sections["contextPressure"] = REPLAY_BUILDERS_V2["contextPressure"](
                    ctx, qualities["contextPressure"]
                )
            except Exception:
                q_cp = ReplayQuality()
                q_cp.unavailable("replay_failed")
                qualities["contextPressure"] = q_cp
                sections["contextPressure"] = None
    except Exception:  # A shape nobody foresaw: its fixed code only, the exception text may quote run data.
        qualities = {section: ReplayQuality() for section in section_names}
        for q in qualities.values():
            q.unavailable("replay_failed")
        sections = {section: None for section in section_names}
    return {"schema": schema, "sources": sources, "quality": {s: qualities[s].shape() for s in section_names}, **sections}


def render_replay(position: int, metrics: dict[str, Any]) -> list[str]:
    """Markdown of one run's replay metrics, named by its position in the input; printed after the main table and any diagnostics."""
    section_names = REPLAY_SECTIONS_V2 if metrics.get("schema") == REPLAY_SCHEMA_V2 else REPLAY_SECTIONS
    lines = [f"### Replay metrics: run #{position}", ""]
    lines += table(["Source", "Status"], [[key, metrics["sources"][key]] for key in REPLAY_SOURCE_KEYS])
    lines += table(["Section", "Quality", "Codes"], [[s, metrics["quality"][s]["status"], ", ".join(metrics["quality"][s]["codes"]) or "-"] for s in section_names])
    rows: list[list[Any]] = []

    def flatten(prefix: str, value: Any) -> None:
        if isinstance(value, dict):
            for key, inner in value.items():
                flatten(f"{prefix}.{key}", inner)
        else:
            rows.append([prefix, value])

    for section in section_names:
        if metrics[section] is not None:
            flatten(section, metrics[section])
    lines += table(["Metric", "Value"], rows)
    return lines


def run_self_test() -> None:
    # 自測只在 --self-test 時載入。-I 不把腳本目錄放進 sys.path，故自行插入；先把執行中的本模組登記為
    # `post_fix_verify`，讓自測檔匯入到同一組類別與常數，而不是把主檔再載入一份。
    sys.dont_write_bytecode = True
    sys.modules["post_fix_verify"] = sys.modules[__name__]
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from _post_fix_verify_selftest import self_test

    self_test()


def main() -> int:
    if "--self-test" in sys.argv[1:]:
        run_self_test()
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
    p_chk.add_argument("--diagnostics", action="store_true", help="Append timing, lifecycle, tool, termination and concurrency diagnostics per run.")
    p_chk.add_argument("--replay-metrics", action="store_true", help="Append replay metrics per run (six fixed sources; default v1).")
    p_chk.add_argument("--replay-metrics-version", choices=("1", "2"), default=None,
                       help="Replay metrics schema version (1 or 2; requires --replay-metrics).")

    args = parser.parse_args()
    if args.cmd == "snapshot":
        try:
            m = build_manifest_template(Path(args.repo))
        except SnapshotError as exc:
            sys.stdout.write(json.dumps({"ok": False, "errors": [str(exc)]}, ensure_ascii=False, indent=2) + "\n")
            return 1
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
        if args.replay_metrics_version is not None and not args.replay_metrics:
            parser.error("--replay-metrics-version requires --replay-metrics")
        replay_version = int(args.replay_metrics_version) if args.replay_metrics_version is not None else 1
        report: dict[str, Any] = {"runs": [analyze_run(Path(p), args.diagnostics, args.replay_metrics, replay_version) for p in args.run_dirs]}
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
