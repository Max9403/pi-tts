// TTS provider implementations.
//
// A provider synthesizes text into an audio file; the player module plays it.
// Local providers (espeak-ng, piper, custom command) need no API keys.
// Cloud providers (OpenAI-compatible) use fetch and a configured API key.
// Adding a new provider: implement TtsProvider, register it in createProviders.

import {
  accessSync,
  constants,
  type Dirent,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  EspeakNgConfig,
  OpenAiConfig,
  PiperConfig,
  TtsConfig,
} from "./config.ts";

export interface SynthesisResult {
  /** Absolute path to the written audio file (caller owns cleanup). */
  filePath: string;
  /** Extension including dot, e.g. ".wav". Used to pick a player. */
  ext: string;
  /** Provider label for status display. */
  label: string;
}

/** Settings from the "tts" config root applied to every provider. */
export interface ProviderGlobals {
  voice?: string;
  /** 0.25-4.0 playback rate, 1 = natural. */
  speed?: number;
}

export interface TtsProvider {
  readonly id: string;
  readonly name: string;
  /** Quick capability check (binary exists / API key configured). */
  available(): boolean;
  /** Synthesize text to a file. Throws on failure with a useful message. */
  synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult>;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

type KillKind = "timeout" | "abort" | null;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the run was SIGKILLed instead of exiting on its own. */
  killed: KillKind;
}

// Providers and players probe the same binaries on every utterance; PATH
// lookups are cached for the process lifetime (new binaries need /reload).
const binaryCache = new Map<string, string | null>();

/** Locate an executable on PATH, or null. Cached; no shell involved. */
export function findBinary(cmd: string): string | null {
  if (binaryCache.has(cmd)) return binaryCache.get(cmd) ?? null;
  const found = resolveOnPath(cmd);
  binaryCache.set(cmd, found);
  return found;
}

