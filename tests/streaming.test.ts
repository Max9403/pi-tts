// Integration tests: drive the real extension (index.ts) with a mock pi and
// a hermetic agent dir — custom provider (shell command, no audio deps) and a
// custom player command that just records invocations. Run with: bun test
// (requires `bun install` so the pi peer dependency resolves).

import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piDefault from "../index.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-ttstest-agent-"));
const work = mkdtempSync(join(tmpdir(), "pi-ttstest-cwd-"));
const synthLog = join(agentDir, "synth.log");
const playLog = join(agentDir, "play.log");

writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({
    tts: {
      auto: { speak: true, slowToolMs: 0 },
      stream: { speak: true },
      provider: "custom",
      custom: {
        command: `printf '%s\\n' {text} >> ${synthLog} && printf x > {outputFile}`,
        format: "wav",
      },
      playerCommand: `printf 'PLAY\\n' >> ${playLog}`,
    },
  }),
);

// Config is re-read per utterance (not at import time), so env scrubbing in
// this module body still applies to every handler call below.
for (const k of ["PI_TTS_PROVIDER", "PI_TTS_VOICE", "PI_TTS_AUTO_SPEAK"])
  delete process.env[k];
process.env.PI_CODING_AGENT_DIR = agentDir;

type Ctx = {
  cwd: string;
  hasUI: boolean;
  isProjectTrusted: () => boolean;
  ui: { notify: (msg: string, kind?: string) => void };
};
const mkCtx = (notes: string[]): Ctx => ({
  cwd: work,
  hasUI: true,
  isProjectTrusted: () => true,
  ui: { notify: (msg) => notes.push(msg) },
});

const handlers: Record<string, (e: unknown, c: Ctx) => unknown> = {};
let cmd: { handler: (args: string, ctx: Ctx) => Promise<void> };
const mockPi = {
  on: (ev: string, h: (e: unknown, c: Ctx) => unknown) => {
    handlers[ev] = h;
  },
  registerCommand: (_name: string, opts: { handler: (args: string, ctx: Ctx) => Promise<void> }) => {
    cmd = opts;
  },
};
// Partial mock: only the two members index.ts actually uses.
piDefault(mockPi as unknown as ExtensionAPI);

function plays(): number {
  try {
    return readFileSync(playLog, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}
function synthText(): string {
  try {
    return readFileSync(synthLog, "utf8");
  } catch {
    return "";
  }
}

// Playback completes in real spawned shell processes; the only deterministic
// signal is the play log, so poll that rather than sleeping blind.
async function waitForPlays(n: number, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (plays() < n && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 25));
  return plays() >= n;
}

const msg = (text: string) => ({
  message: { role: "assistant", content: [{ type: "text", text }] },
});

beforeAll(() => {
  rmSync(synthLog, { force: true });
  rmSync(playLog, { force: true });
});

describe("sentence streaming", () => {
  test("session_start reports streaming mode", async () => {
    const notes: string[] = [];
    await handlers.session_start({}, mkCtx(notes));
    expect(notes).toContain("🔊 pi-tts: auto-speak ON (sentence streaming)");
  });

  test("speaks each sentence as it streams; tail at message_end", async () => {
    rmSync(synthLog, { force: true });
    rmSync(playLog, { force: true });
    const ctx = mkCtx([]);
    await handlers.message_start({}, ctx);
    await handlers.message_update(msg("First sentence."), ctx);
    await handlers.message_update(msg("First sentence. Second sentence."), ctx);
    await handlers.message_end(
      msg("First sentence. Second sentence. Trailing unclosed"),
      ctx,
    );
    expect(await waitForPlays(3)).toBe(true);
    // Absence check for stragglers needs a short settle; nothing else to await.
    await new Promise((r) => setTimeout(r, 250));
    expect(plays()).toBe(3);
    const spoken = synthText();
    expect(spoken).toContain("First sentence.");
    expect(spoken).toContain("Second sentence.");
    expect(spoken).toContain("Trailing unclosed");
  });

  test("code fences signpost, never leak raw code", async () => {
    rmSync(synthLog, { force: true });
    rmSync(playLog, { force: true });
    const ctx = mkCtx([]);
    await handlers.message_start({}, ctx);
    await handlers.message_update(msg("Alpha."), ctx);
    await handlers.message_update(msg("Alpha.\n```ts\nconst a = 1;\n```"), ctx);
    await handlers.message_end(msg("Alpha.\n```ts\nconst a = 1;\n```\nBeta."), ctx);
    // 3 utterances: "Alpha.", the fence signpost (consumed once the closing
    // ``` arrives), and the "Beta." tail after the last completed sentence.
    expect(await waitForPlays(3)).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(plays()).toBe(3);
    const spoken = synthText();
    expect(spoken).toContain("Code block in TypeScript");
    expect(spoken).not.toContain("const a");
    expect(spoken).toContain("Beta.");
  });

  test("a table streams out whole and speaks as rows", async () => {
    rmSync(synthLog, { force: true });
    rmSync(playLog, { force: true });
    const ctx = mkCtx([]);
    const head = "Intro.\n| name | value |";
    const mid = head + "\n| --- | --- |\n| alpha | 1.5 |";
    const full = mid + "\n| beta | 2 |\nOutro.";
    await handlers.message_start({}, ctx);
    await handlers.message_update(msg(head), ctx);
    await handlers.message_update(msg(mid), ctx);
    await handlers.message_update(msg(full), ctx);
    await handlers.message_end(msg(full), ctx);
    // "Intro." streams early; the whole table + "Outro." arrive together once
    // the table terminates, so 2 utterances total.
    expect(await waitForPlays(2)).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(plays()).toBe(2);
    const spoken = synthText();
    expect(spoken).toContain("Intro.");
    expect(spoken).toContain("Table with 2 rows and 2 columns.");
    expect(spoken).toContain("Row 1: name: alpha. value: 1.5.");
    expect(spoken).toContain("Row 2: name: beta. value: 2.");
    expect(spoken).toContain("Outro.");
    expect(spoken).not.toContain("|");
    expect(spoken).not.toContain("---");
  });

  test("/tts stop answers whether anything was active", async () => {
    const notes: string[] = [];
    const ctx = mkCtx(notes);
    await handlers.message_start({}, ctx);
    await handlers.message_update(msg("Quick one. Quick two."), ctx);
    await new Promise((r) => setTimeout(r, 300)); // let the fast queue drain
    await cmd.handler("stop", ctx);
    expect(notes.some((n) => n === "⏹ Stopped" || n === "Nothing playing")).toBe(
      true,
    );
  });
});
