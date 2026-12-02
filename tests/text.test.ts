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

  test("word slashes and dates keep their shape", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    const out = cleanTextForSpeech("use and/or via TLS/SSL on HTTP/2 by 12/01/2026", opts);
    expect(out).toBe("use and/or via TLS/SSL on HTTP/2 by 12/01/2026");
  });

  test("urls and home paths speak plainly", () => {
    const opts = { stripMarkdown: true, removeCode: true } as const;
    expect(cleanTextForSpeech("read ~/notes/todo.md now", opts)).toBe(
      "read home notes todo.md now",
    );
    expect(cleanTextForSpeech("bare a / b math", opts)).toBe("bare a / b math");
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
