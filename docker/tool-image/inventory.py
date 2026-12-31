#!/usr/bin/env python3
"""Write the tool inventory as JSON: capability, entry, version line, architecture and status.

Run at image build time. Status is `installed` when the entry answers its version probe, `missing`
when it does not, and `needs_build` for the maintained NEEDS_BUILD list (the image currently targets x86_64). `tested` is never set
here: only a job-level check (tests/manual/tool-image-check.mts) can show that a capability works.

Optional non-x86 QEMU user-mode emulators are reported apart from `tools`, in `qemu_user_emulators`, as three
separate facts: `available` means only that the entry passed the strict `--version` probe; `bundled_sysroot` is
null because only the x86_64 and i386 cross sysroots are preinstalled; `runtime_verified` is false because no
foreign program was run or debugged. An image built before this field existed does not have it.
"""
import json
import os
import platform
import re
import subprocess

PY = '/opt/ctf-venv/bin/python3'

# (capability, entry, version probe argv)
TOOLS = [
    ('general', 'python3', [PY, '--version']),
    ('general', 'node', ['node', '--version']),
    ('general', 'npm', ['npm', '--version']),
    ('general', 'git', ['git', '--version']),
    ('general', 'sqlite3', ['sqlite3', '--version']),
    ('general', 'rg', ['rg', '--version']),
    ('general', 'openssl', ['openssl', 'version']),
    ('general', 'jq', ['jq', '--version']),
    ('general', 'file', ['file', '--version']),
    ('general', 'xxd', ['xxd', '-v']),
    ('general', '7z', ['7z', 'i']),
    ('general', 'curl', ['curl', '--version']),
    ('general', 'socat', ['socat', '-V']),
    ('compile', 'gcc', ['gcc', '--version']),
    ('compile', 'g++', ['g++', '--version']),
    ('compile', 'go', ['go', 'version']),
    ('compile', 'rustc', ['rustc', '--version']),
    ('compile', 'cargo', ['cargo', '--version']),
    ('web', 'python3: requests, bs4, lxml', [PY, '-c', 'import requests, bs4, lxml; print(requests.__version__)']),
    ('web', 'python3: pyjwt, itsdangerous, pyyaml, msgpack, protobuf, cryptography',
     [PY, '-c', 'import jwt, itsdangerous, yaml, msgpack, google.protobuf, cryptography; print(jwt.__version__, yaml.__version__, cryptography.__version__)']),
    ('web', 'php', ['php', '--version']),
    ('web', 'java', ['java', '-version']),
    ('web', 'mvn', ['mvn', '--version']),
    ('web', 'cfr', ['cfr', '--version']),
    ('web', 'jadx', ['jadx', '--version']),
    ('web', 'ysoserial', ['ysoserial', '--version']),
    ('web', 'marshalsec', ['marshalsec', '--version']),
    ('web', 'serialization-dumper', ['serialization-dumper', '--version']),
    ('web', 'phpggc', ['phpggc', '--version']),
    ('crypto', 'python3: sympy, gmpy2, z3', [PY, '-c', 'import sympy, gmpy2, z3; print(sympy.__version__)']),
    ('crypto', 'python3: Crypto (pycryptodome)', [PY, '-c', 'import Crypto; print(Crypto.__version__)']),
    ('crypto', 'gp', ['gp', '--version-short']),
    ('misc', 'exiftool', ['exiftool', '-ver']),
    ('misc', 'binwalk', ['binwalk', '--help']),
    ('misc', 'foremost', ['foremost', '-V']),
    ('misc', 'steghide', ['steghide', '--version']),
    ('misc', 'pngcheck', ['pngcheck', '-h']),
    ('misc', 'fls (sleuthkit)', ['fls', '-V']),
    ('misc', 'python3: PIL', [PY, '-c', 'import PIL; print(PIL.__version__)']),
    ('pwn-reverse', 'gdb-multiarch', ['gdb-multiarch', '--version']),
    ('pwn-reverse', 'qemu-x86_64', ['qemu-x86_64', '--version']),
    ('pwn-reverse', 'qemu-i386', ['qemu-i386', '--version']),
    ('pwn-reverse', 'x86_64-linux-gnu-gcc', ['x86_64-linux-gnu-gcc', '--version']),
    ('pwn-reverse', 'i686-linux-gnu-gcc', ['i686-linux-gnu-gcc', '--version']),
    ('pwn-reverse', 'objdump', ['objdump', '--version']),
    ('pwn-reverse', 'r2', ['r2', '-v']),
    # pwntools also installs a `checksec` earlier on PATH; the Ubuntu tool stays reachable by its full path.
    ('pwn-reverse', '/usr/bin/checksec', ['/usr/bin/checksec', '--version']),
    ('pwn-reverse', 'checksec (pwntools, first on PATH)', ['checksec', '--help']),
    ('pwn-reverse', 'patchelf', ['patchelf', '--version']),
    ('pwn-reverse', 'strace', ['strace', '-V']),
    ('pwn-reverse', 'ltrace', ['ltrace', '-V']),
    ('pwn-reverse', 'python3: pwntools', [PY, '-c', 'import pwn, importlib.metadata; print(importlib.metadata.version("pwntools"))']),
    ('mobile', 'apktool', ['apktool', '--version']),
]
NEEDS_BUILD = [('pwn-reverse', 'ghidra'), ('mobile', 'dex2jar'), ('mobile', 'smali'), ('crypto', 'sagemath')]
# Optional (arch, entry, version probe argv), ordered by entry; an absent one is not a `missing` tool.
OPTIONAL_QEMU_USER_EMULATORS = (
    ('aarch64', 'qemu-aarch64', ('qemu-aarch64', '--version')),
    ('arm', 'qemu-arm', ('qemu-arm', '--version')),
    ('mips', 'qemu-mips', ('qemu-mips', '--version')),
    ('mipsel', 'qemu-mipsel', ('qemu-mipsel', '--version')),
    ('riscv64', 'qemu-riscv64', ('qemu-riscv64', '--version')),
)
SYSROOTS = {'x86_64': '/usr/x86_64-linux-gnu', 'i386': '/usr/i686-linux-gnu'}
USAGE = {
    'java_versions': 'Default java/javac is listed in java; use <java_homes[ver]>/bin/javac|java or `--release 8|17` to match target bytecode.',
    'java_decompile': 'Decompile .class/.jar with `cfr <jar> --outputdir work/<dir>` or `jadx -d work/<dir> <jar>` inside work/.',
    'maven_offline': 'When /opt/ctf-deps/maven and global Maven settings.xml are mounted, run `mvn -o`; otherwise pass classpath jars with `javac -cp`.',
    'qemu_user': ('qemu_user_emulators lists optional non-x86 user-mode emulators. available: the entry passed a strict '
                  '--version probe, nothing more. bundled_sysroot: null, because only the x86_64 and i386 cross sysroots '
                  'are preinstalled. runtime_verified: false, because running or debugging a foreign program was not checked.'),
    'deser_tools': ('Offline payload generators in --network none container: `ysoserial` and `marshalsec` default to '
                    'JDK 8 (override via YSOSERIAL_JAVA/MARSHALSEC_JAVA); `marshalsec` is for offline serialization '
                    'only (no inbound LDAP/RMI listener). `serialization-dumper` inspects/rebuilds Java streams. '
                    '`phpggc` enables phar.readonly=0 for `-p phar`. Write outputs to work/ and send via ctf_http_request body_path.'),
}
# The optional summary line is added only while the whole summary stays under this many UTF-16 code units (JS `.length`).
SUMMARY_LIMIT = 1500


