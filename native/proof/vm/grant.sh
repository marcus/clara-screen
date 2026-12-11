#!/bin/sh
# Grant Screen Recording, Accessibility and PostEvent to an app bundle by writing the guest's system TCC.db.
# Runs in the guest as admin over ssh (sshd-keygen-wrapper holds Full Disk Access in the cirruslabs image).
set -e
APP="$1"
ID=$(defaults read "$APP/Contents/Info.plist" CFBundleIdentifier)
REQ=$(codesign -d -r- "$APP" 2>&1 | sed -n "s/^.*designated => //p")
csreq -r="$REQ" -b /tmp/csreq.bin
HEX=$(xxd -p /tmp/csreq.bin | tr -d '\n')
DB="/Library/Application Support/com.apple.TCC/TCC.db"
for S in kTCCServiceScreenCapture kTCCServiceAccessibility kTCCServicePostEvent; do
  sudo sqlite3 "$DB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,flags) VALUES ('$S','$ID',0,2,4,1,X'$HEX',0);"
done
sudo sqlite3 "$DB" "select service,client,auth_value from access where client='$ID'"
