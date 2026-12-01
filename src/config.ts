// Configuration loading for pi-tts.
//
// Sources (later wins):
//   1. global settings:  <agentDir>/settings.json  -> "tts" key
//   2. project settings: <cwd>/.pi/settings.json   -> "tts" key (trusted projects only)
//   3. env vars:         PI_TTS_AUTO_SPEAK, PI_TTS_PROVIDER, PI_TTS_VOICE, OPENAI_API_KEY
//
// String values support ${ENV_VAR} interpolation (resolved at read time).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** A JSON-like value (settings files are JSON). */
type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
type ConfigRecord = Record<string, unknown>;

/** Deep-merges plain objects; arrays and primitives in b win. */
export function deepMerge<T extends ConfigRecord>(
  a: T,
  b: ConfigRecord | undefined,
): T {
  if (!b) return a;
  const out: ConfigRecord = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      out[k] !== null &&
      typeof out[k] === "object" &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k] as ConfigRecord, v as ConfigRecord);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/** Raw command template; {outputFile} and {text} are replaced. */
export interface CustomTtsConfig {
  command?: string;
  format?: string;
}

/** espeak-ng local provider. */
export interface EspeakNgConfig {
  /** Command (default: espeak-ng). */
  command?: string;
  /** Voice, e.g. "en-us+f3". */
  voice?: string;
  /** Speed in words per minute. */
  speed?: number;
  /** Pitch 0-99. */
  pitch?: number;
  /** Volume (amplitude) 0-200, default 100. */
  volume?: number;
}

/** Piper TTS local provider. */
export interface PiperConfig {
  /** Piper binary or python module (default: piper). */
  command?: string;
  /** Voice model path (.onnx). */
  modelPath?: string;
  /** espeak-ng data dir for piper (--espeak_data). */
  dataDir?: string;
  /** Generator noise 0-1 (default 0.667). Lower = smoother. */
  noiseScale?: number;
  /** Phoneme width noise 0-1 (default 0.8). Lower = cleaner consonants. */
  noiseW?: number;
  /** Phoneme length scale (default 1.0). Higher = slower. */
  lengthScale?: number;
}

/** OpenAI-compatible HTTP provider. */
export interface OpenAiConfig {
  /** Base URL, e.g. https://api.openai.com/v1. */
  baseUrl?: string;
  /** API key; supports ${ENV_VAR}. */
  apiKey?: string;
  /** Model id, e.g. tts-1, gpt-4o-mini-tts. */
  model?: string;
  /** Voice id, e.g. alloy, nova, ahu. */
  voice?: string;
  /** Response format (default: mp3). */
  responseFormat?: string;
  /** Speed 0.25-4.0. */
  speed?: number;
  /** Request timeout in ms. */
  timeoutMs?: number;
}

export interface TtsConfig {
  /** Speak final assistant replies automatically. */
  auto?: { speak?: boolean; maxChars?: number; slowToolMs?: number };
  /** Text options for automatic speaking. */
  text?: { stripMarkdown?: boolean; removeCode?: boolean; maxChars?: number };
  /** Speak whole sentences while the reply streams (default off: speak at
  message end). Sentences inside unclosed code fences wait for the fence. */
  stream?: { speak?: boolean };
  /** Active provider id or "auto" (detect best available). */
  provider?: string;
  /** Playback rate for all providers, 0.25-4.0 (1 = natural). Maps to
  piper length_scale, espeak-ng wpm, and the OpenAI speed parameter. */
  speed?: number;
  /** Default voice, e.g. "en-us+f3", "en_US-lessac-medium", "alloy". */
  voice?: string;
  /** Custom player command template. {outputFile} is replaced. */
  playerCommand?: string;
  /** Raw command template; {outputFile} and {text} are replaced. */
  custom?: CustomTtsConfig;
  espeakNg?: EspeakNgConfig;
  piper?: PiperConfig;
  openai?: OpenAiConfig;
  [key: string]: unknown;
}

export const TTS_DEFAULTS: TtsConfig = {
  auto: { speak: false },
  text: { stripMarkdown: true, removeCode: true },
  provider: "auto",
  voice: "",
  espeakNg: {},
  piper: {},
  openai: {},
};

const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const INTERPOLATE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Recursively expand ${ENV_VAR} references in string values. */
function expandEnvStrings(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return value.replace(
      INTERPOLATE_RE,
      (whole, name) => process.env[name] ?? whole,
    );
  }
  if (Array.isArray(value)) return value.map(expandEnvStrings);
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value))
      out[k] = expandEnvStrings(v as JsonValue);
    return out;
  }
  return value;
}

