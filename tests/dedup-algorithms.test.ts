import { describe, it, expect } from "vitest";
import {
  stemToken,
  tokenizeContent,
  tokenizeSurfaceContent,
  computeSimHash64,
  simHashHammingDistance,
  sorensenDiceTokenSimilarity,
  clusterObservations,
  exactContentKey,
  normalizeContent,
} from "../src/project-recall/dedup.js";
import {
  buildExportMarkdown,
  technicalDensityFactor,
} from "../src/project-recall/format-export.js";
import type { CorpusObservation } from "../src/project-recall/corpus.js";

describe("dedup algorithms", () => {
  describe("stemToken", () => {
    it("stems common verb and noun inflections", () => {
      expect(stemToken("refactoring")).toBe("refactor");
      expect(stemToken("refactored")).toBe("refactor");
      expect(stemToken("compaction")).toBe("compact");
      expect(stemToken("compacted")).toBe("compact");
      expect(stemToken("configuring")).toBe("config");
      expect(stemToken("configuration")).toBe("config");
      expect(stemToken("pruned")).toBe("prun");
      expect(stemToken("pruning")).toBe("prun");
    });

    it("stems technical roots and agentive nouns across ecosystems", () => {
      expect(stemToken("initialize")).toBe("init");
      expect(stemToken("initialization")).toBe("init");
      expect(stemToken("authenticate")).toBe("auth");
      expect(stemToken("authentication")).toBe("auth");
      expect(stemToken("synchronous")).toBe("sync");
      expect(stemToken("providers")).toBe("provid");
      expect(stemToken("serializers")).toBe("serializ");
      expect(stemToken("handlers")).toBe("handl");
      expect(stemToken("transpiler")).toBe("transpil");
    });

    it("keeps unstemmed surface words available for display labels", () => {
      expect(tokenizeSurfaceContent("Register Providers and Quality Gates")).toEqual([
        "register",
        "providers",
        "quality",
        "gates",
      ]);
      expect(tokenizeContent("Register Providers and Quality Gates")).toEqual([
        "regist",
        "provid",
        "qual",
        "gate",
      ]);
    });

    it("preserves short tokens and irregular words", () => {
      expect(stemToken("git")).toBe("git");
      expect(stemToken("run")).toBe("run");
      expect(stemToken("bus")).toBe("bus");
      expect(stemToken("is")).toBe("is");
      expect(stemToken("constructor")).toBe("construct");
      expect(stemToken("toString")).toBe("toStr");
      expect(tokenizeContent("constructor toString")).toEqual(["construct", "str"]);
    });

    it("improves token similarity across morphological variants", () => {
      const a = "User refactored the compaction engine";
      const b = "User is refactoring the compaction engine";
      const sim = sorensenDiceTokenSimilarity(a, b);
      expect(sim).toBe(1);
    });
  });

  describe("computeSimHash64 and Hamming distance", () => {
    it("returns 0 distance for identical token sets", () => {
      const tokensA = tokenizeContent("Session goal was updated in unified-config");
      const tokensB = tokenizeContent("Session goal was updated in unified-config");
      const hashA = computeSimHash64(tokensA);
      const hashB = computeSimHash64(tokensB);
      expect(simHashHammingDistance(hashA, hashB)).toBe(0);
    });

    it("ignores malformed runtime tokens instead of aborting export", () => {
      expect(() => computeSimHash64(["valid", 42 as unknown as string])).not.toThrow();
      expect(computeSimHash64(["valid", 42 as unknown as string])).toBe(
        computeSimHash64(["valid"]),
      );
    });

    it("returns small distance for near-duplicate sets and large for disjoint sets", () => {
      const tokensA = tokenizeContent("The export command writes a markdown file to disk");
      const tokensB = tokenizeContent("The export command writes a markdown file too disk");
      const tokensC = tokenizeContent(
        "Kitty terminal compatibility issue with ANSI escape sequences",
      );

      const hashA = computeSimHash64(tokensA);
      const hashB = computeSimHash64(tokensB);
      const hashC = computeSimHash64(tokensC);

      const distNear = simHashHammingDistance(hashA, hashB);
      const distFar = simHashHammingDistance(hashA, hashC);

      expect(distNear).toBeLessThan(12);
      expect(distFar).toBeGreaterThan(18);
    });
  });

  describe("technicalDensityFactor", () => {
    it("boosts content with file paths, symbols, CLI flags, and SHAs", () => {
      const technical =
        "ConfigManager.save() in src/om/runtime.ts must check writeConfig() with PI_BLACKHOLE_PASSIVE=true (commit 837530d7)";
      const conversational =
        "User discussed doing some changes later when we get to that part of the plan";

      const techFactor = technicalDensityFactor(technical);
      const convFactor = technicalDensityFactor(conversational);

      expect(techFactor).toBeGreaterThan(convFactor);
      expect(techFactor).toBeGreaterThan(1.15);
      expect(convFactor).toBe(1);
    });

    it("boosts multi-ecosystem technical constructs (Rust, Docker, APIs, SQL, Status codes)", () => {
      const webRustObservation =
        "POST /api/v1/auth/login returned 401 Unauthorized; check Result<Token, AuthError> in crates/server/main.rs and Dockerfile";
      const factor = technicalDensityFactor(webRustObservation);
      expect(factor).toBeGreaterThan(1.25);
    });
  });

  describe("topic labels", () => {
    it("renders surface words instead of internal stems", () => {
      const corpus = {
        projectRoot: "/tmp/project",
        sessionsConsidered: 1,
        sessionsDiscovered: 1,
        sessionsSkippedByWindow: 0,
        entriesOutsideWindow: 0,
        entriesWithoutTimestamp: 0,
        filesWithMarkers: 1,
        observations: [
          "Register Provider handles HTTP authentication in src/auth-provider.ts",
          "Register Provider configures websocket routing in src/ws-provider.ts",
          "Register Provider validates GraphQL requests in src/graphql-provider.ts",
          "Register Provider retries database connections in src/db-provider.ts",
          "Register Provider serializes cache entries in src/cache-provider.ts",
        ].map((content, i) => ({
          id: `obs-${i}`,
          content,
          relevance: "high" as const,
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "session-1",
          source: "branch" as const,
        })),
        reflections: [],
        droppedIds: new Set<string>(),
        knownSessionIds: new Set(["session-1"]),
        orphanedSessions: 0,
      };

      const { markdown } = buildExportMarkdown(corpus, {
        now: Date.parse("2026-01-02T00:00:00.000Z"),
        title: "project",
      });

      expect(markdown).toContain("**[Register Provider]**");
      expect(markdown).not.toContain("**[Regist Provid]**");
    });
  });

  describe("clusterObservations with drift guard", () => {
    it("clusters exact and fuzzy duplicates without drift", () => {
      const obs: CorpusObservation[] = [
        {
          id: "obs1",
          content: "The export command writes markdown to disk",
          relevance: "high",
          timestamp: "2026-08-28T00:00:00Z",
          sessionId: "s1",
          source: "branch",
        },
        {
          id: "obs2",
          content: "The export command writes a markdown file to disk",
          relevance: "high",
          timestamp: "2026-08-28T01:00:00Z",
          sessionId: "s2",
          source: "branch",
        },
        {
          id: "obs3",
          content: "Completely unrelated observation regarding kitty terminal freezes",
          relevance: "medium",
          timestamp: "2026-08-28T02:00:00Z",
          sessionId: "s3",
          source: "branch",
        },
      ];

      const clusters = clusterObservations(obs, {
        fuzzy: true,
        sorensen: true,
      });
      expect(clusters).toHaveLength(2);
      expect(clusters.find((c) => c.rep.content.includes("export command"))?.occurrences).toBe(2);
    });
  });
});

