#!/usr/bin/env python3
"""Offline candidate census from run state, profiles, audit and workbook metadata.

python3 -B -I tests/manual/candidate-baseline.py BATCH_OR_RUN... --output SUMMARY
No message, tool-output or completion-result reads. Missing workbooks stay unknown.
"""
import argparse
import json
from pathlib import Path
import tempfile
import collections
import os
import re
import sqlite3
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _candidate_common import (
    CONTROL_ROLES, candidate_audit_timing, dump, is_number, job_stream_metrics, key_of, read_json, token,
    workbook_candidates, workbook_view_metrics,
)

REPO = Path(__file__).resolve().parents[2]
RUN_BATCHES = {'p1': 'candidate-baseline-20261119-p1', 'p2': 'candidate-baseline-20261119-p2'}


def self_test():
    with tempfile.TemporaryDirectory(prefix='baseline-self-') as tmp:
        root = Path(tmp)
        batch = root / 'misplaced-batch'
        profiles = root / 'separate-profiles'
        profiles.mkdir(parents=True)
        batch.mkdir()
        (batch / 'batch-meta.json').write_text(json.dumps({'batchId': 'candidate-baseline-20261119-p1'}))
        started_at = 1_000_000

        def event(minute, op, actor='coordinator', *, session='root', allow=True, **detail):
            elapsed_ms = round(minute * 60000)
            return {'op': op, 'role': actor, 'sessionID': session, 'detail': detail,
                    'at': started_at + elapsed_ms, 't': elapsed_ms + 30000, 'allow': allow}

        def view(minute, actor, chars, included=(), omitted=()):
            return event(minute, 'context.presented', actor, workbook={
                'chars': chars, 'included_ids': list(included), 'omitted_ids': list(omitted),
            })

        def fixture(rid, audit, entries=None, bindings=None):
            outer = batch / 'runs' / rid
            run = outer / rid
            (run / 'state').mkdir(parents=True)
            (run / 'evidence').mkdir()
            (run / 'state/run.json').write_text(json.dumps({
                'runId': rid, 'rootSessionId': 'root', 'budget': {'wallClockMs': 30 * 60000},
            }))
            ordered_audit = [
                dict(record, seq=seq) for seq, record in enumerate(audit, 1)
            ]
            # Deliberately vary storage order so attribution must use the recorded seq.
            (run / 'evidence/control-audit.json').write_text(json.dumps(ordered_audit[::-1]))
            if bindings is not None:
                (run / 'evidence/bindings.json').write_text(json.dumps(bindings))
            if entries is not None:
                db = sqlite3.connect(outer / 'experience.sqlite')
                try:
                    with db:
                        db.execute('PRAGMA journal_mode=wal')
                        db.execute('CREATE TABLE recon_turns (id INTEGER PRIMARY KEY, run_id TEXT, '
                                   'challenge_id TEXT, kind TEXT, created_at INTEGER, role TEXT, note_json TEXT)')
                        db.execute('INSERT INTO recon_turns VALUES (?, ?, ?, ?, ?, ?, ?)',
                                   (1, rid, 'synthetic', 'tool', started_at, 'recon', None))
                        db.executemany('INSERT INTO recon_turns VALUES (?, ?, ?, ?, ?, ?, ?)', [
                            (seq, rid, 'synthetic', 'decision', started_at + round(minute * 60000), role,
                             json.dumps({'slot': slot, 'status': status, 'supersedes': previous}))
                            for seq, minute, role, slot, status, previous in entries
                        ])
                finally:
                    db.close()
            return run

        withdrawn_id = 'p2-synthetic-withdrawn'
        run = fixture(withdrawn_id, [
            event(0, 'bind'),
            event(0.5, 'progress.note', route='continue'),
            event(1, 'dispatch.register', role='recovery-critic', callID='critic-call'),
            event(1.05, 'progress.note', route='continue'),
            event(1.1, 'bind', 'recovery-critic', session='critic', role='recovery-critic',
                  via='dispatch', sdkParentID='root', callID='critic-call'),
            event(1.15, 'progress.note', 'recovery-critic', session='unrelated', route='continue'),
            event(1.2, 'progress.note', 'recovery-critic', session='critic', allow=False, route='continue'),
            event(1.25, 'progress.note', 'recovery-critic', session='critic', route='redirect',
                  summary='synthetic note must not escape'),
            event(1.5, 'model.call', 'domain-solver'),
            event(2, 'dispatch.register', role='engineer'),
            event(2.5, 'tool.registered', 'domain-solver'),
            event(2.75, 'model.call', 'engineer'),
            event(3, 'package.published', 'engineer'),
            view(3, 'engineer', 3900, omitted=(2,)),
            event(4, 'progress.note', route='stop_and_report'),
            event(4, 'tool.settled', 'domain-solver', tool='job.run', job='truncated', result='exited',
                  streams={'stdout': {'stored_bytes': 1048576, 'truncated': True, 'dropped_bytes': 8},
                           'stderr': {'stored_bytes': 2, 'truncated': False}}),
            event(4, 'tool.settled', 'domain-solver', tool='job.run', job='complete', result='exited',
                  streams={'stdout': {'stored_bytes': 3, 'truncated': False},
                           'stderr': {'stored_bytes': 4, 'truncated': False}}),
            event(4, 'tool.settled', 'domain-solver', tool='job.read', job='complete', result='completed',
                  streams={'stdout': {'stored_bytes': 3, 'truncated': False},
                           'stderr': {'stored_bytes': 4, 'truncated': False}}),
            event(5.25, 'progress.note', route='continue'),
            event(4.5, 'model.call', 'domain-solver'),
            event(5, 'progress.note', route='stop_and_report'),
            event(5.5, 'stop_marked', reason='completed'),
            view(5, 'engineer', 1000),
            view(0.5, 'coordinator', 2000),
        ], [
            (2, 0.75, 'domain-solver', 'candidate', 'proposed', None),
            (3, 3.5, 'domain-solver', 'candidate', 'withdrawn', 2),
        ], bindings=[
            {'sessionID': 'critic', 'role': 'recovery-critic', 'via': 'dispatch', 'expiresAt': 2_800_000},
            {'sessionID': 'root', 'role': 'coordinator', 'via': 'root', 'expiresAt': 1_720_000},
        ])
        (profiles / f'{withdrawn_id}.profile.json').write_text(json.dumps({
            'budget': {'wallClockMs': 600000},
        }))
        fixture('p2-synthetic-missing', [
            event(0, 'bind'),
            event(1, 'package.published', 'engineer'),
            event(2, 'progress.note', route='stop_and_report'),
            event(3, 'tool.settled', 'domain-solver', tool='job.run', job='legacy', result='exited'),
        ])
        fixture('p1-synthetic-empty', [
            event(0, 'bind'),
            view(0.5, 'domain-solver', 5000),
            event(1, 'dispatch.register', role='recovery-critic', callID='empty-critic-call'),
            event(1.1, 'bind', 'recovery-critic', session='empty-critic', role='recovery-critic',
                  via='dispatch', sdkParentID='root', callID='empty-critic-call'),
            event(1.5, 'model.call', 'domain-solver'),
            view(2, 'domain-solver', 11900, included=(4,), omitted=(2, 3)),
            view(3, 'domain-solver', 12000, included=(4,), omitted=(2, 3)),
            view(3.5, 'recon', 4000, included=(2, 3, 4)),
            event(3.75, 'dispatch.resume', role='recovery-critic', taskId='empty-critic'),
            event(3.9, 'progress.note', 'recovery-critic', session='empty-critic', route='continue'),
            event(4, 'tool.settled', 'recon', tool='job.run', job='complete', result='exited',
                  streams={'stdout': {'stored_bytes': 6, 'truncated': False},
                           'stderr': {'stored_bytes': 0, 'truncated': False}}),
        ], [
            (2, 1, 'recon', 'hypotheses', 'open', None),
            (3, 1.25, 'recon', 'questions', 'open', None),
            (4, 1.5, 'recon', 'facts', None, None),
        ])
        fixture('synthetic-active', [event(0, 'bind'), view(3, 'domain-solver', 1500, included=(2,))], [
            (2, 2, 'domain-solver', 'candidate', 'proposed', None),
        ])
        gate = root / 'summary.json'
        gate.write_text(json.dumps({'runs': [
            {'run': withdrawn_id, 'wall_clock_min': 5.5, 'solved': False}],
            'correction': {'offline_judge': {'runs': [{'runId': withdrawn_id, 'accepted': 1}]}}}))
        aggregate_gate = root / 'aggregate.json'
        aggregate_gate.write_text(json.dumps({'runs': {'synthetic': 4}}))

        report = collect([batch, run], [aggregate_gate, gate], [profiles])
        rows = {row['run']: row for row in report['runs']}
        assert len(report['runs']) == len(rows) == 4
        row = rows[withdrawn_id]
        assert row.get('candidate_entries_total') == 2, 'nested workbook candidate census was missed'
        assert row['candidate_claimed'] is True, 'nested workbook candidate was missed'
        assert row['batch'] == 'candidate-baseline-20261119-p2'
        assert row['candidate_active_at_end'] == 0
        assert row['candidate_withdrawn'] == 1
        assert row['wall_minutes'] == 5.5 and row['first_candidate_entry_min'] == 0.75
        assert row['first_package_min'] == 3 and row['candidate_to_engineer_min'] == 1.25
        assert row['packaged'] is True and row['submitted'] is False and row['solved'] is False
        assert row['posthoc_accepted'] is True
        assert row['critic_first_min'] == 1 and row['critic_first_route'] == 'redirect'
        assert row['stop_note_min'] == 4 and row['remaining_at_stop_min'] == 6
        assert row['critic_first_dispatch'] == {'seq': 3, 'at': 1_060_000, 'role': 'recovery-critic'}
        assert row['critic_first_note'] == {
            'seq': 8, 'at': 1_075_000, 'role': 'recovery-critic', 'route': 'redirect',
        }
        assert row['final_coordinator_stop_note'] == {
            'seq': 21, 'at': 1_300_000, 'role': 'coordinator', 'route': 'stop_and_report',
        }
        assert row['remaining_at_final_stop_note_min'] == 7
        assert row['stop_marked'] == {'seq': 22, 'at': 1_330_000, 'role': 'host', 'reason': 'completed'}
        assert row['solver_work_after_critic'] == {'model_calls': 1, 'tools_registered': 1, 'span_min': 1}
        assert row.get('first_omission_min') == 2.5, 'omission timing must use the first context presentation'
        assert row['first_omission_role'] == 'engineer' and row['omitted_distinct'] == 1
        assert row['omitted_active'] == {'basis': 'run_end', 'total': 0, 'open_hypotheses': 0, 'open_questions': 0}
        assert row['omitted_kinds'] == [
            {'slot': 'candidate', 'status': 'proposed', 'role': 'domain-solver', 'count': 1},
        ]
        assert row['active_entries'] == {'max': 1, 'end': 1}
        assert row['supersede_writes'] == {'all': 1, 'domain-solver': 1}
        assert row['total_writes'] == {'all': 2, 'domain-solver': 2}

        missing = rows['p2-synthetic-missing']
        assert missing['candidate_claimed'] == missing['candidate_entries_total'] == 'unknown'
        assert missing['candidate_active_at_end'] == missing['candidate_withdrawn'] == 'unknown'
        assert missing['packaged'] is True and missing['first_candidate_entry_min'] is None
        assert missing['critic_first_min'] is None and missing['critic_first_route'] is None
        assert missing['stop_note_min'] == 2 and missing['remaining_at_stop_min'] is None
        assert missing['final_coordinator_stop_note'] == {
            'seq': 3, 'at': 1_120_000, 'role': 'coordinator', 'route': 'stop_and_report',
        }
        assert missing['remaining_at_final_stop_note_min'] is None and missing['stop_marked'] is None
        assert missing['solver_work_after_critic'] is None
        assert missing['active_entries'] == {'max': None, 'end': None}

        empty = rows['p1-synthetic-empty']
        assert empty['candidate_claimed'] is False and empty['candidate_entries_total'] == 0
        assert empty['critic_first_min'] == 1 and empty['critic_first_route'] is None
        assert empty['critic_first_dispatch']['seq'] == 3 and empty['critic_first_note'] is None
        assert empty['stop_note_min'] is None and empty['remaining_at_stop_min'] is None
        assert empty['solver_work_after_critic'] is None
        assert empty['first_omission_min'] == 1.5 and empty['first_omission_role'] == 'domain-solver'
        assert empty['omitted_distinct'] == 2
        assert empty['omitted_active'] == {'basis': 'run_end', 'total': 2, 'open_hypotheses': 1, 'open_questions': 1}
        assert empty['workbook_view']['domain-solver'] == {
            'max_chars': 12000, 'cap_chars': 12000, 'max_ratio': 1,
            'presentations': 3, 'presentations_with_omission': 2,
        }
        assert empty['workbook_view']['recon']['presentations_with_omission'] == 0
        assert empty['active_entries'] == {'max': 3, 'end': 3}
        assert empty['total_writes'] == {'all': 3, 'domain-solver': 0}
        active = rows['synthetic-active']
        assert active['batch'] == 'unknown' and active['candidate_active_at_end'] == 1
        assert active['candidate_withdrawn'] == 0 and active['candidate_to_engineer_min'] is None
        assert active['first_omission_min'] is None and active['first_omission_role'] is None
        assert active['omitted_distinct'] == 0 and active['omitted_kinds'] == []
        assert report['totals']['candidate_claimed'] == {'true': 2, 'false': 1, 'unknown': 1, 'null': 0}
        assert report['totals']['candidate_entries_total'] == 3
        assert report['totals']['candidate_active_at_end'] == report['totals']['candidate_withdrawn'] == 1
        assert report['totals']['runs_with_omission'] == 2
        assert report['totals']['unsolved_runs_with_omission'] == 1
        assert report['totals']['first_omission_minutes'] == [1.5, 2.5]
        assert row['job_streams'] == {'terminal_jobs': 2,
            'stdout': {'truncated': 1, 'stored_bytes': 1048579},
            'stderr': {'truncated': 0, 'stored_bytes': 6}}
        assert empty['job_streams'] == {'terminal_jobs': 1,
            'stdout': {'truncated': 0, 'stored_bytes': 6},
            'stderr': {'truncated': 0, 'stored_bytes': 0}}
        assert rows['p2-synthetic-missing']['job_streams'] == active['job_streams'] == 'unknown'
        assert report['totals']['runs_with_job_truncation'] == 1
        assert report['totals']['runs_with_unknown_job_streams'] == 2

        fixture('synthetic-partial', [
            event(1, 'tool.settled', 'domain-solver', tool='job.run', job='measured', result='exited',
                  streams={'stdout': {'stored_bytes': 1048576, 'truncated': True},
                           'stderr': {'stored_bytes': 0, 'truncated': False}}),
            event(2, 'tool.settled', 'domain-solver', tool='job.read', job='measured', result='completed'),
            event(3, 'tool.settled', 'domain-solver', tool='job.run', job='missing', result='exited'),
            event(4, 'tool.settled', 'domain-solver', tool='job.read', job='missing', result='completed',
                  streams={'stdout': {'stored_bytes': 2, 'truncated': False}}),
        ])
        mixed_report = collect([batch], [])
        partial = next(r for r in mixed_report['runs'] if r['run'] == 'synthetic-partial')
        assert partial['job_streams'] == {'terminal_jobs': 1,
            'stdout': {'truncated': 1, 'stored_bytes': 1048576},
            'stderr': {'truncated': 0, 'stored_bytes': 0}}
        assert mixed_report['totals']['runs_with_job_truncation'] == 2
        assert mixed_report['totals']['runs_with_unknown_job_streams'] == 2
        for sample, expected in ((row, ('complete', 2, 0)), (empty, ('complete', 1, 0)),
                                 (missing, ('unknown', 0, 1)), (active, ('unknown', 0, 0)),
                                 (partial, ('partial', 1, 1))):
            status, with_streams, missing_streams = expected
            assert sample.get('job_streams_coverage') == {
                'status': status, 'terminal_jobs_with_streams': with_streams,
                'terminal_jobs_missing_streams': missing_streams,
            }, f"wrong job stream coverage for {sample['run']}"
        assert mixed_report['totals']['job_streams_coverage'] == {
            'complete_runs': 2, 'partial_runs': 1, 'unknown_runs': 2,
            'complete_runs_with_truncation': 1, 'complete_run_truncation_rate': 0.5,
        }
        assert collect([batch / 'runs' / 'synthetic-partial'], [])['totals']['job_streams_coverage'] == {
            'complete_runs': 0, 'partial_runs': 1, 'unknown_runs': 0,
            'complete_runs_with_truncation': 0, 'complete_run_truncation_rate': None,
        }

        deadline = fixture('synthetic-deadline', [
            event(0, 'bind'),
            event(1, 'progress.note', 'recovery-critic', session='critic', route='stop_and_report'),
            event(2, 'progress.note', session='other', route='stop_and_report'),
            event(3, 'progress.note', allow=False, route='stop_and_report'),
            event(4, 'stop_marked', reason='deadline'),
        ], bindings=[{'sessionID': 'root', 'role': 'coordinator', 'via': 'root', 'expiresAt': 1_240_000}])
        resumed = fixture('synthetic-resumed', [
            event(0, 'bind'),
            event(2, 'progress.note', route='stop_and_report'),
            event(1, 'progress.note', route='redirect'),
            event(3, 'stop_marked', reason='deadline'),
        ])
        for row in collect([deadline, resumed], [])['runs']:
            assert row['final_coordinator_stop_note'] is None
            assert row['remaining_at_final_stop_note_min'] is None
            assert row['stop_marked']['reason'] == 'deadline'
        bad = root / 'bad'
        bad.mkdir()
        assert collect([bad], [])['skipped'][0]['reason'] == 'no_state_run_json'

        override_run = root / 'override-run'
        (override_run / 'state').mkdir(parents=True)
        (override_run / 'evidence').mkdir()
        (override_run / 'state/run.json').write_text(json.dumps({
            'runId': 'p2-synthetic-override', 'rootSessionId': 'root', 'status': 'completed',
            'budget': {'wallClockMs': 600000},
        }))
        (override_run / 'evidence/control-audit.json').write_text(json.dumps([
            dict(event(0, 'bind'), seq=1),
            dict(event(1, 'tool.before', 'domain-solver', session='s1', tool='skill'), seq=2),
            dict(event(1.5, 'tool.before', 'recon', session='s2', allow=False, tool='skill'), seq=3),
            dict(event(2, 'completion.saved', 'coordinator', sent=True, solved=True), seq=4),
        ]))
        override_gate = root / 'override-gate.json'
        override_gate.write_text(json.dumps({'runs': [{'run': 'p2-synthetic-override', 'solved': False}]}))
        ov_report = collect([override_run], [override_gate])
        ov_row = ov_report['runs'][0]
        assert ov_row['solved'] is True, 'authoritative completion.saved must override stale gate solved=False'
        assert ov_row['skill_loads'] == 1
        assert ov_row['skill_loads_by_role'] == {'domain-solver': 1}
        assert ov_report['totals']['runs_with_skill_loads'] == 1
        assert ov_report['totals']['skill_loads_total'] == 1
        assert ov_report['totals']['overall_solve_rate'] == 1.0
        gap_run = fixture('p2-gap-chal', [
            event(0, 'bind', challengeId='gap-chal'),
            event(1, 'completion.saved', 'coordinator', sent=True, solved=False),
        ])
        act_run = fixture('p2-normal-chal', [
            event(0, 'bind', challengeId='normal-chal'),
            event(1, 'completion.saved', 'coordinator', sent=True, solved=True),
        ])
        act_report = collect([gap_run, act_run], [], supply_gap_challenges=['gap-chal'])
        assert act_report['totals']['runs'] == 2
        assert act_report['totals']['overall_solve_rate'] == 0.5
        assert act_report['totals']['actionable_solved'] == {
            'excluded_challenges': ['gap-chal'],
            'runs': 1,
            'solved': 1,
            'rate': 1.0,
        }
    return {'self_test': True}


