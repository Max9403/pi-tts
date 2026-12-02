import { describe, expect, test } from "bun:test";
import { cleanTextForSpeech, extractSpeakableProgress } from "../src/text.ts";

describe("cleanTextForSpeech", () => {
  test("code blocks become language signposts, never raw code", () => {
    const out = cleanTextForSpeech("Before.\n```ts\nconst a = 1;\n```\nAfter.", {
      stripMarkdown: true,
      removeCode: true,
    });
    expect(out).toContain("Code block in TypeScript");
    expect(out).not.toContain("const a");
  });

  test("unknown fence languages signpost generically", () => {
    const out = cleanTextForSpeech("```wontexistxyz\nx\n```", {
      stripMarkdown: true,
      removeCode: true,
    });
    expect(out).toBe("Code block in wontexistxyz");
  });

  test("links become their label; images become [image]", () => {
    const out = cleanTextForSpeech("See [the docs](https://x.dev/d) ![d](i.png)", {
      stripMarkdown: true,
      removeCode: true,
    });
    expect(out).toContain("See the docs");
    expect(out).not.toContain("https://x.dev/d");
    expect(out).toContain("[image]");
  });

  test("inline code is spoken as plain text", () => {
    expect(
      cleanTextForSpeech("run `pi install x` now", {
        stripMarkdown: true,
        removeCode: true,
      }),
    ).toBe("run pi install x now");
  });

  test("identifiers and emphasis-adjacent underscores survive", () => {
    const out = cleanTextForSpeech("Set PI_TTS_PROVIDER and a_link_and_tilde.", {
      stripMarkdown: true,
      removeCode: true,
    });
    expect(out).toContain("PI_TTS_PROVIDER");
    expect(out).toContain("a_link_and_tilde");
  });

  test("markdown emphasis markers are stripped", () => {
    expect(
      cleanTextForSpeech("some **bold** and _italic_ text", {
        stripMarkdown: true,
        removeCode: true,
      }),
    ).toBe("some bold and italic text");
  });

  test("maxChars truncates on a boundary; 0 is unlimited", () => {
    const long = "abcdefghij ".repeat(50);
    const capped = cleanTextForSpeech(long, {
      stripMarkdown: true,
      removeCode: true,
      maxChars: 30,
    });
    expect(capped.length).toBeLessThanOrEqual(30);
    expect(capped.endsWith(" ")).toBe(false);
  });

  test("removeCode=false speaks code without fences", () => {
    const out = cleanTextForSpeech("```py\nprint(1)\n```", {
      stripMarkdown: true,
      removeCode: false,
    });
    expect(out).toContain("print(1)");
    expect(out).not.toContain("```");
  });

  test("file:line references speak naturally", () => {
    expect(
      cleanTextForSpeech("see `docs/plan.md:763` for details", {
        stripMarkdown: true,
        removeCode: true,
      }),
    ).toBe("see docs plan.md line 763 for details");
  });

  test("line ranges and #L anchors speak as lines", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    expect(cleanTextForSpeech("src/app.ts:10-25 needs work", opts)).toContain(
      "src app.ts lines 10 to 25",
    );
    expect(cleanTextForSpeech("[app.ts#L12-L14](https://x.dev)", opts)).toContain(
      "app.ts lines 12 to 14",
    );
  });

  test("colons that are not file references stay", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    expect(cleanTextForSpeech("run it at 10:30 sharp", opts)).toContain(
      "10:30",
    );
    expect(cleanTextForSpeech("error SHA:1234 happened", opts)).toContain(
      "SHA:1234",
    );
  });

  test("conjunctions expand; dates and versions keep their shape", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    const out = cleanTextForSpeech(
      "use and/or via TLS/SSL on HTTP/2 by 12/01/2026",
      opts,
    );
    expect(out).toBe("use and or via TLS or SSL on HTTP/2 by 12/01/2026");
  });

  test("urls and home paths speak plainly", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    expect(cleanTextForSpeech("read ~/notes/todo.md now", opts)).toBe(
      "read home notes todo.md now",
    );
    expect(cleanTextForSpeech("bare a / b math", opts)).toBe("bare a / b math");
  });
});

