# Builds the Linux packages (AppImage, .deb, .rpm) on Ubuntu 24.04. The binary
# needs this glibc (2.39) or newer: it runs on the latest release of Ubuntu
# (26.04 LTS), Debian (13), Fedora and openSUSE Leap (16.0, glibc 2.40), which
# a 26.04 build (glibc 2.43) would not. Used by scripts/build-linux.sh.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl file pkg-config xz-utils patchelf \
      libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libssl-dev libxdo-dev \
    && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=24.22.2
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1

ARG RUST_VERSION=1.95.0
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}"

WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run tauri build -- --bundles deb,rpm
# linuxdeploy (used for the AppImage) is itself an AppImage; this runs it without FUSE.
ENV APPIMAGE_EXTRACT_AND_RUN=1
RUN sh packaging/linux/appimage.sh

CMD ["sh", "-c", "cp src-tauri/target/release/bundle/appimage/*.AppImage src-tauri/target/release/bundle/deb/*.deb src-tauri/target/release/bundle/rpm/*.rpm /out/"]
