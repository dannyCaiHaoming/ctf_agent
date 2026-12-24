"""Small offline helpers for structured evidence."""
import json
import os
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


class ParserEnvironmentError(RuntimeError):
    """解析環境故障；訊息就是固定碼。

    刻意不繼承 ValueError 或 OSError：呼叫端以那兩類判定「題目資料錯誤」，環境故障不可被當成題目損壞或 unknown。
    """


YAML_SCRIPT_TIMEOUT_S = 15
# 前置碼：只接受倉庫自己安裝、且版本等於宣告值的 yaml。Node 找不到倉庫套件時會繼續找上層目錄、NODE_PATH 與 HOME 下的
# 全域目錄，所以在載入之前先核對解析到的檔案；resolve() 不執行模組。每一步失敗都收斂成同一個封閉結果並以 0 結束，
# 非零結束碼因此只代表程序本身失敗。以 path.relative 判斷邊界，字串前綴會把相鄰的 yaml-evil 當成在目錄內。
YAML_PRELUDE = r'''
const loaded = (() => {
 try {
  const fs = require('node:fs'), path = require('node:path'), { createRequire } = require('node:module');
  const repo = __REPO_JSON__, manifest = path.join(repo, 'package.json');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { dependencies, devDependencies } = read(manifest), declared = { ...dependencies, ...devDependencies }.yaml;
  const root = fs.realpathSync(path.join(repo, 'node_modules', 'yaml'));
  const repoRequire = createRequire(manifest), entry = fs.realpathSync(repoRequire.resolve('yaml'));
  const inside = path.relative(root, entry);
  if (!inside || inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) return null;
  if (typeof declared !== 'string' || read(path.join(root, 'package.json')).version !== declared) return null;
  return { Y: repoRequire(entry) };
 } catch { return null; }
})();
if (!loaded) process.stdout.write('{"environment":"yaml_parser_unavailable"}');
else (Y => {
'''
YAML_POSTLUDE = '\n})(loaded.Y);\n'


def run_yaml_script(script, args=(), stdin=None, *, expect=()):
    """在 Node 執行內嵌腳本並回傳其 JSON 物件；腳本以 `Y` 取得已核對來源的 yaml 套件。

    環境故障一律拋 ParserEnvironmentError。`expect` 是輸出必須具備的鍵，缺少即視為輸出不符預期。
    """
    source = YAML_PRELUDE.replace('__REPO_JSON__', json.dumps(str(REPO))) + script + YAML_POSTLUDE
    env = {k: v for k, v in os.environ.items() if k not in ('NODE_PATH', 'NODE_OPTIONS')}
    try:
        result = subprocess.run(['node', '-e', source, *args], input=stdin, cwd=REPO, env=env,
                                capture_output=True, encoding='utf-8', timeout=YAML_SCRIPT_TIMEOUT_S)
        output = json.loads(result.stdout) if result.returncode == 0 else None
    except subprocess.TimeoutExpired:
        raise ParserEnvironmentError('node_timeout') from None
    except OSError:
        raise ParserEnvironmentError('node_unavailable') from None
    except ValueError:
        # 輸出不是 UTF-8 或不是 JSON。例外訊息可能帶有輸出片段，所以不保留原因鏈。
        raise ParserEnvironmentError('node_failed') from None
    if output == {'environment': 'yaml_parser_unavailable'}:
        raise ParserEnvironmentError('yaml_parser_unavailable')
    if not isinstance(output, dict) or any(key not in output for key in expect):
        raise ParserEnvironmentError('node_failed')
    return output


def require_yaml_parser():
    """在讀任何題目之前以空白文件試跑一次，使環境故障的回報不受題目內容與順序影響。"""
    run_yaml_script("Y.parse(''); process.stdout.write('{\"ready\":true}');", expect=('ready',))


def compose_structure(path):
    """Parse with the repository's pinned YAML package; the subprocess emits a whitelist only.

    Bad YAML or a shape that cannot be projected returns ok=False (challenge data); a broken parser
    environment raises ParserEnvironmentError instead of looking like bad data.

    Values of environment variables, command, entrypoint and build arguments never leave Node.
    Network topology leaves only as safe names, booleans and ambiguity flags (interpolation,
    unsafe names or shapes that cannot be judged). No compose command, Docker invocation or
    application code is executed.
    """
    script = r'''
const fs = require('node:fs');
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
    return run_yaml_script(script, (str(path),), expect=('ok', 'services', 'networks', 'networks_ambiguous'))