def run_profile(run, run_id, profile_dirs):
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', run_id):
        return {}
    for directory in (*profile_dirs, *(p / 'configs' for p in (run, *run.parents))):
        path = directory / f'{run_id}.profile.json'
        if path.is_file():
            try:
                profile = read_json(path)
            except (OSError, ValueError):
                continue
            if isinstance(profile, dict):
                return profile
    return {}


def root_binding_deadline(run, root_session_id):
    if not isinstance(root_session_id, str) or not root_session_id:
        return None
    try:
        bindings = read_json(run / 'evidence/bindings.json')
    except (OSError, ValueError):
        return None
    if not isinstance(bindings, list):
        return None
    roots = [b for b in bindings if isinstance(b, dict) and b.get('sessionID') == root_session_id
             and b.get('via') == 'root' and b.get('role') == 'coordinator']
    return roots[0].get('expiresAt') if len(roots) == 1 else None


def batch_for_run(state, profile, meta, slots):
    prefix, separator, _ = state['runId'].partition('-')
    if separator and prefix in RUN_BATCHES:
        return RUN_BATCHES[prefix]
    explicit = token(state.get('batchId'), token(profile.get('batchId')))
    if explicit != 'unknown':
        return explicit
    batch_id = token(meta.get('batchId'))
    profile_id = token(profile.get('profileId'))
    if batch_id != 'unknown' and (slots or meta.get('runId') == state['runId']
                                  or profile_id.startswith(batch_id + '-')):
        return batch_id
    return 'unknown'


