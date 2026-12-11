#!/bin/sh
# Pre-approve ScreenCaptureKit use for an app path so replayd shows no "bypass the private window picker" alert.
set -e
APP="$1"; URL="file://$APP/"
P="$HOME/Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist"
[ -f "$P" ] || plutil -create xml1 "$P"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); LATER=2099-01-01T00:00:00Z
K=$(printf '%s' "$URL" | sed 's/\./\\./g')
plutil -remove "$K" "$P" 2>/dev/null || true
plutil -insert "$K" -dictionary "$P"
plutil -insert "$K.kScreenCaptureApprovalLastAlerted" -date "$NOW" "$P"
plutil -insert "$K.kScreenCaptureApprovalLastUsed" -date "$NOW" "$P"
plutil -insert "$K.kScreenCapturePrivacyHintDate" -date "$LATER" "$P"
plutil -insert "$K.kScreenCapturePrivacyHintPolicy" -integer 2592000 "$P"
plutil -insert "$K.kScreenCaptureAlertableUsageCount" -integer 1 "$P"
