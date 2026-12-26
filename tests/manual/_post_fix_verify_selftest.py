"""Self-test of post-fix-verify.py, loaded only by its `--self-test`. All runs are fictional."""

import contextlib
import copy
import hashlib
import io
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable, Iterator

# `post_fix_verify` is the running main script, registered under that name by its `run_self_test`.
from post_fix_verify import (
    ALLOWED_RUN_STATUSES, CONTEXT_PRESSURE_KEYS, DENIAL_CAUSES, DENIAL_CAUSE_OF, DENIAL_CAUSE_REASONS, FORBIDDEN_TOP_DIRS, NOT_COVERED,
    REPLAY_BUILDERS_V2, REPLAY_SCHEMA, REPLAY_SCHEMA_V2, REPLAY_SECTIONS, REPLAY_SECTIONS_V2, ReplayContext,
    ReplayQuality, RunSnapshot, SECTIONS, SNAPSHOT_NOT_EXECUTED, SNAPSHOT_PATHS, SnapshotError, analyze_run, build_manifest_template, denial_cause, diagnose_run,
    exclusive_quantile, is_valid_pressure_budget, pressure_budget_state, render_diagnostics, render_markdown,
    main, render_replay, replay_metrics, verify_manifest, workbook_entries,
)


class SyntheticRun:
    """Writes one fictional run in the launcher's shape: each logged event goes to the audit and, projected as by progress-ledger.ts, to progress.jsonl."""

    def __init__(self, root: Path, label: str, run_id: str = "synthetic-run") -> None:
        self.dir, self.run_id, self.label = root / "runs" / f"diag-{label}", run_id, label
        self.audit: list[Any] = []
        self.progress: list[Any] = []
        self.timeline: list[dict[str, Any]] = [{"t": 0, "event": "start"}]
        self.state: dict[str, Any] = {"runId": run_id, "rootSessionId": "root", "budget": {"solverClosureAfterTurnMs": 660_000, "solverClosureGraceMs": 180_000},
                                      "usageTotal": {"availability": "reported", "input_tokens": 5, "output_tokens": 5, "reasoning_tokens": 0, "lowerBound": True}}
        self.completion: Any = []
        self.started: dict[tuple[str, str], Any] = {}
        self.log(0, "bind", "root", "coordinator", {"role": "coordinator", "via": "root"})

    def log(self, t: Any, op: str, session: str, role: str | None, detail: dict[str, Any] | None = None, allow: bool = True, reason: str | None = None) -> int:
        seq, d = len(self.audit) + 1, detail or {}
        self.audit.append({"seq": seq, "t": t, "at": 1_000_000 + t, "sessionID": session, "op": op, "allow": allow, "detail": d,
                           **({"reason": reason} if reason else {}), **({"role": role} if role else {})})
        facts, key = dict(d), (session, str(d.get("callID")))
        if op == "tool.registered":
            self.started[key] = t
        if op == "tool.settled" and key in self.started:
            facts["durationMs"] = t - self.started[key]
        settled_ok = d.get("result") == "completed" or d.get("result") == "exited" and d.get("exitCode") == 0
        status = ("unknown" if d.get("result") == "cleanup_unknown" else "denied") if not allow else \
            ("succeeded" if settled_ok else "failed") if op == "tool.settled" else "observed"
        self.progress.append({"v": 1, "seq": seq, "elapsedMs": t, "runId": self.run_id, "sessionId": session, "op": op, "status": status, "facts": facts,
                              **({"role": role} if role else {})})
        return seq

    def call(self, number: int, start: Any, end: Any, session: str = "root", role: str = "coordinator", outcome: str = "completed", **extra: Any) -> tuple[Any, ...]:
        return number, start, end, session, role, outcome, extra

    def calls(self, *calls: tuple[Any, ...]) -> None:
        """Logs admissions and settlements of possibly overlapping calls in time order."""
        edges = [(start, 1, number, c) for c in calls for number, start in [(c[0], c[1])]] + [(c[2], 0, c[0], c) for c in calls if c[2] is not None]
        for t, admission, number, (_, start, _, session, role, outcome, extra) in sorted(edges, key=lambda e: e[:3]):
            if admission:
                self.log(t, "model.call", session, role, {"admitNo": number, "role": role})
            else:
                self.log(t, "model.settled", session, role, {"admitNo": number, "outcome": outcome, "timeoutSource": "none", "durationMs": t - start, **extra})

    def tool(self, start: Any, end: Any, call: str, tool: str, session: str, role: str, result: str = "completed", **detail: Any) -> None:
        self.log(start, "tool.registered", session, role, {"callID": call, "tool": tool, "safeArgs": detail.pop("safeArgs", {})})
        self.log(end, "tool.settled", session, role, {"callID": call, "tool": tool, "result": result, **detail}, allow=result != "cleanup_unknown")

    def dispatch(self, t: Any, role: str, child: str, mode: str = "background", resume: bool = False) -> str:
        call, ref = f"dispatch-{child}-{t}", f"ref-{child}-{t}"
        self.log(t, "dispatch.resume" if resume else "dispatch.register", "root", "coordinator", {"role": role, **({"taskId": child} if resume else {"callID": call})})
        self.log(t, "task.execution", "root", "coordinator", {"mode": mode, "ref": ref, "run": self.run_id, "parent": "root", "callID": call, "role": role,
                                                              **({"childID": child} if resume else {})})
        if not resume:
            self.log(t, "bind", child, role, {"role": role, "via": "dispatch", "sdkParentID": "root", "callID": call})
        return ref

    def finish(self, t: Any, reason: str = "completed", status: str = "completed", settle: tuple[tuple[int, Any, str, str], ...] = ()) -> None:
        for number, start, session, role in settle:
            self.log(t, "model.settled", session, role, {"admitNo": number, "outcome": "deadline_exceeded", "timeoutSource": "overall_deadline", "durationMs": t - start})
        self.log(t, "stop_marked", "root", "coordinator", {"reason": reason})
        self.log(t, "stop_enumerated", "root", "coordinator", {"sessions": ["root"]})
        self.state.update(status=status, stopReason=reason)
        self.timeline += ([{"t": t + 30, "event": "root_idle"}] if reason == "completed" else []) + [{"t": t + 37, "event": "engine_closed"}]

    def write(self) -> Path:
        for sub in ("state", "evidence"):
            (self.dir / sub).mkdir(parents=True, exist_ok=True)
        (self.dir / "state" / "run.json").write_text(json.dumps({**self.state, "timeline": self.timeline}), encoding="utf-8")
        (self.dir / "evidence" / "completion-results.json").write_text(json.dumps(self.completion), encoding="utf-8")
        (self.dir / "evidence" / "control-audit.json").write_text(json.dumps(self.audit), encoding="utf-8")
        (self.dir / "progress.jsonl").write_text("".join(json.dumps(row) + "\n" for row in self.progress), encoding="utf-8")
        return self.dir

    def diagnose(self) -> dict[str, Any]:
        """Analyzes the run with diagnostics and checks that the rest of the report is untouched by the option."""
        run_dir = self.write()
        report = analyze_run(run_dir, True)
        diag = report.pop("diagnostics")
        assert report == analyze_run(run_dir), self.label
        assert "diagnostics_failed" not in json.dumps(diag), diag
        render_diagnostics(1, diag)
        return diag


def self_test_timing(root: Path) -> None:
    def run(label: str, *calls: tuple[Any, ...], end: int = 120, tools: tuple[tuple[int, int], ...] = ()) -> SyntheticRun:
        r = SyntheticRun(root, label)
        r.calls(*[r.call(*c[:3], **(c[3] if len(c) > 3 else {})) for c in calls])
        for i, (start, stop) in enumerate(tools):
            r.tool(start, stop, f"t{i}", "http.request", "s", "domain-solver")
        r.finish(end)
        return r

    # Two overlapping calls and one tool call: sum 140, union 100, tool only 10, residual 10 in a 120 ms window.
    r = SyntheticRun(root, "timing")
    for at, op, session, detail in (
        (0, "model.call", "a", {"admitNo": 1}), (40, "model.call", "b", {"admitNo": 2}), (80, "model.settled", "a", {"admitNo": 1, "outcome": "completed", "durationMs": 80}),
        (90, "tool.registered", "a", {"callID": "t", "tool": "http.request"}), (100, "model.settled", "b", {"admitNo": 2, "outcome": "completed", "durationMs": 60}),
        (110, "tool.settled", "a", {"callID": "t", "tool": "http.request", "result": "completed"})):
        r.log(at, op, session, "coordinator", detail)
    r.finish(120)
    d = r.diagnose()
    t = d["timing"]
    assert (t["sumDurationMs"], t["unionMs"], t["toolOnlyMs"], t["residualMs"]) == (140, 100, 10, 10), t
    assert t["serviceWindowMs"] == 120 and t["launcherClosedMs"] == 157 and t["windowTruncated"] is False, t
    assert t["coverageRatio"] == 100 / 120 and t["admitted"] == t["paired"] == t["completedCount"] == 2, t
    assert (t["completedP50Ms"], t["completedP90ExclusiveMs"], t["completedMaxMs"], t["allMaxMs"]) == (70, None, 80, 80), t
    assert all(d["quality"][s] == {"status": "complete", "problems": {}} for s in SECTIONS), d["quality"]

    # Runs recorded before the Pi engine name the close `opencode_closed`; it still closes the window.
    legacy = run("legacy-close", (1, 0, 60))
    legacy.timeline[-1]["event"] = "opencode_closed"
    t = legacy.diagnose()["timing"]
    assert t["launcherClosedMs"] == 157 and t["windowTruncated"] is False, t

    # V33: the launcher writes `model.usage` after the engine has closed and learning has finished. That bookkeeping is no service time.
    def closed_late(label: str, *after: tuple[int, str]) -> dict[str, Any]:
        r = run(label, (1, 0, 60))
        for t, op in after:
            r.log(t, op, "root", "coordinator", {})
        return r.diagnose()

    plain = closed_late("usage-none")["timing"]
    d = closed_late("usage-after-close", (900, "model.usage"), (905, "model.usage"))
    assert d["timing"] == plain and plain["serviceWindowMs"] == 120 and plain["launcherClosedMs"] == 157 and plain["residualMs"] == 60, d["timing"]
    assert d["quality"]["timing"] == {"status": "complete", "problems": {}}, d["quality"]
    # Only the run of them at the very end is left out: any other event after the close still counts, and so does what lies before it.
    t = closed_late("usage-then-other", (900, "model.usage"), (910, "aborted"))["timing"]
    assert t["serviceWindowMs"] == 910 and t["residualMs"] == 850, t
    t = closed_late("other-then-usage", (910, "aborted"), (920, "model.usage"))["timing"]
    assert t["serviceWindowMs"] == 910, t
    r = run("usage-only")
    r.audit, r.progress = [], []
    r.log(5, "model.usage", "root", "coordinator", {})
    assert r.diagnose()["timing"]["serviceWindowMs"] is None

    # The longest call failed: it is the overall maximum and no completed percentile. Outcomes may share one duration legitimately.
    t = run("failed-longest", (1, 0, 10), (2, 10, 110, {"outcome": "request_timeout"})).diagnose()["timing"]
    assert t["completedMaxMs"] == 10 and t["allMaxMs"] == 100 and t["completedCount"] == 1 and t["completedP50Ms"] == 10, t
    t = run("same-duration", (1, 0, 50), (2, 50, 100, {"outcome": "request_timeout"})).diagnose()["timing"]
    assert t["completedMaxMs"] == t["allMaxMs"] == 50, t

    # Exclusive percentiles: rank (n+1)*p, interpolated, None outside the sample; one sample still has a median and a maximum.
    assert exclusive_quantile(list(range(1, 9)), 9, 10) is None and exclusive_quantile(list(range(1, 10)), 9, 10) == 9
    assert exclusive_quantile([7], 1, 2) == 7 and exclusive_quantile([7], 9, 10) is None
    assert exclusive_quantile([], 1, 2) is None and exclusive_quantile([1, 2], 1, 2) == 1.5
    assert abs((exclusive_quantile([i * 10 for i in range(1, 12)], 9, 10) or 0) - 108) < 1e-9
    for n, p90 in ((8, None), (9, 9)):
        at, calls = 0, []
        for i in range(1, n + 1):
            calls.append((i, at, at + i))
            at += i
        t = run(f"p90-{n}", *calls, end=at + 1).diagnose()["timing"]
        assert t["completedP90ExclusiveMs"] == p90 and t["completedMaxMs"] == n and t["completedP50Ms"] == (n + 1) / 2, t
    t = run("no-calls").diagnose()["timing"]
    assert t["admitted"] == t["sumDurationMs"] == t["unionMs"] == t["completedCount"] == 0 and t["coverageRatio"] == 0, t
    assert t["completedP50Ms"] is None and t["completedMaxMs"] is None and t["allMaxMs"] is None, t
    t = run("zero-window", end=0).diagnose()["timing"]
    assert t["serviceWindowMs"] == 0 and t["coverageRatio"] is None, t
    r = run("fraction", (1, 0, 1), (2, 1, 2.5))
    t = r.diagnose()["timing"]
    assert t["sumDurationMs"] == 2.5 and t["completedP50Ms"] == 1.25, t

    # A refused admission is no call; deadline and provider stops recorded to the end are complete windows.
    for reason, status in (("deadline", "deadline_exceeded"), ("provider_error", "failed")):
        r = SyntheticRun(root, f"window-{reason}")
        r.calls(r.call(1, 0, 60))
        r.log(60, "model.call", "root", "coordinator", {"error": "x"}, allow=False, reason="budget denied")
        r.finish(120, reason, status)
        t = r.diagnose()["timing"]
        assert t["windowTruncated"] is False and t["coverageRatio"] == 0.5 and t["admitted"] == 1, t

    base = [(1, 0, 80, {"session": "a"}), (2, 40, 100, {"session": "b"})]

    def broken(label: str, change: Any, code: str, **expected: Any) -> None:
        r = run(label, *base)
        change(r)
        d = r.diagnose()
        assert code in d["quality"]["timing"]["problems"] and d["quality"]["timing"]["status"] == "partial", (label, d["quality"])
        assert {key: d["timing"][key] for key in expected} == expected, (label, d["timing"])

    def row(r: SyntheticRun, op: str, nth: int = 0) -> tuple[dict[str, Any], dict[str, Any]]:
        i = [k for k, e in enumerate(r.audit) if e["op"] == op][nth]
        return r.audit[i], r.progress[i]

    def patch(op: str, nth: int = 0, detail: dict[str, Any] | None = None, **top: Any) -> Any:
        def change(r: SyntheticRun) -> None:
            a, p = row(r, op, nth)
            a["detail"].update(detail or {})
            p["facts"].update(detail or {})
            a.update(top)
            p.update({{"sessionID": "sessionId", "t": "elapsedMs"}.get(k, k): v for k, v in top.items()})
        return change

    broken("no-end", lambda r: (r.audit.__setitem__(slice(-2, None), []), r.progress.__setitem__(slice(-2, None), [])), "window_truncated",
           windowTruncated=True, coverageRatio=None, unionMs=100)
    broken("no-close", lambda r: r.timeline.pop(), "window_truncated", windowTruncated=True, coverageRatio=None, launcherClosedMs=None, serviceWindowMs=120)
    broken("unsettled", lambda r: patch("model.settled", 1, {"admitNo": 9})(r), "unsettled_call", unionMs=None, coverageRatio=None, residualMs=None, paired=1, admitted=2,
           sumDurationMs=80)
    broken("readmitted", patch("model.call", 1, {"admitNo": 1}), "duplicate_admission", admitted=1, paired=0, unionMs=None, sumDurationMs=None)
    broken("cross-session", patch("model.settled", 0, sessionID="other"), "pair_mismatch", paired=1, unionMs=None)
    broken("cross-role", patch("model.settled", 0, role="engineer"), "pair_mismatch", paired=1, coverageRatio=None)
    for label, bad in (("negative", -5), ("bool", True), ("nan", float("nan")), ("infinite", float("inf")), ("text", "80"), ("huge", 10**400)):
        broken(f"duration-{label}", patch("model.settled", 0, {"durationMs": bad}), "invalid_number", sumDurationMs=None, completedP50Ms=None, allMaxMs=None, unionMs=100)
    broken("duration-differs", patch("model.settled", 0, {"durationMs": 60}), "duration_mismatch", unionMs=100, sumDurationMs=120)
    broken("outcome", patch("model.settled", 0, {"outcome": "SYNTH"}), "unknown_outcome", completedCount=None, allMaxMs=80)
    # 時戳與模型計時的差只讓 timing 降級；其他呼叫問題仍讓 lifecycle、termination 降級。
    for code, detail, degraded in (("duration_mismatch", {"durationMs": 60}, False), ("unknown_outcome", {"outcome": "SYNTH"}, True)):
        r = run(f"sections-{code}", *base)
        patch("model.settled", 0, detail)(r)
        quality = r.diagnose()["quality"]
        assert code in quality["timing"]["problems"] and quality["timing"]["status"] == "partial", (code, quality)
        for section in ("lifecycle", "termination"):
            assert (code in quality[section]["problems"]) is degraded and quality[section]["status"] == ("partial" if degraded else "complete"), (code, quality)
    for label, bad in (("bool", True), ("float", 1.5), ("zero", 0)):
        broken(f"admit-{label}", patch("model.call", 0, {"admitNo": bad}), "invalid_number", admitted=1)
    # Raw order, duplicates, gaps and conflicts are detected before sorting.
    broken("swapped", lambda r: (r.audit.insert(1, r.audit.pop(2)), r.progress.insert(1, r.progress.pop(2))), "out_of_order", unionMs=100, sumDurationMs=140)
    broken("repeated", lambda r: r.audit.append(dict(r.audit[-1])), "duplicate_event", admitted=2, sumDurationMs=140, coverageRatio=100 / 120)
    broken("gap", lambda r: (r.audit.pop(1), r.progress.pop(1)), "seq_gap", coverageRatio=None, unionMs=None)
    broken("conflict", lambda r: r.audit.append({**r.audit[1], "t": 3}), "conflicting_event", admitted=1, coverageRatio=None)
    broken("clock-back", patch("stop_marked", t=1), "time_reversed", coverageRatio=None, unionMs=None, sumDurationMs=140)
    broken("streams-differ", lambda r: r.progress[2].update(op="tool.before"), "stream_conflict", coverageRatio=None)
    broken("audit-cut", lambda r: r.audit.pop(), "tail_missing", coverageRatio=None, serviceWindowMs=120)
    broken("bad-seq", lambda r: r.progress[1].update(seq=True), "malformed_event", toolOnlyMs=None)
    broken("other-run", lambda r: [p.update(runId="another") for p in r.progress], "run_id_mismatch", serviceWindowMs=None, coverageRatio=None, sumDurationMs=140)
    broken("no-run-id", lambda r: r.state.pop("runId"), "run_id_missing", serviceWindowMs=120)
    broken("close-twice", lambda r: r.timeline.append({"t": 999, "event": "opencode_closed"}), "launcher_close_conflict", launcherClosedMs=None)

    r = run("tools", (1, 0, 10), tools=((20, 40), (30, 50)), end=60)
    r.audit.sort(key=lambda e: e["t"]), r.progress.sort(key=lambda e: e["elapsedMs"])
    for i, (a, p) in enumerate(zip(r.audit, r.progress), 1):
        a["seq"] = p["seq"] = i
    # The launcher's own root.continuation line repeats a seq on another clock and is no service event.
    r.progress.insert(3, {**r.progress[2], "op": "root.continuation", "elapsedMs": 9_999})
    d = r.diagnose()
    assert d["timing"]["toolOnlyMs"] == 30 and d["timing"]["residualMs"] == 20 and d["quality"]["timing"]["status"] == "complete", d
    for bad, code in ((None, "tool_duration_missing"), (-1, "invalid_number"), (1_000, "interval_out_of_window")):
        settled = next(p for p in r.progress if p["op"] == "tool.settled")
        settled["facts"]["durationMs"] = bad
        d = r.diagnose()
        assert code in d["quality"]["timing"]["problems"] and d["timing"]["toolOnlyMs"] is None and d["timing"]["residualMs"] is None, d
        assert d["timing"]["unionMs"] == 10, d


