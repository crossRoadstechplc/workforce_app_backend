import { describe, expect, it, vi } from "vitest";

vi.mock("../config/env.js", () => ({ env: { VAULT_ENCRYPTION_KEY: "11".repeat(32) } }));

const { decryptText, encryptText } = await import("./crypto.js");

describe("shared crypto", () => {
  it("round-trips without aad (vault format)", () => {
    expect(decryptText(encryptText("secret"))).toBe("secret");
  });

  it("round-trips with matching aad", () => {
    const payload = encryptText("private note", "employee-note:admin-1:emp-1");
    expect(decryptText(payload, "employee-note:admin-1:emp-1")).toBe("private note");
  });

  it("refuses to decrypt with another author's aad", () => {
    const payload = encryptText("private note", "employee-note:admin-1:emp-1");
    expect(() => decryptText(payload, "employee-note:admin-2:emp-1")).toThrow();
    expect(() => decryptText(payload)).toThrow();
  });
});