def collect(inputs, gates, profile_dirs=(), supply_gap_challenges=()):
    index, corrections = {}, {}
    for path in gates:
        g = read_json(path)
        records = g.get('runs', [])
        if isinstance(g.get('run'), dict):
            records = [*records, g['run']]
        elif isinstance(g.get('run'), str):
            records = [*records, dict(g, runId=g['run'])]
        for rec in records:
            if not isinstance(rec, dict):
                continue
            rid = rec.get('runId', rec.get('run'))
            if not isinstance(rid, str):
                continue
            index[rid] = rec
        for rec in ((g.get('correction') or {}).get('offline_judge') or {}).get('runs', []):
            if isinstance(rec.get('accepted'), (int, bool)):
                corrections[rec.get('runId')] = rec['accepted'] > 0
    rows, skipped, seen = [], [], set()
    for input_path in inputs:
        base = Path(input_path).resolve()
        if not base.is_dir():
            skipped.append({'batch': token(base.name), 'reason': 'directory_missing'})
            continue
        run_dirs = []
        if (base / 'state/run.json').is_file():
            run_dirs = [base]
        else:
            for current, dirs, files in os.walk(base):
                # Discover only state directories, never traverse evidence or content trees.
                dirs[:] = [d for d in dirs if d not in {'evidence', 'solution', 'tests', 'private',
                    'product', 'public', 'statements', 'configs', 'judges', '.git', 'node_modules',
                    'workspace', 'opencode'} and not (Path(current) / d).is_symlink()]
                if Path(current).name == 'state' and 'run.json' in files:
                    run_dirs.append(Path(current).parent)
                    dirs[:] = []
        if not run_dirs:
            skipped.append({'batch': token(base.name), 'reason': 'no_state_run_json'})
        for run in sorted(run_dirs):
            if run in seen:
                continue
            seen.add(run)
            try:
                state = read_json(run / 'state/run.json')
                if not isinstance(state, dict) or not isinstance(state.get('runId'), str):
                    raise ValueError('invalid_state')
                ap = run / 'evidence/control-audit.json'
                audit = read_json(ap) if ap.exists() else None
                if audit is not None and (not isinstance(audit, list) or
                        any(not isinstance(a, dict) for a in audit)):
                    raise ValueError('invalid_audit')
                rid = state['runId']
                meta_path = next((p / 'batch-meta.json' for p in (run, *run.parents)
                                  if (p / 'batch-meta.json').is_file()), None)
                meta = read_json(meta_path) if meta_path is not None else {}
                profile = run_profile(run, rid, profile_dirs)
                census = workbook_candidates(run, rid)
                root_deadline = root_binding_deadline(run, state.get('rootSessionId'))
                row = run_record(state, audit, index.get(rid, {}), meta, corrections.get(rid),
                                 run.name, profile, census, root_deadline)
                row.update(workbook_view_metrics(run, rid, audit))
                rows.append(row)
            except (OSError, ValueError, TypeError, KeyError):
                skipped.append({'batch': token(base.name), 'run': token(run.name), 'reason': 'invalid_structured_run'})
    rows.sort(key=lambda r: (r['batch'], r['run']))
    groups = collections.defaultdict(list)
    for row in rows:
        groups[(row['challenge'], row['product_head'], row['product_dirty'], row['product_source'])].append(row)
    grouped = []
    for (challenge, head, dirty, source), members in sorted(groups.items(), key=lambda x: str(x[0])):
        grouped.append({'challenge': challenge, 'product_head': head, 'product_dirty': dirty,
            'product_source': source, 'runs': len(members), **counts(members)})
    omitted_runs = [r for r in rows if r['omitted_distinct']]
    overall_solved = sum(1 for r in rows if r['solved'] is True)
    excluded = {key_of(c.strip()) for c in supply_gap_challenges if isinstance(c, str) and c.strip()}
    totals = {'runs': len(rows),
        'batches': len({r['batch'] for r in rows}), 'challenges': len({r['challenge'] for r in rows
            if r['challenge'] != 'unknown'}), **counts(rows),
        'overall_solve_rate': overall_solved / len(rows) if rows else None,
        'runs_with_omission': len(omitted_runs),
        'unsolved_runs_with_omission': sum(r['solved'] is False for r in omitted_runs),
        'first_omission_minutes': sorted(r['first_omission_min'] for r in omitted_runs
                                         if r['first_omission_min'] is not None),
        'runs_with_skill_loads': sum(isinstance(r['skill_loads'], int) and r['skill_loads'] > 0 for r in rows),
        'skill_loads_total': sum(r['skill_loads'] for r in rows if isinstance(r['skill_loads'], int)),
        **job_stream_totals(rows)}
    if excluded:
        actionable_rows = [r for r in rows if r['challenge'] not in excluded]
        actionable_solved = sum(1 for r in actionable_rows if r['solved'] is True)
        totals['actionable_solved'] = {
            'excluded_challenges': sorted(excluded),
            'runs': len(actionable_rows),
            'solved': actionable_solved,
            'rate': actionable_solved / len(actionable_rows) if actionable_rows else None,
        }
    return {'runs': rows, 'groups': grouped, 'totals': totals, 'skipped': skipped}