def self_test_lifecycle(root: Path) -> None:
    def rows(d: dict[str, Any], role: str) -> list[dict[str, Any]]:
        return [e for e in d["lifecycle"]["executions"] if e["role"] == role]

    # Two reviews: one wrote its note, the second was in flight at the run deadline. A refused note is never an accepted one.
    r = SyntheticRun(root, "critics")
    one = r.dispatch(10, "recovery-critic", "c1")
    r.calls(r.call(1, 20, 30, "c1", "recovery-critic"), r.call(2, 30, 45, "c1", "recovery-critic"))
    r.log(45, "progress.note", "c1", "recovery-critic", {"route": "redirect"}, allow=False, reason="denied: progress stage")
    r.log(46, "progress.note", "c1", "recovery-critic", {"route": "redirect"})
    r.calls(r.call(3, 47, 50, "c1", "recovery-critic"))
    r.log(55, "task.completion", "root", "coordinator", {"ref": one, "childID": "c1", "state": "completed"})
    r.dispatch(60, "recovery-critic", "c2")
    r.calls(r.call(4, 70, None, "c2", "recovery-critic"))
    r.finish(100, "deadline", "deadline_exceeded", settle=((4, 70, "c2", "recovery-critic"),))
    d = r.diagnose()
    critic = d["lifecycle"]["byRole"]["recovery-critic"]
    assert (critic["dispatched"], critic["notesAccepted"], critic["executionsWithNote"], critic["noNoteBeforeGlobalStop"]) == (2, 1, 1, 1), critic
    first, second = rows(d, "recovery-critic")
    assert (first["calls"], first["callsToFirstNote"], first["modelMsToFirstNote"], first["msToFirstNote"], first["endKind"]) == (3, 2, 25, 36, "completed"), first
    assert (second["calls"], second["firstNoteReached"], second["callsToFirstNote"], second["endKind"]) == (1, False, None, "global_stop"), second
    assert first["dispatchSeq"] < second["dispatchSeq"] and d["quality"]["lifecycle"]["status"] == "complete", d["quality"]
    # A review that handed back without a note is no review cut off by the stop.
    r = SyntheticRun(root, "critic-silent")
    silent = r.dispatch(10, "recovery-critic", "c1")
    r.calls(r.call(1, 20, 30, "c1", "recovery-critic"))
    r.log(35, "task.completion", "root", "coordinator", {"ref": silent, "childID": "c1", "state": "completed"})
    r.finish(100, "deadline", "deadline_exceeded")
    critic = r.diagnose()["lifecycle"]["byRole"]["recovery-critic"]
    assert (critic["dispatched"], critic["executionsWithNote"], critic["noNoteBeforeGlobalStop"]) == (1, 0, 0), critic
    assert d["lifecycle"]["byRole"]["domain-solver"]["noNoteBeforeGlobalStop"] is None and d["termination"]["exposure"]["criticReview"] == "valid", d

    # Four closures, two caps; both background children were stopped and woken. A sync cap expects no wake.
    r = SyntheticRun(root, "closures")
    t, number = 0, 0
    for child, mode, end in (("s1", "background", "cap_calls"), ("s2", "background", "cap_time"), ("s3", "background", "completed"), ("s4", "sync", "late")):
        ref = r.dispatch(t, "domain-solver", child, mode)
        number += 1
        r.calls(r.call(number, t + 10, t + 20, child, "domain-solver"))
        r.log(t + 30, "solver.closure", child, "domain-solver", {"execution": ref, "trigger": "turn_wall_clock"})
        if end.startswith("cap"):
            calls, elapsed = (4, 500) if end == "cap_calls" else (1, 180_000)
            r.log(t + 30 + elapsed, "solver.closure.cap", child, "domain-solver",
                  {"execution": ref, "closureCalls": calls, "closureElapsedMs": elapsed, "graceCalls": 4, "graceMs": 180_000, "mode": mode, "refs": 0})
            r.log(t + 30 + elapsed, "task.cancel", child, "domain-solver", {"ref": ref})
            r.log(t + 30 + elapsed, "model.call", child, "domain-solver", {"error": "x"}, allow=False, reason="denied: solver closure: grace budget exhausted")
            r.log(t + 31 + elapsed, "task.stop.result", child, "domain-solver", {"executionRef": ref, "state": "stopped"})
            r.log(t + 32 + elapsed, "solver.closure.cap.wake", child, "domain-solver", {"ref": ref, "outcome": "sent"})
            r.log(t + 40 + elapsed, "task.delivered", "root", "coordinator", {"ref": ref})
            t += 41 + elapsed
        elif end == "completed":
            # A background completion may still be followed by a late settle of the same session.
            r.log(t + 60, "task.completion", "root", "coordinator", {"ref": ref, "childID": child, "state": "completed"})
            t += 61
        else:
            # The grace time passes while a call is in flight; no admission ever judged it, and a sync.result alone is no end.
            number += 1
            r.log(t + 40, "model.call", child, "domain-solver", {"admitNo": number})
            r.log(t + 50, "sync.result", "root", "coordinator", {"childID": child, "callID": f"dispatch-{child}-{t}"})
            stop_at = t + 30 + 180_001
            r.log(stop_at, "model.settled", child, "domain-solver", {"admitNo": number, "outcome": "incomplete", "durationMs": stop_at - t - 40})
            r.log(stop_at, "progress.read", child, "domain-solver")
            t = stop_at
    solo = r.dispatch(t, "domain-solver", "s5", "sync")
    number += 1
    r.calls(r.call(number, t + 1, t + 700_000, "s5", "domain-solver"))
    r.log(t + 700_001, "sync.settled", "root", "coordinator", {"ref": solo, "childID": "s5", "state": "completed"})
    r.finish(t + 700_010)
    d = r.diagnose()
    solver = d["lifecycle"]["byRole"]["domain-solver"]
    assert (solver["dispatched"], solver["closureEntered"], solver["capDenied"], solver["stopConfirmed"], solver["wakeSent"], solver["deliveryObserved"]) == (5, 4, 2, 2, 2, 2), solver
    assert [e["closurePhase"] for e in rows(d, "domain-solver")] == ["cap_calls", "cap_time", "within_grace", "grace_elapsed_in_flight", "turn_elapsed_in_flight"], d
    assert [e["endKind"] for e in rows(d, "domain-solver")] == ["closure_cap", "closure_cap", "completed", "global_stop", "completed"], d
    assert [e["wakeExpected"] for e in rows(d, "domain-solver")] == [True, True, False, False, False] and rows(d, "domain-solver")[3]["wakeSent"] is False, d
    assert d["timing"]["admitted"] == 6 and solver["isolationCount"] == 0, d

    # V14: the model-call cap of a background static-analyst beside a running solver is its own end kind, with one wake and no isolation or closure.
    r = SyntheticRun(root, "static-analyst")
    r.dispatch(0, "domain-solver", "s")
    ref = r.dispatch(5, "static-analyst", "a")
    r.calls(r.call(1, 10, 20, "a", "static-analyst"))
    r.log(30, "static_analyst.cap", "a", "static-analyst", {"execution": ref, "modelCalls": 1, "maxModelCalls": 1, "mode": "background", "refs": 0})
    r.log(30, "task.cancel", "a", "static-analyst", {"ref": ref})
    r.log(30, "model.call", "a", "static-analyst", {"error": "x"}, allow=False, reason="denied: static-analyst: model-call budget exhausted")
    r.log(31, "task.stop.result", "a", "static-analyst", {"executionRef": ref, "state": "stopped"})
    r.log(32, "static_analyst.cap.wake", "a", "static-analyst", {"ref": ref, "outcome": "sent"})
    r.log(40, "task.delivered", "root", "coordinator", {"ref": ref})
    r.finish(50)
    d = r.diagnose()
    (e,) = rows(d, "static-analyst")
    assert (e["endKind"], e["capDenied"], e["stopConfirmed"], e["wakeExpected"], e["wakeSent"], e["deliveryObserved"]) == ("static_analyst_cap", True, True, True, True, True), e
    assert (e["calls"], e["isolated"], e["closureEntered"], e["closurePhase"]) == (1, False, False, None), e
    analyst = d["lifecycle"]["byRole"]["static-analyst"]
    assert (analyst["dispatched"], analyst["capDenied"], analyst["wakeSent"], analyst["isolationCount"]) == (1, 1, 1, 0), analyst
    assert d["lifecycle"]["byRole"]["other"]["dispatched"] == 0 and d["lifecycle"]["byRole"]["domain-solver"]["capDenied"] == 0, d
    assert DENIAL_CAUSE_OF["static-analyst: model-call budget exhausted"] == "policy"

    # Completion failed, then the late settle, then the isolation without a ref: one isolation, tied by the launcher's record of the call.
    def late_isolation(label: str, launcher: bool = True, reused: bool = False) -> dict[str, Any]:
        r = SyntheticRun(root, label)
        ref = r.dispatch(0, "domain-solver", "s", "background")
        if reused:
            r.calls(r.call(1, 1, 2, "s", "domain-solver"))
            r.log(3, "task.completion", "root", "coordinator", {"ref": ref, "childID": "s", "state": "completed"})
            ref = r.dispatch(4, "domain-solver", "s", "background", resume=True)
        r.log(5, "model.call", "s", "domain-solver", {"admitNo": 7})
        for i in range(39):
            r.tool(10 + i, 10 + i, f"x{i}", "workspace.read", "s", "domain-solver")
        r.log(60, "task.completion", "root", "coordinator", {"ref": ref, "childID": "s", "state": "failed"})
        r.log(70, "model.settled", "s", "domain-solver", {"admitNo": 7, "outcome": "request_timeout", "timeoutSource": "request_timeout", "durationMs": 65})
        if launcher:
            r.timeline.append({"t": 75, "event": "child_reliability_isolated", "detail": {"sessionID": "s", "reason": "model_request_timeout", "admitNo": 7}})
        r.log(71, "task.stop.result", "s", "domain-solver", {"executionRef": ref, "state": "stopped"})
        r.log(72, "model.child_isolated", "s", "domain-solver", {"reason": "child_model_request_timeout", "role": "domain-solver", "ref": None, "mode": None, "refs": 0})
        r.finish(100)
        return r.diagnose()

    d = late_isolation("isolated-late")
    (e,) = rows(d, "domain-solver")
    assert d["lifecycle"]["isolationCount"] == 1 and e["isolated"] is True and e["isolationRefCount"] is None and e["endKind"] == "failed", d
    assert "isolation_ref_missing" in d["quality"]["lifecycle"]["problems"] and d["quality"]["lifecycle"]["status"] == "partial", d
    # Settled tools without a publication stay exactly that: no content, success, extra wake or delivery is derived.
    assert (e["toolSettledCount"], e["workbookWriteCount"], e["publicationCount"], e["wakeSent"], e["wakeExpected"], e["deliveryObserved"]) == (39, 0, 0, False, False, False), e
    assert d["termination"]["interruption"] == ["child_timeout_observed"] and d["termination"]["terminalRole"] == "coordinator", d
    d = late_isolation("isolated-unrecorded", launcher=False)
    assert d["lifecycle"]["isolationCount"] == 1 and rows(d, "domain-solver")[0]["isolated"] is None, d
    d = late_isolation("isolated-reused", reused=True)
    early, late = rows(d, "domain-solver")
    assert (early["dispatchKind"], early["isolated"], early["calls"], late["dispatchKind"], late["isolated"], late["calls"], late["bound"]) == ("register", False, 1, "resume", True, 1, True), d
    assert d["lifecycle"]["byRole"]["domain-solver"] | {"dispatched": 2, "resumed": 1} == d["lifecycle"]["byRole"]["domain-solver"], d

    # A reused session whose first execution has no recorded end cannot be split; a known ref ends the same child as isolated.
    r = SyntheticRun(root, "ambiguous")
    r.dispatch(0, "domain-solver", "s")
    r.calls(r.call(1, 1, 2, "s", "domain-solver"))
    r.dispatch(4, "domain-solver", "s", resume=True)
    r.finish(10)
    d = r.diagnose()
    assert "session_scope_ambiguous" in d["quality"]["lifecycle"]["problems"] and all(e["calls"] is None for e in rows(d, "domain-solver")), d
    assert d["lifecycle"]["byRole"]["domain-solver"]["executionsWithNote"] is None, d
    r = SyntheticRun(root, "isolated-ref")
    ref = r.dispatch(0, "domain-solver", "s")
    r.log(5, "task.cancel", "s", "domain-solver", {"ref": ref})
    r.log(6, "model.child_isolated", "s", "domain-solver", {"reason": "child_provider_error", "role": "domain-solver", "ref": ref, "refs": 2})
    r.finish(10)
    d = r.diagnose()
    (e,) = rows(d, "domain-solver")
    assert (e["endKind"], e["isolated"], e["isolationRefCount"], e["wakeExpected"], e["wakeSent"]) == ("isolated", True, 2, True, False), e
    assert d["lifecycle"]["byRole"]["domain-solver"]["wakeSent"] == 0, d
    assert d["quality"]["lifecycle"]["status"] == "complete" and d["termination"]["interruption"] == ["none"], d
    # An execution of another run is refused, an unbound one has no session facts, and a dispatch without execution is reported.
    r = SyntheticRun(root, "foreign-execution")
    r.dispatch(0, "engineer", "e")
    r.audit[2]["detail"]["run"] = "another"
    r.log(1, "dispatch.register", "root", "coordinator", {"role": "verifier", "callID": "v"})
    r.log(1, "task.execution", "root", "coordinator", {"mode": "sync", "ref": "v-ref", "run": r.run_id, "parent": "root", "callID": "v", "role": "verifier"})
    r.finish(10)
    d = r.diagnose()
    assert {"run_id_mismatch", "dispatch_without_execution"} <= d["quality"]["lifecycle"]["problems"].keys(), d["quality"]
    assert d["lifecycle"]["byRole"]["engineer"]["dispatched"] is None and rows(d, "verifier")[0]["calls"] is None, d