function resolveOnPath(cmd: string): string | null {
  if (cmd.includes("/")) return isExecutable(cmd) ? cmd : null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const cand = join(dir, cmd);
    if (isExecutable(cand)) return cand;
  }
  return null;
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Spawn a command, capture output, honor timeout + abort signal. */
export function runCommand(
  cmd: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<RunResult> {
  const { promise, resolve: resolveRun, reject: rejectRun } =
    Promise.withResolvers<RunResult>();
  const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let settled = false;
  let killed: KillKind = null;
  const timer =
    opts.timeoutMs == null
      ? undefined
      : setTimeout(() => {
          killed = "timeout";
          child.kill("SIGKILL");
        }, opts.timeoutMs);
  const onAbort = () => {
    killed = "abort";
    child.kill("SIGKILL");
  };
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  child.on("error", (e: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectRun(new Error(`Failed to start "${cmd}": ${e.message}`));
  });
  child.on("close", (code) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveRun({ code: code ?? -1, stdout, stderr, killed });
  });

  if (opts.stdinText == null) {
    child.stdin?.end();
  } else {
    // A child that exits early (bad model path) closes stdin while a large
    // payload is still buffered. Without this handler the resulting EPIPE
    // escapes as an uncaughtException and takes down the whole pi process.
    child.stdin?.on("error", () => {});
    child.stdin?.write(opts.stdinText);
    child.stdin?.end();
  }

  function cleanup() {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
  return promise;
}

/** Run a template like "cmd --out {outputFile}" via shell, replacing {vars}. */
export async function runTemplate(
  template: string,
  vars: Record<string, string>,
  opts: { timeoutMs?: number; signal?: AbortSignal },
): Promise<RunResult> {
  let command = template;
  for (const [k, v] of Object.entries(vars)) {
    command = command.split(`{${k}}`).join(v);
  }
  return runCommand("sh", ["-c", command], opts);
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Remove a synthesis temp dir (best effort). */
export async function cleanupFile(filePath: string): Promise<void> {
  try {
    await rm(join(filePath, ".."), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// espeak-ng provider (robotic but fast and universal on Linux)
// ---------------------------------------------------------------------------

export class EspeakNgProvider implements TtsProvider {
  readonly id = "espeak-ng";
  readonly name = "eSpeak NG (local)";

  constructor(
    private cfg: EspeakNgConfig,
    private globals: ProviderGlobals = {},
  ) {}

  private get command(): string {
    return this.cfg.command ?? "espeak-ng";
  }

  available(): boolean {
    return findBinary(this.command) != null;
  }

  async synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
    const filePath = join(dir, "out.wav");
    const voice = opts.voice || this.cfg.voice || this.globals.voice || "";
    // espeak-ng has no rate multiplier: fold tts.speed into the wpm value.
    const wpm = Math.round((this.cfg.speed ?? 175) * (this.globals.speed ?? 1));
    const args = ["-w", filePath, "--stdin"];
    if (voice) args.push("-v", voice);
    args.push("-s", String(wpm));
    if (this.cfg.pitch != null) args.push("-p", String(this.cfg.pitch));
    if (this.cfg.volume != null) args.push("-a", String(this.cfg.volume));

    // Text travels over stdin: argv breaks on leading-dash text
    // ("-5 degrees") and on replies larger than ARG_MAX.
    const res = await runCommand(this.command, args, {
      stdinText: text,
      signal: opts.signal,
      timeoutMs: 60_000,
    });
    if (res.killed === "timeout") throw new Error("espeak-ng timed out");
    if (res.killed === "abort") throw new Error("espeak-ng cancelled");
    if (res.code !== 0) {
      throw new Error(
        `espeak-ng failed (${res.code}): ${res.stderr.trim() || "no output"}`,
      );
    }
    return { filePath, ext: ".wav", label: this.id };
  }
}

// ---------------------------------------------------------------------------
// Piper provider (high-quality neural voices, offline; apt/pipx piper-tts)
// ---------------------------------------------------------------------------

export class PiperProvider implements TtsProvider {
  readonly id = "piper";
  readonly name = "Piper (local)";

  constructor(
    private cfg: PiperConfig,
    private globals: ProviderGlobals = {},
  ) {}

  private get command(): string {
    return this.cfg.command ?? "piper";
  }

  // Piper ships as either `piper` or `piper-tts` depending on the package.
  private detectBinary(): string | null {
    for (const candidate of [this.command, "piper", "piper-tts"]) {
      const found = findBinary(candidate);
      if (found) return found;
    }
    return null;
  }

  // Known system directories where piper voices are installed.
  private static VOICE_DIRS = [
    "/usr/share/piper-voices",
    "/usr/local/share/piper-voices",
    "/usr/share/piper",
  ];

  // The voice scan walks ~2.6 GB of model trees; cache it for the process
  // lifetime (new voice packages need /reload to be noticed).
  private static voiceCache: Map<string, string> | null = null;

  /** Voice name (and quality-suffixed relative path) -> .onnx model path. */
  static discoverVoices(): Map<string, string> {
    if (PiperProvider.voiceCache) return PiperProvider.voiceCache;
    const models = new Map<string, string>();
    const walk = (dir: string, depth = 0): void => {
      if (depth > 4) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const entry = join(dir, e.name);
        if (entry.endsWith(".onnx")) {
          const name = e.name.replace(/\.onnx$/, "");
          if (!models.has(name)) models.set(name, entry);
          // Also index by path under a voices root,
          // e.g. en/en_US/amy/medium/en_US-amy-medium.
          const rootIdx = entry.indexOf("piper-voices/");
          if (rootIdx >= 0) {
            const rel = entry.slice(
              rootIdx + "piper-voices/".length,
              entry.lastIndexOf(".onnx"),
            );
            if (!models.has(rel)) models.set(rel, entry);
          }
        } else if (
          e.isDirectory() ||
          (e.isSymbolicLink() && isDirectory(entry))
        ) {
          walk(entry, depth + 1);
        }
      }
    };
    for (const base of PiperProvider.VOICE_DIRS) walk(base);
    PiperProvider.voiceCache = models;
    return models;
  }

  // Voice names carry a quality suffix (low/medium/high); prefer the best.
  private static qualityRank(pathOrName: string): number {
    const name = pathOrName.split("/").pop() ?? pathOrName;
    if (name.endsWith("-high") || pathOrName.includes("/high/")) return 3;
    if (name.endsWith("-medium") || pathOrName.includes("/medium/")) return 2;
    return 1;
  }

  /** Highest-quality model among unique paths (first wins on ties). */
  private static pickBest(models: Map<string, string>): string | null {
    const seen = new Set<string>();
    let best: string | null = null;
    let bestRank = -1;
    for (const [, path] of models) {
      if (seen.has(path)) continue;
      seen.add(path);
      const rank = PiperProvider.qualityRank(path);
      if (rank > bestRank) {
        bestRank = rank;
        best = path;
      }
    }
    return best;
  }

  /**
   * Resolve a voice spec to an .onnx path. Accepts an .onnx file path, an
   * exact model name (en_US-amy-medium), or a short name (amy). When a short
   * name matches several models, the highest quality wins. An explicitly
   * requested voice that matches nothing throws with the installed list
   * instead of silently speaking in some other voice.
   */
  private resolveModel(voice?: string): string {
    const wanted = [this.cfg.modelPath, voice, this.globals.voice].filter(
      (v): v is string => Boolean(v),
    );
    const models = PiperProvider.discoverVoices();

    for (const cand of wanted) {
      // 1. Direct path that exists.
      if (cand.endsWith(".onnx") && existsSync(cand)) return cand;
      // 2. Exact model name (en_US-amy-medium).
      const exact = models.get(cand);
      if (exact) return exact;
      // 3. Partial match by voice base name (amy -> en_US-amy-medium),
      //    preferring the highest quality.
      const stem = cand.replace(/\.onnx$/, "");
      const matches: { name: string; path: string }[] = [];
      for (const [name, path] of models) {
        if (name.includes("/")) continue; // skip rel-path duplicate keys
        if (
          name === stem ||
          name.endsWith("-" + stem) ||
          name.startsWith(stem + "-") ||
          name.split("-").includes(stem)
        ) {
          matches.push({ name, path });
        }
      }
      if (matches.length > 0) {
        matches.sort(
          (a, b) =>
            PiperProvider.qualityRank(b.name) -
              PiperProvider.qualityRank(a.name) ||
            a.name.localeCompare(b.name),
        );
        return matches[0].path;
      }
    }

    // Nothing requested: fall back to the best installed voice.
    if (wanted.length === 0) {
      const best = PiperProvider.pickBest(models);
      if (best) return best;
    }

    const names = [...models.keys()]
      .filter((k) => !k.includes("/"))
      .sort();
    const sample = names.slice(0, 8).join(", ");
    throw new Error(
      `No piper voice matches "${wanted[wanted.length - 1] ?? ""}". ` +
        (names.length
          ? `Installed: ${sample}${names.length > 8 ? ", …" : ""}. `
          : "No voices installed. ") +
        "Set tts.piper.modelPath or /tts voice <name>.",
    );
  }

  available(): boolean {
    if (!this.detectBinary()) return false;
    // Piper is available if it has a binary AND (a model configured OR
    // discoverable voices).
    if (this.cfg.modelPath) return true;
    return PiperProvider.discoverVoices().size > 0;
  }

  async synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const bin = this.detectBinary();
    if (!bin) throw new Error("piper binary not found");
    const modelPath = this.resolveModel(opts.voice);

    const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
    const filePath = join(dir, "out.wav");
    const args = ["-m", modelPath, "-f", filePath, "-q"];
    if (this.cfg.dataDir) args.push("--espeak_data", this.cfg.dataDir);
    if (this.cfg.noiseScale != null)
      args.push("--noise_scale", String(this.cfg.noiseScale));
    if (this.cfg.noiseW != null)
      args.push("--noise_w", String(this.cfg.noiseW));
    // length_scale is duration-per-phoneme (inverse of rate); fold tts.speed
    // in so a single 0.25-4.0 value speeds piper up/down like the others.
    const speed = this.globals.speed ?? 1;
    args.push(
      "--length_scale",
      String(((this.cfg.lengthScale ?? 1) / speed).toFixed(3)),
    );

    const res = await runCommand(bin, args, {
      stdinText: text,
      signal: opts.signal,
      timeoutMs: 120_000,
    });
    if (res.killed === "timeout") {
      throw new Error(
        `piper timed out after 120s synthesizing ${text.length} chars`,
      );
    }
    if (res.killed === "abort") throw new Error("piper cancelled");
    if (res.code !== 0) {
      const detail =
        res.stderr.trim() || "check tts.piper.modelPath / voice name";
      throw new Error(`piper failed (${res.code}): ${detail}`);
    }
    return { filePath, ext: ".wav", label: this.id };
  }
}

// ---------------------------------------------------------------------------
// Custom command provider
// ---------------------------------------------------------------------------

export class CustomProvider implements TtsProvider {
  readonly id = "custom";
  readonly name = "Custom command";

  constructor(private cfg: { command?: string; format?: string }) {}

  available(): boolean {
    return Boolean(this.cfg.command);
  }

  async synthesize(
    text: string,
    opts: { signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const command = this.cfg.command;
    if (!command)
      throw new Error("custom provider requires tts.custom.command");
    const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
    const ext = "." + (this.cfg.format ?? "wav");
    const filePath = join(dir, "out" + ext);

    const res = await runTemplate(
      command,
      { outputFile: filePath, text: shellEscape(text) },
      { signal: opts.signal, timeoutMs: 120_000 },
    );
    if (res.killed === "timeout")
      throw new Error("custom tts command timed out");
    if (res.killed === "abort") throw new Error("custom tts cancelled");
    if (res.code !== 0 || !existsSync(filePath)) {
      throw new Error(
        `custom tts command failed (${res.code}): ${res.stderr.trim() || "output file not written"}`,
      );
    }
    return { filePath, ext, label: this.id };
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible provider (OpenAI, Groq, Azure-compatible, local servers)
// ---------------------------------------------------------------------------

export class OpenAiProvider implements TtsProvider {
  readonly id = "openai";
  readonly name = "OpenAI-compatible";

  constructor(
    private cfg: OpenAiConfig,
    private globals: ProviderGlobals = {},
  ) {}

  available(): boolean {
    const apiKey = this.cfg.apiKey;
    return Boolean(apiKey && !apiKey.includes("${"));
  }

  async synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const baseUrl = this.cfg.baseUrl ?? "https://api.openai.com/v1";
    const apiKey = this.cfg.apiKey;
    if (!apiKey) {
      throw new Error(
        "openai provider needs an API key (env OPENAI_API_KEY or tts.openai.apiKey)",
      );
    }
    const timeoutMs = this.cfg.timeoutMs ?? 60_000;

    const url = baseUrl.replace(/\/+$/, "") + "/audio/speech";
    const timeout = AbortSignal.timeout(timeoutMs);

    const signal = opts.signal
      ? AbortSignal.any([opts.signal, timeout])
      : timeout;

    try {
      const response = await fetch(url, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model ?? "tts-1",
          voice: opts.voice || this.cfg.voice || this.globals.voice || "alloy",
          input: text,
          ...(this.cfg.responseFormat
            ? { response_format: this.cfg.responseFormat }
            : {}),
          // Omit when neutral: some OpenAI-compatible servers reject speed.
          ...((this.cfg.speed ?? this.globals.speed ?? 1) !== 1
            ? { speed: this.cfg.speed ?? this.globals.speed ?? 1 }
            : {}),
        }),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `TTS API ${response.status}: ${body.slice(0, 300) || response.statusText}`,
        );
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
      const ext = "." + (this.cfg.responseFormat ?? "mp3");
      const filePath = join(dir, "out" + ext);
      await writeFile(filePath, buffer);
      return { filePath, ext, label: this.id };
    } catch (e: unknown) {
      // fetch aborts with a DOMException: TimeoutError when the request
      // timeout fired, AbortError when the caller's signal aborted.
      if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) {
        if (!opts.signal?.aborted)
          throw new Error(`TTS request timed out after ${timeoutMs}ms`);
        throw new Error("TTS request cancelled");
      }
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Factory + resolution
// ---------------------------------------------------------------------------

/** Build all provider instances (availability is checked lazily). */
export function createProviders(config: TtsConfig): TtsProvider[] {
  const globals: ProviderGlobals = {
    voice: config.voice,
    speed: typeof config.speed === "number" && config.speed > 0 ? config.speed : undefined,
  };
  return [
    new PiperProvider(config.piper ?? {}, globals),
    new OpenAiProvider(config.openai ?? {}, globals),
    new EspeakNgProvider(config.espeakNg ?? {}, globals),
    new CustomProvider(config.custom ?? {}),
  ];
}

/** Installed piper voice names (deduped), sorted. */
export function listInstalledVoices(): string[] {
  const names = new Set<string>();
  for (const name of PiperProvider.discoverVoices().keys())
    if (!name.includes("/")) names.add(name);
  return [...names].sort();
}

/**
 * Resolve the active provider:
 * - explicit config.provider: "piper" | "openai" | "espeak-ng" | "custom"
 * - "auto" (default): first available provider in preference order:
 *   piper (best local quality) > openai (if key set) > espeak-ng > custom
 */
export async function resolveProvider(
  config: TtsConfig,
  providers: TtsProvider[],
): Promise<TtsProvider> {
  const requested = (config.provider ?? "auto").toLowerCase();

  if (requested !== "auto") {
    const match = providers.find((p) => p.id === requested);
    if (!match) {
      throw new Error(
        `Unknown TTS provider "${config.provider}". Valid: ${providers.map((p) => p.id).join(", ")}`,
      );
    }
    if (match.available()) return match;
    throw new Error(
      `Provider "${requested}" is configured but not available (missing binary, model path, or API key).`,
    );
  }

  for (const provider of providers) {
    if (provider.available()) return provider;
  }
  throw new Error(
    "No TTS provider available. Install one: `espeak-ng` (simple), " +
      "`pipx install piper-tts` + a voice model (natural), or set OPENAI_API_KEY.",
  );
}

/**
 * Synthesize with the resolved provider, falling back to the next available
 * ones when synthesis itself fails (corrupt model, transient API error).
 * An aborted signal rethrows immediately instead of trying more providers.
 */
export async function synthesizeWithFallback(
  config: TtsConfig,
  text: string,
  opts: { voice?: string; signal?: AbortSignal },
): Promise<{ provider: TtsProvider; synthesis: SynthesisResult }> {
  const providers = createProviders(config);
  const primary = await resolveProvider(config, providers);
  // Explicit single-provider configs must not silently change provider.
  const requested = (config.provider ?? "auto").toLowerCase();
  const candidates =
    requested === "auto"
      ? [primary, ...providers.filter((p) => p !== primary && p.available())]
      : [primary];

  const errors: string[] = [];
  for (const provider of candidates) {
    try {
      const synthesis = await provider.synthesize(text, opts);
      return { provider, synthesis };
    } catch (e: unknown) {
      if (opts.signal?.aborted) throw new Error("cancelled");
      errors.push(
        `${provider.id}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  throw new Error(errors.join("; "));
}
