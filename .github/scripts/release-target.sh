#!/usr/bin/env bash
set -euo pipefail

# The release API checks workflow-write permission on an explicit target
# even if the tag exists. Only ask it to create a tag when we need one.
ref="refs/tags/${RELEASE_TAG:?}"
git check-ref-format "$ref"
if [[ "$(git rev-parse HEAD)" != "${GITHUB_SHA:?}" ]]; then
  echo "::error::Release checkout differs from the build commit." >&2
  exit 1
fi

# Query the remote, not cached tags. Prefer the peeled commit of annotated tags.
tag_commit=$(git ls-remote origin "$ref" "$ref^{}" | awk -v ref="$ref" '
  $2 == ref { tag = $1 }
  $2 == ref "^{}" { peeled = $1 }
  END { print (peeled ? peeled : tag) }
')
if [[ -n "$tag_commit" ]]; then
  if [[ "$tag_commit" != "$GITHUB_SHA" ]]; then
    echo "::error::Release tag no longer points at the build commit." >&2
    exit 1
  fi
  echo "existing_tag=true" >> "$GITHUB_OUTPUT"
  echo "target_commitish=" >> "$GITHUB_OUTPUT"
elif [[ "${GITHUB_EVENT_NAME:?}" == push || "${REQUIRE_TAG:-}" == true ]]; then
  echo "::error::The release tag is missing from origin." >&2
  exit 1
else
  # New nightly and manual tags must be created at the exact build commit.
  if [[ "${HAS_RELEASE_APP:-}" != true ]]; then
    git fetch --quiet --no-tags origin "refs/heads/${DEFAULT_BRANCH:?}"
    if ! git diff --quiet FETCH_HEAD "$GITHUB_SHA" -- .github/workflows; then
      echo "::error::Creating this tag requires workflow write access. Push the verified release tag first or sync the workflows to the default branch." >&2
      exit 1
    fi
  fi
  echo "existing_tag=false" >> "$GITHUB_OUTPUT"
  echo "target_commitish=$GITHUB_SHA" >> "$GITHUB_OUTPUT"
fi
