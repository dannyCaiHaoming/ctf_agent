# Solver tool image (candidate) for the per-session tool containers. "design §N" below: tool image design at baf9af81.
# One RUN per capability layer so `docker history` shows each layer's size.
# Only x86_64 builds are supported. Versions are pinned by the base digest plus the installed-package
# manifest written to /opt/ctf-tools/packages.txt, not by an apt package snapshot.

# deser-builder (design tool-gap-fill-1 §3.1): builds the marshalsec fat JAR offline from a lockfile-pinned Maven
# Central artifact set. Only /out crosses into the final image; the local repository and the sources stay here.
FROM ubuntu:24.04@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289 AS deser-builder
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
ARG MARSHALSEC_COMMIT=243c5aa878b7385ca91c6c17c31eef6dc39f6a6b
ARG MARSHALSEC_SRC_SHA256=027df797d9a822837735ba37d8b50996b4c2c773089a148c6d2057e64c48a369
RUN apt-get update && apt-get install -y --no-install-recommends openjdk-8-jdk-headless maven curl ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
COPY fetch-maven-lock.py /tmp/fetch-maven-lock.py
COPY maven-locks/ /tmp/maven-locks/
# `mvn -o` cannot download anything, so a missing or drifted artifact fails the build instead of resolving online.
RUN set -eux; \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/marshalsec.tar.gz \
         "https://github.com/mbechler/marshalsec/archive/${MARSHALSEC_COMMIT}.tar.gz"; \
    echo "${MARSHALSEC_SRC_SHA256}  /tmp/marshalsec.tar.gz" | sha256sum -c -; \
    mkdir -p /tmp/src /tmp/m2-repo /out; \
    tar -xzf /tmp/marshalsec.tar.gz -C /tmp/src --strip-components=1; \
    python3 /tmp/fetch-maven-lock.py /tmp/maven-locks/marshalsec.lock /tmp/m2-repo; \
    cd /tmp/src; \
    JAVA_HOME=/usr/lib/jvm/java-8-openjdk-amd64 mvn -o -B -ntp -Dmaven.repo.local=/tmp/m2-repo package -DskipTests; \
    cp target/marshalsec-*-all.jar /out/marshalsec-all.jar; \
    cp LICENSE.txt /out/marshalsec.LICENSE.txt; \
    test -s /out/marshalsec-all.jar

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
# Only x86_64 builds are supported: RUST_ARCH and RUST_SHA256 name the x86_64 toolchain.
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

# World-readable modes for files installed so far; later layers set their own modes, avoiding a
# full-tree overlayfs copy-up of the new deserialization layer in the final chmod step.
RUN chmod -R a+rX /opt/ctf-tools

