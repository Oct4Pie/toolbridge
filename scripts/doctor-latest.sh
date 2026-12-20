#!/usr/bin/env bash
set -euo pipefail

release_tag() {
  local url
  url="$(curl -fsSL --max-time 30 -o /dev/null -w '%{url_effective}' "https://github.com/$1/releases/latest")"
  printf '%s\n' "${url##*/}"
}

ollama="$(release_tag ollama/ollama)"
llama="$(release_tag ggml-org/llama.cpp)"
# Stable llama.cpp tags publish a pointer to the underlying numbered build.
if [[ "$llama" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  llama="$(curl -fsSL --max-time 30 "https://github.com/ggml-org/llama.cpp/releases/download/$llama/nightly-tag.txt" | tr -d '[:space:]')"
fi
[[ "$ollama" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$llama" =~ ^b[0-9]+$ ]] || {
  echo "Unexpected latest release tags: $ollama $llama" >&2
  exit 1
}
export DOCTOR_OLLAMA_VERSIONS="$ollama"
export DOCTOR_LLAMA_VERSIONS="$llama"
echo "Checking Ollama $ollama and llama.cpp $llama"
bash scripts/doctor-assets.sh
npm run doctor:matrix
