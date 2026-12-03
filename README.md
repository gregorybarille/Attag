# Attag

A personal desktop app for batch-editing audio tags and file names.
macOS (Apple Silicon) and Linux x86_64. Tauri 2, Rust, Solid 2.

Open files and folders and see their tags in a fast, sortable, filterable
table with quick filters (no cover, missing tags, unsaved). Edit tags in the
table or for many files at once, save them without losing other metadata, and
undo a save from History. Rename files or change a tag in bulk with text,
regex or tag-pattern rules (Power Rename) with a live preview, conflict checks
and saved presets. See cover thumbnails, find covers for whole albums on
MusicBrainz and the Cover Art Archive, set a cover from a file or remove it.
Every operation can be undone from History and is listed in the Log. Layout,
theme, columns, settings and presets are kept between launches. Everything
works from the keyboard: press `?` for the shortcuts.

## Formats

MP3, FLAC, M4A/M4B, OGG Vorbis, Opus, WAV, AIFF.

## Develop

Requirements: Rust stable, Node.js 22.12 or later. On Linux, the Tauri 2
system packages (WebKitGTK 4.1 and friends, see the Tauri prerequisites).

```sh
npm install
npm run tauri dev
```

Checks:

```sh
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run typecheck
npm test
scripts/check-solid2.sh
```

Fixtures: `scripts/make-fixtures.sh` regenerates `tests/fixtures/` (needs ffmpeg).

## Build and install

The app is not signed or notarized.

### macOS

Apple Silicon Macs only (Intel Macs are not supported). Requirements: Xcode
command line tools, Rust stable, Node.js 22.12 or later.

```sh
npm ci
npm run tauri build -- --target aarch64-apple-darwin
```

The app is at
`src-tauri/target/aarch64-apple-darwin/release/bundle/macos/Attag.app`, and a
disk image at `.../bundle/dmg/Attag_<version>_aarch64.dmg`. Open the disk
image and drag Attag to Applications.

**Minimum: macOS 11 Big Sur with Safari 16.4 or later installed** (any macOS
13.3 or later qualifies; every Apple Silicon Mac can run it). The app uses the
system WebKit, which Safari updates, and Tailwind CSS 4 needs Safari 16.4
features.

**Opening it on another Mac.** A downloaded app that is not notarized is
blocked by Gatekeeper. Either:

- Double-click it, close the warning, then open System Settings > Privacy &
  Security and click "Open Anyway" next to the message about Attag; confirm
  with your password. Needed once.
- Or, in Terminal, remove the quarantine flag the download added:
  `xattr -dr com.apple.quarantine /Applications/Attag.app`

### Linux (x86_64)

One command builds the AppImage, `.deb` and `.rpm` in Docker on Ubuntu 24.04.
The binary needs its glibc (2.39) or newer, so it runs on the latest release
of every distribution below; building on Ubuntu 26.04 (glibc 2.43) would shut
out the current Debian and openSUSE:

```sh
scripts/build-linux.sh        # packages land in dist-linux/
```

It works on any Docker host with about 15 GB free; on Apple Silicon it runs
under emulation and takes about ten minutes. To build natively on Ubuntu
24.04 or later instead, install the Tauri prerequisites
(`libwebkit2gtk-4.1-dev build-essential curl file libssl-dev libxdo-dev
librsvg2-dev`), Rust and Node.js, then `npm ci && npm run tauri build`.

Install:

- **Debian, Ubuntu:** `sudo apt install ./Attag_<version>_amd64.deb`
- **Fedora, openSUSE:** `sudo dnf install ./Attag-<version>-1.x86_64.rpm`
  (openSUSE: `sudo zypper install ./Attag-<version>-1.x86_64.rpm`)
- **Any distribution (AppImage):** `chmod +x Attag_<version>_amd64.AppImage`
  and run it. It carries its own GTK and WebKitGTK. Without FUSE 2, run it
  with `--appimage-extract-and-run`.

The `.deb` and `.rpm` need the **WebKitGTK 4.1** runtime
(`libwebkit2gtk-4.1-0` on Debian and Ubuntu, `webkit2gtk4.1` on Fedora,
`libwebkit2gtk-4_1-0` on openSUSE), which the package manager installs. The
supported releases (the latest of each; older ones with glibc 2.39 or later
may work but are not tested):

| Distribution | Release |
|---|---|
| Ubuntu | 26.04 LTS (24.04 LTS also works) |
| Debian | 13 (trixie) |
| Fedora | 45 |
| openSUSE | Leap 16.0, Tumbleweed |
| Arch and others | AppImage, or the distribution's `webkit2gtk-4.1` |
