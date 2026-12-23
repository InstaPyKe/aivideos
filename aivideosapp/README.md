# ClipFlow AI — Flutter Mobile App (Android & iPhone)

A cross-platform Flutter app (`Android` & `iOS`) built in `c:\FlutterProjects\aivideos\aivideosapp` that mirrors the exact features, workflow, and vibrant **Light Blue → Pink → Reddish** aesthetic of the ClipFlow AI desktop web app—saving discovered videos directly into the **phone's local storage**.

## Feature Parity with the Web App
- **20-Video Comedy Batch Discovery**: Fetches **20 short funny comedy videos** per batch (`10s–40s`, full-screen vertical `9:16` / phone aspect ratios, EU & USA creator focus, clean watermark-free open-licensed sources via parallel Wikimedia Commons + Internet Archive + custom RSS video feeds).
- **TikTok Lite / YouTube Share-Link Seeding**: Paste any share text (e.g. `https://vm.tiktok.com/... This post is shared via TikTok Lite...`) to strip promo links, resolve official public oEmbed metadata, and discover related clean open-licensed comedy shorts.
- **Zero Duplicate Discovery & Zero Duplicate Downloads**: Multi-signal SQLite deduplication (`source + external_id`, normalized source/media URLs, caption SHA-256 hash, title+duration match) plus **byte-level SHA-256 disk deduplication** so identical videos never consume double phone storage.
- **Auto-Download to Phone Local Storage**: Automatically streams newly discovered videos (up to 4 concurrent parallel downloads) directly into the phone's local `video_store` directory and marks downloaded clips with live `✓ Downloaded` / `Saving XX%` badges.
- **Auto-Sync New Batches via Discover More**: Persistent pagination cursor advances topics, Wikimedia `gsroffset`, and Internet Archive `page` so tapping **Discover More** after downloads finish always brings fresh clips.
- **Phone-Native Repost & Caption Workflow**:
  - `9:16` vertical player preferring locally saved phone files for instant zero-buffering playback.
  - Exact `Original Caption` & optional `AI Caption` (OpenAI `gpt-4o-mini` / Gemini `2.0 Flash` with keys encrypted in iOS Keychain / Android Keystore).
  - One-tap **DOWNLOAD VIDEO + COPY CAPTION** and native **Share / Repost** sheet (`share_plus`) to send the downloaded MP4 directly to TikTok, Reels, Shorts, or WhatsApp.

## Where Videos Are Saved on the Phone
- **Android**: `<External App Storage>/video_store/` (e.g., `Android/data/com.clipflow.ai.aivideosapp/files/video_store/` — accessible in the Android Files app without requiring legacy scoped-storage hacks).
- **iPhone (iOS)**: `<App Documents>/video_store/` (automatically visible inside the **Apple Files** app under **On My iPhone → ClipFlow AI → video_store** once `setup_mobile.ps1` adds `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` to `Info.plist`).

## Quick Setup & Run (Flutter 3.22+ Recommended)

From PowerShell inside `c:\FlutterProjects\aivideos\aivideosapp`:

```powershell
cd C:\FlutterProjects\aivideos\aivideosapp
powershell -ExecutionPolicy Bypass -File .\setup_mobile.ps1
```

Or run manually step-by-step:

```powershell
flutter create --platforms=android,ios --org com.clipflow.ai --project-name aivideosapp .
flutter pub get
flutter analyze
flutter test
flutter run
```

### Building Release Binaries
- **Android APK**: `flutter build apk --release`
- **Android App Bundle (Play Store)**: `flutter build appbundle --release`
- **iPhone (on macOS with Xcode)**: `flutter build ipa --release`

## Project Structure
- `lib/theme/app_theme.dart` — Light Blue (`#DBEAFE`) → Pink (`#FCE7F3`) → Reddish (`#FFE4E6`) Material 3 theme & gradients.
- `lib/models/video_models.dart` — Data models for videos, captions, local downloads, RSS sources, and link seeds.
- `lib/data/local_database.dart` — Local SQLite (`sqflite`) database (`clipflow_mobile.db`) with duplicate-safe queries.
- `lib/services/discovery_filters.dart` — Strict `10s–40s`, `9:16` vertical, comedy, clean open-license, EU/US creator, and URL/caption normalization filters.
- `lib/services/link_seed_service.dart` — TikTok Lite / YouTube share-text parser & official oEmbed resolver.
- `lib/services/open_discovery_service.dart` — Parallel Wikimedia Commons, Internet Archive (8-way metadata workers), and RSS video enclosure parser.
- `lib/services/download_manager.dart` — 4-way concurrent phone local storage downloader with live progress & SHA-256 disk deduplication.
- `lib/services/ai_caption_service.dart` — Optional OpenAI & Gemini caption rewriter backed by `FlutterSecureStorage`.
- `lib/state/app_controller.dart` — Central `ChangeNotifier` state coordinator.
- `lib/widgets/` — `GradientBackground`, `GlassCard`, `GradientButton`, `StatusPill`, and `VerticalVideoPlayer`.
- `lib/screens/` — `HomeShell`, `QueueScreen`, `VideosScreen`, and `SettingsScreen`.
- `test/discovery_filters_test.dart` — Unit tests for filters, TikTok Lite link parsing, and RSS XML parsing.