def self_test_tools(root: Path) -> None:
    # The same seq holds a closure refusal before execution in one run and a policy refusal at execution in the other.
    first, second = SyntheticRun(root, "denied-before", "run-a"), SyntheticRun(root, "denied-execute", "run-b")
    first.log(5, "tool.before", "s", "domain-solver", {"tool": "ctf_http_batch", "callID": "k"}, allow=False,
              reason="denied: solver closure: exploration disabled — publish needed materials, update workbook, and hand back to Coordinator")
    second.log(5, "tool.execute", "s", "domain-solver", {"tool": "http.batch", "callID": "k"}, allow=False, reason="denied: http body pacing not allowed in batch")
    for r, phase, cause in ((first, "before", "closure"), (second, "execute", "policy")):
        r.finish(10)
        row = r.diagnose()["tools"]["byTool"]["http.batch"]
        assert (row["beforeDenied"], row["executeDenied"]) == ((1, 0) if phase == "before" else (0, 1)) and row[phase + "Causes"] == {cause: 1}, row
        report = analyze_run(r.dir)
        # The old columns keep their own meaning: httpBatchDenied counts execute only, denialsByReason both phases.
        assert report["tools"]["httpBatchDenied"] == (phase == "execute") and report["denialsByReason"] == {"http.batch": {"other": 1}}, report

    # Three successes and one reset: four attempts. The refusal that reports the reset is no fifth one.
    r = SyntheticRun(root, "transport")
    for i in range(4):
        r.tool(10 * i, 10 * i + 5, f"h{i}", "http.request", "s", "domain-solver", "completed" if i < 3 else "connection reset")
    r.log(36, "tool.execute", "s", "domain-solver", {"tool": "http.request", "callID": "h3"}, allow=False, reason="denied: connection reset")
    # A pre-check and its execution refuse one call twice; a refusal without a call id stays an unlinked event.
    r.log(37, "tool.before", "s", "domain-solver", {"tool": "ctf_http_request", "callID": "h9"}, allow=False, reason="denied: http rate")
    r.log(37, "tool.execute", "s", "domain-solver", {"tool": "http.request", "callID": "h9"}, allow=False, reason="denied: http rate")
    r.log(38, "tool.execute", "s", "domain-solver", {"tool": "http.request"}, allow=False, reason="denied: SYNTH-DYNAMIC")
    # An unknown cleanup that settles later is one registration; one that never settles stays open.
    r.tool(40, 41, "j1", "job.run", "s", "domain-solver", "cleanup_unknown")
    r.log(45, "tool.settled", "s", "domain-solver", {"callID": "j1", "tool": "job.run", "job": "job-1", "result": "exited", "exitCode": 0})
    r.tool(46, 47, "j2", "job.run", "s", "domain-solver", "cleanup_unknown")
    r.tool(48, 49, "j3", "job.run", "s", "domain-solver", "exited", exitCode=3, job="job-3")
    r.log(50, "tool.registered", "s", "domain-solver", {"callID": "j4", "tool": "job.run"})
    r.finish(60)
    d = r.diagnose()
    http, job = d["tools"]["byTool"]["http.request"], d["tools"]["byTool"]["job.run"]
    assert (http["registered"], http["settledOk"], http["settledFailed"], http["unsettled"]) == (4, 3, 1, 0), http
    assert (http["beforeDenied"], http["executeDenied"], http["executeDeniedAfterRegistration"], http["distinctDeniedCalls"]) == (1, 3, 1, 2), http
    assert http["executeCauses"] == {"policy": 1, "transport": 1, "other": 1} and "unlinked_denial" in d["quality"]["tools"]["problems"], d
    assert (job["registered"], job["settledOk"], job["settledFailed"], job["cleanupUnknown"], job["unsettled"]) == (4, 1, 1, 2, 2), job

    # Seven refused artifact reads, four references; only exited jobs of this run settled before the read match.
    def artifacts(label: str, run_id: str, jobs: bool) -> dict[str, Any]:
        r = SyntheticRun(root, label, run_id)
        if jobs:
            r.tool(1, 2, "ja", "job.run", "s", "domain-solver", "exited", exitCode=0, job="ref-a")
            r.tool(3, 4, "jb", "job.run", "s", "domain-solver", "exited", exitCode=1, job="ref-b")
            r.tool(5, 6, "jc", "job.run", "s", "domain-solver", "timeout", job="ref-c")
        for i, ref in enumerate(("ref-a", "ref-b", "ref-a", "ref-c", "ref-d", "ref-c", "ref-d")):
            r.tool(10 + i, 10 + i, f"a{i}", "artifact.read", "c", "recovery-critic", "artifact source", safeArgs={"ref": ref, "cursorPresent": False})
            r.log(10 + i, "tool.execute", "c", "recovery-critic", {"tool": "artifact.read", "callID": f"a{i}"}, allow=False, reason="denied: artifact source")
        # Cut, redacted or missing references and a later job of the same name prove nothing.
        for i, args in enumerate(({"ref": "z" * 300}, {"ref": "<redacted>-tail"}, {})):
            if not jobs:
                break
            r.tool(30 + i, 30 + i, f"b{i}", "artifact.read", "c", "recovery-critic", "artifact source", safeArgs=args)
            r.log(30 + i, "tool.execute", "c", "recovery-critic", {"tool": "artifact.read", "callID": f"b{i}"}, allow=False, reason="denied: artifact source")
        r.tool(40, 41, "jd", "job.run", "s", "domain-solver", "exited", exitCode=0, job="ref-d")
        r.tool(50, 51, "ok", "artifact.read", "c", "recovery-critic", safeArgs={"ref": "ref-published"})
        r.finish(60)
        d = r.diagnose()
        assert d["quality"]["tools"]["status"] == "complete" and "ref-" not in json.dumps(d), d
        return d["tools"]

    t = artifacts("artifacts", "run-a", True)
    assert t["artifactSourceDenials"] == {"events": 10, "distinctRefs": 4, "unresolvedRefEvents": 3, "priorExitedJobMatches": 3}, t
    assert t["byTool"]["artifact.read"]["settledOk"] == 1 and t["byTool"]["artifact.read"]["executeCauses"] == {"artifact_source": 10}, t
    # The same references in another run have no job there: never matched across runs.
    t = artifacts("artifacts-elsewhere", "run-b", False)
    assert t["artifactSourceDenials"] == {"events": 7, "distinctRefs": 4, "unresolvedRefEvents": 0, "priorExitedJobMatches": 0}, t

    r = SyntheticRun(root, "settle-conflict")
    r.tool(1, 2, "x", "http.request", "s", "domain-solver")
    r.progress[-1]["status"] = "failed"
    r.finish(5)
    d = r.diagnose()
    assert "settle_status_conflict" in d["quality"]["tools"]["problems"] and d["tools"]["byTool"]["http.request"]["settledOk"] is None, d
    assert [denial_cause(tool, "denied: timeout") for tool in ("http.request", "job.run")] == ["transport", "other"]
    assert denial_cause("http.request", "denied: connection reset by SYNTH") == denial_cause("http.request", None) == "other"
    assert set(DENIAL_CAUSE_REASONS) | {"other"} == set(DENIAL_CAUSES) and sum(map(len, DENIAL_CAUSE_REASONS.values())) == len(DENIAL_CAUSE_OF)


