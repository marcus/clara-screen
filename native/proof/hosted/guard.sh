# Sourced first by every script in this folder: refuse to go on anywhere but a GitHub-hosted
# macOS runner. These scripts are written for a disposable machine nobody is sitting at, and
# the probe takes a picture of the whole desktop. Never run them on a person's Mac.
if [ "${GITHUB_ACTIONS:-}" != true ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ] \
  || [ "${RUNNER_OS:-}" != macOS ] || [ "$(/usr/bin/uname -s 2>/dev/null)" != Darwin ]; then
  echo "${0##*/}: refusing to run: this is not a GitHub-hosted macOS runner" >&2
  exit 2
fi
