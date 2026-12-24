#!/usr/bin/env bash
# Buduje debug APK aplikacji mobilnej i publikuje go na serwer (katalog serwowany przez panel),
# żeby apka mogła się sama zaktualizować (przycisk „Aktualizuj" w skorupie).
#
# Użycie:  NOTES="co nowego" ./publish-apk.sh
# Wymaga: JDK 21, Android SDK (patrz pamięć projektu). Katalog docelowy: $APP_DIST_DIR (domyślnie
# /var/lib/simplehome/app) — ten sam dataDir, z którego panel serwuje /api/app/latest i /download.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DIST="${APP_DIST_DIR:-/var/lib/simplehome/app}"
export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-21-openjdk-amd64}"
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-/root/android-sdk}"
export ANDROID_HOME="$ANDROID_SDK_ROOT"

cd "$HERE"
npx cap copy android
( cd android && ./gradlew assembleDebug --no-daemon --console=plain )

APK="$HERE/android/app/build/outputs/apk/debug/app-debug.apk"
VNAME=$(sed -nE 's/.*versionName "([^"]+)".*/\1/p' android/app/build.gradle)
VCODE=$(sed -nE 's/.*versionCode ([0-9]+).*/\1/p' android/app/build.gradle)

sudo mkdir -p "$DIST"
sudo cp "$APK" "$DIST/simplehome.apk"
# NOTES może zawierać cudzysłowy/ukośniki — kodujemy przez JSON.stringify, inaczej psujemy latest.json.
node -e 'const [vc,vn,notes]=process.argv.slice(1);process.stdout.write(JSON.stringify({versionCode:Number(vc),versionName:vn,notes})+"\n")' "$VCODE" "$VNAME" "${NOTES:-}" | sudo tee "$DIST/latest.json" >/dev/null
sudo chmod -R a+rX "$DIST"
echo "Opublikowano $VNAME (code $VCODE) -> $DIST/simplehome.apk"
