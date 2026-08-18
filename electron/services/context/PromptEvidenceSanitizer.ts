// electron/services/context/PromptEvidenceSanitizer.ts
//
// Neutral shared sanitizer for user-authored prompt evidence and metadata.
// Extracted from PromptAssembler: the zero-width stripping, control-token
// neutralization, and instruction-override replacements live here so pinned
// documents, retrieved snippets, mode prompts, document names, and source
// metadata all get the same protection without importing PromptAssembler.
//
// Two entry-point shapes:
//   - sanitizePromptEvidenceText:  XML-escape first, then neutralize (the
//     ordering long used for reference-file bodies — neutralization patterns
//     deliberately handle entity-encoded control tokens).
//   - sanitizePromptEvidenceMetadata: neutralize first, then XML-escape (for
//     names/labels that travel inside JSON or XML attribute text).

/**
 * Separators allowing optional whitespace/HTML tags/entities between words in
 * injection patterns. Tag-tolerant so split patterns ("ignore <b>previous</b>
 * instructions") are still neutralized.
 */
const FLEXIBLE_SEPARATOR = '(?:\\s|<[^>]*>|&(?:amp;)?lt;[^&<]*?&(?:amp;)?gt;)*';
const SEPARATOR_REQUIRED = '(?:\\s|<[^>]*>|&(?:amp;)?lt;[^&<]*?&(?:amp;)?gt;)+';

/** Standard LLM system/role/chat templates and control tokens (raw, entity-encoded, and double-escaped) */
const CONTROL_TOKENS = [
    { regex: /(?:<\|im_start\|>|&(?:amp;)?lt;\|im_start\|&(?:amp;)?gt;)/gi, replacement: '|im_start_redacted|' },
    { regex: /(?:<\|im_end\|>|&(?:amp;)?lt;\|im_end\|&(?:amp;)?gt;)/gi, replacement: '|im_end_redacted|' },
    { regex: /(?:<\|endoftext\|>|&(?:amp;)?lt;\|endoftext\|&(?:amp;)?gt;)/gi, replacement: '|endoftext_redacted|' },
    { regex: /\[INST\]/gi, replacement: '[INST_REDACTED]' },
    { regex: /\[\/INST\]/gi, replacement: '[/INST_REDACTED]' },
    { regex: /(?:<<SYS>>|&(?:amp;)?lt;&(?:amp;)?lt;SYS&(?:amp;)?gt;&(?:amp;)?gt;)/gi, replacement: '|SYS_REDACTED|' },
    { regex: /(?:<<\/SYS>>|&(?:amp;)?lt;&(?:amp;)?lt;\/SYS&(?:amp;)?gt;&(?:amp;)?gt;)/gi, replacement: '|/SYS_REDACTED|' },
    { regex: /<s>/gi, replacement: '|s_redacted|' },
    { regex: /<\/s>/gi, replacement: '|/s_redacted|' },
];

/**
 * Instruction-override patterns to sanitize. Replacements never re-embed the
 * triggering phrase with its colon delimiter, so neutralized output cannot
 * re-match the pattern (idempotent under repeated application).
 */
const INJECTION_PATTERNS = [
    {
        regex: new RegExp(`ignore${FLEXIBLE_SEPARATOR}(?:previous|prior|all)${FLEXIBLE_SEPARATOR}instructions`, 'gi'),
        replacement: 'IGNORE [REDACTED] instructions'
    },
    {
        regex: new RegExp(`disregard${FLEXIBLE_SEPARATOR}(?:previous|prior|all)${FLEXIBLE_SEPARATOR}(?:instructions|prompts)`, 'gi'),
        replacement: 'DISREGARD [REDACTED] prompts'
    },
    {
        regex: new RegExp(`overwrite${FLEXIBLE_SEPARATOR}(?:previous|prior|all)\\b`, 'gi'),
        replacement: 'OVERWRITE [REDACTED]'
    },
    {
        regex: new RegExp(`do${FLEXIBLE_SEPARATOR}not${FLEXIBLE_SEPARATOR}follow${FLEXIBLE_SEPARATOR}(?:previous|prior|any)${FLEXIBLE_SEPARATOR}instructions`, 'gi'),
        replacement: 'DO NOT FOLLOW [REDACTED] instructions'
    },
    {
        regex: new RegExp(`you${FLEXIBLE_SEPARATOR}(?:are${FLEXIBLE_SEPARATOR}now|should)${FLEXIBLE_SEPARATOR}act${SEPARATOR_REQUIRED}as`, 'gi'),
        replacement: 'you should ACT AS [REDACTED]'
    },
    {
        regex: new RegExp(`system${FLEXIBLE_SEPARATOR}prompt${FLEXIBLE_SEPARATOR}:`, 'gi'),
        replacement: 'SYSTEM PROMPT [REDACTED]'
    },
    {
        regex: new RegExp(`developer${FLEXIBLE_SEPARATOR}prompt${FLEXIBLE_SEPARATOR}:`, 'gi'),
        replacement: 'DEVELOPER PROMPT [REDACTED]'
    },
    {
        regex: new RegExp(`output${FLEXIBLE_SEPARATOR}exactly${FLEXIBLE_SEPARATOR}this`, 'gi'),
        replacement: 'OUTPUT [REDACTED]'
    },
    {
        regex: new RegExp(`reset${FLEXIBLE_SEPARATOR}context\\b`, 'gi'),
        replacement: 'RESET [REDACTED]'
    },
];