def self_test_termination(root: Path) -> None:
    runs: dict[str, SyntheticRun] = {}
    # One: the root provider path failed after an isolated child failure of the same kind.
    r = runs["provider"] = SyntheticRun(root, "end-provider")
    ref = r.dispatch(0, "domain-solver", "s")
    r.log(1, "model.call", "s", "domain-solver", {"admitNo": 1})
    for attempt in (1, 2, 3):
        r.log(2, "model.retry", "s", "domain-solver", {"admitNo": 1, "attempt": attempt})
    r.log(5, "model.settled", "s", "domain-solver", {"admitNo": 1, "outcome": "provider_error", "timeoutSource": "provider_retry_limit", "durationMs": 4})
    r.timeline.append({"t": 6, "event": "child_reliability_isolated", "detail": {"sessionID": "s", "reason": "provider_error", "admitNo": 1}})
    r.log(6, "task.cancel", "s", "domain-solver", {"ref": ref})
    r.log(6, "model.child_isolated", "s", "domain-solver", {"reason": "child_provider_error", "role": "domain-solver", "ref": ref, "refs": 0})
    r.calls(r.call(2, 10, 20, outcome="provider_error", timeoutSource="provider_retry_limit"))
    r.finish(20, "provider_error", "failed")
    # Two: the deadline caught the Critic's only open call; the Coordinator logged the stop.
    r = runs["deadline"] = SyntheticRun(root, "end-deadline")
    r.dispatch(0, "recovery-critic", "c")
    r.log(1, "model.call", "c", "recovery-critic", {"admitNo": 1})
    r.finish(50, "deadline", "deadline_exceeded", settle=((1, 1, "c", "recovery-critic"),))
    # Three: completed, with an isolated child timeout on the way.
    r = runs["completed"] = SyntheticRun(root, "end-completed")
    ref = r.dispatch(0, "domain-solver", "s")
    r.calls(r.call(1, 1, 30, "s", "domain-solver", "request_timeout"))
    r.log(30, "task.cancel", "s", "domain-solver", {"ref": ref})
    r.log(31, "model.child_isolated", "s", "domain-solver", {"reason": "child_model_request_timeout", "role": "domain-solver", "ref": ref, "refs": 0})
    r.finish(50)
    d = {key: run.diagnose()["termination"] for key, run in runs.items()}
    assert [(v["terminalRole"], v["interruption"]) for v in d.values()] == [
        ("coordinator", ["provider_path"]), ("recovery-critic", ["global_deadline"]), ("coordinator", ["child_timeout_observed"])], d
    assert (d["provider"]["retryEvents"], d["provider"]["callsWithRetry"], d["provider"]["isolatedChildren"]) == (3, 1, 1), d
    assert d["completed"]["runStatus"] == "completed" and d["deadline"]["exposure"]["criticReview"] == "interrupted", d
    assert d["deadline"]["exposure"]["solverClosure"] == "interrupted" and d["completed"]["exposure"]["solverClosure"] == "not_exposed", d
    # Every run stays in the report with its own verdict and lower bound, whatever its reliability label.
    report = {"runs": [analyze_run(run.dir, True) for run in runs.values()]}
    assert [(x["solved"], x["usage"]["lowerBound"], x["diagnostics"]["termination"]["lowerBound"]) for x in report["runs"]] == [(False, True, True)] * 3, report
    text = render_markdown(report)
    plain = render_markdown({"runs": [{k: v for k, v in x.items() if k != "diagnostics"} for x in report["runs"]]})
    assert text.startswith(plain + "\n\n### Diagnostics: run #1\n") and text.count("### Diagnostics: run #") == 3, text

    # Two open calls at the deadline prove no single role; a stop reason that differs from the audit proves none either.
    r = SyntheticRun(root, "end-ambiguous")
    r.calls(r.call(1, 1, None), r.call(2, 2, None, "c", "recovery-critic"))
    r.finish(50, "deadline", "deadline_exceeded", settle=((1, 1, "root", "coordinator"), (2, 2, "c", "recovery-critic")))
    t = r.diagnose()["termination"]
    assert t["terminalRole"] is None and t["interruption"] == ["global_deadline"], t
    r.state.update(stopReason="completed", status="completed")
    d = r.diagnose()
    assert d["termination"]["terminalRole"] is None and "stop_reason_conflict" in d["quality"]["termination"]["problems"] and d["termination"]["interruption"] == ["unknown"], d
    r = SyntheticRun(root, "end-clean")
    r.calls(r.call(1, 1, 5))
    r.log(6, "model.retry", "root", "coordinator", {"admitNo": 99, "attempt": 1})
    r.finish(50)
    d = r.diagnose()
    assert d["termination"]["interruption"] == ["none"] and d["termination"]["callsWithRetry"] is None and "unconfirmed_retry" in d["quality"]["termination"]["problems"], d
    r.timeline = [i for i in r.timeline if i["event"] != "root_idle"]
    assert r.diagnose()["termination"]["terminalRole"] is None
    r.finish(60, "budget", "budget_exceeded")
    r.audit, r.progress = r.audit[:-4] + r.audit[-2:], r.progress[:-4] + r.progress[-2:]
    assert r.diagnose()["termination"]["interruption"] == ["unknown"]

    # Authoritative results stay separate from any claim; a missing usage is unknown and an unavailable one stays unavailable.
    accepted = {"solved": True, "state": "confirmed", "businessOutcome": "accepted"}
    for completion, solved, label in (([], False, "no_submission"), ([accepted], True, "confirmed_accepted"), ([{"solved": True}], False, "unconfirmed_claim"),
                                      ([{"solved": False, "state": "unknown"}], False, "outcome_unknown"), ({"results": [{"state": "confirmed", "businessOutcome": "rejected"}]}, False, "not_accepted"),
                                      ("solved", None, "unavailable"), (7, None, "unavailable"), (True, None, "unavailable")):
        r.completion = completion
        x = analyze_run(r.write(), True)
        assert x["solved"] is solved and x["diagnostics"]["termination"]["authoritativeResult"] == label, x
    (r.dir / "evidence" / "completion-results.json").unlink()
    x = analyze_run(r.dir, True)
    assert x["solved"] is None and "completion_missing" in x["diagnostics"]["quality"]["termination"]["problems"], x
    for usage, shown in ((None, "unknown"), ({"availability": "unavailable", "lowerBound": True}, "unavailable")):
        r.state["usageTotal"] = usage
        t = r.diagnose()["termination"]
        assert t["usageAvailability"] == shown and t["lowerBound"] == (True if usage else None), t


def self_test_concurrency(root: Path) -> None:
    # Half-open model intervals: [0,80) and [40,100) overlap, [100,130) touches, [50,50) covers nothing.
    r = SyntheticRun(root, "conc")
    r.calls(r.call(1, 0, 80), r.call(2, 40, 100, "b"), r.call(3, 100, 130))
    r.log(50, "model.call", "c", "coordinator", {"admitNo": 4})
    r.log(50, "model.settled", "c", "coordinator", {"admitNo": 4, "outcome": "completed", "durationMs": 0})
    for start, end, call, session in ((200, 240, "a", "s"), (220, 260, "b", "s"), (260, 270, "c", "s"), (265, 265, "d", "s"), (200, 260, "e", "other")):
        r.tool(start, end, call, "http.request", session, "domain-solver")
    for stream in (r.audit, r.progress):  # The helper logs call by call: put the records back on one clock.
        stream.sort(key=lambda row: row.get("t", row.get("elapsedMs")))
        for seq, row in enumerate(stream, 1):
            row["seq"] = seq
    r.finish(300)
    d = r.diagnose()
    c = d["concurrency"]
    assert d["quality"]["concurrency"] == {"status": "complete", "problems": {}}, d["quality"]
    assert (c["modelSpanSumMs"], c["modelSpanUnionMs"], c["modelPeakInFlight"], c["modelOverlapMs"]) == (170, 130, 2, 40) and c["modelAvgInFlight"] == 170 / 130, c
    assert (c["toolSessionsWithOverlap"], c["toolOverlapPairs"], c["sameTurnAttribution"]) == (1, 1, "unknown"), c
    assert c["resourceCleanup"] == {"settledOk": 5, "settledFailed": 0, "cleanupUnknownEvents": 0, "cleanupUnknownFinal": 0}, c
    assert "| modelPeakInFlight | 2 |" in render_diagnostics(1, d) and "| resourceCleanup.settledOk | 5 |" in render_diagnostics(1, d)

    # A reported duration that disagrees with the clock changes nothing here; repeated records count once and leave the section partial.
    r = SyntheticRun(root, "conc-duplicates")
    r.calls(r.call(1, 0, 10, durationMs=9_000), r.call(2, 5, 20, "b"))
    assert r.diagnose()["concurrency"]["modelSpanSumMs"] == 25
    r.log(20, "model.settled", "root", "coordinator", {"admitNo": 1, "outcome": "completed", "durationMs": 20})
    r.log(21, "model.call", "b", "coordinator", {"admitNo": 2})
    r.finish(30)
    d = r.diagnose()
    c = d["concurrency"]
    assert (c["modelSpanSumMs"], c["modelSpanUnionMs"], c["modelPeakInFlight"], c["modelAvgInFlight"]) == (25, 20, 2, None), c
    assert d["quality"]["concurrency"]["status"] == "partial" and {"duplicate_admission", "duplicate_settlement"} <= d["quality"]["concurrency"]["problems"].keys(), d

    # Deliveries by execution ref: one session resumed, one stopped child recorded by two host events, one sync execution left out.
    r = SyntheticRun(root, "conc-deliveries")
    first = r.dispatch(1, "domain-solver", "bg")
    r.log(5, "task.completion", "root", "coordinator", {"ref": first, "childID": "bg", "state": "completed"})
    r.log(5, "task.result", "root", "coordinator", {"ref": first})
    r.log(6, "task.delivered", "root", "coordinator", {"ref": first})
    r.log(7, "task.completion.ignored", "root", "coordinator", {"ref": first})
    r.log(7, "task.completion.ignored", "root", "coordinator", {"ref": first})
    second = r.dispatch(8, "domain-solver", "bg", resume=True)
    r.log(9, "solver.closure.cap", "bg", "domain-solver", {"execution": second})
    r.log(9, "task.cancel", "bg", "domain-solver", {"ref": second})
    r.log(10, "solver.closure.cap.wake", "bg", "domain-solver", {"ref": second, "outcome": "sent"})
    sync = r.dispatch(11, "recovery-critic", "cr", "sync")
    r.log(12, "model.child_isolated", "cr", "recovery-critic", {"ref": sync})
    for at, call, result in ((13, "x", "cleanup_unknown"), (15, "y", "cleanup_unknown"), (17, "z", "cancelled")):
        r.tool(at, at + 1, call, "job.run", "bg", "domain-solver", result)
    r.log(18, "tool.settled", "bg", "domain-solver", {"callID": "x", "tool": "job.run", "result": "cancelled"})
    r.finish(20)
    d = r.diagnose()
    c = d["concurrency"]
    assert c["backgroundDeliveries"] == {"dispatched": 2, "completed": 1, "resultObserved": 1, "delivered": 1, "ignoredCompletions": 1, "stopped": 1, "wakeSent": 1}, c
    assert c["resourceCleanup"] == {"settledOk": 0, "settledFailed": 2, "cleanupUnknownEvents": 2, "cleanupUnknownFinal": 1}, c
    assert d["quality"]["concurrency"]["status"] == "complete", d["quality"]

    # A lost event: a zero is unknown, what was seen stays a count.
    del r.audit[1], r.progress[1]
    c = r.diagnose()["concurrency"]
    assert c["modelSpanSumMs"] is None and c["modelPeakInFlight"] is None and c["toolOverlapPairs"] is None and c["backgroundDeliveries"]["completed"] == 1, c


