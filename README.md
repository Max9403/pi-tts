# pi-tts

Text-to-speech for [pi](https://pi.dev). Speak assistant replies automatically or on demand, using multiple providers — local (piper, espeak-ng) or cloud (OpenAI-compatible).

## Install

Already placed in the global extensions dir — no install step needed. To use it from another location, copy the directory and add it to your settings:

```json
{ "extensions": ["/path/to/pi-tts"] }
```

## Usage

| Command | Description |
| --------- | ------------- |
| `/tts` | Show status (provider, voice, available players) |
| `/tts on` | Auto-speak assistant replies |
| `/tts off` | Disable auto-speak |
| `/tts say <text>` | Speak arbitrary text |
| `/tts last` | Re-speak the last assistant reply |
| `/tts stop` | Stop current playback |
| `/tts provider <id>` | Set provider: `auto`, `piper`, `openai`, `espeak-ng`, `custom` |
| `/tts voice <name>` | Set voice (e.g. `amy`, `en_US-amy-medium`, `alloy`, `en-us+f3`) |

## Providers

| Provider | Install | Voice |
| ---------- | --------- | ------- |
| `piper` (local, best quality) | `sudo apt install piper-tts piper-voices-en-us` | `amy`, `lessac`, `bryce`, ... or full model name |
| `espeak-ng` (local, fast, robotic) | `sudo apt install espeak-ng` | `en-us+f3`, `en-gb-dan`, ... |
| `openai` (cloud) | `export OPENAI_API_KEY=...` | `alloy`, `nova`, `shimmer`, ... |
| `custom` (your own command) | see config | — |

Provider auto-detection order (when `provider: "auto"`): **piper > openai > espeak-ng > custom**.

## Configuration

Add a `tts` key to `~/.pi/agent/settings.json` (global) or `.pi/settings.json` (project):

```json
{
  "tts": {
    "auto": { "speak": false },
    "auto": { "speak": false, "slowToolMs": 5000 },
    "text": { "stripMarkdown": true, "removeCode": true, "maxChars": 0 },
    "provider": "auto",
    "voice": "",
    "piper": { "modelPath": "", "dataDir": "" },
    "espeakNg": { "command": "espeak-ng", "speed": 170, "pitch": 55, "volume": 100 },
    "openai": { "apiKey": "${OPENAI_API_KEY}", "model": "tts-1", "responseFormat": "mp3", "speed": 1.0 },
    "custom": { "command": "my-tts --out {outputFile} --text {text}", "format": "wav" },
    "playerCommand": ""
  }
}
```

- **`auto.speak`** — auto-speak after each assistant reply (also set via `/tts on`).
- **`auto.slowToolMs`** — if a tool keeps running this long, speak a "Still working: …" cue (default 5000; set `0` to disable).
- **`text.maxChars`** / **`auto.maxChars`** — optional cap on spoken length (default `0` = unlimited). Set a positive number to truncate.
- **`text.stripMarkdown`** / **`text.removeCode`** — clean markdown/code from spoken text.
- **`provider`** — `"auto"` or a specific provider id.
- **`voice`** — default voice (per-provider format).
- **`piper.modelPath`** — explicit `.onnx` path (auto-discovered from `/usr/share/piper-voices/` if empty).
- **`playerCommand`** — custom player template with `{outputFile}` placeholder (e.g. `"mpv --really-quiet --no-video {outputFile}"`).

## How it works

1. With auto-speak on, each assistant message is spoken as it finishes (`message_end`), in order. Messages with no text (pure reasoning or tool calls) are skipped. Fenced code blocks are never read raw — they become a short signpost like "Code block in TypeScript" (language-aware), so you still hear *that* there was code. Inline code is read as plain text. When a message is mostly code, a short "I made changes to X, Y" summary is appended instead.
2. Speech runs through a sequential queue: the next message waits for the previous playback to end, so nothing is cut off. `/tts stop` cancels queued speech and kills current playback.
3. Optionally, if a single tool runs longer than `auto.slowToolMs`, a short "Still working: …" cue is spoken (10s cooldown between cues).
4. Synthesis uses the selected provider. Playback uses the first available player: `mpv` → `ffplay` → `play` → `aplay` → `paplay` → `afplay` → `pw-play` (or your `playerCommand`). Temp files are cleaned up after playback.

## Adding a provider

Add a new class in `providers.ts` implementing `TtsProvider`, then register it in `createProviders()`:

```typescript
export class MyProvider implements TtsProvider {
  readonly id = "my";
  readonly name = "My Provider";
  async available(): Promise<boolean> { return true; }
  async synthesize(text: string, opts: {voice?: string}): Promise<SynthesisResult> {
    // ... write audio to file, return { filePath, mimeType, ext, label }
  }
}
```
