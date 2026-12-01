// pi-tts — text-to-speech for pi.
//
// Speak assistant replies (automatically or on demand) via multiple TTS
// providers: local (piper, espeak-ng), OpenAI-compatible cloud APIs, or a
// custom command. Playback uses any common audio player (mpv, ffplay, aplay...).
//
// Commands:
//   /tts                   — show status
//   /tts on|off            — toggle auto-speak of assistant replies
//   /tts say <text>        — speak arbitrary text
//   /tts last              — (re)speak the last assistant reply
//   /tts stop              — stop current playback and cancel queued speech
//   /tts provider <id>     — set provider: auto|piper|openai|espeak-ng|custom
//   /tts voice <name>      — set voice (e.g. en_US-lessac-medium, alloy, en-us+f3)
//   /tts voices            — list installed voice names (piper)
//
// Config: "tts" key in settings.json (global or project), see README.md.

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTtsConfig, writeTtsSetting, type TtsConfig } from "./src/config.ts";
import {
  createProviders,
  cleanupFile,
  listInstalledVoices,
  resolveProvider,
  synthesizeWithFallback,
} from "./src/providers.ts";
import {
  listAvailablePlayers,
  playFile,
  resolvePlayer,
  type PlayHandle,
} from "./src/player.ts";
import {
  cleanTextForSpeech,
  extractSpeakableProgress,
} from "./src/text.ts";

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

type Notify = (msg: string, kind?: "info" | "error" | "warning") => void;

interface SpeakResult {
  ok: boolean;
  error?: string;
  providerId?: string;
  player?: string;
}

