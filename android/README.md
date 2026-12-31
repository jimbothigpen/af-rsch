# af-rsch Android Client (Native Kotlin + Jetpack Compose)

Native Android companion app for **af-rsch**, connecting directly over **AG-UI v1.0** + **A2UI v0.8**, Direct Web Search (`/api/web-search`), Library (`/api/chats`), and Research Knowledge Base (`/api/rag`).

## Features
- **AG-UI v1.0 + A2UI v0.8 Streaming Research:** Real-time SSE client with effort selection (`Fast`, `Balanced`, `Quality`, `Deep`), source toggles, `Review plan` (HITL Plan Approval interrupt + native Approve/Cancel buttons via A2UI), `No timeouts`, collapsible Thinking/Reasoning drawer, live Subagent cards, citations, and automatic `/api/chats/{id}` reconciliation if connectivity drops.
- **Direct Web Search:** Google-style ranked results via `/api/web-search` with configurable count (`5/10/15/20/30`), category filter, Brief Summary toggle, `Reranked` indicator, Chrome Custom Tabs link opening, and one-tap *"Research with AI"* handoff.
- **Library & Research KB:** Browse/open/delete saved threads, search your Research KB collections, and quick-crawl URLs directly into a collection.
- **Android Share Sheet (`ACTION_SEND`):** Share any URL or text from another app directly into `af-rsch`.
- **Background Deep Research Notifications:** Foreground service (`dataSync`) keeps long-running Quality/Deep runs alive and notifies you when your report is ready.
- **Encrypted Key Storage:** API keys stored with `EncryptedSharedPreferences` (Android Keystore AES-256-GCM).

## Building the APK via Docker (Zero Local SDK Required)

```bash
docker build -f Dockerfile.build -t af-rsch-android-builder:sdk35 .
docker run --rm -v "$(pwd):/workspace" af-rsch-android-builder:sdk35 \
  gradle assembleRelease --no-daemon
```

The signed installable APK is written to `app/build/outputs/apk/release/app-release.apk` (and copied to `build-output/af-rsch-0.4.0.apk`).
