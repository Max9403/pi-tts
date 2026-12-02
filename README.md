# pi-tts

Text-to-speech for [pi](https://pi.dev). Assistant messages are spoken as they
finish, in order, using local or cloud TTS providers. Code blocks are never read
raw — you hear a short signpost ("Code block in TypeScript") and, when files
were edited, a one-line summary instead.

## Requirements

Pick **one** TTS provider and make sure an **audio player** is installed:

| TTS provider | Install | Notes |
| --- | --- | --- |
| `piper` | `sudo apt install piper-tts piper-voices-en-us` | Best local quality, offline |
| `espeak-ng` | `sudo apt install espeak-ng` | Fast, offline, robotic |
| `openai` | `export OPENAI_API_KEY=...` | Cloud (any OpenAI-compatible API) |
| `custom` | your own shell command | Full control, see config |

Audio players (first found is used): `mpv`, `ffplay`, `play`, `aplay`,
`paplay`, `afplay`, `pw-play`. Or supply your own via `playerCommand`.

## Install

**Option A** — install via pi (recommended):
```sh
pi install git:github.com/Max9403/pi-tts
pi install https://github.com/Max9403/pi-tts  # same thing
```

**Option B** — use a local directory anywhere and register the path in
`~/.pi/agent/settings.json`:
```json
{ "packages": ["/path/to/pi-tts"] }
```
Then restart pi or run `/reload`.

## Usage

| Command | Description |
| --- | --- |
| `/tts` | Show status (provider, voice, players) |
| `/tts on` | Auto-speak assistant messages |
| `/tts off` | Disable auto-speak |
| `/tts say <text>` | Speak arbitrary text |
| `/tts last` | Re-speak the last assistant message |
| `/tts stop` | Stop playback and cancel queued speech |
| `/tts provider <id>` | Set provider: `auto`, `piper`, `openai`, `espeak-ng`, `custom` |
| `/tts voice <name>` | Set voice (e.g. `en_US-amy-medium`, `alloy`, `en-us+f3`) |
| `/tts voices` | List installed piper voice names |

Provider auto-detection order (when `provider: "auto"`):
**piper > openai > espeak-ng > custom**. In `auto` mode, if the chosen
provider's synthesis fails (corrupt model, API error), the next available
provider is tried before reporting an error.

## Configuration

Add a `tts` key to `~/.pi/agent/settings.json` (global) or
`.pi/settings.json` (project; loaded only after pi grants project trust).
All keys optional; project settings override global. Values may use
`${ENV_VAR}` interpolation.

```json
{
  "tts": {
    "auto": {
      "speak": true,
      "slowToolMs": 5000
    },
    "text": {
      "stripMarkdown": true,
      "removeCode": true,
      "maxChars": 0
    },
    "provider": "auto",
    "speed": 1.0,
    "voice": "en_US-amy-medium",
    "stream": { "speak": true },
    "piper": {
      "modelPath": "",
      "dataDir": "",
      "noiseW": 0.5,
      "noiseScale": 0.5,
      "lengthScale": 0.9
    },
    "espeakNg": {
      "command": "espeak-ng",
      "voice": "en-us+f3",
      "speed": 170,
      "pitch": 55
    },
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "${OPENAI_API_KEY}",
      "model": "tts-1",
      "voice": "alloy",
      "responseFormat": "mp3",
      "speed": 1.0
    },
    "custom": {
      "command": "my-tts --out {outputFile} --text {text}",
      "format": "wav"
    },
    "playerCommand": ""
  }
}
```

### Key options

- **`auto.speak`** — auto-speak each assistant message (also `/tts on|off`).
- **`auto.slowToolMs`** — if a tool runs longer than this, speak a
  "Still working: …" cue (10s cooldown between cues). `0` disables.
- **`auto.maxChars`** / **`text.maxChars`** — cap on spoken text length
  (default `0` = unlimited).
- **`text.stripMarkdown`** — clean markdown for speech (default `true`).
- **`text.removeCode`** — replace code blocks with signposts instead of
  reading them (default `true`). Inline code is always read as plain text.
- **`provider`** — `"auto"` or a provider id.
- **`speed`** — playback rate for all providers, 0.25-4.0 (default `1`).
  Maps to piper `length_scale` (inverse), espeak-ng wpm, and the OpenAI
  `speed` parameter. Provider-level speed options still apply on top.
- **`stream.speak`** — speak whole sentences while the reply is still
  generating (default `false` = speak when each message ends). Sentences
  wait for unclosed code fences, so code is never read raw mid-stream.
- **`voice`** — default voice (format depends on provider).

### Piper tuning

- **`lengthScale`** — speech speed. `1.0` is default; lower is faster
  (e.g. `0.9` ≈ 10% quicker, `0.8` ≈ 20%). Pitch is unchanged.
- **`noiseW`** / **`noiseScale`** — generator noise. Lower values produce
  smoother, cleaner speech (e.g. `0.5` reduces the slight lisp some voices
  have at defaults).
- **`modelPath`** — explicit `.onnx` file. If empty, voices are auto-discovered
  from `/usr/share/piper-voices/` (or a custom espeak-ng data dir via `dataDir`).
  Short names like `amy` resolve to `en_US-amy-medium` when unambiguous.

## Behavior

1. **Per-message speech** — each assistant message is spoken when it finishes
   (in order). Messages with no text (pure tool calls or reasoning) are skipped.
   With `stream.speak`, each *sentence* is spoken as soon as it completes.
2. **Code handling** — fenced code blocks become signposts
   ("Code block in Python"), never raw code. Inline code is read as-is.
   Messages that contain file edits also get a summary:
   "I made changes to a.ts, b.ts."
3. **Natural references & quantities** — `docs/plan.md:763` is spoken "docs
   plan.md line 763", not "slash … colon seven sixty three". Also rewritten:
   `#L12-L14` anchors, `file.ts:10-25` ranges, `~/notes/todo.md` ("home
   notes todo.md"), URL schemes ("https://"), `->` arrows, `~27s` ("about 27
   seconds"), `~ 3 min`, `48px`/`500ms`/`60mb`/`1.5h`/`43ch` units, `5~10`
   ranges ("5 to 10"), and alternative lists — `on/off` → "on or off",
   `TLS/SSL` → "TLS or SSL", `669/750/755` → "669, 750 or 755",
   `33/42/43ch` → "33, 42 or 43 characters". Times (`10:30`), real paths
   (`src/app.ts`), dates (`12/01/2026`, `2026-01-12`), versions (`HTTP/2`),
   decades (`1990s`), and identifiers (`a1b2c3d`) are left alone.
4. **Tables** — markdown tables are never read left-to-right; each row
   becomes "column: value" pairs: "Table with 2 rows and 2 columns.
   Row 1: provider: piper. quality: high." While streaming, a table is held
   back and spoken as one piece once it is complete.
5. **Sequential queue** — the next message waits for the previous playback to
   end, so nothing is cut off. `/tts stop` cancels the queue, aborts an
   in-flight synthesis request, and kills playback.
6. **Slow-tool cue** — with `auto.slowToolMs` set, a long-running tool speaks
   "Still working: Running command: npm test" so silence means *working*, not
   *hung*.
7. **Playback** — non-blocking via the first available player (or
   `playerCommand`). Temp audio files are cleaned up automatically.

## Layout

```text
index.ts          extension entry (events, /tts command, speech queue)
src/config.ts     settings.json "tts" key: merge, env, interpolation, writes
src/text.ts       markdown -> speakable text
src/providers.ts  piper / openai / espeak-ng / custom synthesis
src/player.ts     audio player detection and playback
tests/            bun test suites (text cleaning, extension streaming)
```

## Adding a provider

Implement `TtsProvider` in `src/providers.ts` and register it in
`createProviders()`:

```ts
export class MyProvider implements TtsProvider {
  readonly id = "my";
  readonly name = "My Provider";
  available(): boolean { return true; }
  async synthesize(text: string, opts: { voice?: string; signal?: AbortSignal }): Promise<SynthesisResult> {
    // write audio to a file, then return { filePath, ext, label }
  }
}
```
