// TTS provider implementations.
//
// A provider synthesizes text into an audio file; the player module plays it.
// Local providers (espeak-ng, piper, custom command) need no API keys.
// Cloud providers (OpenAI-compatible) use fetch and a configured API key.
// Adding a new provider: implement TtsProvider, register it in createProviders.

import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EspeakNgConfig,
  OpenAiConfig,
  PiperConfig,
  TtsConfig,
} from "./config.ts";

export interface SynthesisResult {
  /** Absolute path to the written audio file (caller owns cleanup). */
  filePath: string;
  /** MIME type, used to pick/verify a player. */
  mimeType: string;
  /** Extension including dot, e.g. ".wav". */
  ext: string;
  /** Provider label for status display. */
  label: string;
}

export interface TtsProvider {
  readonly id: string;
  readonly name: string;
  /** Quick capability check (binary exists / API key configured). */
  available(): Promise<boolean>;
  /** Synthesize text to a file. Throws on failure with a useful message. */
  synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult>;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Locate an executable on PATH, or null. */
export async function findBinary(cmd: string): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      "sh",
      ["-c", `command -v -- "${cmd.replace(/"/g, '\\"')}"`],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", () => resolvePromise(null));
    child.on("close", (code) =>
      resolvePromise(
        code === 0 && out.trim() ? out.trim().split("\n")[0] : null,
      ),
    );
  });
}

/** Spawn a command, capture output, honor timeout + abort signal. */
export function runCommand(
  cmd: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer =
      opts.timeoutMs == null
        ? null
        : setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    const onAbort = () => child.kill("SIGKILL");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to start "${cmd}": ${e.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });

    if (opts.stdinText == null) {
      child.stdin?.end();
    } else {
      child.stdin?.write(opts.stdinText);
      child.stdin?.end();
    }

    function cleanup() {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  });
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

function formatToMime(ext: string): string {
  const map: Record<string, string> = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
  };
  return map[ext.toLowerCase()] ?? "application/octet-stream";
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
    private globalVoice?: string,
  ) {}

  private get command(): string {
    return this.cfg.command ?? "espeak-ng";
  }

  async available(): Promise<boolean> {
    return (await findBinary(this.command)) != null;
  }

  async synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
    const filePath = join(dir, "out.wav");
    const voice = opts.voice || this.cfg.voice || this.globalVoice || "";
    const args = ["-w", filePath];
    if (voice) args.push("-v", voice);
    if (this.cfg.speed) args.push("-s", String(this.cfg.speed));
    if (this.cfg.pitch != null) args.push("-p", String(this.cfg.pitch));
    if (this.cfg.volume != null) args.push("-a", String(this.cfg.volume));
    args.push(text);

    const res = await runCommand(this.command, args, {
      signal: opts.signal,
      timeoutMs: 60_000,
    });
    if (res.code !== 0) {
      throw new Error(
        `espeak-ng failed (${res.code}): ${res.stderr.trim() || "no output"}`,
      );
    }
    return { filePath, mimeType: "audio/wav", ext: ".wav", label: this.id };
  }
}

// ---------------------------------------------------------------------------
// Piper provider (high-quality neural voices, offline; pipx install piper-tts)
// ---------------------------------------------------------------------------

export class PiperProvider implements TtsProvider {
  readonly id = "piper";
  readonly name = "Piper (local)";

  constructor(
    private cfg: PiperConfig,
    private globalVoice?: string,
  ) {}

  private get command(): string {
    return this.cfg.command ?? "piper";
  }

  // Piper ships as either `piper` or `piper-tts` depending on the package.
  private async detectBinary(): Promise<string | null> {
    for (const candidate of [this.command, "piper", "piper-tts"]) {
      const found = await findBinary(candidate);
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

  // Discover available .onnx models from system directories.
  private async discoverVoices(): Promise<Map<string, string>> {
    const models = new Map<string, string>();
    const walk = (dir: string, depth = 0): void => {
      if (depth > 4 || !existsSync(dir)) return;
      let entries: string[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).map((e) =>
          join(dir, e.name),
        );
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.endsWith(".onnx")) {
          const name = entry
            .split("/")
            .pop()!
            .replace(/\.onnx$/, "");
          if (!models.has(name)) models.set(name, entry);
          // Also index by full relative path without extension.
          const rel = entry.slice(
            entry.indexOf("piper-voices") + "piper-voices".length + 1,
            entry.lastIndexOf(".onnx"),
          );
          if (!models.has(rel)) models.set(rel, entry);
        } else {
          try {
            if (statSync(entry).isDirectory()) walk(entry, depth + 1);
          } catch {
            /* skip */
          }
        }
      }
    };
    for (const base of PiperProvider.VOICE_DIRS) walk(base);
    return models;
  }