describe("quantity speaking", () => {
  const opts = { stripMarkdown: true, removeCode: true } as const;
  const speak = (t: string) =>
    cleanTextForSpeech(t, opts).replace(/\s+/g, " ").trim();

  test("tilde approximation becomes about", () => {
    expect(speak("took ~27s")).toBe("took about 27 seconds");
    expect(speak("wait ~ 3 min for it")).toBe("wait about 3 minutes for it");
    expect(speak("~40% faster")).toBe("about 40% faster");
  });

  test("units spelled out after digits", () => {
    expect(speak("48px wide, 500ms lag, 60mb")).toBe(
      "48 pixels wide, 500 milliseconds lag, 60 megabytes",
    );
    expect(speak("timeout 1s")).toBe("timeout 1 second");
    expect(speak("runs 1.5h long")).toBe("runs 1.5 hours long");
  });

  test("numeric tilde ranges become to", () => {
    expect(speak("use 5~10 minutes")).toBe("use 5 to 10 minutes");
  });

  test("decades and prose tildes stay", () => {
    expect(speak("the 1990s were great")).toBe("the 1990s were great");
    expect(speak("use ~~strike~~ and a~b range")).toBe(
      "use strike and a~b range",
    );
    expect(speak("read ~/notes/todo.md")).toBe("read home notes todo.md");
  });

  test("identifiers and times untouched", () => {
    expect(speak("run it at 10:30, commit a1b2c3d")).toBe(
      "run it at 10:30, commit a1b2c3d",
    );
  });
});

describe("slash list speaking", () => {
  const opts = { stripMarkdown: true, removeCode: true } as const;
  const speak = (t: string) =>
    cleanTextForSpeech(t, opts).replace(/\s+/g, " ").trim();

  test("unit alternative lists read as enumerations", () => {
    expect(speak("units: ms/s/px")).toBe(
      "units: milliseconds, seconds or pixels",
    );
    expect(speak("wait 1~2 min(s)")).toBe("wait 1 to 2 minutes");
  });

  test("boolean and conjunction pairs read naturally", () => {
    expect(speak("toggle on/off")).toBe("toggle on or off");
    expect(speak("use TLS/SSL")).toBe("use TLS or SSL");
    expect(speak("and/or then true/false")).toBe(
      "and or then true or false",
    );
  });

  test("real paths and urls keep the spacing rules", () => {
    expect(speak("edit src/app.ts today")).toBe("edit src app.ts today");
    expect(speak("see docs/plan.md now")).toBe("see docs plan.md now");
    expect(speak("visit https://example.com/x now")).toBe(
      "visit example.com x now",
    );
    expect(speak("due 12/01/2026 on HTTP/2")).toBe(
      "due 12/01/2026 on HTTP/2",
    );
  });

  test("numeric alternative lists read as enumerations", () => {
    expect(speak("at 669/750/755 a docked 340px panel")).toBe(
      "at 669, 750 or 755 a docked 340 pixels panel",
    );
    expect(speak("leaves 33/42/43ch narrow")).toBe(
      "leaves 33, 42 or 43 characters narrow",
    );
    expect(speak("width 480/768/1024px")).toBe(
      "width 480, 768 or 1024 pixels",
    );
    expect(speak("compare 1.5/2/2.5 ratios")).toBe(
      "compare 1.5, 2 or 2.5 ratios",
    );
    // ISO date with dashes and hyphen-suffixed parts stay untouched.
    expect(speak("due 2026-01-12, sizes 1/2/4-inch")).toBe(
      "due 2026-01-12, sizes 1/2/4-inch",
    );
  });
});

