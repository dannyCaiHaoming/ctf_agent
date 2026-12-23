"""Small offline helpers for structured evidence."""
import json
from math import isfinite
from pathlib import Path
import re
import subprocess

REPO = Path(__file__).resolve().parents[2]
GATE = REPO / 'docs/gates/candidate-baseline-20261119'


def token(value, default='unknown'):
    return value if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_./:@+\-]+', value) else default


def key_of(name):
    return re.sub(r'^(?:alibabactf-)?\d{4}-web-', '', name, flags=re.I)


def read_json(path):
    return json.loads(Path(path).read_text())


def dump(value, path=None):
    text = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    # All output records are metadata. A content-shaped value must never escape.
    if re.search(r'flag\{(?!synthetic)', text, re.I):
        raise ValueError('unsafe_output')
    if path is None:
        print(text, end='')
    else:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(0o644)


def is_number(value):
    return type(value) in (int, float) and isfinite(value)


PROGRESS_ROUTES = ('continue', 'redirect', 'stop_and_report')
HOST_STOP_REASONS = ('deadline', 'budget', 'completed', 'error')


def audit_seq(event):
    seq = event.get('seq')
    return seq if type(seq) is int and seq > 0 else None


def audit_event_ref(event, role, **category):
    at = event.get('at')
    return {'seq': audit_seq(event), 'at': at if is_number(at) else None, 'role': role, **category}


def first_critic_note(events, dispatch):
    call_id = dispatch['detail'].get('callID')
    if not isinstance(call_id, str) or not call_id:
        return None
    parent = dispatch['sessionID']
    later = [event for event in events if event['seq'] > dispatch['seq']]
    # The host binds the native child to the parent's exact dispatch call.
    binds = [event for event in later if event.get('op') == 'bind'
             and event.get('role') == 'recovery-critic'
             and (event.get('detail') or {}).get('via') == 'dispatch'
             and event['detail'].get('sdkParentID') == parent
             and event['detail'].get('callID') == call_id]
    if len(binds) != 1:
        return None
    bind = binds[0]
    child = bind.get('sessionID')
    if not isinstance(child, str) or not child or child == parent:
        return None
    for event in later:
        if event['seq'] <= bind['seq']:
            continue
        detail = event.get('detail') or {}
        if (event.get('op') == 'dispatch.resume' and event.get('sessionID') == parent
                and detail.get('taskId') == child):
            break
        if (event.get('op') == 'progress.note' and event.get('sessionID') == child
                and event.get('role') == 'recovery-critic'):
            route = detail.get('route')
            return audit_event_ref(event, 'recovery-critic', route=route if route in PROGRESS_ROUTES else None)
    return None


def stop_attribution(audit, root_session_id, root_expires_at):
    accepted = [a for a in (audit or []) if a.get('allow') is True]
    stops = [a for a in accepted if a.get('op') == 'stop_marked']
    stop_marked = None
    if len(stops) == 1:
        reason = (stops[0].get('detail') or {}).get('reason')
        stop_marked = audit_event_ref(stops[0], 'host', reason=reason if reason in HOST_STOP_REASONS else None)
    stop_seq = stop_marked['seq'] if stop_marked else None
    events = sorted((a for a in accepted if audit_seq(a) is not None
                     and (stop_seq is None or a['seq'] < stop_seq)), key=lambda a: a['seq'])

    critic_dispatch = critic_note = final_note = None
    if isinstance(root_session_id, str) and root_session_id:
        root_events = [a for a in events if a.get('sessionID') == root_session_id
                       and a.get('role') == 'coordinator']
        dispatch = next((a for a in root_events if a.get('op') == 'dispatch.register'
                         and (a.get('detail') or {}).get('role') == 'recovery-critic'), None)
        if dispatch is not None:
            critic_dispatch = audit_event_ref(dispatch, 'recovery-critic')
            critic_note = first_critic_note(events, dispatch)

        # A later Coordinator note can supersede a stop even when the wall clock went backwards.
        last_note = next((a for a in reversed(root_events) if a.get('op') == 'progress.note'), None)
        if last_note is not None and (last_note.get('detail') or {}).get('route') == 'stop_and_report':
            final_note = audit_event_ref(last_note, 'coordinator', route='stop_and_report')

    # G §4.7: host-computed, never the model's own account. The final stop note names no challenge, so every challenge whose
    # last target.unreachable event before the note is `established` counts (exact when the run has one challenge).
    unreachable = None
    if final_note is not None:
        latest = {}
        for a in events:
            detail = a.get('detail') or {}
            if a.get('op') == 'target.unreachable' and a['seq'] < final_note['seq'] and detail.get('state') in ('established', 'cleared'):
                latest[detail.get('challenge') or a.get('challengeId')] = a
        standing = {k: v for k, v in latest.items() if (v.get('detail') or {}).get('state') == 'established'}
        if standing:
            newest = max(standing.values(), key=lambda a: a['seq'])
            unreachable = audit_event_ref(newest, 'host', challenges=sorted(str(k) for k in standing))

    final_at = final_note['at'] if final_note else None
    # Dispatch and recommendation are separate evidence. Neither proves Coordinator adoption.
    return {
        'critic_first_dispatch': critic_dispatch,
        'critic_first_note': critic_note,
        'critic_first_route': critic_note['route'] if critic_note else None,
        'final_coordinator_stop_note': final_note,
        'remaining_at_final_stop_note_min': round((root_expires_at - final_at) / 60000, 2)
        if is_number(root_expires_at) and final_at is not None else None,
        'stop_marked': stop_marked,
        'target_unreachable': unreachable,
    }


