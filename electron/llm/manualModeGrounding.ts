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
//      blocks (never the provider system message),
//   2. the mode's PINNED documents — REQUIRED, non-truncatable; a
//      pinned_document_budget_exceeded error propagates loudly,
//   3. retrieved unpinned documents for the query (budget-raced so a slow
//      embedder can never hang the manual path).
//
// Pinned documents are user-provided EVIDENCE — untrusted prompt material, never
// a trusted-identity channel.
//
// Pure orchestration over an injected modes reader (ModesManager in production,
// a fixture in tests) — no I/O of its own, no singleton reads.

import { buildActiveModeSystemPromptBlock, buildActiveModeUserPromptBlock } from '../services/context/PromptAssembler';
import { isPinnedDocumentBudgetError } from '../services/modes/ModeDocumentPrompt';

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
 * the mode contributes nothing. Pinned-document budget errors THROW (the user
 * must be told to unpin/split) — everything else degrades to ''.
 */
export async function buildManualModeContextPrefix(opts: {
  modes: ManualModeReader;
  query: string;
  transcript?: string;
  /** Chars already occupied by prior context (transcript) — counted against the cap. */
  existingContextChars?: number;
  /** Retrieval wall-clock budget override (tests). */
  retrievalBudgetMs?: number;
}): Promise<string> {
  const { modes, query } = opts;
  try {
    const modeSystemPromptText: string = modes.getActiveModeSystemPrompt() || '';
    const modeUserPromptText: string = modes.getActiveModeUserPrompt() || '';
    const retrievedBlock = typeof modes.buildRetrievedActiveModeContextBlock === 'function'
      ? await raceRetrieval(
          modes.buildRetrievedActiveModeContextBlock({ query, transcript: opts.transcript, tokenBudget: 1800 }),
          opts.retrievalBudgetMs ?? DEFAULT_RETRIEVAL_BUDGET_MS,
        )
      : '';

    // Pinned documents are REQUIRED and non-truncatable. Budget failures are
    // user-actionable structured errors — surface them before any provider call.
    const pinnedDocumentsBlock: string = modes.buildPinnedActiveModeDocumentsBlock();
    if (pinnedDocumentsBlock && pinnedDocumentsBlock.length > COMBINED_CTX_CAP) {
      throw new Error(`pinned_document_budget_exceeded: pinned mode documents (${pinnedDocumentsBlock.length} chars) exceed the manual context cap (${COMBINED_CTX_CAP} chars) — unpin or split a document`);
    }

    // Contract order (modes/profile unification Contracts): mode system prompt,
    // mode user prompt, PINNED mode documents, retrieved snippets — then the
    // rolling transcript/screen context rides after this prefix. Global system
    // rules travel in the provider system message, outside this prefix.
    let headBlock = [
      modeSystemPromptText ? buildActiveModeSystemPromptBlock(modeSystemPromptText) : '',
      modeUserPromptText ? buildActiveModeUserPromptBlock(modeUserPromptText) : '',
    ].filter(Boolean).join('\n\n');
    let tailBlock = retrievedBlock || '';

    const existingChars = opts.existingContextChars ?? 0;
    const pinnedChars = pinnedDocumentsBlock?.length ?? 0;
    const middleBudget = COMBINED_CTX_CAP - pinnedChars - existingChars;
    if (headBlock.length + tailBlock.length > middleBudget) {
      const marker = '\n[...mode context truncated]';
      if (middleBudget <= 0) {
        // Pinned block + transcript already consume the cap — optional mode
        // context is omitted whole (never partially sliced).
        console.warn('[ManualModeGrounding] Combined context cap consumed by pinned documents + transcript — omitting optional mode context');
        headBlock = '';
        tailBlock = '';
      } else {
        console.warn(`[ManualModeGrounding] Combined context exceeded ${COMBINED_CTX_CAP} chars — optional mode context trimmed`);
        // Trim from the far end — retrieved snippets first, then the prompts —
        // matching the previous single-blob slice(0, budget) semantics, with the
        // pinned block surviving untouched in the middle.
        let remaining = Math.max(0, middleBudget - marker.length);
        const take = (s: string): string => {
          const part = s.slice(0, remaining);
          remaining = Math.max(0, remaining - part.length - 2 /* \n\n separator */);
          return part;
        };
        headBlock = take(headBlock);
        tailBlock = take(tailBlock);
        if (tailBlock) tailBlock += marker;
        else if (headBlock) headBlock += marker;
      }
    }

    return [headBlock, pinnedDocumentsBlock, tailBlock].filter(Boolean).join('\n\n');
  } catch (err: any) {
    // Pinned-document budget violations must surface as explicit structured
    // failures before any provider call — never logged-and-continued.
    if (isPinnedDocumentBudgetError(err)) throw err;
    console.warn('[ManualModeGrounding] mode context assembly failed (non-fatal):', err?.message);
    return '';
  }
}
