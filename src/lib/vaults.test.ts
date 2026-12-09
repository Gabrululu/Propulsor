import { describe, expect, it } from "vitest";
import { DEFAULT_VAULT_NAMES, normalizeVaultNames } from "./vaults";

describe("normalizeVaultNames", () => {
  it("accepts three names and trims them", () => {
    expect(normalizeVaultNames([" Casa ", "Emergencias", "Moto"])).toEqual(["Casa", "Emergencias", "Moto"]);
  });

  it("rejects missing, empty, too long or wrong-length lists", () => {
    expect(normalizeVaultNames(null)).toBeNull();
    expect(normalizeVaultNames(["a", "b"])).toBeNull();
    expect(normalizeVaultNames(["a", " ", "c"])).toBeNull();
    expect(normalizeVaultNames(["a", "b", "x".repeat(41)])).toBeNull();
    expect(normalizeVaultNames(["a", 2, "c"])).toBeNull();
  });

  it("keeps the defaults valid", () => {
    expect(normalizeVaultNames(DEFAULT_VAULT_NAMES)).toEqual(DEFAULT_VAULT_NAMES);
  });
});
