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
      .replace(/(?<![\w~])[*_~]+|[*_~]+(?![\w~])/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]+\n/g, "\n")
      .trim();
  }
  if (opts.removeCode !== false) {
    // Markdown left untouched (stripMarkdown off): still signpost code blocks.
    out = out.replace(/```[\s\S]*?```/g, (m) => " " + codeBlockLabel(m) + " ");
  }
  // maxChars 0 or undefined = unlimited (default). Any positive value caps it.
  const maxChars = opts.maxChars ?? 0;
  if (maxChars > 0 && out.length > maxChars) {
    out = out.slice(0, maxChars).replace(/[\s,;:]*$/, "");
  }
  return out.trim();
}
