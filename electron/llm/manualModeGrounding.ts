// electron/llm/manualModeGrounding.ts
//
// Task 8 (modes/profile unification): the single assembly point for manual
// (typed-question) mode grounding. LLMHelper._streamChatInner calls this for
// EVERY non-safety/non-coding manual answer when a mode is active (the old
// sales/product/D&D/lecture whitelist is gone), and there is NO other grounding
// channel — the premium knowledge/profile intercept was deleted, so mode
// documents + the mode prompts are how a manual answer grounds.
//
// The prefix contains, in order:
//   1. the mode's (user-editable) system + user prompts as GUARDED untrusted
//      blocks (never the provider system message) — MANDATORY head material,
//      never budget-droppable and never sliced mid-block,
//   2. the mode's PINNED documents — REQUIRED, non-truncatable; a
//      pinned_document_budget_exceeded error propagates loudly,
//   3. retrieved unpinned documents for the query — advisory; budget-raced so
//      a slow embedder can never hang the manual path, budgeted from whatever
//      the mandatory material leaves, trimmable only as the far-end tail.
//
// Mandatory-material failures are VISIBLE: a coded manual_mode_grounding_*
// error propagates to the caller instead of answering with an empty prefix
// (an ungrounded manual answer is a contract violation).
//
// Pinned documents are user-provided EVIDENCE — untrusted prompt material, never
// a trusted-identity channel.
//
// Pure orchestration over an injected modes reader (ModesManager in production,
// a fixture in tests) — no I/O of its own, no singleton reads.

import { buildActiveModeSystemPromptBlock, buildActiveModeUserPromptBlock } from '../services/context/PromptAssembler';
import { isPinnedDocumentBudgetError } from '../services/modes/ModeDocumentPrompt';

/** Structured failure for the manual grounding contract (visible at the IPC surface). */
export function isManualModeGroundingError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && code.startsWith('manual_mode_grounding_');
}

function groundingError(code: string, message: string): Error {
  const err = new Error(`${code}: ${message}`);
  (err as { code?: string }).code = code;
  return err;
}

/** The slice of ModesManager the manual grounding prefix reads. */
export interface ManualModeReader {
  getActiveModeSystemPrompt(): string;
  getActiveModeUserPrompt(): string;
  buildPinnedActiveModeDocumentsBlock(): string;
  buildRetrievedActiveModeContextBlock(params: { query: string; transcript?: string; tokenBudget?: number }): Promise<string>;
}

/** Combined ceiling for the manual context prefix + the rolling transcript context. */
const COMBINED_CTX_CAP = 60_000;
/** Wall-clock budget for the (hybrid, embedding-backed) retrieval await. */
const DEFAULT_RETRIEVAL_BUDGET_MS = 1500;

/**
 * The prefix split into its layers. The caller needs them separately for
 * scope-aware exclusion (e.g. the Documents data-scope toggle drops pinned +
 * retrieved documents for cloud providers but must NOT drop the mode prompts —
 * prompts are mode CONTENT: no providerDataScopes toggle governs them, and the
 * manual-grounding contract keeps them in every eligible manual answer).
 */
export interface ManualModePrefixParts {
  /** Guarded mode system+user prompt blocks — mandatory mode content. */
  prompts: string;
  /** Pinned mode documents block (Documents data scope). */
  pinnedDocuments: string;
  /** Retrieved unpinned documents block (Documents data scope). */
  retrieved: string;
}

async function raceRetrieval(promise: Promise<string>, ms: number): Promise<string> {
  return Promise.race([
    promise,
    // No unref here: the race MUST settle on the budget or the caller hangs
    // forever (an unref'd timer under an empty event loop resolves the loop
    // first, which broke the 25ms-budget test).
    new Promise<string>((resolve) => setTimeout(() => resolve(''), ms)),
  ]).catch(() => '');
}

/**
 * Build the mode-grounding context prefix for a manual answer. Returns '' when
 * the mode contributes nothing. Mode prompts and pinned documents are
 * MANDATORY: pinned-document budget errors THROW, mandatory-material overflow
 * throws `manual_mode_grounding_budget_exceeded`, and any other failure to
 * assemble mandatory material throws `manual_mode_grounding_failed` — a manual
 * answer must never silently ship ungrounded. Only retrieval is advisory.
 */
