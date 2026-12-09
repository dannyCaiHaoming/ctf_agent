#!/usr/bin/env python3
"""Write the tool inventory as JSON: capability, entry, version line, architecture and status.

Run at image build time. Status is `installed` when the entry answers its version probe, `missing`
when it does not, and `needs_build` for the maintained NEEDS_BUILD list (the image currently targets x86_64). `tested` is never set
here: only a job-level check (tests/manual/tool-image-check.mts) can show that a capability works.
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
SYSROOTS = {'x86_64': '/usr/x86_64-linux-gnu', 'i386': '/usr/i686-linux-gnu'}
USAGE = {
    'java_versions': 'Default java/javac is listed in java; use <java_homes[ver]>/bin/javac|java or `--release 8|17` to match target bytecode.',
    'java_decompile': 'Decompile .class/.jar with `cfr <jar> --outputdir work/<dir>` or `jadx -d work/<dir> <jar>` inside work/.',
    'maven_offline': 'When /opt/ctf-deps/maven and global Maven settings.xml are mounted, run `mvn -o`; otherwise pass classpath jars with `javac -cp`.',
}


def probe(argv):
    try:
        done = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    # A Python import must succeed; other tools may exit non-zero on a help or version flag but must not be missing.
    if (argv[0] == PY and done.returncode != 0) or done.returncode in (126, 127):
        return None
    text = (done.stdout or done.stderr).strip()
    return text.splitlines()[0][:160] if text else ''


def probe_java_homes():
    homes = {}
    root = '/usr/lib/jvm'
    if not os.path.isdir(root):
        return homes
    found = []
    for name in os.listdir(root):
        m = re.fullmatch(r'java-(\d+)-openjdk-.*', name)
        path = os.path.join(root, name)
        if m and os.path.isdir(path) and not os.path.islink(path) and probe([os.path.join(path, 'bin', 'java'), '-version']) is not None:
            found.append((int(m.group(1)), path))
    for ver, path in sorted(found):
        homes[str(ver)] = path
    return homes


def compact_summary(tools, java_homes):
    installed = {t['entry']: (t.get('version') or '') for t in tools if t['status'] == 'installed'}
    missing = [t['entry'] for t in tools if t['status'] != 'installed']
    short_ver = lambda k: (installed[k].split()[0] if k in installed and installed[k] else k) if k in installed else None
    java_ver = re.search(r'"([^"]+)"', installed.get('java', ''))
    java_str = java_ver.group(1) if java_ver else ('yes' if 'java' in installed else 'none')
    homes_str = ', '.join(f'{v}={p}' for v, p in java_homes.items()) or 'none'
    java_tools = ', '.join(k for k in ('mvn', 'cfr', 'jadx') if k in installed) or 'none'
    php_m = re.search(r'PHP\s+([^\s]+)', installed.get('php', ''))
    php_str = php_m.group(1) if php_m else ('installed' if 'php' in installed else 'missing')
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
    return '\n'.join([
        f"Java: default={java_str}; homes=[{homes_str}]; tools=[{java_tools}]",
        f"Web runtimes: php={php_str}; node={node_str} ({npm_str}); python=[{'; '.join(py_items) or 'none'}]",
        f"CLI/files: {', '.join(cli_items) or 'none'}",
        f"Compiled/other: {', '.join(comp_items) or 'none'} | {', '.join(other_items) or 'none'}",
        f"Not installed: {', '.join(missing) or 'none'}",
    ])


def main():
    tools = []
    for capability, entry, argv in TOOLS:
        line = probe(argv)
        tools.append({'capability': capability, 'entry': entry, 'version': line,
                      'status': 'missing' if line is None else 'installed'})
    tools += [{'capability': c, 'entry': e, 'version': None, 'status': 'needs_build'} for c, e in NEEDS_BUILD]
    java_homes = probe_java_homes()
    print(json.dumps({
        'arch': platform.machine(),
        'offline': 'Tools run without network access; no package can be installed while solving.',
        'java_homes': java_homes,
        'usage': USAGE,
        'rust_crates': ('Third-party crates are only those in /opt/ctf-crates, usable offline by any project. '
                        'The directory exists only when the crates.io packages pinned by a challenge Cargo.lock '
                        'were fetched and verified before the run; without it, only the standard library is '
                        'available. Other crates, other versions and git dependencies are unavailable.'),
        'x86': {'run': 'qemu-x86_64 -L <sysroot> <program> (qemu-i386 for 32-bit)',
                'debug': 'qemu-x86_64 -g <port> ... with gdb-multiarch', 'sysroots': SYSROOTS},
        'summary': compact_summary(tools, java_homes),
        'tools': tools,
    }, indent=1, ensure_ascii=False))


if __name__ == '__main__':
    main()
