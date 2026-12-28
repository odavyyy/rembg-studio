# Changelog

This project follows [Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-22

### Fixed

- Cutouts no longer have a dark outline. rembg's default cutout blends semi-transparent pixels with black; the app now
  builds the cutout itself and estimates the subject's color at the edge. The edge color option is on by default,
  including for existing settings.
- The removed background is no longer left hidden under the transparent pixels, and images that already had
  transparency keep it.
- Dark 16-bit images are no longer brightened when converted to 8 bits.

### Added

- Brush to erase and restore, with undo and redo, plus edge shrink, grow and feather. Strokes are applied at full
  resolution.
- Finishing: background (color, gradient, image, blurred original), shadow, outline, crop to subject, margin, aspect
  ratio, final size, ready-made styles, and applying it all to the batch.
- WebP and JPG export with a quality setting. Originals stay protected in every format.
- Versions: results from up to six runs per image, switchable without reprocessing.
- Paste an image from the clipboard, copy the result, and more keyboard shortcuts.
- The model is loaded when images are added, so the first cutout starts sooner (can be turned off).
- Time estimate for the batch, taskbar progress, and a notification when a batch ends in the background.
- Confirmation before closing with unsaved results or work in progress.
- Tests: a GPU-free suite for the cutout and finishing engine, end-to-end tests for the new features, and a workflow
  that installs, updates, opens and uninstalls the packages.

### Changed

- Workspace panel split into Recorte, Retoque and Acabamento tabs; primary buttons have readable contrast.
- Auto-save runs outside the model queue.

## [1.1.0] - 2026-11-27

Ownership: odavyyy. Developed with the help of Claude (Anthropic).

### Added

- In-app updates from the official GitHub releases (manual check), with progress, cancel, SHA-256 verification and
  confirmation; side-by-side replacement for the portable version.
- **Sobre** (About) page with version, updates, documents and support links.
- Privacy policy, usage notes, model license table and code signing policy, included in the app.
- One-time license notice before using or downloading `bria-rmbg`.
- Release workflow that builds the packages on GitHub and creates a draft release, with optional code signing
  steps (switched off, never run).

### Changed

- The app asks ONNX Runtime to disable telemetry in the rembg process it starts.
- The portable package no longer contains `elevate.exe`.

## [1.0.0] - 2026-11-27

First public release.

### Added

- Windows desktop interface (Brazilian Portuguese) for an existing local rembg installation.
- Drag and drop, file picker and folder import for PNG, JPEG, WebP, BMP and TIFF.
- Before/after comparison, zoom, pan and preview backgrounds.
- Sequential batch queue with per-image status, cancel and reprocess.
- Model list read from the rembg installation, with short descriptions and on-demand download.
- Advanced options: alpha matting, ViTMatte, mask clean-up, halo removal, mask-only export.
- Transparent PNG export with output folder, name pattern, rename and auto-save; originals are protected.
- Local history, persistent settings, light and dark themes.
- Diagnostics page with a real GPU test; CUDA DLL folders from pip packages are loaded for the app's process.
- Memory guard for alpha matting (25 MP, or less when free RAM is low).
