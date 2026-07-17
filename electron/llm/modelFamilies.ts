// electron/llm/modelFamilies.ts
// Pure vision/text family taxonomy, extracted from the former ModelVersionManager.
// Auto-discovery/promotion is gone; every "tier" now resolves to the registry
// value (which equals the former hardcoded baselines). Referenced only by
// LLMHelper's vision/text fallback construction.
import { MODELS, GEMINI_ROLES, GROQ_VISION_MODEL } from './modelRegistry';

export enum ModelFamily {
  OPENAI = 'openai',
  GEMINI_FLASH = 'gemini_flash',
  GEMINI_PRO = 'gemini_pro',
  CLAUDE = 'claude',
  GROQ_LLAMA = 'groq_llama',
}

export enum TextModelFamily {
  OPENAI = 'text_openai',
  GEMINI_FLASH = 'text_gemini_flash',
  GEMINI_PRO = 'text_gemini_pro',
  CLAUDE = 'text_claude',
  GROQ = 'text_groq',
}

export interface TieredModels {
  tier1: string;
  tier2: string;
  tier3: string;
}

export const VISION_PROVIDER_ORDER: ModelFamily[] = [
  ModelFamily.OPENAI,
  ModelFamily.GEMINI_FLASH,
  ModelFamily.CLAUDE,
  ModelFamily.GEMINI_PRO,
  ModelFamily.GROQ_LLAMA,
];

export const TEXT_PROVIDER_ORDER: TextModelFamily[] = [
  TextModelFamily.GROQ,
  TextModelFamily.OPENAI,
  TextModelFamily.CLAUDE,
  TextModelFamily.GEMINI_FLASH,
  TextModelFamily.GEMINI_PRO,
];

// Registry-derived single model per family (vision baselines matched these).
const VISION_MODEL: Record<ModelFamily, string> = {
  [ModelFamily.OPENAI]: MODELS.openai.default,
  [ModelFamily.GEMINI_FLASH]: GEMINI_ROLES.flash,
  [ModelFamily.GEMINI_PRO]: GEMINI_ROLES.pro,
  [ModelFamily.CLAUDE]: MODELS.claude.default,
  [ModelFamily.GROQ_LLAMA]: GROQ_VISION_MODEL,
};

const TEXT_MODEL: Record<TextModelFamily, string> = {
  [TextModelFamily.OPENAI]: MODELS.openai.default,
  [TextModelFamily.GEMINI_FLASH]: GEMINI_ROLES.flash,
  [TextModelFamily.GEMINI_PRO]: GEMINI_ROLES.pro,
  [TextModelFamily.CLAUDE]: MODELS.claude.default,
  [TextModelFamily.GROQ]: MODELS.groq.default,
};

function tiers(model: string): TieredModels {
  return { tier1: model, tier2: model, tier3: model };
}

/** Replacement for MVM.getTextTieredModels(family). */
export function getTextTieredModels(family: TextModelFamily): TieredModels {
  return tiers(TEXT_MODEL[family]);
}

/** Replacement for MVM.getAllVisionTiers(). */
export function getAllVisionTiers(): Array<{ family: ModelFamily } & TieredModels> {
  return VISION_PROVIDER_ORDER.map((family) => ({ family, ...tiers(VISION_MODEL[family]) }));
}
