import { describe, expect, it } from "vitest";
import { connectToken } from "../src/connect.ts";

describe("connectToken", () => {
  it("reads the token from a connect link", () => {
    expect(connectToken("#/connect/afar_abc-DEF_123")).toBe("afar_abc-DEF_123");
    expect(connectToken("#/connect/afar_abc/")).toBe("afar_abc"); // a trailing slash from copying
    expect(connectToken("#/connect/a%2Bb")).toBe("a+b");
  });

  it("ignores everything else", () => {
    for (const h of ["", "#/", "#/chat", "#/connect/", "#/connect", "#/connect/a/b", "#/connect/%E0%A4%A", "#connect/x"]) {
      expect(connectToken(h)).toBeNull();
    }
  });
});