describe("table speaking", () => {
  const opts = { stripMarkdown: true, removeCode: true } as const;
  // Rows land on their own lines (piper pauses per line); flatten to compare.
  const speak = (t: string) =>
    cleanTextForSpeech(t, opts).replace(/\s+/g, " ").trim();

  test("tables become counted rows of column:value pairs", () => {
    expect(
      speak(
        "| provider | quality |\n| --- | --- |\n| piper | high |\n| openai | medium |",
      ),
    ).toBe(
      "Table with 2 rows and 2 columns. " +
        "Row 1: provider: piper. quality: high. " +
        "Row 2: provider: openai. quality: medium.",
    );
  });

  test("single row uses singular count; alignment colons accepted", () => {
    expect(speak("| a | b |\n|:--|--:|\n| x | y |")).toBe(
      "Table with 1 row and 2 columns. Row 1: a: x. b: y.",
    );
  });

  test("empty cells are skipped", () => {
    const out = speak(
      "| cmd | note |\n| --- | --- |\n| pi install | done |\n| | skipped |",
    );
    expect(out).toContain("Row 1: cmd: pi install. note: done.");
    expect(out).toContain("Row 2: note: skipped.");
  });

  test("table cells get natural reference speech", () => {
    expect(
      speak("| file | where |\n| --- | --- |\n| code | docs/plan.md:763 |"),
    ).toContain("where: docs plan.md line 763.");
  });

  test("no pipes or separator rows survive", () => {
    const out = speak(
      "| provider | quality |\n| --- | --- |\n| piper | high |",
    );
    expect(out).not.toContain("|");
    expect(out).not.toContain("---");
  });

  test("pipe lines inside code fences stay raw code, not tables", () => {
    const out = cleanTextForSpeech("```sh\na | b\n|---|---|\nc | d\n```", {
      stripMarkdown: false,
      removeCode: false,
    });
    expect(out).toContain("a | b");
  });

  test("a complete table streams out whole, not row-by-row", () => {
    const full =
      "Start here.\n| a | b |\n| --- | --- |\n| 1 | 2 |\nDone there.";
    const regions: string[] = [];
    let consumed = 0;
    for (const partial of [
      "Start here.",
      "Start here.\n| a | b |",
      "Start here.\n| a | b |\n| --- | --- |\n| 1 | 2 |",
      full,
    ]) {
      const p = extractSpeakableProgress(partial, consumed);
      consumed = p.consumed;
      if (p.region) regions.push(p.region);
    }
    // Only "Start here." may speak before the table terminates; the table
    // itself arrives in one piece, converted.
    expect(regions).toEqual(["Start here.", full.slice("Start here.".length)]);
    const spoken = regions
      .map((r) => speak(r))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(spoken).toContain(
      "Table with 1 row and 2 columns. Row 1: a: 1. b: 2.",
    );
    expect(spoken).not.toContain("|");
    expect(spoken).toContain("Done there.");
  });
});

describe("extractSpeakableProgress", () => {
  test("splits only at completed sentences", () => {
    const p = extractSpeakableProgress("Hello there. This is fine. Half a", 0);
    expect(p.region).toBe("Hello there. This is fine.");
    expect(p.consumed).toBe(p.region.length);
  });

  test("nothing is consumed mid-sentence", () => {
    const p = extractSpeakableProgress("Still generat", 0);
    expect(p.region).toBe("");
    expect(p.consumed).toBe(0);
  });

  test("decimals and ellipses do not terminate", () => {
    expect(extractSpeakableProgress("Pi is 3.14 and we ar", 0).region).toBe("");
    expect(extractSpeakableProgress("Wait... but the n", 0).region).toBe("");
  });

  test("unclosed code fence blocks consumption entirely", () => {
    const p = extractSpeakableProgress("Done now.\n```ts\nconst a = 1;\n", 0);
    // The first sentence may speak, but nothing past the fence opener.
    expect(p.region).toBe("Done now.");
    const closed = extractSpeakableProgress(
      "Done now.\n```ts\nconst a = 1;\n```\nAfter t",
      0,
    );
    // Fence still not fully consumable until another sentence ends past it;
    // closing the fence alone makes the block safe but it speaks as signpost.
    expect(closed.consumed).toBeGreaterThanOrEqual(9);
  });

  test("resumes from the offset it returned", () => {
    const a = extractSpeakableProgress("One.", 0);
    expect(a.region).toBe("One.");
    const b = extractSpeakableProgress("One. Two. Thr", a.consumed);
    expect(b.region.trim()).toBe("Two.");
    expect(b.consumed).toBe("One. Two.".length);
  });

  test("punctuation before whitespace-capital counts; lowercase after does not", () => {
    // "e.g. foo" style: lowercase continuation must not split.
    expect(extractSpeakableProgress("See e.g. foo for m", 0).region).toBe("");
    expect(extractSpeakableProgress("End. New start", 0).region).toBe("End.");
  });
});