def job_stream_totals(rows):
    # The legacy gate fields use every run with at least one measured job.
    measured = [r for r in rows if r['job_streams'] != 'unknown']
    truncated = [r for r in measured if r['job_streams']['stdout']['truncated']
                 or r['job_streams']['stderr']['truncated']]
    coverage = collections.Counter(r['job_streams_coverage']['status'] for r in rows)
    # The coverage-aware truncation count and rate use only complete runs.
    complete = coverage['complete']
    complete_truncated = sum(r['job_streams_coverage']['status'] == 'complete' for r in truncated)
    return {
        'runs_with_job_truncation': len(truncated),
        'runs_with_unknown_job_streams': len(rows) - len(measured),
        'job_streams_coverage': {
            'complete_runs': complete,
            'partial_runs': coverage['partial'],
            'unknown_runs': coverage['unknown'],
            'complete_runs_with_truncation': complete_truncated,
            'complete_run_truncation_rate': complete_truncated / complete if complete else None,
        },
    }


RESULTS = ('candidate_claimed', 'packaged', 'submitted', 'solved', 'posthoc_accepted')
CANDIDATE_COUNTS = ('candidate_entries_total', 'candidate_active_at_end', 'candidate_withdrawn')


def counts(rows):
    summary = {field: {label: sum(('true' if r[field] is True else 'false' if r[field] is False
        else 'null' if r[field] is None else 'unknown') == label for r in rows)
        for label in ('true', 'false', 'unknown', 'null')} for field in RESULTS}
    summary.update({field: sum(r[field] for r in rows if isinstance(r[field], int))
                    for field in CANDIDATE_COUNTS})
    return summary


