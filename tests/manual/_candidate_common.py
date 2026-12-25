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
# 信任根是 node_modules 的實際路徑，不是 yaml 的：整個 node_modules 可以是連結（worktree），但若由 yaml 自己的連結決定
# 根目錄，任何外部套件都會「在自己的目錄內」。package.json 先確認位置才讀，resolve() 也會讀它，所以排在確認之後。
YAML_PRELUDE = r'''
const loaded = (() => {
 try {
  const fs = require('node:fs'), path = require('node:path'), { createRequire } = require('node:module');
  const repo = __REPO_JSON__, manifest = path.join(repo, 'package.json');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { dependencies, devDependencies } = read(manifest), declared = { ...dependencies, ...devDependencies }.yaml;
  const home = path.join(fs.realpathSync(path.join(repo, 'node_modules')), 'yaml');
  if (fs.realpathSync(path.join(repo, 'node_modules', 'yaml')) !== home) return null;
  const inside = file => {
   const real = fs.realpathSync(file), rel = path.relative(home, real);
   return !rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? null : real;
  };
  const own = inside(path.join(home, 'package.json'));
  if (!own || typeof declared !== 'string' || read(own).version !== declared) return null;
  const repoRequire = createRequire(manifest), entry = inside(repoRequire.resolve('yaml'));
  return entry && { Y: repoRequire(entry) };
 } catch { return null; }
})();
if (!loaded) process.stdout.write('{"environment":"yaml_parser_unavailable"}');
else (Y => {
'''
YAML_POSTLUDE = '\n})(loaded.Y);\n'


def run_yaml_script(script, args=(), stdin=None, *, validate):
    """在 Node 執行內嵌腳本並回傳其 JSON 物件；腳本以 `Y` 取得已核對來源的 yaml 套件。

    環境故障一律拋 ParserEnvironmentError。`validate(output) -> bool` 判斷輸出是否在該腳本的封閉值域內；回傳假值或
    自己拋出例外都視為輸出不符預期，且不附輸出內容。它是必填的：預設放行會讓新的呼叫端漏掉檢查而不自知。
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
    try:
        accepted = isinstance(output, dict) and validate(output)
    except Exception:
        accepted = False
    if not accepted:
        raise ParserEnvironmentError('node_failed')
    return output


# 輸出值域的檢查。型別用 type() 判斷：isinstance() 會把 True 當成 1，也就是合法的埠。
def has_keys(value, keys):
    """恰為這些鍵的物件；多出的鍵也拒絕，否則未審查的欄位可以離開 Node。"""
    return type(value) is dict and set(value) == set(keys)


def is_list_of(value, check):
    return type(value) is list and all(check(item) for item in value)


def _is_bool(value):
    return type(value) is bool


def _is_safe(value):
    return type(value) is str and re.fullmatch(r'[A-Za-z0-9_./:@+\-]+', value) is not None


def _is_safe_name(value):
    return type(value) is str and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.\-]*', value) is not None


def _is_ready(output):
    return has_keys(output, ('ready',)) and output['ready'] is True


def _is_service(value):
    return (has_keys(value, ('name', 'ports', 'environment_names', 'image', 'build_present', 'shares_network',
                             'network_mode', 'network_mode_target', 'networks', 'networks_ambiguous'))
            and all(value[key] is None or _is_safe(value[key]) for key in ('name', 'image'))
            and is_list_of(value['ports'], lambda port: type(port) is int and 1 <= port <= 65535)
            and is_list_of(value['environment_names'], _is_safe)
            and all(_is_bool(value[key]) for key in ('build_present', 'shares_network', 'networks_ambiguous'))
            and value['network_mode'] in (None, 'service', 'other')
            and (value['network_mode_target'] is None or _is_safe_name(value['network_mode_target']))
            and (value['networks'] is None or is_list_of(value['networks'], _is_safe_name)))


def _is_network(value):
    keys = ('external', 'internal', 'has_ipam', 'ambiguous')
    return has_keys(value, keys) and all(_is_bool(value[key]) for key in keys)


def _is_compose_structure(output):
    return (has_keys(output, ('ok', 'services', 'networks', 'networks_ambiguous'))
            and _is_bool(output['ok']) and _is_bool(output['networks_ambiguous'])
            and is_list_of(output['services'], _is_service) and output['ok'] is bool(output['services'])
            and type(output['networks']) is dict
            and all(_is_safe_name(name) and _is_network(network) for name, network in output['networks'].items()))


def require_yaml_parser():
    """在讀任何題目之前以空白文件試跑一次，使環境故障的回報不受題目內容與順序影響。"""
    run_yaml_script("Y.parse(''); process.stdout.write('{\"ready\":true}');", validate=_is_ready)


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
    return run_yaml_script(script, (str(path),), validate=_is_compose_structure)