export default function (pi: ExtensionAPI) {
  let agentDir = "";
  let cwd = "";
  let trusted = false;
  let autoSpeak = false;
  let lastHandle: PlayHandle | null = null;
  let lastAssistantText = "";
  let autoSpeakQueue = Promise.resolve();
  let queueGeneration = 0;
  // Cancels the synthesis of whichever utterance is in flight; /tts stop and
  // session teardown abort it so queued work dies instead of still playing.
  let activeAbort: AbortController | null = null;
  let slowToolTimer: ReturnType<typeof setTimeout> | null = null;
  let slowToolCallId: string | null = null;
  let uiNotify: Notify = () => {};
  // Sentence streaming: how much of the currently-generating assistant
  // message has already been enqueued for speech.
  let streamConsumed = 0;
  let streamingMessage = false;
  // Per-utterance stream errors would spam during a provider outage;
  // surface at most one per cooldown.
  let lastStreamErrorAt = 0;
  const STREAM_ERROR_COOLDOWN_MS = 30_000;

  // Best effort: remove synthesis temp dirs orphaned by crashes in previous
  // runs (a crashed piper run can leave a 60MB wav behind).
  function sweepStaleTempDirs(): void {
    try {
      const hourAgo = Date.now() - 3_600_000;
      for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith("pi-tts-")) continue;
        const p = join(tmpdir(), name);
        try {
          if (statSync(p).mtimeMs < hourAgo)
            rmSync(p, { recursive: true, force: true });
        } catch {
          /* raced with another cleanup */
        }
      }
    } catch {
      /* best effort */
    }
  }

  // Files touched by write/edit tool calls in a single assistant message.
  function editedFilesFromMessage(message: unknown): string[] {
    const msg = message as { role?: string; content?: unknown };
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
    const files: string[] = [];
    for (const item of msg.content) {
      const c = item as { type?: unknown; name?: unknown; arguments?: unknown };
      if (c?.type !== "toolCall" || typeof c.name !== "string") continue;
      if (c.name !== "write" && c.name !== "edit") continue;
      const args = c.arguments as { path?: unknown } | undefined;
      const filePath = args && typeof args.path === "string" ? args.path : "";
      if (!filePath) continue;
      if (!files.includes(filePath)) files.push(filePath);
    }
    return files;
  }
  function basename(p: string): string {
    const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    return idx >= 0 ? p.slice(idx + 1) : p;
  }
  // A short speakable summary of file changes.
  function describeChanges(files: string[]): string {
    if (files.length === 0) return "";
    const names = files.map(basename);
    if (names.length === 1) return `I made changes to ${names[0]}.`;
    const shown = names.slice(0, 3).join(", ");
    const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
    return `I made changes to ${shown}${more}.`;
  }

  const getConfig = (): TtsConfig => loadTtsConfig(cwd, agentDir, trusted);
  function cleanOpts(config: TtsConfig) {
    return {
      stripMarkdown: config.text?.stripMarkdown,
      removeCode: config.text?.removeCode,
      maxChars: config.text?.maxChars ?? config.auto?.maxChars,
    };
  }
  function setUiNotify(fn: Notify): void {
    uiNotify = fn;
  }
  function stopPlayback(): void {
    activeAbort?.abort();
    activeAbort = null;
    lastHandle?.stop();
    lastHandle = null;
  }
  function clearSlowToolTimer(): void {
    clearTimeout(slowToolTimer ?? undefined);
    slowToolTimer = null;
    slowToolCallId = null;
  }
  // Short spoken label for an in-flight tool call, e.g. "Running npm install".
  function slowToolLabel(name: string, args: unknown): string {
    const a = (args ?? {}) as Record<string, unknown>;
    const pick = (...keys: string[]): string => {
      for (const k of keys) {
        const v = a[k];
        if (typeof v === "string" && v.trim())
          return v.trim().split("\n")[0].slice(0, 80);
      }
      return "";
    };
    if (name === "bash") return "Running command: " + (pick("command") || "shell");
    if (name === "write" || name === "edit")
      return "Working on " + basename(pick("path"));
    return "Working with " + name + " tool";
  }

  function assistantTextFromMessage(message: unknown): string {
    const msg = message as { role?: string; content?: unknown };
    if (msg?.role !== "assistant") return "";
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .flatMap((item) => {
          const c = item as { type?: unknown; text?: unknown };
          return c?.type === "text" && typeof c.text === "string"
            ? [c.text]
            : [];
        })
        .join("\n");
    }
    return "";
  }

  // Sequential speech queue: each utterance runs to completion before the
  // next starts. Never blocks the caller and never drops text while busy.
  function enqueueSpeak(
    text: string,
    opts: {
      voice?: string;
      notify?: Notify;
      /** Stream fragments skip the "Speaking via..." notice (would spam). */
      quiet?: boolean;
    } = {},
  ): Promise<SpeakResult> {
    const gen = queueGeneration;
    const result = autoSpeakQueue.then(async (): Promise<SpeakResult> => {
      // A stop since enqueue cancels this (and later) queued utterances.
      if (gen !== queueGeneration) return { ok: false, error: "Stopped" };
      if (!text || !text.trim()) return { ok: false, error: "Nothing to speak" };
      const config = getConfig();
      const abort = new AbortController();
      activeAbort = abort;
      try {
        const { provider, synthesis } = await synthesizeWithFallback(
          config,
          text.trim(),
          { voice: opts.voice, signal: abort.signal },
        );
        const playerSpec = resolvePlayer(
          synthesis.filePath,
          synthesis.ext,
          config.playerCommand,
        );
        if (!playerSpec) {
          await cleanupFile(synthesis.filePath);
          return {
            ok: false,
            error:
              `Audio generated by ${provider.id} but no player found. ` +
              "Install mpv/ffplay/aplay or set tts.playerCommand.",
          };
        }
        // Start playback, then hold the queue until it finishes so the next
        // message doesn't cut this one off mid-utterance.
        lastHandle?.stop();
        const handle = playFile(playerSpec, {
          onDone: (err) => {
            void cleanupFile(synthesis.filePath);
            if (err) opts.notify?.(`TTS playback error: ${err.message}`, "error");
          },
        });
        lastHandle = handle;
        if (!opts.quiet)
          opts.notify?.(`🔊 Speaking via ${provider.id} → ${playerSpec.id}`, "info");
        if (handle) await handle.done;
        return { ok: true, providerId: provider.id, player: playerSpec.id };
      } catch (e: unknown) {
        if (gen !== queueGeneration) return { ok: false, error: "Stopped" };
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        if (activeAbort === abort) activeAbort = null;
      }
    });
    // Re-arm the queue so the next utterance waits for this one's playback to
    // finish. Swallow rejections so a single failure never wedges the chain.
    autoSpeakQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // -------------------------------------------------------------------------
  // Lifecycle events
  // -------------------------------------------------------------------------

  pi.on("session_start", (_event, ctx) => {
    agentDir = getAgentDir();
    cwd = ctx.cwd;
    trusted = ctx.isProjectTrusted();
    sweepStaleTempDirs();
    const config = getConfig();
    autoSpeak = config.auto?.speak === true;
    if (ctx.hasUI) setUiNotify((msg, kind) => ctx.ui.notify(msg, kind ?? "info"));
    if (autoSpeak) {
      ctx.ui.notify(
        config.stream?.speak
          ? "🔊 pi-tts: auto-speak ON (sentence streaming)"
          : "🔊 pi-tts: auto-speak ON",
        "info",
      );
    }
  });
  pi.on("session_shutdown", () => {
    queueGeneration++;
    stopPlayback();
    clearSlowToolTimer();
  });
  // "Still working" cue: speaks a short label when the last tool has been
  // running longer than auto.slowToolMs (default 5000). A new tool call or the
  // end of the tracked tool cancels the pending cue; a 10s cooldown avoids
  // repeating it on long tool chains.
  const SLOW_TOOL_COOLDOWN_MS = 10_000;
  let slowToolLastCueAt = 0;
  pi.on("tool_execution_start", (event) => {
    if (!autoSpeak) return;
    const slowMs = getConfig().auto?.slowToolMs;
    if (!slowMs || slowMs <= 0) return;
    const id = event.toolCallId;
    if (slowToolCallId && slowToolCallId !== id) clearSlowToolTimer();
    slowToolCallId = id;
    if (Date.now() - slowToolLastCueAt < SLOW_TOOL_COOLDOWN_MS) return;
    const label = slowToolLabel(event.toolName, event.args);
    slowToolTimer = setTimeout(() => {
      slowToolTimer = null;
      slowToolLastCueAt = Date.now();
      void enqueueSpeak("Still working: " + label, {
        notify: uiNotify,
        quiet: true,
      });
    }, slowMs);
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolCallId === slowToolCallId) clearSlowToolTimer();
  });

  // Sentence streaming: speak each whole sentence as it finishes generating,
  // instead of waiting for the entire message. extractSpeakableProgress never
  // cuts inside an unclosed code fence, so code never leaks into speech; the
  // post-fence remainder and the trailing file-change summary speak at
  // message_end.
  pi.on("message_start", (_event, ctx) => {
    streamConsumed = 0;
    streamingMessage =
      autoSpeak && getConfig().stream?.speak === true && ctx.hasUI;
  });
  pi.on("message_update", (event, ctx) => {
    if (!streamingMessage) return;
    const raw = assistantTextFromMessage(event.message);
    if (!raw) return;
    const { region, consumed } = extractSpeakableProgress(raw, streamConsumed);
    if (!region) return;
    streamConsumed = consumed;
    const config = getConfig();
    const spoken = cleanTextForSpeech(region, cleanOpts(config));
    if (!spoken) return;
    const notify: Notify = (msg, kind) => ctx.ui.notify(msg, kind ?? "info");
    void enqueueSpeak(spoken, { notify, quiet: true }).then((r) => {
      if (r.ok || r.error === "Stopped" || r.error === "Nothing to speak") return;
      const now = Date.now();
      if (now - lastStreamErrorAt >= STREAM_ERROR_COOLDOWN_MS) {
        lastStreamErrorAt = now;
        notify(`TTS stream error: ${r.error}`, "warning");
      }
    });
  });

  // Speak what sentence streaming left over (or the whole message when
  // streaming is off). Blank messages (pure reasoning / tool calls only) are
  // skipped.
  pi.on("message_end", (event, ctx) => {
    if (ctx.hasUI) setUiNotify((msg, kind) => ctx.ui.notify(msg, kind ?? "info"));
    const raw = assistantTextFromMessage(event.message);
    if (!raw) return;
    lastAssistantText = raw;
    const consumedAtEnd = streamConsumed;
    const spokeStreamed = streamingMessage && consumedAtEnd > 0;
    streamingMessage = false;
    streamConsumed = 0;
    if (!autoSpeak) return;
    const config = getConfig();
    // With streaming, everything up to consumedAtEnd already went to speech;
    // only the tail after the last completed sentence remains. The file-
    // change summary rides along so mostly-code messages aren't silent.
    const remaining = spokeStreamed ? raw.slice(consumedAtEnd) : raw;
    const spoken = cleanTextForSpeech(remaining, cleanOpts(config));
    // When the message is mostly code, add a short file-change summary so the
    // user still hears something useful instead of silence.
    const changes = describeChanges(editedFilesFromMessage(event.message));
    const text = [spoken, changes].filter(Boolean).join(" ");
    if (!text) return;
    void enqueueSpeak(text, {
      notify: (msg, kind) => ctx.ui.notify(msg, kind ?? "info"),
      quiet: spokeStreamed,
    });
  });

  // -------------------------------------------------------------------------
  // /tts command
  // -------------------------------------------------------------------------

  const VALID_PROVIDERS = ["auto", "piper", "openai", "espeak-ng", "custom"];

  function statusLines(config: TtsConfig): string[] {
    return [
      `auto-speak: ${autoSpeak ? "ON" : "off"}${config.stream?.speak ? " (streaming)" : ""}`,
      `provider:   ${config.provider ?? "auto"}`,
      `voice:      ${config.voice || "(provider default)"}`,
      `speed:      ${config.speed ?? 1}x`,
      `players:    ${config.playerCommand ? "custom command" : "auto-detect"}`,
    ];
  }

  function speakNow(text: string, notify: Notify): void {
    const p = enqueueSpeak(text, { notify });
    notify("🔊 Queued", "info");
    void p.then((r) => {
      // "Stopped" is a /tts stop outcome, not an error worth a notice.
      if (!r.ok && r.error !== "Stopped")
        notify(`TTS error: ${r.error}`, "error");
    });
  }

  pi.registerCommand("tts", {
    description:
      "Text-to-speech: /tts [on|off|say <text>|last|stop|status|provider <id>|voice <name>|voices]",
    getArgumentCompletions(prefix: string) {
      const items = [
        { value: "on", label: "on — auto-speak assistant replies" },
        { value: "off", label: "off — disable auto-speak" },
        { value: "say ", label: "say <text> — speak text" },
        { value: "last", label: "last — speak previous reply again" },
        { value: "stop", label: "stop — stop playback" },
        { value: "status", label: "status — show config" },
        {
          value: "provider ",
          label: "provider <id> — piper|openai|espeak-ng|custom|auto",
        },
        { value: "voice ", label: "voice <name> — set voice" },
        { value: "voices", label: "voices — list installed voice names" },
      ];
      return items.filter((i) => i.value.startsWith(prefix));
    },
    async handler(args, ctx) {
      agentDir = getAgentDir();
      cwd = ctx.cwd;
      trusted = ctx.isProjectTrusted();
      const config = getConfig();
      // Hand-edited settings.json take effect from the next /tts command on.
      autoSpeak = config.auto?.speak === true;
      const a = (args ?? "").trim();
      const notify: Notify = (msg, kind) => ctx.ui.notify(msg, kind ?? "info");

      if (!a || a === "status") {
        const providers = createProviders(config);
        const available = providers.filter((p) => p.available()).map((p) => p.id);
        const players = listAvailablePlayers();
        let resolvedId = "none";
        try {
          resolvedId = (await resolveProvider(config, providers)).id;
        } catch {
          /* keep "none" */
        }
        for (const line of statusLines(config)) notify(line);
        notify(`resolved:   ${resolvedId} (${config.provider ?? "auto"})`);
        notify(
          `available:  ${available.length ? available.join(", ") : "none"}`,
        );
        notify(`players:    ${players.length ? players.join(", ") : "none"}`);
        return;
      }

      if (a === "on") {
        autoSpeak = true;
        writeTtsSetting(agentDir, { auto: { speak: true } });
        notify("🔊 Auto-speak: ON", "info");
        return;
      }
      if (a === "off") {
        autoSpeak = false;
        writeTtsSetting(agentDir, { auto: { speak: false } });
        notify("🔇 Auto-speak: OFF", "info");
        return;
      }
      if (a === "stop") {
        // Cancel anything queued, abort in-flight synthesis, kill playback.
        queueGeneration++;
        const wasActive = lastHandle !== null || activeAbort !== null;
        stopPlayback();
        notify(wasActive ? "⏹ Stopped" : "Nothing playing", "info");
        return;
      }
      if (a.startsWith("say ")) {
        const text = a.slice(4).trim();
        if (!text) {
          notify("Usage: /tts say <text>", "warning");
          return;
        }
        // Enqueue and return immediately — pi awaits command handlers, so we
        // must not block the TUI on playback.
        speakNow(text, notify);
        return;
      }
      if (a === "last") {
        const text = cleanTextForSpeech(lastAssistantText, cleanOpts(config));
        if (!text) {
          notify("No previous assistant reply found", "warning");
          return;
        }
        speakNow(text, notify);
        return;
      }
      if (a === "voices") {
        const voices = listInstalledVoices();
        if (voices.length === 0) {
          notify("No piper voices installed", "warning");
          return;
        }
        notify(`piper voices (${voices.length}):`, "info");
        // Chunk the list so each notification stays readable.
        for (let i = 0; i < voices.length; i += 10)
          notify("  " + voices.slice(i, i + 10).join(", "));
        return;
      }

      if (a.startsWith("provider ")) {
        const id = a.slice(9).trim().toLowerCase();
        if (!VALID_PROVIDERS.includes(id)) {
          notify(
            `Usage: /tts provider ${VALID_PROVIDERS.join("|")}`,
            "warning",
          );
          return;
        }
        writeTtsSetting(agentDir, { provider: id });
        notify(`Provider set to: ${id}`, "info");
        return;
      }

      if (a.startsWith("voice ")) {
        const voice = a.slice(6).trim();
        if (!voice) {
          notify(
            "Usage: /tts voice <name> (e.g. en_US-lessac-medium)",
            "warning",
          );
          return;
        }
        writeTtsSetting(agentDir, { voice });
        notify(`Voice set to: ${voice}`, "info");
        return;
      }

      notify(
        "Usage: /tts [on|off|say <text>|last|stop|status|provider <id>|voice <name>|voices]",
        "warning",
      );
    },
  });
}
