/**
 * Model inventory for the Pieces Desktop Copilot model selector.
 *
 * Desktop's ModelInventoryNotifier calls `/models/inventory` and reads:
 *   - selection: { platform, provider, variant, credential? }   (NOT a model id)
 *   - tiers:     { speed, balanced, accuracy }                  (variant -> selection)
 *   - platforms: [{ platform, relationship, providers: [{ provider, models }] }]
 *
 * Variant values (SPEED | BALANCED | ACCURACY) and the selection shape were taken from the
 * `model_inventory_selection` rows Desktop persists in pieces_client_sqlite.db. The nesting of
 * providers under platforms and the per-tier shape are inferred; Desktop's log line
 * `fetched N platforms, M providers` is the feedback signal when adjusting them.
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
        providers: INVENTORY_PROVIDERS.map((provider) => ({
          schema: SCHEMA,
          provider,
          models: AUTHORITATIVE_MODELS.filter((m) => m.provider === provider && m.custom !== true).map((m) => ({
            schema: SCHEMA,
            id: m.id,
          })),
        })),
      },
    ],
    credentials: [],
  };
}

/**
 * TEMPORARY probe: Desktop reports `fetched N platforms, M providers`; cycle through candidate
 * shapes on successive refreshes so its log shows which one populates providers. Remove once known.
 */
export function buildModelInventoryVariant(index: number, selection: InventorySelection = DEFAULT_INVENTORY_SELECTION) {
  const base: any = buildModelInventory(selection);
  const ids = (p: string) => AUTHORITATIVE_MODELS.filter((m) => m.provider === p && m.custom !== true).map((m) => m.id);
  const entry = (p: string, extra: Record<string, unknown> = {}) => ({
    schema: SCHEMA,
    provider: p,
    platform: INVENTORY_PLATFORM,
    relationship: "DIRECT",
    available: true,
    enabled: true,
    status: "AVAILABLE",
    credentials: [],
    ...extra,
  });
  const modelsOf = (p: string) => AUTHORITATIVE_MODELS.filter((m) => m.provider === p && m.custom !== true);
  const pick = (p: string, t: string) => {
    const ms = modelsOf(p);
    return ms.find((m) => m.type === t) ?? ms[0];
  };
  // ModelInventoryProviderEntry carries its own `tiers` (speed/fast, balanced, accuracy, heavy)
  const tierMap = (p: string, f: (m: any) => unknown) => ({
    schema: SCHEMA,
    speed: f(pick(p, "EFFICIENT")),
    fast: f(pick(p, "EFFICIENT")),
    balanced: f(pick(p, "BALANCED")),
    accuracy: f(pick(p, "ACCURATE")),
    heavy: f(pick(p, "ACCURATE")),
  });
  const withTiers = (p: string, f: (m: any) => unknown) =>
    entry(p, { tiers: tierMap(p, f), models: modelsOf(p).map((m) => ({ schema: SCHEMA, id: m.id })) });
  const place = (list: any[]) => {
    base.platforms[0].providers = list;
    base.providers = list;
    return base;
  };
  const forms: Array<(m: any) => unknown> = [
    (m) => m.id, // model id string
    (m) => ({ schema: SCHEMA, id: m.id }), // model reference object
    (m) => m, // full catalog model
    (m) => ({ schema: SCHEMA, platform: INVENTORY_PLATFORM, provider: m.provider, variant: "BALANCED", model: m.id }), // selection-like
    (m) => m.unique, // unique name
    (m) => ({ schema: SCHEMA, model: { schema: SCHEMA, id: m.id }, id: m.id }), // wrapped
  ];
  const f = forms[index % forms.length];
  return place(INVENTORY_PROVIDERS.map((p) => withTiers(p, f)));
}
