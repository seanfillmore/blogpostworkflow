// Single source of truth for models used across the creatives pipeline.
// Ad copy is revenue-critical → flagship. Everything else is a short,
// mechanical task → Haiku.
//
// Image model IDs: gemini-3-pro-image and gemini-3.1-flash-image went GA.
// Verified against the models endpoint 2026-08-14. Do not reintroduce the
// `-preview` suffixes — they are the older, separately-billed endpoints.
import { LLM_MODELS } from './llm-models.js';
export const CREATIVE_MODELS = {
  adCopy: LLM_MODELS.flagship,
  styleBrief: LLM_MODELS.fast,
  templateVision: LLM_MODELS.fast,
  styleVision: LLM_MODELS.fast,
  sessionName: LLM_MODELS.fast,
  imageGen: 'gemini-3-pro-image',

  // agents/ad-studio. Pro @2K is the only image model that renders label text
  // legibly; Flash renders it blank or blurred.
  adStudio: {
    angle: LLM_MODELS.flagship,
    copy: LLM_MODELS.flagship,
    // Sonnet, NOT Haiku. Haiku passed a live ad whose headline read "DOES MORE WORK
    // TTHAN THE FORMLA" and whose bottle said "4 FL oz / 118ml" on an 8 fl. oz.
    // product — it auto-corrected both on the way out. This is one vision call
    // guarding a ~$0.13 render that nobody else reads before it goes live; the read
    // has to be worth more than the render. Do not drop it back to Haiku to save
    // pennies on the cheapest call in the pipeline.
    verify: LLM_MODELS.standard,
    imageGen: 'gemini-3-pro-image',
  },
  // agents/ad-batch: the image model sets the HEADLINE too. 2026-10-06 spike:
  // gpt-image-2 29/29 exact headline + label text; Gemini 3 Pro 3/5 labels, so it is
  // the fallback, not the primary.
  adBatch: {
    // 2026-12-15 bake-off on Culina scrub renders (same prompts, 5 models): gpt-image-2.6-sunburst
    // had the sharpest label text, truest product shape and cleanest graphic type, ~40s vs ~106s.
    imageGen: 'gpt-image-2.6-sunburst',
    fallbackImageGen: 'gemini-3-pro-image',
  },
};
