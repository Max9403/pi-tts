// Markdown -> speakable text cleanup for assistant replies.
//
// Code blocks never get read raw: they become short signposts
// ("Code block in TypeScript"). Inline code, link labels, and identifiers
// survive intact; decoration (headings, emphasis, URLs) is removed.

// Speakable language names for code-block signposts.
const LANG_LABELS: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python",
  rs: "Rust",
  go: "Go",
  rb: "Ruby",
  sh: "Shell", bash: "Shell", zsh: "Shell", shell: "Shell",
  yml: "YAML", yaml: "YAML",
  md: "Markdown", mdx: "Markdown",
  sql: "SQL",
  css: "CSS", html: "HTML", json: "JSON", toml: "TOML",
  java: "Java", kt: "Kotlin", swift: "Swift",
  c: "C", h: "C", cpp: "C++", hpp: "C++", cs: "C#",
  php: "PHP", pl: "Perl", lua: "Lua", elixir: "Elixir", ex: "Elixir",
};

function codeBlockLabel(block: string): string {
  const lang = block
    .match(/^```([^\n`]*)/)?.[1]
    ?.trim()
    ?.split(/\s+/)[0]
    ?.toLowerCase();
  if (!lang) return "Code block";
  const known = LANG_LABELS[lang];
  if (known) return `Code block in ${known}`;
  // Unknown language: only narrate it if it reads as a plain word.
  if (/^[a-z][a-z0-9+#.-]{1,20}$/.test(lang)) return `Code block in ${lang}`;
  return "Code block";
}

// TTS engines pronounce path/line-reference punctuation by name
// ("docs slash plan dot m d colon seven sixty three"). Rewrite reference-ish
// patterns into natural spoken form first. Code fences are already signposts
// when these run, so real code is not affected.
const TOKEN_CHAR = /[A-Za-z0-9_.\-+/#~]/;

/** Whether the token before a ":" reads as a file (has an extension or path). */
function looksLikeFileRef(before: string): boolean {
  let i = before.length;
  while (i > 0 && TOKEN_CHAR.test(before[i - 1])) i--;
  const token = before.slice(i);
  return /[./#]/.test(token) && /[A-Za-z]/.test(token);
}

function speakReferencePatterns(text: string): string {
  let out = text;
  // GitHub anchors: file.ts#L12 / #L12-L14 -> "line 12" / "lines 12 to 14".
  out = out.replace(
    /(?<=\S)#L(\d{1,6})(?:-L?(\d{1,6}))?/g,
    (_m, a: string, b?: string) =>
      b ? ` lines ${a} to ${b}` : ` line ${a}`,
  );
  // file.ext:120 (optionally :120-145) -> "line 120" / "lines 120 to 145".
  // Times (10:30) and prose ("SHA:1234") are skipped: the left token must
  // look like a file.
  out = out.replace(
    /:(\d{1,6})(?:-(\d{1,6}))?(?![\d:])/g,
    (m, a: string, b: string | undefined, offset: number, str: string) =>
      looksLikeFileRef(str.slice(0, offset))
        ? b
          ? ` lines ${a} to ${b}`
          : ` line ${a}`
        : m,
  );
  // URLs: drop the scheme; the host is read as-is ("example dot com").
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/\s*/gi, "");
  // Arrows between words: "a -> b" -> "a to b".
  out = out.replace(/(\w)\s*(?:->|=>|→)\s*(\w)/g, "$1 to $2");
  // Slash-separated paths -> spaced: "docs/plan.md" -> "docs plan.md".
  // Only tokens that look like paths (a dotted extension component, or an
  // absolute/~/relative anchor), so "and/or", "TLS/SSL", "HTTP/2" and dates
  // keep their pronunciation. Leading ~/ resolves to "home".
  out = out.replace(
    /(?<=^|[\s([{])[^\s<>"'`()\[\],;|]*\/[^\s<>"'`()\[\],;|]*/g,
    (token) => {
      const bare = token.replace(/[.,;:!?]+$/, "");
      const trail = token.slice(bare.length);
      const dotted = /\.[A-Za-z0-9]{1,8}(?:[./]|$)/.test(bare);
      const anchored = /^(?:~|\.{1,2})?\//.test(bare);
      if (!dotted && !anchored) return token;
      const body = bare
        .replace(/^~\//, "home/")
        .replace(/^\.\.?\//, "")
        .replace(/\/+/g, " ")
        .trim();
      // A lone "/" (e.g. spoken code "a / b") stays as it was.
      if (!body) return token;
      return body + trail;
    },
  );
  return out;
}
export function cleanTextForSpeech(
  text: string,
  opts: { stripMarkdown?: boolean; removeCode?: boolean; maxChars?: number },
): string {
  let out = text;
  if (opts.stripMarkdown !== false) {
    out = out
      .replace(/```[\s\S]*?```/g, (m) =>
        // Keep the code itself only if removeCode is explicitly off;
        // otherwise replace the block with a short spoken signpost.
        opts.removeCode === false
          ? m.replace(/```/g, " ")
          : " " + codeBlockLabel(m) + " ",
      )
      // Inline code is always read as plain text (a short `/tts on` should be
      // heard, not dropped).
      .replace(/`([^`]*)`/g, "$1")
      // Images first, then links -> label text (order matters: images are a
      // syntactic subset of links).
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, " [image] ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "") // headings
      // Emphasis markers only outside words, so PI_TTS_PROVIDER, snake_case,
      // and tilde ranges survive; **bold**, _italic_, ~~strike~~ are stripped.
      // Tilde runs directly before "/" stay: ~/path is a home dir, not markup.
      .replace(/(?<![\w~])[*_~]+(?!\/)|[*_~]+(?![\w~/])/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]+\n/g, "\n")
      .trim();
  }
  if (opts.removeCode !== false) {
    // Markdown left untouched (stripMarkdown off): still signpost code blocks.
    out = out.replace(/```[\s\S]*?```/g, (m) => " " + codeBlockLabel(m) + " ");
  }
  // References like `docs/plan.md:763` or src/app.ts#L12 arrive via inline
  // code and prose alike; TTS reads them token-by-token without this.
  out = speakReferencePatterns(out);
  // maxChars 0 or undefined = unlimited (default). Any positive value caps it.
  const maxChars = opts.maxChars ?? 0;
  if (maxChars > 0 && out.length > maxChars) {
    out = out.slice(0, maxChars).replace(/[\s,;:]*$/, "");
  }
  return out.trim();
}

/** Progress result for sentence-level streaming. */
export interface StreamProgress {
  /** Raw markdown safe to speak since `consumed`, or "" when nothing new. */
  region: string;
  /** Offset to pass back as `consumed` on the next call. */
  consumed: number;
}

/**
 * Split off whole sentences that are safe to speak while the message is
 * still streaming. Never consumes inside an unclosed code fence and only
 * cuts at real sentence boundaries, so mid-sentence and mid-fence content
 * waits; the caller must speak the remainder when the message ends.
 */
export function extractSpeakableProgress(
  text: string,
  consumed: number,
): StreamProgress {
  let safe = consumed; // last offset that may be consumed (outside fences)
  let inFence = false;
  for (let i = 0; i < text.length; i++) {
    const lineStart = i === 0 || text[i - 1] === "\n";
    if (lineStart && text.startsWith("```", i)) {
      const eol = text.indexOf("\n", i);
      const lineEnd = eol === -1 ? text.length : eol;
      if (inFence) {
        inFence = false;
        safe = Math.max(safe, lineEnd); // fence closed: block is consumable
      } else {
        inFence = true;
      }
      i = lineEnd;
      continue;
    }
    if (inFence) continue;
    if (text[i] !== "." && text[i] !== "!" && text[i] !== "?") continue;
    // Collapse punctuation runs ("...", "?!") before judging.
    let end = i;
    while (end + 1 < text.length && ".!?".includes(text[end + 1])) end++;
    const after = text[end + 1];
    const after2 = text[end + 2];
    // A sentence ends at text end, or whitespace followed by the start of a
    // new sentence (capital, quote, bracket). Decimals ("1.5"), "e.g. foo",
    // and URLs stay unconsumed.
    const terminates =
      after === undefined ||
      after === "\n" ||
      (after === " " && /[A-Z"'(\[]/.test(after2 ?? ""));
    if (terminates) {
      safe = Math.max(safe, end + 1);
      i = end;
    }
  }
  if (safe <= consumed) return { region: "", consumed };
  return { region: text.slice(consumed, safe), consumed: safe };
}

