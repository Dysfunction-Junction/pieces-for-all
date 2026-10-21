/**
 * Model inventory for the Pieces Desktop Copilot model selector.
 *
 * Shape recovered from Desktop's compiled fromJson (app.so, decompiled with dae). The real nesting
 * is platforms[] -> credentials[] -> providers[]:
 *   ModelInventory{schema, platforms}
 *   ModelInventoryPlatformEntry{schema, platform, credentials}
 *   ModelInventoryCredentialEntry{schema, credential, providers}
 *   ModelInventoryProviderEntry{schema, provider, tiers}
 *   ModelInventoryTiers{schema, speed, balanced, accuracy, heavy}   (each slot is a full Model record)
 * `credential` is an object in the snake_case form Desktop persists with its selection (a plain
 * string makes Desktop fail deserialization). Desktop's log line `fetched N platforms, M providers`
 * counts providers under credentials, so M>0 confirms the shape.
 *
 * The user's selection is `{ platform, provider, variant }`, with variants SPEED | BALANCED |
 * ACCURACY taken from the `model_inventory_selection` rows Desktop persists in its sqlite db.
 */

import { AUTHORITATIVE_MODELS } from "./models-catalog.js";

const SCHEMA = { migration: 24, semantic: "MAJOR_0_MINOR_0_PATCH_1" };

export const INVENTORY_PLATFORM = "OPENROUTER";
export const INVENTORY_VARIANTS = ["SPEED", "BALANCED", "ACCURACY"] as const;
export type InventoryVariant = (typeof INVENTORY_VARIANTS)[number];
export const INVENTORY_PROVIDERS = ["ANTHROPIC", "OPENAI", "GOOGLE", "X_AI"] as const;
export type InventoryProvider = (typeof INVENTORY_PROVIDERS)[number];

export interface InventorySelection {
  platform: string;
  provider: InventoryProvider;
  variant: InventoryVariant;
}

export const DEFAULT_INVENTORY_SELECTION: InventorySelection = {
  platform: INVENTORY_PLATFORM,
  provider: "ANTHROPIC",
  variant: "BALANCED",
};

/** Default provider per variant, used for the tiers block. */
const TIER_DEFAULTS: Record<InventoryVariant, InventoryProvider> = {
  SPEED: "GOOGLE",
  BALANCED: "ANTHROPIC",
  ACCURACY: "ANTHROPIC",
};

/**
 * Picks the catalog model that backs a (provider, variant) pair:
 * SPEED -> EFFICIENT/BALANCED-lowest, BALANCED -> BALANCED, ACCURACY -> ACCURATE.
 */
export function modelsFor(provider: string, variant?: InventoryVariant) {
  const wantedType = variant === "ACCURACY" ? "ACCURATE" : variant === "SPEED" ? "EFFICIENT" : "BALANCED";
  const ofProvider = AUTHORITATIVE_MODELS.filter((m) => m.provider === provider && m.custom !== true);
  const exact = ofProvider.filter((m) => m.type === wantedType);
  return exact.length > 0 ? exact : ofProvider;
}

function isVariant(v: unknown): v is InventoryVariant {
  return typeof v === "string" && (INVENTORY_VARIANTS as readonly string[]).includes(v);
}

function isProvider(v: unknown): v is InventoryProvider {
  return typeof v === "string" && (INVENTORY_PROVIDERS as readonly string[]).includes(v);
}

/** Extracts a valid selection from a POST body; returns null if none present or invalid. */
export function parseInventorySelection(body: any): InventorySelection | null {
  const sel = body?.selection;
  if (!sel || typeof sel !== "object") return null;
  const provider = sel.provider;
  const variant = sel.variant;
  if (!isProvider(provider) || !isVariant(variant)) return null;
  return {
    platform: typeof sel.platform === "string" && sel.platform ? sel.platform : INVENTORY_PLATFORM,
    provider,
    variant,
  };
}

export function buildModelInventory(selection: InventorySelection = DEFAULT_INVENTORY_SELECTION) {
  const pick = (provider: string, variant: InventoryVariant) => modelsFor(provider, variant)[0] ?? null;
  const providerEntry = (provider: InventoryProvider) => ({
    schema: SCHEMA,
    provider,
    // Each tier slot is a full Model record; X_AI has no catalog model, so its slots are null.
    tiers: {
      schema: SCHEMA,
      speed: pick(provider, "SPEED"),
      balanced: pick(provider, "BALANCED"),
      accuracy: pick(provider, "ACCURACY"),
      heavy: pick(provider, "ACCURACY"),
    },
  });

  // Placeholder credential: the gateway holds the real OpenRouter key; Desktop never needs it.
  const credential = {
    schema: SCHEMA,
    identifier: "local",
    key_name: "local",
    masked_api_key: "local",
    provider: INVENTORY_PLATFORM,
    credential_type: "API_KEY",
  };

  const tier = (variant: InventoryVariant) => ({
    schema: SCHEMA,
    platform: INVENTORY_PLATFORM,
    provider: TIER_DEFAULTS[variant],
    variant,
  });

  return {
    schema: SCHEMA,
    refreshedAtUnixMs: Date.now(),
    selection: { schema: SCHEMA, ...selection },
    tiers: {
      schema: SCHEMA,
      speed: tier("SPEED"),
      balanced: tier("BALANCED"),
      accuracy: tier("ACCURACY"),
    },
    platforms: [
      {
        schema: SCHEMA,
        platform: INVENTORY_PLATFORM,
        relationship: "DIRECT",
        credentials: [{ schema: SCHEMA, credential, providers: INVENTORY_PROVIDERS.map(providerEntry) }],
      },
    ],
  };
}
