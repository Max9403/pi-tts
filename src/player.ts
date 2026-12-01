// Audio playback.
//
// Detects an available player for the audio format and plays the file
// non-blocking (fire-and-forget) so the TUI is never stalled. Cleans the
// temp file up after playback finishes.

import { spawn } from "node:child_process";
import { findBinary } from "./providers.ts";

interface PlayerSpec {
  id: string;
  /** Builds argv for a given file. Return null if this player can't handle the format. */
  buildArgs(filePath: string, ext: string): string[] | null;
  /** Whether this player is installed. */
  installed(): boolean;
}

// Order = preference. Broad-format players (mpv, ffplay) first for cloud output,
// native PCM players next for the local providers' .wav output.
const PLAYERS: PlayerSpec[] = [
  {
    id: "mpv",
    buildArgs: (filePath) => [
      "--really-quiet",
      "--no-video",
      "--idle=no",
      filePath,
    ],
    installed: () => findBinary("mpv") != null,
  },
  {
    id: "ffplay",
    buildArgs: (filePath) => [
      "-nodisp",
      "-autoexit",
      "-loglevel",
      "quiet",
      "-i",
      filePath,
    ],
    installed: () => findBinary("ffplay") != null,
  },
  {
    id: "play",
    // sox: handles many formats via its built-in support.
    buildArgs: (filePath) => [filePath],
    installed: () => findBinary("play") != null,
  },
  {
    id: "aplay",
    // ALSA native PCM: wav only.
    buildArgs: (filePath, ext) => (ext === ".wav" ? [filePath] : null),
    installed: () => findBinary("aplay") != null,
  },
  {
    id: "paplay",
    // PulseAudio native PCM: wav/ogg only.
    buildArgs: (filePath, ext) =>
      ext === ".wav" || ext === ".ogg" ? [filePath] : null,
    installed: () => findBinary("paplay") != null,
  },
  {
    id: "afplay",
    // macOS native.
    buildArgs: (filePath) => [filePath],
    installed: () => findBinary("afplay") != null,
  },
  {
    id: "pw-play",
    // PipeWire.
    buildArgs: (filePath, ext) => (ext === ".wav" ? [filePath] : null),
    installed: () => findBinary("pw-play") != null,
  },
];

/** Player resolution result: spawn cmd with args (custom templates already converted to sh -c argv). */
export interface PlayerResolution {
  id: string;
  cmd: string;
  args: string[];
}

/**
 * Resolve the best player for a file. Returns null if none found.
 * customCommand is a template with {outputFile} placeholder (tts.playerCommand).
 */
export function resolvePlayer(
  filePath: string,
  ext: string,
  customCommand?: string,
): PlayerResolution | null {
  // Custom template takes precedence if configured.
  if (customCommand) {
    const command = customCommand.split("{outputFile}").join(filePath);
    return { id: "custom", cmd: "sh", args: ["-c", command] };
  }

  for (const player of PLAYERS) {
    if (!player.installed()) continue;
    const args = player.buildArgs(filePath, ext);
    if (!args) continue;
    return { id: player.id, cmd: player.id, args };
  }
  return null;
}

export interface PlayHandle {
  id: string;
  /** Resolves when playback ends (or spawn fails immediately). */
  done: Promise<void>;
  /** Force-terminate playback. */
  stop(): void;
}

/**
 * Play an audio file non-blocking. Resolves the `done` promise when finished.
 * Cleans up the file via `onDone` if provided. Returns null if no player found.
 */
export function playFile(
  spec: PlayerResolution,
  opts: { onDone?: (err?: Error | null) => void } = {},
): PlayHandle | null {
  const { onDone } = opts;
  let child: ReturnType<typeof spawn> | null = null;

  const { promise: done, resolve } = Promise.withResolvers<void>();
  try {
    child = spawn(spec.cmd, spec.args, {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", (err) => {
      onDone?.(err);
      resolve();
    });
    child.on("exit", () => {
      onDone?.(null);
      resolve();
    });
    child.unref();
  } catch (err) {
    onDone?.(err instanceof Error ? err : new Error(String(err)));
    resolve();
  }

  return {
    id: spec.id,
    done,
    stop() {
      if (!child?.pid) return;
      try {
        // The child is detached, so it leads its own process group: kill the
        // whole group (negative pid) to also take down players that spawn
        // helper subprocesses (mpv et al. keep audio playing otherwise).
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (e: unknown) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === "ESRCH" || code === "EACCES" || code === "EPERM")
            process.kill(child.pid, "SIGKILL");
          else throw e;
        }
      } catch {
        /* already gone */
      }
    },
  };
}

/** List which audio players are installed (for /tts status). */
export function listAvailablePlayers(): string[] {
  return PLAYERS.filter((player) => player.installed()).map(
    (player) => player.id,
  );
}
