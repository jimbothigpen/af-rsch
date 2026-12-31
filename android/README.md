# af-rsch Android Client (Native Kotlin + Jetpack Compose)

Native Android companion app for **af-rsch**, connecting directly over **AG-UI v1.0** + **A2UI v0.8**, Direct Web Search (`/api/web-searches`), Library (`/api/chats`), and Research Knowledge Base (`/api/collections`, `/api/documents`).

## Features
- **AG-UI v1.0 + A2UI v0.8 Streaming Research:** Real-time SSE client with effort selection (`Fast`, `Balanced`, `Quality`, `Deep`), source toggles, `Review plan` (HITL Plan Approval interrupt + native Approve/Cancel buttons via A2UI), `No timeouts`, collapsible Thinking/Reasoning drawer, live Subagent cards, citations, and automatic `/api/chats/{id}` reconciliation if connectivity drops.
- **Direct Web Search:** Google-style ranked results via `/api/web-searches` with configurable count (`5/10/15/20/30`), category filter, Brief Summary toggle, `Reranked` indicator, Chrome Custom Tabs link opening, and one-tap *"Research with AI"* handoff.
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

This builds with the debug key; for a signed release, see the next section. The APK is written to `app/build/outputs/apk/release/app-release.apk`.

## Signing a release build from OpenBao

No CI builds or signs the app. A release is signed by hand on a trusted machine.
The release keystore and its passwords are kept in OpenBao at
`svc/af-rsch/android-signing`; none of them belongs in this repository.

The build reads four environment variables:

| Variable | Value |
| --- | --- |
| `AF_RSCH_KEYSTORE_PATH` | Path of the keystore file inside the build container |
| `AF_RSCH_KEYSTORE_PASSWORD` | Keystore password |
| `AF_RSCH_KEY_ALIAS` | Alias of the signing key |
| `AF_RSCH_KEY_PASSWORD` | Password of the signing key |

If `AF_RSCH_KEYSTORE_PATH` is empty, the release build is signed with the debug
key. Do not publish such a build.

Run the following from `android/`, signed in to OpenBao (`bao login`, with
`BAO_ADDR` set). Set `KV_MOUNT` to the KV mount that holds the secret. Look up
the field names of the secret in OpenBao and set the four `*_FIELD` variables to
them. The script expects the keystore field to hold the file as base64 text.

```bash
docker build -f Dockerfile.build -t af-rsch-android-builder:sdk35 .

(
  set -eu
  umask 077
  read_field() { bao kv get -mount="$KV_MOUNT" -field="$1" svc/af-rsch/android-signing; }

  keydir=$(mktemp -d "${XDG_RUNTIME_DIR:?}/af-rsch-signing.XXXXXX")
  trap 'rm -rf "$keydir"' EXIT
  read_field "$KEYSTORE_FIELD" | base64 -d > "$keydir/release.keystore"

  AF_RSCH_KEYSTORE_PASSWORD=$(read_field "$STORE_PASSWORD_FIELD")
  AF_RSCH_KEY_ALIAS=$(read_field "$KEY_ALIAS_FIELD")
  AF_RSCH_KEY_PASSWORD=$(read_field "$KEY_PASSWORD_FIELD")
  export AF_RSCH_KEYSTORE_PASSWORD AF_RSCH_KEY_ALIAS AF_RSCH_KEY_PASSWORD

  # `-e NAME` passes the value through without putting it on the command line.
  docker run --rm \
    -v "$(pwd):/workspace" \
    -v "$keydir:/signing:ro" \
    -e AF_RSCH_KEYSTORE_PATH=/signing/release.keystore \
    -e AF_RSCH_KEYSTORE_PASSWORD -e AF_RSCH_KEY_ALIAS -e AF_RSCH_KEY_PASSWORD \
    af-rsch-android-builder:sdk35 gradle assembleRelease --no-daemon
)
```

The APK is written to `app/build/outputs/apk/release/app-release.apk`. Check the
signer before publishing it:

```bash
docker run --rm -v "$(pwd):/workspace:ro" af-rsch-android-builder:sdk35 \
  /opt/android-sdk/build-tools/35.0.0/apksigner verify --print-certs \
  app/build/outputs/apk/release/app-release.apk
```
