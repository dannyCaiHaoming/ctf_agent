# Solver tool image (candidate). Design: docs/superpowers/specs/2026-11-21-design-v1-tool-image-and-architecture.md
# One RUN per capability layer so `docker history` shows each layer's size.
# Ubuntu ports (arm64) does not apply apt snapshots, so versions are pinned by the base digest plus the
# installed-package manifest written to /opt/ctf-tools/packages.txt, not by a package snapshot.
FROM ubuntu:24.04@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
ARG APT="apt-get install -y --no-install-recommends"

# General execution: Python, Node, shell, text, archive and encoding tools.
RUN apt-get update && $APT python3 python3-venv python3-pip python3-dev nodejs file xxd binutils unzip \
      p7zip-full zstd xz-utils bzip2 jq ca-certificates curl procps util-linux netcat-openbsd socat \
    && rm -rf /var/lib/apt/lists/*

# Compilers: C/C++ and Go, used offline with their standard libraries only.
RUN apt-get update && $APT build-essential golang-go && rm -rf /var/lib/apt/lists/*

# Rust: the official stable toolchain pinned by version and the SHA-256 from the official channel manifest.
# Ubuntu's rustc 1.75 cannot read lockfile version 4. Third-party crates come only from the launcher's
# prefetch of a challenge Cargo.lock, mounted at /opt/ctf-crates (design §7).
# RUST_ARCH follows the build platform (x86_64 host builds; keep the base digest multi-arch).
ARG RUST_VERSION=1.100.0
ARG RUST_DATE=2026-11-12
ARG RUST_ARCH=x86_64-unknown-linux-gnu
ARG RUST_SHA256=98ee6bec240e1cfe944f17e7092412dc5ef6e008484bb668c6936d35a7d15acd
RUN curl -fsSL --retry 5 -o /tmp/rust.tar.xz \
      "https://static.rust-lang.org/dist/${RUST_DATE}/rust-${RUST_VERSION}-${RUST_ARCH}.tar.xz" \
    && echo "${RUST_SHA256}  /tmp/rust.tar.xz" | sha256sum -c - \
    && mkdir /tmp/rust && tar -xJf /tmp/rust.tar.xz -C /tmp/rust --strip-components=1 \
    && /tmp/rust/install.sh --prefix=/usr/local --disable-ldconfig \
         --components=rustc,cargo,rust-std-${RUST_ARCH} \
    && rm -rf /tmp/rust /tmp/rust.tar.xz && rustc --version && cargo --version

# Web parsing and Crypto mathematics.
RUN apt-get update && $APT python3-requests python3-bs4 python3-lxml python3-numpy python3-sympy \
      python3-gmpy2 python3-z3 python3-pycryptodome pari-gp && rm -rf /var/lib/apt/lists/*

# Misc and forensics: format identification, unpacking, metadata, images.
RUN apt-get update && $APT libimage-exiftool-perl binwalk foremost steghide sleuthkit pngcheck python3-pil \
    && rm -rf /var/lib/apt/lists/*

# Pwn and Reverse: cross-architecture analysis, debugger, QEMU user mode with x86 sysroots and cross compilers.
RUN apt-get update && $APT -o Acquire::Retries=5 gdb-multiarch qemu-user libc6-amd64-cross libc6-i386-cross gcc-x86-64-linux-gnu \
      gcc-i686-linux-gnu radare2 patchelf ltrace strace elfutils checksec && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv --system-site-packages /opt/ctf-venv && /opt/ctf-venv/bin/pip install --no-cache-dir pwntools

# Mobile: static APK analysis.
RUN apt-get update && $APT -o Acquire::Retries=5 default-jdk-headless apktool && rm -rf /var/lib/apt/lists/*

# x86 cross-compilation headers, so self-written x86 samples and helpers can be built inside the image.
RUN apt-get update && $APT -o Acquire::Retries=5 libc6-dev-amd64-cross libc6-dev-i386-cross && rm -rf /var/lib/apt/lists/*

# Ubuntu's python3-pycryptodome only provides the `Cryptodome` namespace; most scripts import `Crypto`.
RUN /opt/ctf-venv/bin/pip install --no-cache-dir pycryptodome

# Web offline core layer (design §2.1): multi-version JDKs, Maven, PHP CLI, npm, git, sqlite3 and rg.
RUN apt-get update && $APT -o Acquire::Retries=5 \
      openjdk-8-jdk-headless openjdk-17-jdk-headless maven \
      php-cli php-mbstring php-xml php-sqlite3 php-zip \
      npm git sqlite3 ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && update-alternatives --set java /usr/lib/jvm/java-21-openjdk-amd64/bin/java \
    && update-alternatives --set javac /usr/lib/jvm/java-21-openjdk-amd64/bin/javac \
    && java -version && javac -version

# Pure-JVM Java decompilers (cfr, jadx), pinned by SHA-256.
ARG CFR_VERSION=0.152
ARG CFR_SHA256=f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2
ARG JADX_VERSION=1.5.7
ARG JADX_SHA256=1755e4242ade71a077438723689f404079592ec7764a3a0572f98fef94ebcbf3
RUN mkdir -p /opt/ctf-tools /opt/ctf-tools/jadx \
    && curl -fsSL --retry 5 -o /opt/ctf-tools/cfr.jar \
         "https://github.com/leibnitz27/cfr/releases/download/${CFR_VERSION}/cfr-${CFR_VERSION}.jar" \
    && echo "${CFR_SHA256}  /opt/ctf-tools/cfr.jar" | sha256sum -c - \
    && printf '#!/bin/sh\nexec java -jar /opt/ctf-tools/cfr.jar "$@"\n' > /usr/local/bin/cfr \
    && chmod 0755 /usr/local/bin/cfr \
    && curl -fsSL --retry 5 -o /tmp/jadx.zip \
         "https://github.com/skylot/jadx/releases/download/v${JADX_VERSION}/jadx-${JADX_VERSION}.zip" \
    && echo "${JADX_SHA256}  /tmp/jadx.zip" | sha256sum -c - \
    && unzip -q /tmp/jadx.zip -d /opt/ctf-tools/jadx \
    && rm -f /tmp/jadx.zip \
    && chmod 0755 /opt/ctf-tools/jadx/bin/jadx \
    && ln -sf /opt/ctf-tools/jadx/bin/jadx /usr/local/bin/jadx \
    && cfr --version && jadx --version

# Web format & encoding Python libraries.
RUN /opt/ctf-venv/bin/pip install --no-cache-dir pyjwt itsdangerous pyyaml msgpack protobuf cryptography

COPY inventory.py /opt/ctf-tools/inventory.py
RUN dpkg-query -W -f '${Package}\t${Version}\t${Architecture}\n' > /opt/ctf-tools/packages.txt \
    && /opt/ctf-venv/bin/pip freeze > /opt/ctf-tools/python-packages.txt \
    && python3 /opt/ctf-tools/inventory.py > /opt/ctf-tools/inventory.json \
    && chmod -R a+rX /opt/ctf-tools

# ubuntu:24.04 already ships the non-root user `ubuntu` (uid 1000); jobs may also run under the caller's uid.
USER ubuntu
ENV PATH=/opt/ctf-venv/bin:/usr/local/bin:/usr/bin:/bin
