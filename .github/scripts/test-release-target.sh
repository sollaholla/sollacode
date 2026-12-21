#!/usr/bin/env bash
# Exercise both release paths against a local Git remote without publishing.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/release-target.sh"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cd "$sandbox"
git -c core.hooksPath=/dev/null init -q -b main
git config user.name "Release Test"
git config user.email "release@example.com"
git config core.hooksPath /dev/null
git config commit.gpgsign false
git config tag.gpgsign false
git remote add origin "$sandbox"
git commit -qm base --allow-empty
git checkout -qb candidate
git commit -qm unchanged --allow-empty

export DEFAULT_BRANCH=main GITHUB_OUTPUT="$sandbox/output" RELEASE_TAG=v1.2.3
export GITHUB_EVENT_NAME=schedule HAS_RELEASE_APP=false REQUIRE_TAG=false
export GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)

check_target() {
  : > "$GITHUB_OUTPUT"
  bash "$script"
  grep -Fxq "existing_tag=$1" "$GITHUB_OUTPUT"
  grep -Fxq "target_commitish=$2" "$GITHUB_OUTPUT"
}

reject_target() {
  : > "$GITHUB_OUTPUT"
  if bash "$script" > message 2>&1; then
    echo "Expected a failure containing $1" >&2
    exit 1
  fi
  grep -Fq "$1" message
  test ! -s "$GITHUB_OUTPUT"
}

check_target false "$GITHUB_SHA"
GITHUB_EVENT_NAME=push reject_target "missing"
REQUIRE_TAG=true reject_target "missing"
mkdir -p .github/workflows
echo changed > .github/workflows/release.yml
git add .github/workflows/release.yml
git commit -qm changed
GITHUB_SHA=$(git rev-parse HEAD)
reject_target "workflow write"
HAS_RELEASE_APP=true check_target false "$GITHUB_SHA"
GITHUB_EVENT_NAME=push
git tag "$RELEASE_TAG"
check_target true ""
git tag -fa "$RELEASE_TAG" -m annotated
check_target true ""
git tag -f "$RELEASE_TAG" main
reject_target "no longer points"
GITHUB_SHA=$(git rev-parse main) reject_target "checkout differs"
git remote remove origin
GITHUB_EVENT_NAME=workflow_dispatch reject_target "origin"
