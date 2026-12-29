#!/bin/sh
# Builds the phone app without Gradle. Needs: javac, aapt, dalvik-exchange, zipalign, apksigner,
# and an Android platform jar (Maven Central: org.robolectric:android-all, Android 14).
# Usage: ANDROID_JAR=/path/android-all.jar KEYSTORE=/path/signing.keystore KEYPASS=… ./build.sh out.apk
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
: "${ANDROID_JAR:?set ANDROID_JAR to the android-all jar}"
: "${KEYSTORE:?set KEYSTORE to your signing keystore}"
: "${KEYPASS:?set KEYPASS to its password}"
OUT=${1:?where to write the apk}
WORK=$(mktemp -d)
mkdir "$WORK/classes" "$WORK/gen"
aapt package -f -m -J "$WORK/gen" -M "$HERE/AndroidManifest.xml" -S "$HERE/res" -I "$ANDROID_JAR" \
  --custom-package app.phone
javac -nowarn -Xlint:-options --release 8 -g:none -classpath "$ANDROID_JAR" -d "$WORK/classes" \
  $(find "$HERE/java" "$WORK/gen" -name '*.java')
dalvik-exchange --dex --min-sdk-version=26 --output="$WORK/classes.dex" "$WORK/classes"
aapt package -f -M "$HERE/AndroidManifest.xml" -S "$HERE/res" -I "$ANDROID_JAR" \
  --min-sdk-version 26 --target-sdk-version 34 --version-code 1 --version-name 1.0 -F "$WORK/unaligned.apk"
(cd "$WORK" && aapt add unaligned.apk classes.dex >/dev/null)
zipalign -f 4 "$WORK/unaligned.apk" "$WORK/aligned.apk"
apksigner sign --ks "$KEYSTORE" --ks-pass env:KEYPASS --key-pass env:KEYPASS --out "$OUT" "$WORK/aligned.apk"
rm -f "$OUT.idsig"
rm -r "$WORK"
echo "Built $OUT ($(wc -c < "$OUT") bytes)"