def probe(argv, run_fn=None):
    try:
        done = (run_fn or subprocess.run)(argv, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    # A Python import must succeed; other tools may exit non-zero on a help or version flag but must not be missing.
    if (argv[0] == PY and done.returncode != 0) or done.returncode in (126, 127):
        return None
    text = (done.stdout or done.stderr).strip()
    return text.splitlines()[0][:160] if text else ''


def probe_strict(argv, run_fn=None):
    """Version line of argv[0], or None unless it exits 0 and its first non-empty stdout line is its own version line."""
    try:
        done = (run_fn or subprocess.run)(list(argv), capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired, UnicodeDecodeError):
        return None
    if type(done.returncode) is not int or done.returncode != 0:
        return None
    line = next((text for text in (done.stdout or '').splitlines() if text.strip()), '')
    # Match the whole line before truncating: a cut at 160 could otherwise turn a malformed version into a valid one.
    pattern = rf'(?:{re.escape(argv[0])}|QEMU emulator)\s+version\s+\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?(?=[\s(]|$)'
    return line[:160] if re.match(pattern, line) else None


def probe_optional_qemu_emulators(emulators=OPTIONAL_QEMU_USER_EMULATORS, strict_probe_fn=None):
    unique = {}
    for arch, entry, argv in sorted(emulators, key=lambda item: item[1]):
        unique.setdefault(entry, (arch, argv))
    found = []
    for entry, (arch, argv) in unique.items():
        line = (strict_probe_fn or probe_strict)(argv)
        available = isinstance(line, str) and bool(line.strip())
        found.append({'arch': arch, 'entry': entry, 'available': available, 'version': line if available else None,
                      'bundled_sysroot': None, 'runtime_verified': False})
    return found


def probe_java_homes(root='/usr/lib/jvm', probe_fn=None):
    homes = {}
    if not os.path.isdir(root):
        return homes
    found = []
    for name in os.listdir(root):
        m = re.fullmatch(r'java-(\d+)-openjdk-.*', name)
        path = os.path.join(root, name)
        if m and os.path.isdir(path) and not os.path.islink(path) and (probe_fn or probe)([os.path.join(path, 'bin', 'java'), '-version']) is not None:
            found.append((int(m.group(1)), path))
    for ver, path in sorted(found):
        homes[str(ver)] = path
    return homes


def compact_summary(tools, java_homes, qemu_user_emulators=()):
    installed = {t['entry']: (t.get('version') or '') for t in tools if t['status'] == 'installed'}
    missing = [t['entry'] for t in tools if t['status'] != 'installed']
    short_ver = lambda k: (installed[k].split()[0] if k in installed and installed[k] else k) if k in installed else None
    java_ver = re.search(r'"([^"]+)"', installed.get('java', ''))
    java_str = java_ver.group(1) if java_ver else ('yes' if 'java' in installed else 'none')
    homes_str = ', '.join(f'{v}={p}' for v, p in java_homes.items()) or 'none'
    java_tools = ', '.join(k for k in ('mvn', 'cfr', 'jadx', 'ysoserial', 'marshalsec', 'serialization-dumper') if k in installed) or 'none'
    php_m = re.search(r'PHP\s+([^\s]+)', installed.get('php', ''))
    php_str = php_m.group(1) if php_m else ('installed' if 'php' in installed else 'missing')
    if 'phpggc' in installed:
        php_str += ' (phpggc)'
    node_str = installed.get('node', 'missing') if 'node' in installed else 'missing'
    npm_str = f"npm {short_ver('npm')}" if 'npm' in installed else 'npm missing'
    py_items = []
    for key in ('python3: requests, bs4, lxml',
                'python3: pyjwt, itsdangerous, pyyaml, msgpack, protobuf, cryptography',
                'python3: sympy, gmpy2, z3', 'python3: Crypto (pycryptodome)'):
        if key in installed:
            py_items.append(key.split(': ', 1)[1])
    cli_items = [k for k in ('git', 'sqlite3', 'rg', 'openssl', 'jq', 'file', 'xxd', 'curl', 'socat', '7z') if k in installed]
    comp_items = [k for k in ('gcc', 'g++', 'go', 'rustc', 'cargo') if k in installed]
    other_items = [k for k in ('r2', 'gdb-multiarch', 'qemu-x86_64', 'qemu-i386', 'python3: pwntools',
                               'binwalk', 'exiftool', 'foremost', 'steghide', 'apktool') if k in installed]
    summary = '\n'.join([
        f"Java: default={java_str}; homes=[{homes_str}]; tools=[{java_tools}]",
        f"Web runtimes: php={php_str}; node={node_str} ({npm_str}); python=[{'; '.join(py_items) or 'none'}]",
        f"CLI/files: {', '.join(cli_items) or 'none'}",
        f"Compiled/other: {', '.join(comp_items) or 'none'} | {', '.join(other_items) or 'none'}",
        f"Not installed: {', '.join(missing) or 'none'}",
    ])
    optional = sorted(item['entry'] for item in qemu_user_emulators if item['available'])
    if not optional:
        return summary
    candidate = f"{summary}\nOptional qemu-user (no bundled sysroot, unverified): {', '.join(optional)}"
    # Drop the whole line rather than cut it: the details stay in qemu_user_emulators.
    return candidate if len(candidate.encode('utf-16-le')) // 2 < SUMMARY_LIMIT else summary


def collect_inventory(*, run_fn=None, probe_fn=None, strict_probe_fn=None, java_homes_fn=None,
                      platform_machine=None, jvm_root='/usr/lib/jvm'):
    """The whole inventory. The arguments replace the external calls in tests; java_homes_fn takes (root, probe_fn)."""
    probe_fn = probe_fn or (lambda argv: probe(argv, run_fn))
    strict_probe_fn = strict_probe_fn or (lambda argv: probe_strict(argv, run_fn))
    tools = []
    for capability, entry, argv in TOOLS:
        line = probe_fn(argv)
        tools.append({'capability': capability, 'entry': entry, 'version': line,
                      'status': 'missing' if line is None else 'installed'})
    tools += [{'capability': c, 'entry': e, 'version': None, 'status': 'needs_build'} for c, e in NEEDS_BUILD]
    java_homes = (java_homes_fn or probe_java_homes)(jvm_root, probe_fn)
    qemu_user_emulators = probe_optional_qemu_emulators(strict_probe_fn=strict_probe_fn)
    return {
        'arch': platform.machine() if platform_machine is None else platform_machine,
        'offline': 'Tools run without network access; no package can be installed while solving.',
        'java_homes': java_homes,
        'usage': USAGE,
        'rust_crates': ('Third-party crates are only those in /opt/ctf-crates, usable offline by any project. '
                        'The directory exists only when the crates.io packages pinned by a challenge Cargo.lock '
                        'were fetched and verified before the run; without it, only the standard library is '
                        'available. Other crates, other versions and git dependencies are unavailable.'),
        'x86': {'run': 'qemu-x86_64 -L <sysroot> <program> (qemu-i386 for 32-bit)',
                'debug': 'qemu-x86_64 -g <port> ... with gdb-multiarch', 'sysroots': SYSROOTS},
        'qemu_user_emulators': qemu_user_emulators,
        'summary': compact_summary(tools, java_homes, qemu_user_emulators),
        'tools': tools,
    }


def main():
    print(json.dumps(collect_inventory(), indent=1, ensure_ascii=False))


if __name__ == '__main__':
    main()
