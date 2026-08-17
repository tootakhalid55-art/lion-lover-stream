import { describe, it, expect } from "vitest";
import {
  DEFAULT_SOURCE_ID,
  formatMediaId,
  isValidSourceId,
  parseMediaId,
  parseMediaIdOfKind,
} from "@/lib/media-id";

describe("formatMediaId", () => {
  it("keeps the legacy two-part form for the default source", () => {
    expect(formatMediaId("movie", DEFAULT_SOURCE_ID, 1234)).toBe("movie:1234");
    expect(formatMediaId("live", DEFAULT_SOURCE_ID, "77")).toBe("live:77");
  });

  it("namespaces registry sources", () => {
    expect(formatMediaId("series", "hd-plus", 99)).toBe("series:hd-plus:99");
  });
});

describe("parseMediaId", () => {
  it("reads the legacy form as the default source", () => {
    expect(parseMediaId("movie:1234")).toEqual({
      kind: "movie",
      sourceId: DEFAULT_SOURCE_ID,
      streamId: "1234",
    });
  });

  it("reads the namespaced form", () => {
    expect(parseMediaId("series:hd-plus:99")).toEqual({
      kind: "series",
      sourceId: "hd-plus",
      streamId: "99",
    });
  });

  it("round-trips every kind through both forms", () => {
    for (const kind of ["movie", "series", "live"] as const) {
      for (const source of [DEFAULT_SOURCE_ID, "other-1"]) {
        const id = formatMediaId(kind, source, 42);
        expect(parseMediaId(id)).toEqual({ kind, sourceId: source, streamId: "42" });
      }
    }
  });

  it("rejects unknown kinds", () => {
    expect(parseMediaId("channel:1")).toBeNull();
    expect(parseMediaId("movies:1")).toBeNull();
  });

  it("rejects non-numeric and oversized stream ids", () => {
    expect(parseMediaId("movie:abc")).toBeNull();
    expect(parseMediaId("movie:12.5")).toBeNull();
    expect(parseMediaId("movie:-3")).toBeNull();
    expect(parseMediaId(`movie:${"9".repeat(13)}`)).toBeNull();
  });

  it("rejects malformed source slugs", () => {
    expect(parseMediaId("movie:UPPER:1")).toBeNull();
    expect(parseMediaId("movie:-lead:1")).toBeNull();
    expect(parseMediaId("movie:trail-:1")).toBeNull();
    expect(parseMediaId("movie:has_underscore:1")).toBeNull();
  });

  it("rejects wrong part counts and non-strings", () => {
    expect(parseMediaId("movie")).toBeNull();
    expect(parseMediaId("movie:a:b:1")).toBeNull();
    expect(parseMediaId("")).toBeNull();
    expect(parseMediaId(null)).toBeNull();
    expect(parseMediaId(42)).toBeNull();
  });

  it("does not let a path separator through the stream id", () => {
    expect(parseMediaId("movie:1/../secret")).toBeNull();
    expect(parseMediaId("movie:default:1%2f2")).toBeNull();
  });
});

describe("parseMediaIdOfKind", () => {
  it("accepts a matching kind and rejects others", () => {
    expect(parseMediaIdOfKind("movie:1", "movie")?.streamId).toBe("1");
    expect(parseMediaIdOfKind("movie:1", "series")).toBeNull();
  });
});

describe("isValidSourceId", () => {
  it("accepts single characters and inner dashes", () => {
    expect(isValidSourceId("a")).toBe(true);
    expect(isValidSourceId("hd-plus-2")).toBe(true);
  });

  it("rejects empty, uppercase, and over-long slugs", () => {
    expect(isValidSourceId("")).toBe(false);
    expect(isValidSourceId("Hd")).toBe(false);
    expect(isValidSourceId("a".repeat(41))).toBe(false);
  });
});
