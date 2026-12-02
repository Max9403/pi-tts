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

// Markdown tables -> spoken rows. Reading a table left-to-right loses its
// shape, so each row becomes "Column: value" pairs under a row count.
// "| param | type |\n|---|---|\n| id | string |" speaks as:
// "Table with 1 row and 2 columns. Row 1: param: id. type: string."
const TABLE_ROW = /^[ \t]*\|/;
const TABLE_SEP = /^[ \t]*\|?(\s*:?-{2,}:?\s*\|)+(\s*:?-{2,}:?\s*)?\|?[ \t]*$/;

function splitCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function speakTableRow(header: string[], cells: string[], n: number): string {
  const label = (i: number) => header[i] || `column ${i + 1}`;
  const pairs: string[] = [];
  for (let i = 0; i < Math.max(header.length, cells.length); i++) {
    const value = (cells[i] ?? "").trim();
    if (!value) continue;
    pairs.push(`${label(i)}: ${value.replace(/[.,;:]+$/, "")}.`);
  }
  return `Row ${n}: ${pairs.join(" ")}`;
}

/** Rewrites every complete markdown table into spoken form. */
function speakTables(text: string): string {
  if (!text.includes("|")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  let inFence = false;
  while (i < lines.length) {
    // Pipe lines inside a code fence are not tables (relevant when the user
    // kept raw code by disabling both stripping options).
    if (lines[i].trimStart().startsWith("```")) inFence = !inFence;
    if (
      !inFence &&
      TABLE_ROW.test(lines[i]) &&
      i + 1 < lines.length &&
      TABLE_SEP.test(lines[i + 1])
    ) {
      const header = splitCells(lines[i]);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && TABLE_ROW.test(lines[j])) {
        rows.push(splitCells(lines[j]));
        j++;
      }
      const plural = rows.length === 1 ? "row" : "rows";
      out.push(
        `Table with ${rows.length} ${plural} and ${header.length} columns.`,
      );
      rows.forEach((cells, n) => out.push(speakTableRow(header, cells, n + 1)));
      i = j;
      continue;
    }
    out.push(lines[i]);
    i++;
  }
  return out.join("\n");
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

// Unit abbreviations spelled out for speech ("27s" -> "27 seconds").
const UNITS: Record<string, string> = {
  ms: "milliseconds",
  s: "seconds",
  sec: "seconds",
  secs: "seconds",
  min: "minutes",
  mins: "minutes",
  h: "hours",
  hr: "hours",
  hrs: "hours",
  kb: "kilobytes",
  mb: "megabytes",
  gb: "gigabytes",
  tb: "terabytes",
  px: "pixels",
  ch: "characters",
};
const UNIT_ALT = Object.keys(UNITS).join("|");

function speakQuantities(text: string): string {
  let out = text;
  // "~27s" / "~ 40%": tilde as approximation reads as "about".
  out = out.replace(/(?<=^|[\s([{])~+\s*(?=[\d.])/g, "about ");
  // Numeric ranges "1~2" / "10~20" read as "to".
  out = out.replace(/(?<=[\d.])~+(?=[\d.])/g, " to ");
  // Digit-suffixed units: "48px" -> "48 pixels", "1.5h" -> "1.5 hours"
  // ("1h" stays singular). Anchored to a digit start so identifiers keep
  // their spelling.
  // Units with a plural marker ("min(s)") count as plural.
  out = out.replace(
    new RegExp(`(?<![\\w.~])\\b(\\d+(?:\\.\\d+)?)\\s?(${UNIT_ALT})\\b(?:\\(s\\)|s\\b|es\\b)?`, "g"),
    (m: string, num: string, unit: string) => {
      // "1990s" is far more likely the decade than 1990 seconds; leave
      // year-looking numbers with a bare "s" for TTS to read as-is.
      if (unit === "s" && /^(?:1[89]\d{2}|20\d{2})$/.test(num)) return m;
      const name = UNITS[unit.toLowerCase()];
      const singular = /^(?:1|1\.0+)$/.test(num);
      const word =
        singular && name.endsWith("s") ? name.replace(/s$/, "") : name;
      return `${num} ${word}`;
    },
  );
  return out;
}

// Slash-separated lists of alternatives ("s/sec/min(s)/h/...", "on/off",
// "TLS/SSL", "669/750/755") are enumerations, not paths: read as "a, b or
// c" instead of the engine barking "slash" between every item. Only tokens
// whose every part is a known short word (units, boolean/conjunction words)
// or a bare number qualify, so real paths like src/app.ts keep the spacing
// rules below.
const ALT_WORDS = new Set([
  ...Object.keys(UNITS),
  "on", "off", "yes", "no", "true", "false", "and", "or",
  "tls", "ssl", "cpu", "gpu", "ui", "ux", "c", "cpp", "c++",
]);
const NUM_PART = /^\d+(?:\.\d+)?$/;

function speakSlashLists(text: string): string {
  return text.replace(
    /(?<=^|[\s([{])[^\s<>"'`[\],;|]*(?:\/[^\s<>"'`[\],;|]*)+/g,
    (token) => {
      const bare = token.replace(/[.,;:!?]+$/, "");
      const trail = token.slice(bare.length);
      const parts = bare.split("/");
      if (parts.length < 2) return token;
      // "min(s)": optional-plural marker, speak the singular.
      const bases = parts.map((p) =>
        p.endsWith("(s)") ? p.slice(0, -3) : p,
      );
      const numeric = bases.every((p) => NUM_PART.test(p));
      const words: string[] = [];
      if (numeric) {
        // Dates stay: any year-shaped part (1800-2199) with short neighbors
        // ("12/01/2026", "2026-01-12") reads as a date, not an enumeration.
        const yearIdx = bases.findIndex((p) =>
          /^(?:1[89]|2[01])\d{2}$/.test(p),
        );
        if (
          bases.length === 3 &&
          yearIdx !== -1 &&
          bases.every((p, i) => i === yearIdx || p.length <= 2)
        )
          return token;
        words.push(...bases);
      } else {
        for (const base of bases) {
          if (
            !/^[A-Za-z][A-Za-z0-9+#-]{0,4}$/.test(base) ||
            !ALT_WORDS.has(base.toLowerCase())
          )
            return token;
          words.push(UNITS[base.toLowerCase()] ?? base);
        }
      }
      // "and/or" style: parts that are themselves conjunctions.
      if (parts.some((p) => /^(and|or)$/i.test(p)))
        return words.join(" ") + trail;
      if (words.length === 2) return `${words[0]} or ${words[1]}${trail}`;
      return `${words.slice(0, -1).join(", ")} or ${words.at(-1)}${trail}`;
    },
  );
}

function speakReferencePatterns(text: string): string {
  let out = text;
  out = speakQuantities(out);
  out = speakSlashLists(out);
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
      // Tilde runs before "/" (~/path) or before a digit, with or without a
      // space ("~27" / "~ 3" = about): those stay, speakQuantities words them.
      .replace(/(?<![\w~])[*_~]+(?!\/|\s*\d)|[*_~]+(?![\w~/]|\s*\d)/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]+\n/g, "\n")
      .trim();
  }
  if (opts.removeCode !== false) {
    // Markdown left untouched (stripMarkdown off): still signpost code blocks.
    out = out.replace(/```[\s\S]*?```/g, (m) => " " + codeBlockLabel(m) + " ");
  }
  // Tables first: their cells then get the same natural-reference treatment
  // as prose (a "path" column full of `file.ts:12` values speaks cleanly).
  out = speakTables(out);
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
 * When a valid GFM table starts at `start`, returns the offset just past its
 * last row and whether the table is complete (terminated by a non-table
 * line), else null. Used to keep tables out of partial regions.
 */
function scanTable(
  text: string,
  start: number,
): { end: number; complete: boolean } | null {
  const lineEnd = (from: number): number => {
    const e = text.indexOf("\n", from);
    return e === -1 ? text.length : e;
  };
  const headerEnd = lineEnd(start);
  const sepStart = headerEnd + 1;
  if (sepStart >= text.length || !TABLE_ROW.test(text.slice(start, headerEnd)))
    return null;
  const sepEnd = lineEnd(sepStart);
  if (!TABLE_SEP.test(text.slice(sepStart, sepEnd))) return null;
  // Header + separator present: walk the data rows.
  let lastRowEnd = sepEnd;
  let cursor = sepEnd;
  while (cursor < text.length) {
    const nextStart = cursor + 1;
    if (nextStart >= text.length)
      return { end: lastRowEnd, complete: false };
    const nextEnd = lineEnd(nextStart);
    if (!TABLE_ROW.test(text.slice(nextStart, nextEnd)))
      return { end: lastRowEnd, complete: true };
    lastRowEnd = nextEnd;
    cursor = nextEnd;
    if (cursor === text.length)
      return { end: lastRowEnd, complete: false };
  }
  return { end: lastRowEnd, complete: false };
}

/**
 * Split off whole sentences that are safe to speak while the message is
 * still streaming. Never consumes inside an unclosed code fence, never
 * splits a table across regions, and only cuts at real sentence boundaries,
 * so mid-sentence, mid-fence and mid-table content waits; the caller must
 * speak the remainder when the message ends.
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
    // Tables must never stream out piecemeal: cells can end in "." (numbers,
    // paths), which the sentence rules below would cut on. Skip a complete
    // table whole (speakTables turns it into sentences at clean time); stop
    // before an incomplete one so its rows wait until the table terminates.
    if (lineStart && text[i] === "|") {
      const table = scanTable(text, i);
      if (table) {
        if (!table.complete) break;
        safe = Math.max(safe, table.end);
        i = table.end;
        continue;
      }
    }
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

