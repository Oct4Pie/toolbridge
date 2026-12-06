#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
download() {
  local url="$1" dest="$2"
  if [[ ! -s "$dest" ]]; then
    curl --fail --location --silent --show-error --retry 2 "$url" -o "$dest.partial"
    mv "$dest.partial" "$dest"
  fi
}
[[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || { echo 'This matrix uses macOS arm64 release binaries.' >&2; exit 1; }
mkdir -p .doctor/{models,releases}
if [[ "${1:-all}" == vllm ]]; then
  model=.doctor/vllm/model
  base=https://huggingface.co/mlx-community/Qwen2.5-0.5B-Instruct-4bit/resolve/a5339a4131f135d0fdc6a5c8b5bbed2753bbe0f3
  mkdir -p "$model"
  jobs=()
  for file in added_tokens.json config.json merges.txt model.safetensors model.safetensors.index.json special_tokens_map.json tokenizer.json tokenizer_config.json vocab.json; do
    download "$base/$file" "$model/$file" &
    jobs+=("$!")
  done
  for job in "${jobs[@]}"; do wait "$job"; done
  exit
fi
if [[ "${1:-all}" != servers ]]; then
  jobs=()
  for size in 0.5 1.5 3; do
    case "$size" in
      0.5) revision=9217f5db79a29953eb74d5343926648285ec7e67 ;;
      1.5) revision=91cad51170dc346986eccefdc2dd33a9da36ead9 ;;
      3) revision=7dabda4d13d513e3e842b20f0d435c732f172cbe ;;
    esac
    file="qwen2.5-${size}b-instruct-q4_k_m.gguf"
    download "https://huggingface.co/Qwen/Qwen2.5-${size}B-Instruct-GGUF/resolve/$revision/$file" ".doctor/models/$file" &
    jobs+=("$!")
  done
  for job in "${jobs[@]}"; do wait "$job"; done
fi
if [[ "${1:-all}" != models ]]; then
  jobs=()
  for server in ollama llama; do
    if [[ "$server" == ollama ]]; then tags="${DOCTOR_OLLAMA_VERSIONS:-v0.32.1 v0.32.5}"
    else tags="${DOCTOR_LLAMA_VERSIONS:-b11600 b11669}"; fi
    for tag in $tags; do
      [[ "$tag" =~ ^(v[0-9]+\.[0-9]+\.[0-9]+|b[0-9]+)$ ]] || exit 1
      if [[ "$server" == ollama ]]; then
        repo=ollama/ollama
        archive=ollama-darwin.tgz
      else
        repo=ggml-org/llama.cpp
        archive="llama-$tag-bin-macos-arm64.tar.gz"
      fi
      (
        dir=".doctor/releases/$server-$tag"
        if [[ ! -f "$dir/.ready" ]]; then
          mkdir -p "$dir"
          download "https://github.com/$repo/releases/download/$tag/$archive" "$dir/$archive"
          tar -xf "$dir/$archive" -C "$dir"
          touch "$dir/.ready"
        fi
      ) &
      jobs+=("$!")
    done
  done
  for job in "${jobs[@]}"; do wait "$job"; done
fi