describe("notes written in non-Latin scripts", () => {
  const note = (id: string, content: string): CorpusObservation => ({
    id,
    content,
    relevance: "critical",
    timestamp: "2026-09-08T00:00:00.000Z",
    sessionId: "s1",
    source: "branch",
  });
  const notes = [
    note("a", "ডেটাবেস হিসেবে পোস্টগ্রেস ব্যবহার করুন"),
    note("b", "প্রোডাকশনে কখনো সরাসরি পুশ করবেন না"),
    note("c", "पहले परीक्षण लिखें, फिर कोड"),
    note("d", "Никогда не удаляйте базу данных"),
    note("e", "数据库迁移必须先在测试环境运行"),
  ];

  it("keeps different notes in separate clusters", () => {
    const clusters = clusterObservations(notes, { fuzzy: true, sorensen: true });
    expect(clusters.map((c) => c.rep.id).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("still merges a repeated note", () => {
    const clusters = clusterObservations([notes[0], { ...notes[0], id: "a2" }]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].occurrences).toBe(2);
  });

  it("merges NFC and NFD spellings of the same note", () => {
    const nfc = "Йога утром";
    const nfd = nfc.normalize("NFD");
    expect(nfc).not.toBe(nfd);
    const clusters = clusterObservations([note("nfc", nfc), note("nfd", nfd)], {
      fuzzy: true,
      sorensen: true,
    });
    expect(clusters).toHaveLength(1);
    expect(clusters[0].occurrences).toBe(2);
  });

  it("keeps distinct symbol-only notes separate", () => {
    const clusters = clusterObservations([note("s1", "🔥"), note("s2", "✅")], {
      fuzzy: true,
      sorensen: true,
    });
    expect(clusters.map((c) => c.rep.id).sort()).toEqual(["s1", "s2"]);
    expect(clusters.every((c) => c.hiddenVariants === 0)).toBe(true);
  });

  it("keeps long notes that differ past the bounded fuzzy cap separate", () => {
    const prefix = "確認事項".repeat(200);
    const clusters = clusterObservations(
      [note("l1", `${prefix} Redis`), note("l2", `${prefix} Postgres`)],
      { fuzzy: true, sorensen: true },
    );
    expect(clusters.map((c) => c.rep.id).sort()).toEqual(["l1", "l2"]);
  });

  it("uses the full normalized content for exact identity beyond the fuzzy cap", () => {
    const prefix = "a".repeat(600);
    expect(exactContentKey(`${prefix} x`)).not.toBe(exactContentKey(`${prefix} y`));
    expect(normalizeContent(`${prefix} x`)).toBe(normalizeContent(`${prefix} y`));
  });

  it("keeps vowel signs and accented letters in the normalized text", () => {
    expect(normalizeContent("की, Café!")).toBe("की café");
  });

  it("keeps superscripts and emoji variation selectors out of the text", () => {
    expect(normalizeContent("⚠️ O(n²) 1️⃣")).toBe("o n 1");
  });

  it("keeps script-specific variation selectors in the normalized text", () => {
    expect(normalizeContent("ᠭᠠ\u180B")).toBe("ᠭᠠ\u180B");
  });
});

describe("tokenizing non-Latin text", () => {
  it("tokenizes NFC and NFD spellings identically", () => {
    const nfc = "Йога утром";
    expect(tokenizeSurfaceContent(nfc.normalize("NFD"))).toEqual(tokenizeSurfaceContent(nfc));
  });

  it("returns the words of other scripts and accented text", () => {
    expect(tokenizeSurfaceContent("Всегда проверяйте миграции в caféMenu")).toEqual([
      "всегда",
      "проверяйте",
      "миграции",
      "café",
      "menu",
    ]);
  });

  it("drops numbers written in other digits", () => {
    expect(tokenizeSurfaceContent("১২৩৪ ২০২৬")).toEqual([]);
  });

  it("scores reordered notes as similar", () => {
    expect(
      sorensenDiceTokenSimilarity(
        "миграции базы проверяйте перед выкладкой",
        "перед выкладкой проверяйте миграции базы",
      ),
    ).toBe(1);
  });
});