def run_record(state, audit, rec, meta, correction, run_name, profile, census, root_deadline=None):
    accepted = [a for a in (audit or []) if a.get('allow')]
    slots = [v for v in (meta.get('slots') or {}).values() if v.get('runId') == state['runId']]
    batch = batch_for_run(state, profile, meta, slots)
    profile_ms = (profile.get('budget') or {}).get('wallClockMs')
    profile_ms = profile_ms if is_number(profile_ms) and profile_ms > 0 else None
    total, active, withdrawn, first_candidate_at = census if census is not None else (
        'unknown', 'unknown', 'unknown', None)
    candidate = total > 0 if census is not None else 'unknown'
    times = candidate_audit_timing(audit, first_candidate_at, profile_ms,
                                   root_session_id=state.get('rootSessionId'), root_expires_at=root_deadline)
    declared = {key_of(token(v)) for v in [rec.get('challenge'), *(s.get('challenge') for s in slots)]
        if token(v) != 'unknown'}
    observed = {key_of(token((a.get('detail') or {}).get('challengeId'))) for a in (audit or [])
        if a.get('op') in ('bind', 'dispatch.register') and
        token((a.get('detail') or {}).get('challengeId')) != 'unknown'}
    challenges = declared | observed
    challenge = next(iter(challenges)) if len(challenges) == 1 else 'unknown'
    packaged = any(a.get('op') == 'package.published' for a in accepted) if audit is not None else 'unknown'
    if is_number(rec.get('first_package_min')):
        packaged = True
    completion = [(a.get('detail') or {}) for a in accepted if a.get('op') == 'completion.saved']
    submitted = any(c.get('sent') is True or isinstance(c.get('sentAt'), (int, float)) for c in completion)
    if audit is None:
        submitted = 'unknown'
    # A saved completion is not necessarily sent, and a refused request is not a submission.
    # Authoritative host completion records in control-audit override stale gate summaries.
    if completion:
        solved = any(c.get('solved') is True for c in completion)
    elif isinstance(state.get('solved'), bool):
        solved = state['solved']
    elif isinstance(rec.get('solved'), bool):
        solved = rec['solved']
    elif isinstance((rec.get('outcome') or {}).get('solved'), bool):
        solved = rec['outcome']['solved']
    elif audit is not None and state.get('status') in ('completed', 'deadline_exceeded', 'budget_exceeded', 'failed'):
        solved = False
    else:
        solved = 'unknown'
    skill_events = [a for a in accepted if a.get('op') == 'tool.before' and (a.get('detail') or {}).get('tool') == 'skill']
    skill_by_role = dict(sorted(collections.Counter(
        a.get('role') if a.get('role') in CONTROL_ROLES else 'unknown' for a in skill_events
    ).items()))
    revision = state.get('productRevision') or {}
    head = revision.get('commit')
    head = head[:12] if isinstance(head, str) and re.fullmatch(r'[0-9a-f]{8,40}', head) else 'unknown'
    thinking = (((state.get('agentOptions') or {}).get('domain-solver') or {}).get('thinking') or {}).get('type')
    budget_ms = profile_ms if profile_ms is not None else (state.get('budget') or {}).get('wallClockMs')
    timeline = state.get('timeline') or []
    starts = [x.get('t') for x in timeline if x.get('event') == 'start' and isinstance(x.get('t'), (int, float))]
    ends = [x.get('t') for x in timeline if x.get('event') == 'opencode_closed' and isinstance(x.get('t'), (int, float))]
    recorded_wall = rec.get('wall_clock_min')
    elapsed = round((max(ends) - min(starts)) / 60000, 2) if starts and ends else (
        recorded_wall if is_number(recorded_wall) else 'unavailable')
    usage = state.get('usageTotal') or {}
    numbers = [usage.get(k) for k in ('input_tokens', 'output_tokens', 'reasoning_tokens')]
    observable = sum(numbers) if usage.get('availability') not in (None, 'unavailable') and all(
        isinstance(n, int) and n >= 0 for n in numbers) else 'unavailable'
    job_streams, job_streams_coverage = job_stream_metrics(audit)
    return {'batch': batch, 'run': token(state.get('runId'), token(run_name)), 'challenge': challenge,
        'product_head': head, 'product_dirty': revision.get('productDirty') if isinstance(revision.get('productDirty'), bool) else 'unknown',
        'product_source': token(rec.get('product_source') or rec.get('productSource')),
        'model': token(state.get('model')), 'solver_thinking': token(thinking),
        'deadline_min': budget_ms / 60000 if is_number(budget_ms) else 'unknown',
        'arm': token(rec.get('arm') or meta.get('arm')), 'candidate_claimed': candidate,
        'candidate_source': 'workbook' if census is not None else 'unavailable',
        'candidate_entries_total': total, 'candidate_active_at_end': active,
        'candidate_withdrawn': withdrawn, 'packaged': packaged, 'submitted': submitted,
        'solved': solved, 'posthoc_accepted': correction,
        'skill_loads': len(skill_events) if audit is not None else 'unknown',
        'skill_loads_by_role': skill_by_role if audit is not None else 'unknown',
        'stop_reason': token(state.get('stopReason')),
        'wall_clock_min': elapsed, 'wall_minutes': elapsed, **times, 'observable_tokens': observable,
        'usage_lower_bound': usage.get('lowerBound') if isinstance(usage.get('lowerBound'), bool) else 'unknown',
        'job_streams': job_streams, 'job_streams_coverage': job_streams_coverage}


def default_gates():
    paths = []
    for pattern in ('workbook-*/summary.json', 'runtime-diag-*/summary.json'):
        paths.extend(sorted((REPO / 'docs/gates').glob(pattern)))
    return sorted(set(paths))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directories', nargs='*', type=Path)
    parser.add_argument('--gate-summary', action='append', type=Path, default=[])
    parser.add_argument('--profile-dir', action='append', type=Path, default=[],
                        help='additional directory containing <runId>.profile.json files')
    parser.add_argument('--supply-gap-challenges', default='',
                        help='comma-separated challenges with confirmed external supply gaps (reported in actionable_solved without shrinking total denominator)')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        dump(self_test())
        return
    if not args.directories:
        parser.error('provide batch or run directories')
    supply_gaps = [c for c in args.supply_gap_challenges.split(',') if c.strip()]
    report = collect(args.directories, [*default_gates(), *args.gate_summary], args.profile_dir, supply_gaps)
    if args.output:
        dump(report, args.output)
    for row in report['runs']:
        print(json.dumps(row, ensure_ascii=False))
    dump({'groups': report['groups'], 'totals': report['totals'], 'skipped': report['skipped']})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        dump({'error': type(exc).__name__})
        sys.exit(1)