def compose_structure(path):
    """Parse with the already-installed YAML package; subprocess emits a whitelist only.

    Values of environment variables, command, entrypoint and build arguments never leave Node.
    Network topology leaves only as safe names, booleans and ambiguity flags (interpolation,
    unsafe names or shapes that cannot be judged). No compose command, Docker invocation or
    application code is executed.
    """
    script = r'''
const fs = require('node:fs'), Y = require('yaml');
try {
 const doc = Y.parse(fs.readFileSync(process.argv[1], 'utf8'));
 const safe = x => typeof x === 'string' && /^[A-Za-z0-9_./:@+\-]+$/.test(x) ? x : null;
 const safeName = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.\-]*$/.test(x) ? x : null;
 const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
 const interp = x => typeof x === 'string' ? x.includes('${') || /\$[A-Za-z_]/.test(x)
   : Array.isArray(x) ? x.some(interp) : isObj(x) ? Object.entries(x).some(([k, v]) => interp(k) || interp(v)) : false;
 const flag = v => v === undefined || v === null ? false : typeof v === 'boolean' ? v : null;
 const port = p => { const n = typeof p === 'object' ? p.target : String(p).split(':').at(-1).split('/')[0];
   return /^\d+$/.test(String(n)) && Number(n)>0 && Number(n)<65536 ? Number(n) : null; };
 let networksAmbiguous = false;
 const networks = {};
 if (doc.networks !== undefined && doc.networks !== null) {
   if (!isObj(doc.networks)) networksAmbiguous = true;
   else for (const [name, def] of Object.entries(doc.networks)) {
     if (!safeName(name)) { networksAmbiguous = true; continue; }
     if (def === null || def === undefined) { networks[name] = {external:false, internal:false, has_ipam:false, ambiguous:false}; continue; }
     if (!isObj(def)) { networks[name] = {external:false, internal:false, has_ipam:false, ambiguous:true}; continue; }
     const ext = isObj(def.external) ? true : flag(def.external), internal = flag(def.internal);
     networks[name] = {external: ext === true, internal: internal === true,
       has_ipam: def.ipam !== undefined && def.ipam !== null,
       ambiguous: ext === null || internal === null || interp(def)};
   }
 }
 const serviceNetworks = s => {
   const n = s.networks;
   if (n === undefined) return {networks: null, networks_ambiguous: false};
   if (Array.isArray(n)) {
     const names = n.map(safeName);
     return {networks: names.filter(Boolean), networks_ambiguous: names.some(x => !x) || interp(n)};
   }
   if (isObj(n)) {
     const names = Object.keys(n).map(safeName);
     const pinned = Object.values(n).some(v => isObj(v) && (v.ipv4_address !== undefined || v.ipv6_address !== undefined));
     const shapes = Object.values(n).every(v => v === null || isObj(v));
     return {networks: names.filter(Boolean), networks_ambiguous: names.some(x => !x) || interp(n) || pinned || !shapes};
   }
   return {networks: [], networks_ambiguous: true};
 };
 const networkMode = s => {
   const m = s.network_mode;
   if (m === undefined || m === null) return {network_mode: null, network_mode_target: null};
   if (typeof m === 'string' && m.startsWith('service:')) {
     const target = m.slice('service:'.length);
     return {network_mode: 'service', network_mode_target: interp(target) ? null : safeName(target)};
   }
   return {network_mode: 'other', network_mode_target: null};
 };
 const services = Object.entries(doc.services || {}).map(([name,s]) => ({name:safe(name),
   ports:[...(s.expose||[]),...(s.ports||[])].map(port).filter(x=>x!==null),
   environment_names:(Array.isArray(s.environment)?s.environment.map(x=>String(x).split('=')[0]):Object.keys(s.environment||{})).map(safe).filter(Boolean),
   image:safe(s.image), build_present:!!s.build,
   shares_network:typeof s.network_mode==='string'&&s.network_mode.startsWith('service:'),
   ...networkMode(s || {}), ...serviceNetworks(s || {})}));
 process.stdout.write(JSON.stringify({ok:services.length>0,services,networks,networks_ambiguous:networksAmbiguous}));
} catch { process.stdout.write(JSON.stringify({ok:false,services:[],networks:{},networks_ambiguous:true})); }
'''
    result = subprocess.run(['node', '-e', script, str(path)], cwd=REPO,
                            capture_output=True, text=True, timeout=15)
    if result.returncode:
        return {'ok': False, 'services': [], 'networks': {}, 'networks_ambiguous': True,
                'reason': 'yaml_parser_unavailable'}
    return json.loads(result.stdout)
