import type { EnvironmentSettings } from "./settings";

/** Production builds and `next start`, behind the gateway. */
export const prod: EnvironmentSettings = {
  auth: { devUser: null, publicHost: new URL(process.env.APP_ORIGIN ?? "https://localhost").host },
  appOrigin: process.env.APP_ORIGIN ?? "https://localhost",
  mcpClientMetadataDocument: false,
  secrets: { allowPlaintext: false },
  network: { connectAttemptTimeoutMs: null, privateDestinations: [] },
  // Loaded from STRIPE_PRICE_* and STRIPE_PORTAL_* env vars when set (scripts/stripe-setup.mjs prints them).
  plans: null,
};