# Offline deserialization tooling (design tool-gap-fill-1 §3.1): one capability layer, every download a fixed URL
# verified by SHA-256. ysoserial and SerializationDumper are upstream release JARs, phpggc is plain PHP, and
# marshalsec comes from the lockfile-pinned deser-builder stage above.
# ysoserial has no Maven Central-only lock: its pom needs org.jenkins-ci.main:remoting:2.55 from repo.jenkins-ci.org
# (404 on repo1.maven.org), so the official v0.0.6 release asset is pinned instead of a source build.
ARG YSOSERIAL_VERSION=0.0.6
ARG YSOSERIAL_SHA256=2c9bddd6a1a4ec66c1078ea97dacb61eb66d1c41aec7b6d21e3c72214ce170f1
ARG YSOSERIAL_LICENSE_COMMIT=51110f9b71dcf945336576400d2d0e2fbc3fc753
ARG YSOSERIAL_LICENSE_SHA256=724c6a7d4530cdb909d1b9c88b96c36381632533933bc7885b776a2c7f2d6c96
ARG MARSHALSEC_COMMIT=243c5aa878b7385ca91c6c17c31eef6dc39f6a6b
ARG MARSHALSEC_SRC_SHA256=027df797d9a822837735ba37d8b50996b4c2c773089a148c6d2057e64c48a369
ARG MARSHALSEC_COMMIT_SHORT=243c5aa
ARG SERIALIZATION_DUMPER_VERSION=1.14
ARG SERIALIZATION_DUMPER_SHA256=14a28514a74909279081f4fceb1402ebc72cf12904316b03edc02c307275d823
ARG SERIALIZATION_DUMPER_COMMIT=3fe774dfe38bc245bb615adbca9d674d6c4e372c
ARG SERIALIZATION_DUMPER_LICENSE_SHA256=39b99a9e2283bba94c40f03ebf61ea313cd38ee2d780853d80963fd76cdb4800
ARG PHPGGC_COMMIT=99149d93e6795790a758d7f0c3e6210ce3622a48
ARG PHPGGC_COMMIT_SHORT=99149d9
ARG PHPGGC_SHA256=680c8af78bb58f031ca9be1b64a9113893e8b9b34a4355582a9bdc911130935d
COPY --from=deser-builder /out/marshalsec-all.jar /opt/ctf-tools/deser/marshalsec-all.jar
COPY --from=deser-builder /out/marshalsec.LICENSE.txt /opt/ctf-tools/licenses/marshalsec.LICENSE.txt
RUN set -eux; \
    mkdir -p /opt/ctf-tools/deser /opt/ctf-tools/licenses /opt/ctf-tools/phpggc; \
    curl -fsSL --retry 5 --retry-all-errors -o /opt/ctf-tools/deser/ysoserial-all.jar \
         "https://github.com/frohoff/ysoserial/releases/download/v${YSOSERIAL_VERSION}/ysoserial-all.jar"; \
    echo "${YSOSERIAL_SHA256}  /opt/ctf-tools/deser/ysoserial-all.jar" | sha256sum -c -; \
    curl -fsSL --retry 5 --retry-all-errors -o /opt/ctf-tools/licenses/ysoserial.LICENSE.txt \
         "https://raw.githubusercontent.com/frohoff/ysoserial/${YSOSERIAL_LICENSE_COMMIT}/LICENSE.txt"; \
    echo "${YSOSERIAL_LICENSE_SHA256}  /opt/ctf-tools/licenses/ysoserial.LICENSE.txt" | sha256sum -c -; \
    curl -fsSL --retry 5 --retry-all-errors -o /opt/ctf-tools/deser/serialization-dumper.jar \
         "https://github.com/NickstaDB/SerializationDumper/releases/download/v${SERIALIZATION_DUMPER_VERSION}/SerializationDumper-v${SERIALIZATION_DUMPER_VERSION}.jar"; \
    echo "${SERIALIZATION_DUMPER_SHA256}  /opt/ctf-tools/deser/serialization-dumper.jar" | sha256sum -c -; \
    curl -fsSL --retry 5 --retry-all-errors -o /opt/ctf-tools/licenses/serialization-dumper.LICENSE \
         "https://raw.githubusercontent.com/NickstaDB/SerializationDumper/${SERIALIZATION_DUMPER_COMMIT}/LICENSE"; \
    echo "${SERIALIZATION_DUMPER_LICENSE_SHA256}  /opt/ctf-tools/licenses/serialization-dumper.LICENSE" | sha256sum -c -; \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/phpggc.tar.gz \
         "https://github.com/ambionics/phpggc/archive/${PHPGGC_COMMIT}.tar.gz"; \
    echo "${PHPGGC_SHA256}  /tmp/phpggc.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/phpggc.tar.gz -C /opt/ctf-tools/phpggc --strip-components=1; \
    rm -f /tmp/phpggc.tar.gz; \
    cp /opt/ctf-tools/phpggc/LICENSE /opt/ctf-tools/licenses/phpggc.LICENSE; \
    printf '%s\n' \
      '#!/bin/sh' \
      'if [ "${1:-}" = "--version" ]; then echo "ysoserial @VERSION@ (jdk8-wrapper)"; exit 0; fi' \
      'exec "${YSOSERIAL_JAVA:-/usr/lib/jvm/java-8-openjdk-amd64/bin/java}" -jar /opt/ctf-tools/deser/ysoserial-all.jar "$@"' \
      > /usr/local/bin/ysoserial; \
    sed -i "s/@VERSION@/${YSOSERIAL_VERSION}/" /usr/local/bin/ysoserial; \
    printf '%s\n' \
      '#!/bin/sh' \
      'JAVA="${MARSHALSEC_JAVA:-/usr/lib/jvm/java-8-openjdk-amd64/bin/java}"' \
      'JAR="/opt/ctf-tools/deser/marshalsec-all.jar"' \
      'if [ "${1:-}" = "--version" ]; then echo "marshalsec @VERSION@ (jdk8-wrapper)"; exit 0; fi' \
      'if [ "$#" -eq 0 ] || [ "$1" = "--help" ] || [ "$1" = "-h" ]; then' \
      '  echo "marshalsec (offline serializer generators; JDK 8 by default; no listener is started)"' \
      '  echo "Usage: marshalsec <EntryClass> <GadgetType> [gadget args...]"' \
      '  echo "EntryClass: marshalsec.<Hessian|Hessian2|Burlap|Kryo|KryoAltStrategy|XStream|Jackson|SnakeYAML|YAMLBeans|JYAML|JsonIO|Castor|Red5AMF0|Red5AMF3|BlazeDSAMF0|BlazeDSAMF3|BlazeDSAMF3AM|BlazeDSAMFX|Java> (a bare name is prefixed for you)"' \
      '  echo "GadgetType: UnicastRef UnicastRemoteObject Groovy SpringPropertyPathFactory SpringPartiallyComparableAdvisorHolder SpringAbstractBeanFactoryPointcutAdvisor Rome XBean Resin CommonsConfiguration LazySearchEnumeration BindingEnumeration ServiceLoader ImageIO CommonsBeanutils C3P0WrapperConnPool C3P0RefDataSource JdbcRowSet ScriptEngine Templates ResourceGadget"' \
      '  echo "An entry class without a gadget type lists the types it supports on stderr and exits non-zero; the payload goes to stdout and diagnostics to stderr."' \
      '  exit 0' \
      'fi' \
      'case "$1" in' \
      '  marshalsec.*) CLS="$1" ;;' \
      '  *) CLS="marshalsec.$1" ;;' \
      'esac' \
      'shift' \
      'exec "$JAVA" -cp "$JAR" "$CLS" "$@"' \
      > /usr/local/bin/marshalsec; \
    sed -i "s/@VERSION@/${MARSHALSEC_COMMIT_SHORT}/" /usr/local/bin/marshalsec; \
    printf '%s\n' \
      '#!/bin/sh' \
      'if [ "${1:-}" = "--version" ]; then echo "serialization-dumper @VERSION@"; exit 0; fi' \
      'exec java -jar /opt/ctf-tools/deser/serialization-dumper.jar "$@"' \
      > /usr/local/bin/serialization-dumper; \
    sed -i "s/@VERSION@/${SERIALIZATION_DUMPER_VERSION}/" /usr/local/bin/serialization-dumper; \
    printf '%s\n' \
      '#!/bin/sh' \
      'if [ "${1:-}" = "--version" ]; then echo "phpggc @VERSION@"; exit 0; fi' \
      'exec php -d phar.readonly=0 /opt/ctf-tools/phpggc/phpggc "$@"' \
      > /usr/local/bin/phpggc; \
    sed -i "s/@VERSION@/${PHPGGC_COMMIT_SHORT}/" /usr/local/bin/phpggc; \
    chmod 0755 /usr/local/bin/ysoserial /usr/local/bin/marshalsec /usr/local/bin/serialization-dumper /usr/local/bin/phpggc; \
    printf '%s\n' \
      "# Offline deserialization tooling: immutable sources, checksums and licenses (design tool-gap-fill-1)." \
      "ysoserial ${YSOSERIAL_VERSION} https://github.com/frohoff/ysoserial/releases/download/v${YSOSERIAL_VERSION}/ysoserial-all.jar sha256:${YSOSERIAL_SHA256} MIT" \
      "ysoserial-license ${YSOSERIAL_LICENSE_COMMIT} https://raw.githubusercontent.com/frohoff/ysoserial/${YSOSERIAL_LICENSE_COMMIT}/LICENSE.txt sha256:${YSOSERIAL_LICENSE_SHA256}" \
      "marshalsec ${MARSHALSEC_COMMIT_SHORT} https://github.com/mbechler/marshalsec/archive/${MARSHALSEC_COMMIT}.tar.gz sha256:${MARSHALSEC_SRC_SHA256} MIT" \
      "marshalsec-deps every artifact of docker/tool-image/maven-locks/marshalsec.lock, fetched from https://repo1.maven.org/maven2 and built with mvn -o" \
      "serialization-dumper ${SERIALIZATION_DUMPER_VERSION} https://github.com/NickstaDB/SerializationDumper/releases/download/v${SERIALIZATION_DUMPER_VERSION}/SerializationDumper-v${SERIALIZATION_DUMPER_VERSION}.jar sha256:${SERIALIZATION_DUMPER_SHA256} MIT" \
      "serialization-dumper-license ${SERIALIZATION_DUMPER_COMMIT} https://raw.githubusercontent.com/NickstaDB/SerializationDumper/${SERIALIZATION_DUMPER_COMMIT}/LICENSE sha256:${SERIALIZATION_DUMPER_LICENSE_SHA256}" \
      "phpggc ${PHPGGC_COMMIT_SHORT} https://github.com/ambionics/phpggc/archive/${PHPGGC_COMMIT}.tar.gz sha256:${PHPGGC_SHA256} Apache-2.0" \
      "licenses /opt/ctf-tools/licenses" \
      > /opt/ctf-tools/deser-manifest.txt; \
    chmod -R a+rX /opt/ctf-tools/deser /opt/ctf-tools/licenses /opt/ctf-tools/phpggc; \
    chmod 0644 /opt/ctf-tools/deser-manifest.txt; \
    ysoserial --version; marshalsec --version; serialization-dumper --version; phpggc --version

COPY inventory.py /opt/ctf-tools/inventory.py
RUN dpkg-query -W -f '${Package}\t${Version}\t${Architecture}\n' > /opt/ctf-tools/packages.txt \
    && /opt/ctf-venv/bin/pip freeze > /opt/ctf-tools/python-packages.txt \
    && python3 /opt/ctf-tools/inventory.py > /opt/ctf-tools/inventory.json \
    && chmod 0644 /opt/ctf-tools/packages.txt /opt/ctf-tools/python-packages.txt /opt/ctf-tools/inventory.json /opt/ctf-tools/inventory.py

# ubuntu:24.04 already ships the non-root user `ubuntu` (uid 1000); jobs may also run under the caller's uid.
USER ubuntu
ENV PATH=/opt/ctf-venv/bin:/usr/local/bin:/usr/bin:/bin