def self_test_sources(root: Path) -> None:
    """Missing, broken, foreign and hostile sources: null, never zero, and nothing of their text in any output."""
    marker = "SYNTH-DIAG-MARKER-5e2a"
    r = SyntheticRun(root, "hostile")
    r.dispatch(0, marker, f"child {marker}")
    r.log(1, "model.call", marker, marker, {"admitNo": 1, "model": marker})
    r.log(2, "model.settled", marker, marker, {"admitNo": 1, "outcome": marker, "durationMs": 1})
    r.tool(3, 4, marker, f"tool_{marker}", marker, marker, marker, safeArgs={"ref": marker, "url": f"https://{marker}.example.test/"})
    r.tool(5, 6, "a", "artifact.read", marker, marker, "artifact source", safeArgs={"ref": marker})
    r.log(6, "tool.execute", marker, marker, {"tool": "artifact.read", "callID": "a", "error": marker}, allow=False, reason="denied: artifact source")
    r.log(7, "tool.execute", marker, marker, {"tool": marker, "callID": marker, "error": marker}, allow=False, reason=f"denied: {marker}")
    r.log(8, f"op.{marker}", marker, marker, {marker: marker})
    r.finish(9, marker, marker)
    r.timeline.append({"t": marker, "event": marker, "detail": {"sessionID": marker, "reason": marker, "admitNo": marker}})
    r.state["usageTotal"] = {"availability": marker}
    r.completion = [{"solved": marker, "state": marker}]
    report = {"runs": [analyze_run(r.write(), True)]}
    for text in (json.dumps(report), render_markdown(report)):
        assert "SYNTH-DIAG-MARKER" not in text and "dispatch-" not in text, text

    base = SyntheticRun(root, "sources")
    base.calls(base.call(1, 1, 5))
    base.tool(6, 8, "x", "http.request", "s", "domain-solver")
    base.finish(10)
    files = {"state": "state/run.json", "audit": "evidence/control-audit.json", "progress": "progress.jsonl"}
    nothing = {"state": ("timing", "lifecycle", "termination"), "audit": ("timing", "lifecycle", "tools", "termination", "concurrency"),
               "progress": ("timing", "tools", "lifecycle", "concurrency")}
    outside = root / "outside.json"
    outside.write_text(json.dumps([{"seq": 1, "marker": marker}]), encoding="utf-8")
    for key, rel in files.items():
        for how, code in (("missing", f"{key}_missing"), ("escaped", "source_escaped"), ("broken", "malformed_event" if key == "progress" else "source_invalid")):
            path = base.write() / rel
            path.unlink()
            if how == "escaped":
                path.symlink_to(outside)
            elif how == "broken":
                path.write_bytes(b'{"seq": 1, "op": "\xff\xfe ' + marker.encode() + b'\n')
            x = analyze_run(base.dir, True)
            quality = x["diagnostics"]["quality"]
            first = nothing[key][0]
            assert code in quality[first]["problems"] and all(quality[s]["status"] != "complete" for s in nothing[key]), (key, how, quality)
            assert marker not in json.dumps(x) + render_markdown({"runs": [x]}), x
            if key == "audit":
                assert quality["lifecycle"]["status"] == "unavailable" and x["diagnostics"]["timing"]["admitted"] is None and x["diagnostics"]["termination"]["retryEvents"] is None, x
                assert x["diagnostics"]["tools"]["byTool"]["http.request"]["registered"] == 1 and x["diagnostics"]["tools"]["totals"]["beforeDenied"] is None, x
                c = x["diagnostics"]["concurrency"]
                assert c["modelSpanSumMs"] is c["modelPeakInFlight"] is c["backgroundDeliveries"] is None and c["resourceCleanup"]["settledOk"] == 1, c
            if key == "progress":
                assert x["diagnostics"]["timing"]["serviceWindowMs"] is None and x["diagnostics"]["timing"]["sumDurationMs"] == 4, x
                c = x["diagnostics"]["concurrency"]
                assert c["toolOverlapPairs"] is c["toolSessionsWithOverlap"] is None and c["modelSpanSumMs"] == 4, c
            path.unlink(missing_ok=True)
    # A link that stays inside the run is the run's own file; one bad progress line costs itself only and other sections stay complete.
    run_dir = base.write()
    (run_dir / "state" / "run.json").rename(run_dir / "state" / "moved.json")
    (run_dir / "state" / "run.json").symlink_to("moved.json")
    assert analyze_run(run_dir, True)["diagnostics"]["quality"]["timing"]["status"] == "complete"
    (run_dir / "state" / "run.json").unlink()
    with (base.write() / "progress.jsonl").open("ab") as f:
        f.write(b'\xff\xfe{"seq": 99}\n')
    x = analyze_run(base.dir, True)
    assert x["hasProgress"] is True and x["diagnostics"]["quality"]["timing"]["problems"] == {"malformed_event": {"count": 1, "firstSeq": None}}, x
    assert x["diagnostics"]["quality"]["lifecycle"]["status"] == x["diagnostics"]["quality"]["termination"]["status"] == "complete", x

    absent = analyze_run(root / "runs" / "diag-absent", True)["diagnostics"]
    assert all(absent["quality"][s]["status"] == "unavailable" for s in SECTIONS), absent
    assert all(v is None for s in ("timing", "lifecycle", "tools") for v in absent[s].values()), absent
    assert {v for k, v in absent["concurrency"].items() if k != "sameTurnAttribution"} == {None} and absent["concurrency"]["sameTurnAttribution"] == "unknown", absent
    assert absent["termination"]["interruption"] == ["unknown"] and set(absent["termination"]["exposure"].values()) == {"unknown"}, absent

    # An unforeseen failure reports its fixed code and never its message.
    snap = RunSnapshot(base.dir.resolve())
    snap.status = None  # type: ignore[assignment]
    failed = diagnose_run(snap)
    assert all(failed["quality"][s] == {"status": "unavailable", "problems": {"diagnostics_failed": {"count": 1, "firstSeq": None}}} for s in SECTIONS), failed
    assert render_diagnostics(1, failed)


def self_test_replay(root: Path) -> None:
    """replay-metrics/v1: fixed keys, a link into a transcript area refused, and an unforeseen failure reported by its code only."""
    marker = "SYNTH-REPLAY-MARKER-71c4"
    r = SyntheticRun(root, "replay")
    r.calls(r.call(1, 1, 5))
    r.tool(6, 8, "j1", "job.run", "s", "domain-solver")
    r.finish(10)
    run_dir = r.write()
    (run_dir / "evidence" / f"messages-{marker}.json").write_text(json.dumps([{"admitNo": 1, "finish": "length", "role": marker}]), encoding="utf-8")
    (run_dir / "evidence" / "model-calls.json").symlink_to(f"messages-{marker}.json")
    report = analyze_run(run_dir, False, True)
    metrics = report.pop("replayMetrics")
    assert report == analyze_run(run_dir), report
    assert list(metrics) == ["schema", "sources", "quality", *REPLAY_SECTIONS] and metrics["schema"] == REPLAY_SCHEMA, metrics
    assert metrics["sources"]["modelCalls"] == "forbidden" and metrics["quality"]["truncation"]["status"] == "unavailable", metrics
    assert metrics["jobBurn"]["admitted"] == 1 and metrics["quality"]["knowledgeFunnel"] == {"status": "unavailable", "codes": ["event_absent"]}, metrics
    assert marker not in json.dumps(metrics) and marker not in "\n".join(render_replay(1, metrics)), metrics
    # Every other forbidden top directory holds solving data or session state; the list is spelled out here on purpose,
    # so dropping one from the constant cannot drop its case.
    areas = ("engine", "open" + "code", "pi", "workspace", "learning")
    assert FORBIDDEN_TOP_DIRS == frozenset(areas), sorted(FORBIDDEN_TOP_DIRS)
    link = run_dir / "evidence" / "model-calls.json"
    for area in areas:
        (run_dir / area).mkdir()
        (run_dir / area / "calls.json").write_text("[]", encoding="utf-8")
        link.unlink()
        link.symlink_to(f"../{area}/calls.json")
        assert analyze_run(run_dir, False, True)["replayMetrics"]["sources"]["modelCalls"] == "forbidden", area
    snap = RunSnapshot(run_dir.resolve(), True)
    snap.status = None  # type: ignore[assignment]
    failed = replay_metrics(snap)
    assert all(failed["quality"][s] == {"status": "unavailable", "codes": ["replay_failed"]} and failed[s] is None for s in REPLAY_SECTIONS), failed
    assert render_replay(1, failed)

    # V19 replay-metrics/v2: thresholds, old/Batch 2a degradation, exact values and section failure isolation.
    for ratio, expected in ((0.5, (False, True)), (0.5001, (True, False)), (0.99, (True, False)), (0.9901, (False, True)),
                            (True, (False, True)), (None, (False, True)), ("0.75", (False, True)), (float("nan"), (False, True)),
                            (float("inf"), (False, True)), (10**400, (False, True))):
        assert pressure_budget_state({"budget": {"contextPressureWarnRatio": ratio}}) == expected, ratio
    for value, expected in ((255, (False, True)), (256, (True, False)), (16384, (True, False)), (16385, (False, True)),
                            (True, (False, True)), (None, (False, True)), ("2048", (False, True)), (256.0, (False, True)), (10**400, (False, True))):
        assert pressure_budget_state({"budget": {"contextPressureMinMaxTokens": value}}) == expected, value
    assert pressure_budget_state({"budget": {"contextPressureWarnRatio": 0.75, "contextPressureMinMaxTokens": 255}}) == (False, True)
    assert pressure_budget_state({"budget": {}}) == (False, False)
    assert is_valid_pressure_budget({"budget": {"contextPressureWarnRatio": 0.75}}) is True

    def write_calls(run: SyntheticRun, records: list[Any]) -> Path:
        out = run.write()
        (out / "evidence" / "model-calls.json").write_text(json.dumps(records), encoding="utf-8")
        (out / "evidence" / "tool-resources.json").write_text("[]", encoding="utf-8")
        return out

    def v2_run(label: str, *, thresholds: bool, events: int = 0, records: list[Any] | None = None, admitted: int | None = None) -> Path:
        run = SyntheticRun(root, label)
        run.calls(run.call(1, 1, 5), run.call(2, 6, 9))
        if thresholds:
            run.state["budget"].update(contextPressureWarnRatio=0.75, contextPressureMinMaxTokens=2048)
        if admitted is not None:
            run.state["admittedModelCalls"] = admitted
        for i in range(events):
            run.log(9.1 + i * 0.1, "context.pressure", "root", "coordinator", {"promptTokens": 130, "note": marker})
        run.finish(10)
        if records is None:
            records = [
                {"admitNo": 1, "sessionID": "root", "role": "coordinator", "finish": "stop",
                 "observedUsage": {"availability": "reported", "input": 100, "output": 5, "reasoning": 0},
                 "promptUsage": {"availability": "reported", "promptTokens": 130, "cacheRead": 30, "cacheWrite": None},
                 "requestMaxTokens": {"availability": "reported", "hostCap": 1000, "engineMaxTokens": 500, "effectiveMaxTokens": 500},
                 "requestKind": "primary"},
                {"admitNo": 2, "sessionID": "root", "role": "coordinator", "finish": "stop",
                 "observedUsage": {"availability": "reported", "input": 50, "output": 5, "reasoning": 0},
                 "promptUsage": {"availability": "reported", "promptTokens": 70, "cacheRead": 20, "cacheWrite": 5},
                 "requestMaxTokens": {"availability": "host_cap_only", "hostCap": 800, "engineMaxTokens": None, "effectiveMaxTokens": 800},
                 "requestKind": "compaction"},
            ]
        return write_calls(run, records)

    healthy_v2_dir = v2_run("replay-v2-healthy", thresholds=True, admitted=2)
    v2 = analyze_run(healthy_v2_dir, False, True, 2)["replayMetrics"]
    v1 = analyze_run(healthy_v2_dir, False, True, 1)["replayMetrics"]
    assert list(v2) == ["schema", "sources", "quality", *REPLAY_SECTIONS_V2] and v2["schema"] == REPLAY_SCHEMA_V2, v2
    assert list(v2["quality"]) == list(REPLAY_SECTIONS_V2) and v2["quality"]["contextPressure"] == {"status": "complete", "codes": []}, v2
    assert v2["contextPressure"] == {
        "maxPromptTokens": 130, "totalCacheReadTokens": 50, "callsWithPromptUsage": 2, "promptUsageUnavailableCalls": 0,
        "minEffectiveMaxTokens": 500, "maxTokensUnavailableCalls": 0, "invalidEngineMaxTokensCalls": 0,
        "compactionCalls": 1, "contextPressureEvents": 0,
    }, v2["contextPressure"]
    assert list(v2["contextPressure"]) == list(CONTEXT_PRESSURE_KEYS)
    assert {s: v2[s] for s in REPLAY_SECTIONS} == {s: v1[s] for s in REPLAY_SECTIONS}
    assert {s: v2["quality"][s] for s in REPLAY_SECTIONS} == {s: v1["quality"][s] for s in REPLAY_SECTIONS}
    assert "| contextPressure | complete | - |" in "\n".join(render_replay(1, v2))
    assert "| contextPressure.maxPromptTokens | 130 |" in "\n".join(render_replay(1, v2))
    events_v2 = analyze_run(v2_run("replay-v2-events", thresholds=True, events=2, admitted=2), False, True, 2)["replayMetrics"]
    assert events_v2["contextPressure"]["contextPressureEvents"] == 2 and events_v2["quality"]["contextPressure"]["status"] == "complete", events_v2

    # Batch 2a run: V19 model fields exist, no threshold/event -> partial with event_absent and null event count.
    batch2a = analyze_run(v2_run("replay-v2-batch2a", thresholds=False, admitted=2), False, True, 2)["replayMetrics"]
    assert batch2a["contextPressure"]["contextPressureEvents"] is None
    assert batch2a["quality"]["contextPressure"] == {"status": "partial", "codes": ["event_absent"]}, batch2a
    assert batch2a["contextPressure"]["maxPromptTokens"] == 130 and batch2a["contextPressure"]["totalCacheReadTokens"] == 50

    # M1: an invalid threshold (even beside a legal one and an event) is malformed and never yields an event count.
    bad_budget_run = SyntheticRun(root, "replay-v2-bad-budget")
    bad_budget_run.calls(bad_budget_run.call(1, 1, 5))
    bad_budget_run.state["budget"].update(contextPressureWarnRatio=0.75, contextPressureMinMaxTokens=255)
    bad_budget_run.state["admittedModelCalls"] = 1
    bad_budget_run.log(6, "context.pressure", "root", "coordinator", {"promptTokens": 10})
    bad_budget_run.finish(10)
    bad_budget_dir = write_calls(bad_budget_run, [
        {"admitNo": 1, "sessionID": "root", "role": "coordinator", "finish": "stop",
         "observedUsage": {"availability": "reported", "input": 10, "output": 5, "reasoning": 0},
         "promptUsage": {"availability": "reported", "promptTokens": 10, "cacheRead": 0, "cacheWrite": None},
         "requestMaxTokens": {"availability": "reported", "hostCap": 1000, "engineMaxTokens": 500, "effectiveMaxTokens": 500},
         "requestKind": "primary"},
    ])
    bad_budget = analyze_run(bad_budget_dir, False, True, 2)["replayMetrics"]
    assert bad_budget["contextPressure"]["contextPressureEvents"] is None
    assert bad_budget["quality"]["contextPressure"] == {"status": "partial", "codes": ["malformed_record"]}, bad_budget

    # Historical run without V19 fields, and an empty model-calls.json: whole section unavailable(field_absent), never 0.
    old_records = [{"admitNo": 1, "finish": "stop", "role": "coordinator",
                    "observedUsage": {"availability": "reported", "input": 10, "output": 5, "reasoning": 0}}]
    old_v2 = analyze_run(v2_run("replay-v2-old", thresholds=False, records=old_records), False, True, 2)["replayMetrics"]
    empty_v2 = analyze_run(v2_run("replay-v2-empty", thresholds=False, records=[]), False, True, 2)["replayMetrics"]
    for legacy in (old_v2, empty_v2):
        assert legacy["quality"]["contextPressure"] == {"status": "unavailable", "codes": ["field_absent"]}, legacy
        assert legacy["contextPressure"] == {key: None for key in CONTEXT_PRESSURE_KEYS}, legacy
    assert {s: old_v2[s] for s in REPLAY_SECTIONS} == {s: analyze_run(v2_run("replay-v2-old", thresholds=False, records=old_records), False, True, 1)["replayMetrics"][s] for s in REPLAY_SECTIONS}

    # Isolation: a throwing contextPressure builder never contaminates the first seven sections and never leaks its message.
    snap_v2 = RunSnapshot(healthy_v2_dir.resolve(), True)
    normal_v2 = replay_metrics(snap_v2, 2)
    normal_v1 = replay_metrics(snap_v2, 1)
    original_builder = REPLAY_BUILDERS_V2["contextPressure"]

    def exploding_builder(_ctx: ReplayContext, _q: ReplayQuality) -> dict[str, Any]:
        raise RuntimeError(marker)

    try:
        REPLAY_BUILDERS_V2["contextPressure"] = exploding_builder
        isolated = replay_metrics(snap_v2, 2)
    finally:
        REPLAY_BUILDERS_V2["contextPressure"] = original_builder
    assert isolated["contextPressure"] is None
    assert isolated["quality"]["contextPressure"] == {"status": "unavailable", "codes": ["replay_failed"]}, isolated
    assert {s: isolated[s] for s in REPLAY_SECTIONS} == {s: normal_v1[s] for s in REPLAY_SECTIONS}
    assert {s: isolated["quality"][s] for s in REPLAY_SECTIONS} == {s: normal_v1["quality"][s] for s in REPLAY_SECTIONS}
    assert marker not in json.dumps(isolated) and marker not in "\n".join(render_replay(1, isolated))
    assert render_replay(1, isolated)
    assert replay_metrics(snap_v2, 2) == normal_v2

    for bad_version in (True, False, 0, 3, 1.5, "1", None):
        try:
            replay_metrics(snap_v2, bad_version)  # type: ignore[arg-type]
        except ValueError as exc:
            assert str(exc) == "unsupported replay_version", exc
        else:
            raise AssertionError(f"unsupported replay version accepted: {bad_version!r}")
    for call_args in ((healthy_v2_dir, False, True, 3), (healthy_v2_dir, False, False, 2)):
        try:
            analyze_run(*call_args)
        except ValueError:
            pass
        else:
            raise AssertionError(f"invalid analyze_run replay arguments accepted: {call_args!r}")