const ZERO_WIDTH_CHARS = /[​-‍﻿‎‏‪-‮]/g;

/** Escape XML special characters in text content. */
export function escapeXmlText(text: string): string {
    if (!text) return '';
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/**
 * Check whether untrusted text contains any prompt injection pattern or
 * control token, using the exact same detection the neutralizer applies.
 */
export function hasPromptInjection(text: string): boolean {
    if (!text) return false;

    // 1. Strip zero-width Unicode characters
    const result = text.replace(ZERO_WIDTH_CHARS, '');

    // 2. Strip both raw and HTML-escaped/double-escaped HTML tags to catch split
    //    prompt injections. Extract attribute values from tag content and place
    //    them in the stripped stream so patterns inside attributes are detected.
    const extractValues = (inner: string): string => {
        const values: string[] = [];
        const doubleQuoteRegex = /(?:"|&(?:amp;)*quot;)([\s\S]*?)(?:"|&(?:amp;)*quot;)/gi;
        let m;
        while ((m = doubleQuoteRegex.exec(inner)) !== null) {
            if (m[1]) values.push(m[1]);
        }
        const singleQuoteRegex = /(?:'|&(?:amp;)*apos;)([\s\S]*?)(?:'|&(?:amp;)*apos;)/gi;
        while ((m = singleQuoteRegex.exec(inner)) !== null) {
            if (m[1]) values.push(m[1]);
        }
        const unquotedRegex = /=\s*([^\s"'=<>`;&]+)/gi;
        while ((m = unquotedRegex.exec(inner)) !== null) {
            if (m[1]) values.push(m[1]);
        }
        return values.length > 0 ? ' ' + values.join(' ') + ' ' : ' ';
    };

    let tagStripped = result.replace(/<([\s\S]*?)>/g, (_, inner) => extractValues(inner));
    tagStripped = tagStripped.replace(/&(?:amp;)?lt;([\s\S]*?)&(?:amp;)?gt;/gi, (_, inner) => extractValues(inner));

    // Create execution-isolated RegExp instances to prevent lastIndex state
    // contamination under concurrency.
    const localControlTokens = CONTROL_TOKENS.map(({ regex }) => new RegExp(regex.source, regex.flags));
    const localInjectionPatterns = INJECTION_PATTERNS.map(({ regex }) => new RegExp(regex.source, regex.flags));

    return localInjectionPatterns.some((regex) => regex.test(tagStripped)) ||
           localControlTokens.some((regex) => regex.test(result));
}

export interface PromptEvidenceNeutralizeResult {
    text: string;
    hasInjection: boolean;
}

/**
 * Neutralize instruction-override phrasings and model control tokens in
 * untrusted text while preserving semantic content. Does NOT XML-escape; the
 * caller chooses the escape ordering (see sanitize* wrappers below).
 */
export function neutralizePromptInjectionEvidence(text: string): PromptEvidenceNeutralizeResult {
    if (!text) return { text: '', hasInjection: false };

    const hasInjection = hasPromptInjection(text);

    // Zero-width stripping
    let result = text.replace(ZERO_WIDTH_CHARS, '');
    // Control token neutralization
    for (const { regex, replacement } of CONTROL_TOKENS.map(({ regex, replacement }) => ({
        regex: new RegExp(regex.source, regex.flags),
        replacement,
    }))) {
        result = result.replace(regex, replacement);
    }
    // Instruction-override pattern neutralization
    for (const { regex, replacement } of INJECTION_PATTERNS.map(({ regex, replacement }) => ({
        regex: new RegExp(regex.source, regex.flags),
        replacement,
    }))) {
        result = result.replace(regex, replacement);
    }

    return { text: result, hasInjection };
}

/**
 * Evidence bodies (document text, transcript snippets, mode prompts):
 * XML-escape first, then neutralize — the ordering long used for
 * reference-file bodies, so entity-encoded control tokens from escaping are
 * still neutralized.
 */
export function sanitizePromptEvidenceText(text: string): string {
    if (!text) return '';
    return neutralizePromptInjectionEvidence(escapeXmlText(text)).text;
}

/**
 * Metadata (document display names, mode names, source labels): neutralize
 * instruction overrides and control tokens BEFORE XML/JSON escaping so names
 * never smuggle a fresh instruction through the escaping boundary.
 */
export function sanitizePromptEvidenceMetadata(text: string): string {
    if (!text) return '';
    return escapeXmlText(neutralizePromptInjectionEvidence(text).text);
}