  // Resolve a voice spec to an actual .onnx model path.
  // Accepts: absolute path, or a voice name like en_US-amy-medium / amy.
  private async resolveModel(voice?: string): Promise<string> {
    const candidates = [this.cfg.modelPath, voice, this.globalVoice].filter(
      (v): v is string => Boolean(v),
    );

    const models = await this.discoverVoices();
    for (const cand of candidates) {
      // 1. Direct absolute/relative path that exists.
      // 1. Direct path that exists.
      if (cand.endsWith(".onnx") && existsSync(cand)) {
        return cand;
      }
      // 2. Exact model name (en_US-amy-medium).
      if (models.has(cand)) return models.get(cand)!;
      // 3. Partial match by voice base name (amy -> en_US-amy-medium).
      const stem = cand.replace(/\.onnx$/, "");
      for (const [name, path] of models) {
        if (
          name.startsWith(stem) ||
          name.endsWith("-" + stem) ||
          name.split("-").includes(stem)
        ) {
          return path;
        }
      }
    }

    // No explicit voice given: fall back to the first discovered model.
    if (models.size > 0) {
      return models.values().next().value as string;
    }

    throw new Error(
      "No piper voice model found. Set tts.piper.modelPath or /tts voice <name>. " +
        "Install voices: `sudo apt install piper-voices-en-us` (or similar).",
    );
  }

  async available(): Promise<boolean> {
    const bin = await this.detectBinary();
    if (!bin) return false;
    // Piper is available if it has a binary AND (a model configured OR discoverable voices).
    if (this.cfg.modelPath) return true;
    const models = await this.discoverVoices();
    return models.size > 0;
  }

  async synthesize(
    text: string,
    opts: { voice?: string; signal?: AbortSignal },
  ): Promise<SynthesisResult> {
    const bin = await this.detectBinary();
    if (!bin) throw new Error("piper binary not found");
    const modelPath = await this.resolveModel(opts.voice);

    const dir = await mkdtemp(join(tmpdir(), "pi-tts-"));
    const filePath = join(dir, "out.wav");
    const args = ["-m", modelPath, "-f", filePath, "-q"];
    if (this.cfg.dataDir) args.push("--espeak_data", this.cfg.dataDir);
    if (this.cfg.noiseScale != null) args.push("--noise_scale", String(this.cfg.noiseScale));
    if (this.cfg.noiseW != null) args.push("--noise_w", String(this.cfg.noiseW));
    if (this.cfg.lengthScale != null) args.push("--length_scale", String(this.cfg.lengthScale));

    const res = await runCommand(bin, args, {
      stdinText: text,
      signal: opts.signal,
      timeoutMs: 120_000,
    });
    if (res.code !== 0) {
      const detail =
        res.stderr.trim() || "check tts.piper.modelPath / voice name";
      throw new Error(`piper failed (${res.code}): ${detail}`);
    }
    return { filePath, mimeType: "audio/wav", ext: ".wav", label: this.id };
  }
}

// ---------------------------------------------------------------------------
// Custom command provider
// ---------------------------------------------------------------------------

export class CustomProvider implements TtsProvider {
  readonly id = "custom";
  readonly name = "Custom command";

  constructor(private cfg: { command?: string; format?: string }) {}

  async available(): Promise<boolean> {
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
    if (res.code !== 0 || !existsSync(filePath)) {
      throw new Error(
        `custom tts command failed (${res.code}): ${res.stderr.trim() || "output file not written"}`,
      );
    }
    return { filePath, mimeType: formatToMime(ext), ext, label: this.id };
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
    private globalVoice?: string,
  ) {}

  async available(): Promise<boolean> {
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

    const url = baseUrl.replace(/\/+$/, "") + "/audio/speech";
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    opts.signal?.addEventListener("abort", onSignal, { once: true });

    try {
      const response = await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model ?? "tts-1",
          voice: opts.voice || this.cfg.voice || this.globalVoice || "alloy",
          input: text,
          ...(this.cfg.responseFormat
            ? { response_format: this.cfg.responseFormat }
            : {}),
          ...(this.cfg.speed ? { speed: this.cfg.speed } : {}),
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
      return { filePath, mimeType: formatToMime(ext), ext, label: this.id };
    } catch (e: unknown) {
      if (e instanceof Error && e.name === "AbortError")
        throw new Error("TTS request cancelled");
      throw e;
    } finally {
      opts.signal?.removeEventListener("abort", onSignal);
    }
  }
}

// ---------------------------------------------------------------------------
// Factory + resolution
// ---------------------------------------------------------------------------

/** Build all provider instances (availability is checked lazily). */
export function createProviders(config: TtsConfig): TtsProvider[] {
  return [
    new PiperProvider(config.piper ?? {}, config.voice),
    new OpenAiProvider(config.openai ?? {}, config.voice),
    new EspeakNgProvider(config.espeakNg ?? {}, config.voice),
    new CustomProvider(config.custom ?? {}),
  ];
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
    if (await match.available()) return match;
    throw new Error(
      `Provider "${requested}" is configured but not available (missing binary, model path, or API key).`,
    );
  }

  for (const provider of providers) {
    if (await provider.available()) return provider;
  }
  throw new Error(
    "No TTS provider available. Install one: `espeak-ng` (simple), " +
      "`pipx install piper-tts` + a voice model (natural), or set OPENAI_API_KEY.",
  );
}
