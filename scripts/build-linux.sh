#!/bin/sh
# Builds the Linux x86_64 packages in Docker and copies them to dist-linux/.
# Works on any Docker host; on Apple Silicon it runs under emulation (slow).
set -eu
cd "$(dirname "$0")/.."
docker build --platform linux/amd64 -f packaging/linux/Dockerfile -t attag-linux-build .
mkdir -p dist-linux
docker run --rm --platform linux/amd64 -v "$PWD/dist-linux:/out" attag-linux-build
ls -l dist-linux