export async function buildManualModeContextPrefix(opts: {
  modes: ManualModeReader;
  query: string;
  transcript?: string;
  /** Chars already occupied by prior context (transcript) — counted against the cap. */
  existingContextChars?: number;
  /** Retrieval wall-clock budget override (tests). */
  retrievalBudgetMs?: number;
  /** Receives the assembled layers separately (scope-aware exclusion at the caller). */
  onParts?: (parts: ManualModePrefixParts) => void;
}): Promise<string> {
  const { modes, query } = opts;

  // Mandatory material assembles FIRST, outside any budget race. Any failure
  // here is visible — never an empty prefix.
  let modeSystemPromptText: string;
  let modeUserPromptText: string;
  let pinnedDocumentsBlock: string;
  try {
    modeSystemPromptText = modes.getActiveModeSystemPrompt() || '';
    modeUserPromptText = modes.getActiveModeUserPrompt() || '';
    pinnedDocumentsBlock = modes.buildPinnedActiveModeDocumentsBlock();
  } catch (err: any) {
    // Pinned-document budget violations are already structured; keep their code.
    if (isPinnedDocumentBudgetError(err)) throw err;
    throw groundingError('manual_mode_grounding_failed', `active-mode prompt/pinned-document assembly failed: ${err?.message ?? err}`);
  }

  // Pinned documents are REQUIRED and non-truncatable. Budget failures are
  // user-actionable structured errors — surface them before any provider call.
  if (pinnedDocumentsBlock && pinnedDocumentsBlock.length > COMBINED_CTX_CAP) {
    throw new Error(`pinned_document_budget_exceeded: pinned mode documents (${pinnedDocumentsBlock.length} chars) exceed the manual context cap (${COMBINED_CTX_CAP} chars) — unpin or split a document`);
  }

  // Contract order (modes/profile unification Contracts): mode system prompt,
  // mode user prompt, PINNED mode documents, retrieved snippets — then the
  // rolling transcript/screen context rides after this prefix. Global system
  // rules travel in the provider system message, outside this prefix.
  const headBlock = [
    modeSystemPromptText ? buildActiveModeSystemPromptBlock(modeSystemPromptText) : '',
    modeUserPromptText ? buildActiveModeUserPromptBlock(modeUserPromptText) : '',
  ].filter(Boolean).join('\n\n');

  // Mandatory material is never budget-droppable and never sliced mid-block:
  // when prompts + pinned + prior transcript exceed the cap, fail visibly with
  // an actionable error (per the Contracts: caps never trim inside the pinned
  // block, and the mode user prompt always reaches a manual answer).
  const existingChars = opts.existingContextChars ?? 0;
  const pinnedChars = pinnedDocumentsBlock?.length ?? 0;
  const mandatoryChars = headBlock.length + pinnedChars + existingChars;
  if (mandatoryChars > COMBINED_CTX_CAP) {
    throw groundingError(
      'manual_mode_grounding_budget_exceeded',
      `mode prompts + pinned documents + prior context (${mandatoryChars} chars) exceed the manual context cap (${COMBINED_CTX_CAP} chars) — shorten the mode prompts, unpin a document, or narrow the transcript window`,
    );
  }

  // Advisory material: retrieval gets whatever budget the mandatory material
  // leaves, raced against a wall-clock budget so a slow embedder can never hang
  // the manual path. When nothing remains, skip retrieval entirely.
  const retrievedBudgetChars = COMBINED_CTX_CAP - mandatoryChars;
  let tailBlock = '';
  if (typeof modes.buildRetrievedActiveModeContextBlock === 'function' && retrievedBudgetChars > 0) {
    tailBlock = await raceRetrieval(
      modes.buildRetrievedActiveModeContextBlock({
        query,
        transcript: opts.transcript,
        tokenBudget: Math.min(1800, Math.floor(retrievedBudgetChars / 4)),
      }),
      opts.retrievalBudgetMs ?? DEFAULT_RETRIEVAL_BUDGET_MS,
    ) || '';
  }
  if (tailBlock && tailBlock.length > retrievedBudgetChars) {
    // Token estimation drift inside the retrieval formatter: trim the ADVISORY
    // tail only. Prompts and pinned documents are untouched by construction.
    const marker = '\n[...mode context truncated]';
    tailBlock = tailBlock.slice(0, Math.max(0, retrievedBudgetChars - marker.length)) + marker;
  }

  // The SAME layers the joined return carries, split for scope-aware exclusion.
  opts.onParts?.({ prompts: headBlock, pinnedDocuments: pinnedDocumentsBlock, retrieved: tailBlock });

  return [headBlock, pinnedDocumentsBlock, tailBlock].filter(Boolean).join('\n\n');
}