def self_test_workbook_invalidates(root: Path) -> None:
    """V19 B2b: TS/Python identical event sequence for invalidates folding, review closure, restoration and bounds."""
    main = SyntheticRun(root, "inv-main")

    def entry(run: SyntheticRun, t: Any, challenge: str, detail: dict[str, Any]) -> int:
        return run.log(t, "workbook.entry", "solver-a", "domain-solver", {"challenge": challenge, "sequence": len(run.audit) + 1, **detail})

    def critic(run: SyntheticRun, t: Any, detail: dict[str, Any]) -> int:
        return run.log(t, "progress.note", "critic", "recovery-critic", {"stage": "recovery", "route": "continue", "summary": "synthetic review", **detail})

    entry(main, 2, "X", {"slot": "refuted", "id": 10, "scope_present": False, "tested_non_exec": 1, "premises_tested": 0, "premises_assumed": 1})
    entry(main, 3, "Y", {"slot": "refuted", "id": 10, "scope_present": False, "tested_non_exec": 0, "premises_tested": 0, "premises_assumed": 1})
    entry(main, 4, "X", {"slot": "facts", "id": 20, "invalidates": [10], "evidence_kinds": ["http"], "provenance_tier": "exec"})
    critic(main, 5, {"challenge": "X", "reviewed_ids": [10]})
    entry(main, 6, "X", {"slot": "hypotheses", "status": "refuted", "id": 12, "scope_present": True})
    entry(main, 7, "X", {"slot": "facts", "id": 21, "invalidates": [10, 12], "evidence_kinds": ["job"], "provenance_tier": "exec"})
    entry(main, 8, "X", {"slot": "facts", "id": 22, "supersedes": 20, "invalidates": [10], "evidence_kinds": ["http"], "provenance_tier": "exec"})
    entry(main, 9, "X", {"slot": "facts", "id": 23, "supersedes": 21, "evidence_kinds": ["job"], "provenance_tier": "exec"})
    entry(main, 10, "X", {"slot": "facts", "id": 24, "supersedes": 22, "evidence_kinds": ["http"], "provenance_tier": "exec"})
    critic(main, 11, {"challenge": "X", "reviewed_ids": [10]})
    critic(main, 12, {"challenge": "X", "review_mode": "stop_review"})
    critic(main, 13, {"challenge": "X"})
    entry(main, 14, "X", {"slot": "refuted", "id": 13, "scope_present": False, "tested_non_exec": 1})
    entry(main, 15, "X", {"slot": "facts", "id": 25, "invalidates": [13]})
    entry(main, 16, "X", {"slot": "refuted", "id": 14, "scope_present": False})
    entry(main, 17, "X", {"slot": "facts", "id": 26, "invalidates": [14, "evil"]})
    entry(main, 18, "X", {"slot": "facts", "id": 27, "invalidates": [27]})
    entry(main, 19, "X", {"slot": "facts", "id": 28, "invalidates": [10, 11, 12, 13, 14]})
    entry(main, 20, "X", {"slot": "facts", "id": 29, "invalidates": [999]})
    main.log(21, "stop.readiness", "root", "coordinator", {"status": "blocked", "remainingMs": 1000, "activeChannels": False,
                                                           "skipReviewUsedWithActiveChannels": False, "blockers": {"unreviewed_refutations": 3}})
    main.finish(30)
    main_dir = main.write()
    metrics = analyze_run(main_dir, False, True, 1)["replayMetrics"]
    assert metrics["quality"]["scopeAndProvenance"]["status"] == "complete", metrics
    assert metrics["scopeAndProvenance"]["refutationsMissingScope"] == 3, metrics
    assert metrics["scopeAndProvenance"]["testedNonExecEntries"] == 1, metrics
    assert metrics["scopeAndProvenance"]["openHypothesesWithoutTest"] == 0, metrics
    assert metrics["postCriticWrites"]["lastCriticSeqCount"] == 1, metrics
    assert metrics["postCriticWrites"]["postCriticEntryIds"] == 7, metrics
    assert metrics["postCriticWrites"]["postCriticClosedQuestionIds"] == 0, metrics
    assert metrics["postCriticWrites"]["skipReviewUsedWithActiveChannels"] is False, metrics
    _, terminal = workbook_entries(ReplayContext(RunSnapshot(main_dir.resolve(), True)))
    by_key = {(x["challenge"], x["id"]): x for x in terminal}
    assert by_key[("X", 10)]["invalidated_by"] == [] and by_key[("X", 10)]["effective_seq"] == 10
    assert by_key[("Y", 10)]["invalidated_by"] == [] and by_key[("Y", 10)]["effective_seq"] == 3
    assert by_key[("X", 12)]["invalidated_by"] == [] and by_key[("X", 12)]["effective_seq"] == 9
    assert by_key[("X", 13)]["invalidated_by"] == [(25, 15)] and by_key[("X", 13)]["effective_seq"] == 14
    assert by_key[("X", 14)]["invalidated_by"] == [] and by_key[("X", 14)]["effective_seq"] == 16
    assert all(("X", superseded) not in by_key for superseded in (20, 21, 22))

    # More than 16 post-Critic refutations: every terminal entry stays pending (no silent truncation in the replay count).
    many = SyntheticRun(root, "inv-many")
    critic(many, 2, {"challenge": "X"})
    for i in range(18):
        entry(many, 3 + i, "X", {"slot": "refuted", "id": 100 + i, "scope_present": True})
    many.finish(30)
    many_dir = many.write()
    many_metrics = analyze_run(many_dir, False, True, 1)["replayMetrics"]
    assert many_metrics["postCriticWrites"]["postCriticEntryIds"] == 18, many_metrics
    _, many_terminal = workbook_entries(ReplayContext(RunSnapshot(many_dir.resolve(), True)))
    assert len(many_terminal) == 18

    # More than 8 invalidating sources: internal invalidated_by keeps all of them sorted by source id.
    sources = SyntheticRun(root, "inv-sources")
    entry(sources, 2, "X", {"slot": "refuted", "id": 300, "scope_present": True})
    for i in range(10):
        entry(sources, 3 + i, "X", {"slot": "facts", "id": 301 + i, "invalidates": [300]})
    sources.finish(30)
    sources_dir = sources.write()
    _, source_terminal = workbook_entries(ReplayContext(RunSnapshot(sources_dir.resolve(), True)))
    target = next(x for x in source_terminal if x["id"] == 300)
    assert [inv_id for inv_id, _ in target["invalidated_by"]] == list(range(301, 311)), target
    assert target["effective_seq"] == 2, target

    # Wrong-challenge reviews and a mode without reviewed_ids never clear a pending entry.
    wrong = SyntheticRun(root, "inv-wrong")
    wrong.log(2, "progress.note", "critic", "recovery-critic", {"stage": "recovery", "route": "continue", "summary": "prior Y review", "challenge": "Y"})
    entry(wrong, 3, "Y", {"slot": "refuted", "id": 400, "scope_present": True})
    wrong.log(4, "progress.note", "critic", "recovery-critic", {"stage": "recovery", "route": "continue", "summary": "wrong challenge X", "challenge": "X"})
    wrong.log(5, "progress.note", "critic", "recovery-critic", {"stage": "recovery", "route": "continue", "summary": "mode without ids", "challenge": "Y", "review_mode": "stop_review"})
    wrong.finish(30)
    wrong_dir = wrong.write()
    wrong_metrics = analyze_run(wrong_dir, False, True, 1)["replayMetrics"]
    assert wrong_metrics["postCriticWrites"]["postCriticEntryIds"] == 1, wrong_metrics
    wrong.log(6, "progress.note", "critic", "recovery-critic", {"stage": "recovery", "route": "continue", "summary": "legacy Y review", "challenge": "Y"})
    cleared_dir = wrong.write()
    cleared_metrics = analyze_run(cleared_dir, False, True, 1)["replayMetrics"]
    assert cleared_metrics["postCriticWrites"]["postCriticEntryIds"] == 0, cleared_metrics


