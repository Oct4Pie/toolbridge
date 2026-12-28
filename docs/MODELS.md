# Tool calls by model

How often models call tools correctly through ToolBridge, measured on 27 and 28 December 2026.
"Native" sends the tools to the backend. "XML" and "JSON" describe them in the prompt
([`toolFormat`](LEGACY.md)).

Correct replies out of valid tries, over seven checks: one call, three calls, two different tools,
nested arguments, writing a code file, a question that needs no tool, and an answer from a tool's result.

| Model                        | Native | XML   | JSON  |
| ---------------------------- | ------ | ----- | ----- |
| Particle 1                   | 29/30  | 27/28 | 24/25 |
| Nemotron 3.5 Super VL        | 30/35  | 34/35 | 34/35 |
| Nemotron 3.5 Lightning       | 25/35  | 34/35 | 32/35 |
| Nemotron 3 Nano Omni 30B     | 27/35  | 35/35 | 31/35 |
| Flint 1.1                    | 34/35  | 34/34 | 32/34 |
| Intellect 4                  | 31/31  | 20/21 | 14/24 |
| LFM 3 1.7B                   | 35/35  | 23/35 | 32/35 |
| LFM 3, local Ollama          | 35/35  | 19/35 | 28/35 |
| Five different calls at once | 14/33  | 13/36 | 7/36  |

The last row is a harder check, over all models.

- All models but the local LFM are the free ones on OpenRouter. Their median reply took 2.9 s with XML
  and 2.3 s with JSON.
- Most native results of the hosted models are from an earlier run than the others.
- Each check ran up to five times per model, so a difference of a few replies means little. Replies
  that failed at the provider, such as rate limits, don't count.
- Some replies were used to fix the parser and then scored again, which helps XML and JSON a little.
- Where a JSON call was missing, the token counts suggest that the server had often taken it out.

To measure a model:

```sh
npm run build
OPENROUTER_API_KEY=... node scripts/bench-models.mjs --out results.jsonl provider/model
node scripts/bench-models.mjs --out results.jsonl ollama/model
```
