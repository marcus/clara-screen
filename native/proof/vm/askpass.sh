#!/bin/sh
# For disposable guests only. Prefer SSH keys. Never commit the guest password.
[ -n "${CLARA_SCREEN_VM_PASSWORD_FILE:-}" ] || exit 1
exec cat < "$CLARA_SCREEN_VM_PASSWORD_FILE"
