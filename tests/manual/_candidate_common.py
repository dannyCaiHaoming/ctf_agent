"""Small offline helpers for structured evidence."""
import json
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
