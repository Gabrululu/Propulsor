import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";

/** Icons and colors stay fixed per vault; only the names are the user's. */
export const VAULT_META = [
  { name: "Hogar", icon: "🏠", color: "pink" as const, colorHex: "#ffb3c6" },
  { name: "Fondo seguro", icon: "🔒", color: "mint" as const, colorHex: "#b8f0c8" },
  { name: "Meta grande", icon: "🚀", color: "pink-soft" as const, colorHex: "#e8a0b4" },
];

export const DEFAULT_VAULT_NAMES = VAULT_META.map((v) => v.name);
export const VAULT_NAME_MAX = 40;

/** Same shape the database accepts: three non-empty names, 40 characters max. */
export function normalizeVaultNames(names: unknown): string[] | null {
  if (!Array.isArray(names) || names.length !== 3) return null;
  const clean = names.map((n) => (typeof n === "string" ? n.trim() : ""));
  return clean.every((n) => n.length > 0 && n.length <= VAULT_NAME_MAX)
    ? clean
    : null;
}

// Shared across pages so the names do not flash back to the defaults
let cached: { userId: string; names: string[] } | null = null;
const listeners = new Set<(names: string[]) => void>();

export async function loadVaultNames(userId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("users_profile")
    .select("vault_names")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error("PROFILE_SAVE_FAILED");
  const names = normalizeVaultNames(data?.vault_names) ?? DEFAULT_VAULT_NAMES;
  cached = { userId, names };
  return names;
}

export async function saveVaultNames(userId: string, names: string[]): Promise<string[]> {
  const clean = normalizeVaultNames(names);
  if (!clean) throw new Error("INVALID_VAULT_NAMES");
  const { error } = await supabase
    .from("users_profile")
    .update({ vault_names: clean })
    .eq("id", userId);
  if (error) throw new Error("PROFILE_SAVE_FAILED");
  cached = { userId, names: clean };
  listeners.forEach((notify) => notify(clean));
  return clean;
}

/** The user's vault names, or the defaults while loading or if never saved. */
export function useVaultNames(userId: string | undefined): string[] {
  const [names, setNames] = useState<string[]>(
    cached && cached.userId === userId ? cached.names : DEFAULT_VAULT_NAMES,
  );
  useEffect(() => {
    if (!userId) return;
    let active = true;
    listeners.add(setNames);
    loadVaultNames(userId)
      .then((loaded) => { if (active) setNames(loaded); })
      .catch(() => { /* keep the defaults; names are cosmetic */ });
    return () => {
      active = false;
      listeners.delete(setNames);
    };
  }, [userId]);
  return names;
}
