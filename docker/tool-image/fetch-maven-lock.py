#!/usr/bin/env python3
"""Fetch a pinned Maven artifact set into an empty local repository, verifying every file's SHA-256.

Usage: fetch-maven-lock.py <lock-file> <destination-repository>

The lock file holds one `<sha256>  <path>` line per artifact (the `sha256sum -c` layout); <path> is relative to
Maven Central's maven2 root. Only https://repo1.maven.org/maven2 is ever contacted: every path is validated before
the request, redirects are refused, and a single mismatching byte aborts the whole run with a non-zero exit code, so
an unpinned or drifted download can never reach the build. Each artifact is written with the `_remote.repositories`
marker Maven itself writes for a download from `central`, so `mvn -o` resolves the directory exactly as it would
after an online build.

Only the Python standard library is used; the script runs inside the image builder stage.
"""
import hashlib
import http.client
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = 'https://repo1.maven.org/maven2'
HOST = 'repo1.maven.org'
# Maven coordinates and file names only: no empty, `.` or `..` segment can be spelled with this alphabet.
PATH_RE = re.compile(r'^[A-Za-z0-9._+-]+(?:/[A-Za-z0-9._+-]+)*$')
LINE_RE = re.compile(r'^([0-9a-f]{64})  (.+)$')
CHUNK = 1 << 20
# Maven Central occasionally drops a connection or returns a short body; a transport error and a checksum mismatch
# are both retried, while an HTTP answer below 500 (a redirect, a 404) is final.
ATTEMPTS = 8
MAX_BACKOFF_SECONDS = 30
TRACKING_HEADER = ('#NOTE: This is a Maven Resolver internal implementation file, '
                   'its format can be changed without prior notice.\n')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect could point at another host or scheme; the lock names exactly one immutable URL per artifact."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f'redirect refused: {newurl}', headers, fp)


def fail(message):
    print(f'fetch-maven-lock: {message}', file=sys.stderr)
    raise SystemExit(1)


def read_lock(path):
    """[(sha256, relative path)] in file order; every line must be a pinned artifact and no path may repeat."""
    try:
        with open(path, encoding='utf-8') as handle:
            lines = handle.read().splitlines()
    except OSError as error:
        fail(f'cannot read {path}: {error}')
    entries, seen = [], set()
    for number, line in enumerate(lines, 1):
        match = LINE_RE.match(line)
        if not match:
            fail(f'{path}:{number}: not a `<sha256>  <path>` line')
        digest, rel = match.group(1), match.group(2)
        if not PATH_RE.match(rel) or rel.startswith('/') or any(part in ('', '.', '..') for part in rel.split('/')):
            fail(f'{path}:{number}: refused path {rel!r}')
        if rel in seen:
            fail(f'{path}:{number}: duplicate path {rel}')
        seen.add(rel)
        entries.append((digest, rel))
    if not entries:
        fail(f'{path}: no artifacts')
    return entries


def fetch(digest, rel, root, opener):
    url = f'{BASE}/{rel}'
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'https' or parts.netloc != HOST:
        fail(f'refused URL {url}')
    target = os.path.join(root, rel)
    if not os.path.realpath(target).startswith(os.path.realpath(root) + os.sep):
        fail(f'refused destination for {rel}')
    os.makedirs(os.path.dirname(target), exist_ok=True)
    partial = target + '.part'
    last = None
    for attempt in range(1, ATTEMPTS + 1):
        hasher = hashlib.sha256()
        size = 0
        try:
            with opener.open(url, timeout=120) as response, open(partial, 'wb') as out:
                while True:
                    chunk = response.read(CHUNK)
                    if not chunk:
                        break
                    hasher.update(chunk)
                    out.write(chunk)
                    size += len(chunk)
        except urllib.error.HTTPError as error:
            if os.path.exists(partial):
                os.remove(partial)
            # A redirect or a 4xx is an answer about this exact URL, not a hiccup: never retry it.
            if error.code < 500:
                fail(f'{rel}: {error}')
            last = error
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            if os.path.exists(partial):
                os.remove(partial)
            last = error
        else:
            if hasher.hexdigest() == digest:
                os.replace(partial, target)
                return target
            # A truncated or substituted body is indistinguishable from a transport hiccup here, so it is retried
            # like one; real drift keeps mismatching and still fails the build.
            os.remove(partial)
            last = f'sha256 mismatch after {size} bytes (expected {digest}, got {hasher.hexdigest()})'
        if attempt < ATTEMPTS:
            time.sleep(min(MAX_BACKOFF_SECONDS, 3 * attempt))
    fail(f'{rel}: {last}')


def write_tracking(root, files):
    """The `_remote.repositories` marker per directory, so an offline build sees the artifacts as central downloads."""
    by_dir = {}
    for path in files:
        by_dir.setdefault(os.path.dirname(path), []).append(os.path.basename(path))
    for directory, names in by_dir.items():
        with open(os.path.join(directory, '_remote.repositories'), 'w', encoding='utf-8') as handle:
            handle.write(TRACKING_HEADER)
            for name in sorted(names):
                handle.write(f'{name}>central=\n')


def main(argv):
    if len(argv) != 3:
        fail('usage: fetch-maven-lock.py <lock-file> <destination-repository>')
    entries = read_lock(argv[1])
    root = argv[2]
    os.makedirs(root, exist_ok=True)
    opener = urllib.request.build_opener(NoRedirect())
    files = [fetch(digest, rel, root, opener) for digest, rel in entries]
    write_tracking(root, files)
    print(f'fetched and verified {len(files)} artifacts into {root}')


if __name__ == '__main__':
    main(sys.argv)