function readSettingsTts(path: string): ConfigRecord | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isPlainObject(parsed)) {
      const tts = parsed.tts;
      if (isPlainObject(tts)) return tts;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Load merged TTS config. Never throws: falls back to defaults on bad config.
 * Project settings only apply when the project is trusted (matching how pi
 * itself gates `.pi/settings.json`).
 */
export function loadTtsConfig(
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
): TtsConfig {
  let config = deepMerge(
    TTS_DEFAULTS,
    readSettingsTts(join(agentDir, "settings.json")),
  );
  if (projectTrusted) {
    config = deepMerge(
      config,
      readSettingsTts(join(cwd, ".pi", "settings.json")),
    );
  }

  const envAuto = process.env.PI_TTS_AUTO_SPEAK;
  if (envAuto !== undefined) {
    config.auto = {
      ...config.auto,
      speak: envAuto === "1" || envAuto.toLowerCase() === "true",
    };
  }
  if (process.env.PI_TTS_PROVIDER)
    config.provider = process.env.PI_TTS_PROVIDER;
  if (process.env.PI_TTS_VOICE) config.voice = process.env.PI_TTS_VOICE;

  // Convenience: OPENAI_API_KEY enables the openai-compatible provider via env.
  if (process.env.OPENAI_API_KEY) {
    config.openai = { ...config.openai };
    config.openai.apiKey = config.openai.apiKey || "${OPENAI_API_KEY}";
    config.openai.baseUrl = config.openai.baseUrl || OPENAI_DEFAULT_BASE_URL;
  }

  // SAFETY: config is a TtsConfig with only JSON-safe values; expandEnvStrings preserves shape.
  return expandEnvStrings(
    config as unknown as JsonValue,
  ) as unknown as TtsConfig;
}

// pi's settings manager serializes writes with proper-lockfile: a lock dir
// at `<settings.json>.lock`, staleness judged by its mtime (10s default).
// Mirror that protocol so /tts setting changes cannot lose or interleave
// with writes pi makes concurrently.
const LOCK_STALE_MS = 10_000;
const LOCK_RETRIES = 10;
const LOCK_RETRY_DELAY_MS = 20;

function acquireLockSync(lockPath: string): boolean {
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    try {
      mkdirSync(lockPath);
      return true;
    } catch (e: unknown) {
      const code = (e as { code?: string })?.code;
      if (code !== "EEXIST") return false;
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true; // vanished between mkdir and stat
      }
      if (stale) {
        try {
          rmSync(lockPath, { recursive: true, force: true });
        } catch {
          /* next attempt retries mkdir */
        }
        continue;
      }
      sleepSync(LOCK_RETRY_DELAY_MS);
    }
  }
  return false;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Merge a partial patch into the global settings "tts" key, preserving all
 * other settings keys. Best effort: gives up silently if settings stay
 * locked (pi's own writes win; the user can retry).
 */
export function writeTtsSetting(
  agentDir: string,
  patch: Partial<TtsConfig>,
): void {
  const settingsPath = join(agentDir, "settings.json");
  const lockPath = settingsPath + ".lock";
  try {
    mkdirSync(resolve(settingsPath, ".."), { recursive: true });
    if (!acquireLockSync(lockPath)) return;
    try {
      let data: Record<string, JsonValue> = {};
      try {
        const parsed: unknown = JSON.parse(
          readFileSync(settingsPath, "utf8"),
        );
        if (isPlainObject(parsed)) {
          // SAFETY: isPlainObject(parsed) confirms object shape; JSON values are JsonValue-safe.
          data = parsed as unknown as Record<string, JsonValue>;
        }
      } catch {
        /* missing or corrupt -> start fresh */
      }
      // SAFETY: isPlainObject guards the tts shape; values are JSON from settings.json.
      const currentTts = isPlainObject(data.tts)
        ? (data.tts as unknown as Record<string, JsonValue>)
        : {};
      // SAFETY: patch is a Partial<TtsConfig> (JSON-safe); deepMerge returns a ConfigRecord.
      data.tts = deepMerge(
        currentTts,
        patch as unknown as ConfigRecord,
      ) as unknown as JsonValue;
      // Write-then-rename: readers (including pi) never observe a
      // half-written settings file even if we die mid-write.
      const tmpPath = `${settingsPath}.tmp-${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n");
      renameSync(tmpPath, settingsPath);
    } finally {
      try {
        rmSync(lockPath, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* best effort */
  }
}
