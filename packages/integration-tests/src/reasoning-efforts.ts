import { expect } from "vitest";

/**
 * The `reasoningEfforts` that `getAiConfig()` answers with, gateway or not: one reasoning and one
 * non-reasoning model per provider stand for the catalog, which workshop-backend's tests pin.
 */
export const REASONING_EFFORTS = {
  openai: expect.objectContaining({
    "gpt-4o": [],
    "gpt-5.6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
  }),
  xai: expect.objectContaining({
    "grok-4.7": ["low", "medium", "high", "xhigh"],
  }),
};
