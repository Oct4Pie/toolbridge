# Generated API types

`npm run generate:types` samples live OpenRouter and Ollama responses and
generates TypeScript with quicktype. It needs a local Ollama server and an
OpenRouter key in `BACKEND_LLM_API_KEY`. Update model IDs in
`scripts/generate-api-types.sh` if the configured models are unavailable.

Import `OpenAI` or `Ollama` from `index.ts`, or import an endpoint type
directly. Add endpoints in the generation script, then regenerate and run
`npm run type-check`. Regeneration overwrites generated files.