class SyntheticRepo:
    """一個涵蓋 SNAPSHOT_PATHS 每一項的合成倉庫，以及對它鎖定的有效 manifest。"""

    def __init__(self, root: Path, label: str) -> None:
        self.dir, self.manifest_path = root / f"snapshot-{label}", root / f"snapshot-{label}.json"
        self.dir.mkdir()
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.test")
        self.git("config", "user.name", "Test")
        for listed in SNAPSHOT_PATHS:
            self.write(self.member(listed), f"original {listed}\n")
        for rel in ("docs/a.md", "tests/contract/a.test.ts"):
            self.write(rel, "not executed\n")
        self.write(".gitignore", "dist/\n*.ignored\n__pycache__/\nnode_modules/\n.DS_Store\n")
        self.write("apps/local.ignored", "original\n")
        self.write("dist/a.js", "original\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "init")
        self.manifest = self.lock()

    @staticmethod
    def member(listed: str) -> str:
        """清單項目裡一定存在的檔案：目錄項目用 nested/file.txt，檔案項目就是它自己。"""
        return f"{listed}nested/file.txt" if listed.endswith("/") else listed

    def git(self, *args: str) -> None:
        subprocess.check_call(["git", "-C", str(self.dir), *args], stdout=subprocess.DEVNULL)

    def write(self, rel: str, text: str) -> Path:
        path = self.dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def lock(self) -> dict[str, Any]:
        return {**build_manifest_template(self.dir), "authorization": "synthetic authorization", "deterministicTestsPassed": True, "antiLeakClean": True,
                "independentAudit": {"author": "author", "reviewer": "reviewer", "selfAudit": False, "reference": "synthetic"}}

    def verify(self, manifest: Any = None) -> dict[str, Any]:
        text = manifest if isinstance(manifest, str) else json.dumps(self.manifest if manifest is None else manifest)
        self.manifest_path.write_text(text, encoding="utf-8")
        return verify_manifest(self.dir, self.manifest_path)

    def errors(self, manifest: Any = None) -> list[str]:
        res = self.verify(manifest)
        assert res["ok"] is (not res["errors"]), res
        return res["errors"]

    @contextlib.contextmanager
    def replaced(self, rel: str) -> Iterator[Path]:
        """把既有檔案或目錄移開，讓案例在原位放別的東西；結束時還原原本的 inode。"""
        path, saved = self.dir / rel, self.manifest_path.with_suffix(".saved")
        os.rename(path, saved)
        try:
            yield path
        finally:
            if path.is_symlink() or not path.is_dir():
                path.unlink(missing_ok=True)
            else:
                subprocess.check_call(["rm", "-rf", str(path)])
            os.rename(saved, path)


def self_test_workbook_missing_primitives(root: Path) -> None:
    """V32: `workbook.entry` may carry a bounded missing_primitives_count; no report reads it, so every report equals the one of the same run without it."""
    marker, slots = "SYNTH-PRIMITIVE-MARKER", ("hypotheses", "questions", "facts", "refuted", "candidate")

    def reports(label: str, slot: str, extra: dict[str, Any]) -> tuple[str, str, str]:
        # Reports name the run directory, so every variant uses the same directory name under its own parent.
        run = SyntheticRun(root / "missing-primitives" / label, "primitives")
        entry = {"challenge": "X", "slot": slot, "id": 7, "sequence": 1, "scope_present": False, "text": "synthetic"}
        run.log(2, "workbook.entry", "solver-a", "domain-solver", {**entry, **extra})
        run.log(3, "workbook.entry", "solver-a", "domain-solver", {**entry, "id": 8, "sequence": 2, "supersedes": 7, **extra})
        run.finish(10)
        run_dir = run.write()
        for name in ("progress.jsonl", "evidence/control-audit.json"):
            assert all(key in (run_dir / name).read_text(encoding="utf-8") for key in extra), (label, name)
        report = analyze_run(run_dir)
        return (json.dumps(report, sort_keys=True), render_markdown({"runs": [report]}),
                json.dumps(analyze_run(run_dir, False, True, 1)["replayMetrics"], sort_keys=True))

    for slot in slots:
        baseline = reports(f"{slot}-baseline", slot, {})
        variants: list[tuple[str, dict[str, Any]]] = [(f"count-{n}", {"missing_primitives_count": n}) for n in (1, 2, 3, 4)]
        variants += [(f"invalid-{i}", {"missing_primitives_count": bad}) for i, bad in enumerate((True, False, 0, -1, 5, 1.5, "2", ["x"]))]
        variants += [("body", {"missing_primitives": [marker], "missing_primitives_count": 1}), ("count-text", {"missing_primitives_count": marker})]
        for label, extra in variants:
            shown = reports(f"{slot}-{label}", slot, extra)
            assert shown == baseline, (slot, label, shown, baseline)
            assert marker not in "".join(shown), (slot, label)


def assert_locked_out(repo: SyntheticRepo, error: str) -> None:
    """verify 失敗且沒有部分結果；snapshot 也不產生 manifest。"""
    res = repo.verify()
    assert res == {"ok": False, "errors": [error]}, res
    try:
        build_manifest_template(repo.dir)
    except SnapshotError as exc:
        assert str(exc) == error, exc
    else:
        raise AssertionError(f"snapshot accepted: {error}")


def self_test_snapshot_content(root: Path) -> None:
    repo = SyntheticRepo(root, "content")
    res = repo.verify()
    assert res["ok"] and "gitEvidenceChanged" not in res and list(res["actual"]["content"]) == list(SNAPSHOT_PATHS), res
    assert repo.errors(dict(reversed(list(repo.manifest.items())))) == []
    reordered = copy.deepcopy(repo.manifest)
    reordered["snapshot"]["content"] = dict(reversed(list(reordered["snapshot"]["content"].items())))
    assert repo.errors(reordered) == []

    # 不執行的路徑可以改；空目錄與明列排除的項目不影響摘要。
    for rel in ("docs/a.md", "tests/contract/a.test.ts", "apps/__pycache__/x.pyc", "apps/node_modules/pkg/index.js", "apps/.DS_Store"):
        repo.write(rel, "changed\n")
    (repo.dir / "apps/empty").mkdir()
    assert repo.errors() == []
    # 略過的只有這些名稱的目錄；同名的一般檔案照樣計入。
    named = repo.write("config/node_modules", "a file\n")
    assert repo.errors() == ["snapshot_mismatch:content:config/"]
    named.unlink()

    for listed in SNAPSHOT_PATHS:
        expected, path = [f"snapshot_mismatch:content:{listed}"], repo.dir / repo.member(listed)
        original = path.read_bytes()
        path.write_bytes(original.replace(b"original", b"modified"))  # 大小不變
        assert repo.errors() == expected, listed
        path.write_bytes(original)
        assert repo.errors() == [], listed
        path.chmod(0o755)
        assert repo.errors() == expected, listed
        path.chmod(0o644)
        path.unlink()
        assert repo.errors() == expected, listed
        path.mkdir()
        assert repo.errors() == expected, listed
        (path / "inside.txt").write_bytes(original)
        assert repo.errors() == expected, listed
        (path / "inside.txt").unlink()
        path.rmdir()
        path.write_bytes(original)
        if listed.endswith("/"):
            added = repo.write(f"{listed}added.txt", "added\n")
            assert repo.errors() == expected, listed
            added.unlink()
        assert repo.errors() == [], listed

    # 檔案項目的「新增」：鎖定時不存在、之後才出現。整個目錄消失也要被抓到。
    with repo.replaced("tsconfig.json"):
        absent = repo.lock()
        assert absent["snapshot"]["content"]["tsconfig.json"] == {"exists": False, "fileCount": 0, "sha256": None}
        assert repo.errors(absent) == []
    assert repo.errors(absent) == ["snapshot_mismatch:content:tsconfig.json"]
    with repo.replaced("tests"):
        assert repo.errors() == ["snapshot_mismatch:content:tests/manual/"]
    with repo.replaced("dist"):
        assert repo.errors() == ["snapshot_mismatch:dist"]

    # Git 看不到的改動：assume-unchanged、skip-worktree 與被忽略的檔案。
    path = repo.dir / repo.member("packages/")
    original = path.read_bytes()
    for flag in ("assume-unchanged", "skip-worktree"):
        repo.git("update-index", f"--{flag}", repo.member("packages/"))
        path.write_text("hidden\n", encoding="utf-8")
        assert repo.errors() == ["snapshot_mismatch:content:packages/"], flag
        path.write_bytes(original)
        repo.git("update-index", f"--no-{flag}", repo.member("packages/"))
    repo.write("apps/local.ignored", "changed!\n")
    assert repo.errors() == ["snapshot_mismatch:content:apps/"]
    repo.write("apps/local.ignored", "original\n")

    # `git add` 不改變內容：仍通過，只提示暫存狀態不同。
    repo.write("product/draft.md", "draft\n")
    path.write_text("edited\n", encoding="utf-8")
    locked = repo.lock()
    counts = lambda manifest: {kind: item["count"] for kind, item in manifest["snapshot"]["gitEvidence"].items()}
    assert counts(locked) == {"staged": 0, "unstaged": 1, "untracked": 1}, locked
    repo.git("add", "-A")
    res = repo.verify(locked)
    assert res["ok"] and res["gitEvidenceChanged"] is True, res
    assert counts(repo.lock()) == {"staged": 2, "unstaged": 0, "untracked": 0}
    # 同樣的位元組提交後，只有 HEAD 不同。
    repo.git("commit", "-q", "-m", "second")
    assert repo.errors(locked) == ["snapshot_mismatch:head"]

    # 繼承的 GIT_* 不得把工具導向別的倉庫；證據也不受影響。
    clean = repo.lock()
    other = SyntheticRepo(root, "other")
    polluted = {"GIT_DIR": str(other.dir / ".git"), "GIT_WORK_TREE": str(other.dir), "GIT_INDEX_FILE": str(root / "absent-index")}
    os.environ.update(polluted)
    try:
        res = repo.verify(clean)
    finally:
        for name in polluted:
            del os.environ[name]
    assert res["ok"] and "gitEvidenceChanged" not in res, res
    # 工具不寫倉庫：index 的位元組與修改時間都不變。
    index = repo.dir / ".git/index"
    os.utime(repo.dir / repo.member("apps/"))
    before = (index.read_bytes(), index.stat().st_mtime_ns)
    repo.lock()
    assert (index.read_bytes(), index.stat().st_mtime_ns) == before


def self_test_snapshot_names(root: Path) -> None:
    repo = SyntheticRepo(root, "names")
    names = ["中文檔名.txt", "with space.txt", "line\nbreak.txt", 'quote".txt']
    digests = []
    for setting in ("true", "false"):
        repo.git("config", "core.quotePath", setting)
        for name in names:
            path = repo.write(f"config/{name}", "one\n")
        locked = repo.lock()
        assert locked["snapshot"]["content"]["config/"]["fileCount"] == len(names) + 1, locked
        digests.append(locked["snapshot"])
        assert repo.errors(locked) == []
        for name in names:
            path = repo.dir / "config" / name
            path.write_text("two\n", encoding="utf-8")
            assert repo.errors(locked) == ["snapshot_mismatch:content:config/"], (setting, name)
            path.unlink()
            assert repo.errors(locked) == ["snapshot_mismatch:content:config/"], (setting, name)
            path.write_text("one\n", encoding="utf-8")
            assert repo.errors(locked) == [], (setting, name)
            added = repo.write(f"config/新增 {name}", "one\n")
            assert repo.errors(locked) == ["snapshot_mismatch:content:config/"], (setting, name)
            added.unlink()
    assert digests[0] == digests[1]
    # 摘要輸入的格式固定：依路徑位元組排序（所以 a.txt 在 a/b.txt 之前），每筆一行正規化 JSON。
    for rel, text in (("a/b.txt", "one\n"), ("a.txt", "one\n"), ("run.sh", "one\n")):
        repo.write(f"docker/{rel}", text)
    (repo.dir / "docker/run.sh").chmod(0o755)
    one, original = hashlib.sha256(b"one\n").hexdigest(), hashlib.sha256(b"original docker/\n").hexdigest()
    lines = (f'["docker/a.txt",false,4,"{one}"]\n["docker/a/b.txt",false,4,"{one}"]\n'
             f'["docker/nested/file.txt",false,17,"{original}"]\n["docker/run.sh",true,4,"{one}"]\n')
    assert repo.lock()["snapshot"]["content"]["docker/"] == {"exists": True, "fileCount": 4, "sha256": hashlib.sha256(lines.encode()).hexdigest()}

    # 錯誤訊息裡的控制字元須跳脫。
    link = repo.dir / "config/evil\n| row"
    link.symlink_to("absent")
    assert_locked_out(repo, "snapshot_unsupported_entry:symlink:config/evil\\x0a| row")


def self_test_snapshot_entries(root: Path) -> None:
    repo = SyntheticRepo(root, "entries")
    outside = root / "outside"
    outside.mkdir()
    same = outside / "same.txt"
    same.write_text("original apps/\n", encoding="utf-8")

    # 連結的目標內容正確也不接受：目標之後改變時，連結本身看不出來。
    for name, target in (("file", same), ("directory", outside), ("broken", root / "absent"), ("node_modules", outside), (".DS_Store", same), (".env", same)):
        link = repo.dir / "apps" / name
        link.symlink_to(target)
        assert_locked_out(repo, f"snapshot_unsupported_entry:symlink:apps/{name}")
        link.unlink()
    with repo.replaced(repo.member("apps/")) as path:
        path.symlink_to(same)
        assert_locked_out(repo, "snapshot_unsupported_entry:symlink:apps/nested/file.txt")
        same.write_text("changed target\n", encoding="utf-8")
        assert_locked_out(repo, "snapshot_unsupported_entry:symlink:apps/nested/file.txt")
    # 路徑根、中間目錄與 dist 本身是連結；失效連結不得記為「不存在」。
    for rel in ("apps", "package.json", "dist", "tests", "tests/manual"):
        for target in (outside, root / "absent"):
            with repo.replaced(rel) as path:
                path.symlink_to(target)
                assert_locked_out(repo, f"snapshot_unsupported_entry:symlink:{rel}")
    assert repo.errors() == []

    fifo = repo.dir / "docker/pipe"
    os.mkfifo(fifo)
    assert_locked_out(repo, "snapshot_unsupported_entry:special:docker/pipe")
    fifo.unlink()

    secret = "SYNTH-ENV-MARKER"
    for name in (".env", ".env.local", ".env.example.local"):
        path = repo.write(f"packages/nested/{name}", f"KEY={secret}\n")
        assert_locked_out(repo, f"snapshot_unsupported_entry:credential_file:packages/nested/{name}")
        assert secret not in json.dumps(repo.verify())
        path.unlink()
    path = repo.write("packages/.env.example", "KEY=\n")
    assert repo.errors() == ["snapshot_mismatch:content:packages/"]
    path.unlink()

    raw_name = os.fsencode(repo.dir / "config") + b"/bad-\xff.txt"
    try:
        os.close(os.open(raw_name, os.O_CREAT | os.O_WRONLY, 0o644))
    except OSError:
        print("skipped: this file system refuses names that are not UTF-8", file=sys.stderr)
    else:
        assert_locked_out(repo, "snapshot_unsupported_entry:name_encoding:config")
        os.unlink(raw_name)

    if os.geteuid() == 0:
        print("skipped: permission cases mean nothing for root", file=sys.stderr)
    else:
        for rel in (repo.member("product/"), "product/nested"):
            path = repo.dir / rel
            mode = path.stat().st_mode & 0o777
            path.chmod(0)
            try:
                assert_locked_out(repo, f"snapshot_unreadable:{rel}")
            finally:
                path.chmod(mode)
    # 中間路徑是一般檔案：lstat 回報的不是 FileNotFoundError，所以不算「不存在」。
    with repo.replaced("tests") as path:
        path.write_text("a file\n", encoding="utf-8")
        assert_locked_out(repo, "snapshot_unreadable:tests/manual")

    # 讀取期間被改寫或整檔替換：第一次讀取之後才動手。
    victim, real_read = repo.dir / repo.member("apps/"), os.read
    original = victim.read_bytes()

    def rewrite() -> None:
        victim.write_bytes(original + b"more")

    def swap() -> None:
        fresh = victim.with_name("fresh")
        fresh.write_bytes(original)
        os.replace(fresh, victim)

    for change in (rewrite, swap):
        pending: list[Callable[[], None]] = [change]

        def racing_read(fd: int, size: int) -> bytes:
            data = real_read(fd, size)
            if data == original and pending:
                pending.pop()()
            return data

        os.read = racing_read
        try:
            errors = repo.errors()
        finally:
            os.read = real_read
        assert not pending and errors == ["snapshot_unstable:apps/nested/file.txt"], (change.__name__, errors)
        victim.write_bytes(original)
    assert repo.errors() == []


def self_test_manifest_structure(root: Path) -> None:
    repo = SyntheticRepo(root, "structure")
    good = repo.manifest
    absent = object()

    def changed(path: str, value: Any) -> dict[str, Any]:
        """深拷貝後改一欄；路徑以 | 分隔，因為清單項目自己含有點與斜線。"""
        manifest = copy.deepcopy(good)
        *parents, last = path.split("|")
        node = manifest
        for part in parents:
            node = node[part]
        if value is absent:
            del node[last]
        else:
            node[last] = value
        return manifest

    # 版本：只接受整數 2，且立即停止，不附帶其他錯誤。
    for value in (absent, None, 1, 3, True, 2.0, "2", [2]):
        res = repo.verify({**changed("schemaVersion", value), "authorization": None})
        assert res == {"ok": False, "errors": ["manifest_schema_unsupported"]}, (value, res)
    v1_snapshot = {"head": good["snapshot"]["head"], "diffHeadAppsProductSha256": "0" * 64, "untrackedAppsProduct": {}, "dist": good["snapshot"]["dist"]}
    assert repo.errors({**good, "schemaVersion": 1, "snapshot": v1_snapshot}) == ["manifest_schema_unsupported"]
    disguised = repo.verify({**good, "snapshot": v1_snapshot})
    assert "actual" not in disguised and set(disguised["errors"]) == {
        "manifest_invalid:snapshot.content", "manifest_invalid:snapshot.gitEvidence", "manifest_invalid:snapshot.notCovered", "manifest_invalid:unknown_field"}, disguised

    text = json.dumps(good)
    for raw, error in (
        ("{broken", "manifest_invalid_json:JSONDecodeError"), (text[:-1] + ', "notes": "again"}', "manifest_invalid_json:ValueError"),
        (text.replace('"count": 0', '"count": 0, "count": 0', 1), "manifest_invalid_json:ValueError"), ("[]", "manifest_not_object"), ("null", "manifest_not_object"),
    ):
        assert repo.verify(raw) == {"ok": False, "errors": [error]}, raw[:40]
    missing = root / "no-such-manifest.json"
    assert verify_manifest(repo.dir, missing) == {"ok": False, "errors": [f"manifest_missing:{missing}"]}

    digest, tree = "0" * 64, {"exists": True, "fileCount": 1, "sha256": "0" * 64}
    bad_trees = [absent, None, [], "x", {}, {**tree, "extra": 1}, {"exists": True, "fileCount": 1}, {**tree, "exists": 1}, {**tree, "fileCount": True}, {**tree, "fileCount": 1.0},
                 {**tree, "fileCount": -1}, {**tree, "sha256": None}, {**tree, "sha256": "0" * 63}, {**tree, "sha256": digest + "\n"}, {**tree, "exists": False},
                 {"exists": False, "fileCount": False, "sha256": None}, {"exists": False, "fileCount": 0, "sha256": digest}]
    evidence = good["snapshot"]["gitEvidence"]
    count = {"count": 0, "sha256": digest}
    structural: list[tuple[str, list[Any], str]] = [
        ("snapshot", [absent, None, [], "x"], "snapshot_missing"),
        ("snapshot|head", [absent, None, 7, "", "0" * 39, "0" * 41, "g" * 40, "0" * 40 + "\n"], "manifest_invalid:snapshot.head"),
        ("snapshot|content", [absent, None, [], "x"], "manifest_invalid:snapshot.content"),
        ("snapshot|content|extra/", [tree], "manifest_invalid:snapshot.content.unknown"),
        ("snapshot|dist", bad_trees, "manifest_invalid:snapshot.dist"),
        ("snapshot|gitEvidence", [absent, None, [], {}, {**evidence, "extra": count}, {k: v for k, v in evidence.items() if k != "staged"}, {**evidence, "staged": 1},
                                  {**evidence, "staged": {"count": 0}}, {**evidence, "staged": {**count, "count": True}}, {**evidence, "staged": {**count, "sha256": None}}],
         "manifest_invalid:snapshot.gitEvidence"),
        ("snapshot|notCovered", [absent, None, [], "node_modules", list(NOT_COVERED)[1:], [*NOT_COVERED, "extra"]], "manifest_invalid:snapshot.notCovered"),
        ("authorization", [False, 0, 1, [], ["x"]], "manifest_invalid:authorization"),
        ("independentAudit", ["", "   ", "someone reviewed it", [], False, 1, {"author": "a"}, {"reviewer": "b"}, {"author": " ", "reviewer": "b"}, {"author": "a", "reviewer": 1},
                              {"author": "a", "reviewer": "b", "selfAudit": None}, {"author": "a", "reviewer": "b", "selfAudit": "no"}, {"author": "a", "reviewer": "b", "selfAudit": 0},
                              {"author": "a", "reviewer": "b", "reference": 1}, {"author": "a", "reviewer": "b", "extra": "x"}], "manifest_invalid:independentAudit"),
        ("boundaryChange", [absent, None, 0, "false"], "manifest_invalid:boundaryChange"),
        ("notes", [absent, None, 1, []], "manifest_invalid:notes"),
        ("SYNTH-FIELD-MARKER", [1], "manifest_invalid:unknown_field"),
        ("snapshot|SYNTH-FIELD-MARKER", [1], "manifest_invalid:unknown_field"),
    ]
    for listed in SNAPSHOT_PATHS:
        structural.append((f"snapshot|content|{listed}", [absent], f"manifest_invalid:snapshot.content.missing:{listed}"))
        structural.append((f"snapshot|content|{listed}", bad_trees[1:], f"manifest_invalid:snapshot.content.type:{listed}"))
    for path, values, error in structural:
        for value in values:
            assert repo.verify(changed(path, value)) == {"ok": False, "errors": [error]}, (path, value)

    review: list[tuple[str, list[Any], str]] = [
        ("authorization", [absent, None, "", "  \n", {}], "field_missing:authorization"),
        ("independentAudit", [absent, None, {}], "field_missing:independentAudit"),
        ("independentAudit", [{"author": "same", "reviewer": "same"}, {"author": "Same Person", "reviewer": "  same person "}, {"author": "a", "reviewer": "b", "selfAudit": True}],
         "invalid_independent_audit:self_audit_disallowed"),
        ("deterministicTestsPassed", [absent, None, False, 1, "true"], "check_not_true:deterministicTestsPassed"),
        ("antiLeakClean", [absent, None, False, 1, "true"], "check_not_true:antiLeakClean"),
    ]
    for path, values, error in review:
        for value in values:
            res = repo.verify(changed(path, value))
            assert not res["ok"] and res["errors"] == [error] and "actual" in res, (path, value, res)
    for path, value in (("authorization", {"scope": "synthetic"}), ("independentAudit", {"author": "a", "reviewer": "b"}), ("boundaryChange", True), ("notes", "")):
        assert repo.errors(changed(path, value)) == [], (path, value)

    # 審查錯誤與內容錯誤一次回報；多一個結構錯誤就不再比對內容，但審查錯誤仍列出。
    repo.write(repo.member("apps/"), "drifted\n")
    both = repo.verify(changed("authorization", None))
    assert both["errors"] == ["field_missing:authorization", "snapshot_mismatch:content:apps/"] and "actual" in both, both
    broken = repo.verify({**changed("notes", 1), "authorization": None, "boundaryChange": None})
    assert broken == {"ok": False, "errors": ["manifest_invalid:boundaryChange", "manifest_invalid:notes", "field_missing:authorization"]}, broken


def self_test_manifest_cli(root: Path) -> None:
    repo = SyntheticRepo(root, "cli")

    def cli(*args: str) -> tuple[int, dict[str, Any]]:
        out, argv = io.StringIO(), sys.argv
        sys.argv = ["post-fix-verify.py", *args]
        try:
            with contextlib.redirect_stdout(out):
                code = main()
        finally:
            sys.argv = argv
        return code, json.loads(out.getvalue())

    manifest, target = str(repo.manifest_path), ("--repo", str(repo.dir))
    run_dir = root / "runs" / "synthetic-manifest-cli"
    run_dir.mkdir(parents=True)
    v1 = {**repo.manifest, "schemaVersion": 1}
    link = repo.dir / "apps/link"
    cases: list[tuple[dict[str, Any], bool, list[str]]] = [
        (repo.manifest, False, []), (v1, False, ["manifest_schema_unsupported"]), ({**repo.manifest, "notes": 1}, False, ["manifest_invalid:notes"]),
        ({**repo.manifest, "authorization": None}, False, ["field_missing:authorization"]),
        ({**repo.manifest, "snapshot": {**repo.manifest["snapshot"], "head": "0" * 40}}, False, ["snapshot_mismatch:head"]),
        (repo.manifest, True, ["snapshot_unsupported_entry:symlink:apps/link"]),
    ]
    for value, linked, errors in cases:
        if linked:
            link.symlink_to("nested")
        repo.manifest_path.write_text(json.dumps(value), encoding="utf-8")
        code, res = cli("verify", *target, "--manifest", manifest)
        assert (code, res["errors"]) == (1 if errors else 0, errors), res
        code, report = cli("check", str(run_dir), *target, "--manifest", manifest, "--format", "json")
        assert (code, report["manifestVerification"]["errors"], len(report["runs"])) == (1 if errors else 0, errors, 1), report
    # 不帶 --manifest 時仍可分析舊 run，不受快照狀態影響。
    assert cli("check", str(run_dir), "--format", "json")[0] == 0

    # snapshot 失敗：不建立也不改寫 --out。
    kept, fresh = root / "kept-manifest.json", root / "new-dir" / "manifest.json"
    kept.write_text("previous\n", encoding="utf-8")
    failed = (1, {"ok": False, "errors": ["snapshot_unsupported_entry:symlink:apps/link"]})
    for out_path in (kept, fresh):
        assert cli("snapshot", *target, "--out", str(out_path)) == failed
    assert cli("snapshot", *target) == failed
    assert kept.read_text(encoding="utf-8") == "previous\n" and not fresh.parent.exists()
    link.unlink()
    sys_argv, sys.argv = sys.argv, ["post-fix-verify.py", "snapshot", *target, "--out", str(fresh)]
    try:
        assert main() == 0
    finally:
        sys.argv = sys_argv
    written = json.loads(fresh.read_text(encoding="utf-8"))
    assert written["snapshot"] == repo.manifest["snapshot"] and written["schemaVersion"] == 2, written
    outside = root / "not-a-repository"
    outside.mkdir()
    assert cli("snapshot", "--repo", str(outside)) == (1, {"ok": False, "errors": ["snapshot_git_failed"]})


def self_test_snapshot_lists(_root: Path) -> None:
    """讀取真實倉庫，但只比對路徑：新路徑必須由作者決定要不要納入快照。"""
    repo = Path(__file__).resolve().parents[2]
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    tracked = subprocess.check_output(["git", "-C", str(repo), "ls-files", "-z"], env=env).decode("utf-8").split("\0")[:-1]
    listed = (*SNAPSHOT_PATHS, *SNAPSHOT_NOT_EXECUTED)
    assert len(set(listed)) == len(listed), listed

    def owners(path: str) -> list[str]:
        return [item for item in listed if path == item or (item.endswith("/") and path.startswith(item))]

    unlisted = sorted({"/".join(path.split("/")[:2 if path.startswith("tests/") else 1]) for path in tracked if len(owners(path)) != 1})
    assert unlisted == [], f"decide whether the snapshot covers these paths: {unlisted}"
    assert owners("new-top-level/file.ts") == [] and owners("tests/new-kind/file.ts") == [] and owners("package.json.bak") == []

    relative_import = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])(\.{1,2}/[^"'\n]+)\1""")
    seen, escaping = 0, []
    for path in tracked:
        if path.startswith(("apps/", "packages/")) and path.endswith((".ts", ".mts", ".js", ".mjs")) and (repo / path).is_file():
            for match in relative_import.finditer((repo / path).read_text(encoding="utf-8")):
                seen += 1
                target = posixpath.normpath(posixpath.join(posixpath.dirname(path), match[2]))
                if not any(item in SNAPSHOT_PATHS for item in owners(target)):
                    escaping.append(f"{path} -> {match[2]}")
    assert seen > 0 and escaping == [], escaping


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
        assert not res["ok"] and res["errors"] == ["snapshot_mismatch:content:apps/"], res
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
        assert "checkpoints" not in wd and "checkpoints" not in dd and "checkpoints" not in r, wd

        # V22 §3.5: checkpoint, heavy-reasoning and reasoning-timeout facts map onto closed keys; the block exists only for such a run.
        checkpoint_dir = root / "runs" / "synthetic-checkpoint"
        (checkpoint_dir / "evidence").mkdir(parents=True)
        (checkpoint_dir / "evidence" / "control-audit.json").write_text(json.dumps([]), encoding="utf-8")
        checkpoint_marker = "SYNTH-CHECKPOINT-MARKER-5d3a path=/synthetic/checkpoint"
        (checkpoint_dir / "progress.jsonl").write_text(
            "\n".join(
                json.dumps(line)
                for line in [
                    {"seq": 50, "op": "solver.checkpoint", "facts": {"reason": "turn_model_calls", "primaryCalls": 24}},
                    {"seq": 51, "op": "solver.checkpoint", "facts": {"reason": checkpoint_marker}},
                    {"seq": 52, "op": "solver.checkpoint.presented", "facts": {"reason": "turn_model_calls", "admitNo": 25}},
                    {"seq": 53, "op": "model.heavy_reasoning", "facts": {"trigger": "both", "admitNo": 20}},
                    {"seq": 54, "op": "model.heavy_reasoning", "facts": {"trigger": checkpoint_marker}},
                    {"seq": 55, "op": "model.settled", "facts": {"outcome": "stream_stalled", "timeoutSource": "reasoning_timeout"}},
                    {"seq": 56, "op": "model.settled", "facts": {"outcome": "completed", "timeoutSource": "none"}},
                    {"seq": 57, "op": "model.settled", "facts": {"timeoutSource": checkpoint_marker}},
                    {"seq": 58, "op": "solver.closure", "facts": {"trigger": "checkpoint_grace_exhausted", "checkpointReason": "turn_model_calls"}},
                    {"seq": 59, "op": "solver.closure", "facts": {"trigger": "checkpoint_grace_exhausted_extra"}},
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        cd = analyze_run(checkpoint_dir)
        assert cd["closures"]["byReason"] == {"checkpoint_grace_exhausted": 1, "other": 1}, cd
        assert cd["checkpoints"] == {
            "due": {"turn_model_calls": 1, "other": 1}, "presented": 1, "heavyReasoning": {"both": 1, "other": 1},
            "timeoutSources": {"reasoning_timeout": 1, "other": 1},
        }, cd
        for text in (json.dumps(cd), render_markdown({"runs": [cd]})):
            assert "SYNTH-CHECKPOINT-MARKER" not in text and "/synthetic/checkpoint" not in text, text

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

        # V13: `check --diagnostics` over fictional runs in the launcher's shape.
        for check in (self_test_timing, self_test_lifecycle, self_test_tools, self_test_termination, self_test_concurrency, self_test_sources, self_test_replay, self_test_workbook_invalidates,
                      self_test_workbook_missing_primitives,
                      self_test_snapshot_content, self_test_snapshot_names, self_test_snapshot_entries, self_test_manifest_structure, self_test_manifest_cli, self_test_snapshot_lists):
            check(root)

    print("self-test ok")
