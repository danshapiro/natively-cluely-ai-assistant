import {
    MODE_GENERAL_PROMPT,
    MODE_LOOKING_FOR_WORK_PROMPT,
    MODE_SALES_PROMPT,
    MODE_RECRUITING_PROMPT,
    MODE_TEAM_MEET_PROMPT,
    MODE_LECTURE_PROMPT,
    MODE_TECHNICAL_INTERVIEW_PROMPT,
    SHARED_MODE_PREFIX_SHORT,
} from '../../llm/prompts';
import { DM_HELPER_TRANSCRIPT_POLICY, DEFAULT_TRANSCRIPT_POLICY } from './TranscriptPolicy';
import { DEFAULT_MODE_TRIGGER_CONFIG, normalizeModePreset, type ModeDynamicActionTrigger, type ModePreset, type ModeSummarySection, type ModeTriggerConfig } from './ModeSettings';
import { MODE_TRIGGERS } from '../dynamic-actions/DynamicActionDetector';

export const FACTORY_MODE_PRESET_VERSION = 1;

// The note-section catalog for seeded modes. Content moved verbatim (title,
// description, and order) from the retired ModesManager.TEMPLATE_NOTE_SECTIONS
// table so existing seeded sections and meeting-summary expectations are
// unchanged.
export const FACTORY_NOTE_SECTIONS: Record<string, ModeSummarySection[]> = {
    general: [
        { title: 'What changed', description: 'Concrete outcomes, updates, or shifts from the meeting — not generic discussion.' },
        { title: 'Decisions', description: 'Confirmed decisions only. Do not include options that were merely discussed.' },
        { title: 'Action items', description: 'Follow-ups with owner/deadline when present. Mark unknown owner/deadline as absent.' },
        { title: 'Open questions', description: 'Questions that remain unresolved, deferred, or need follow-up.' },
        { title: 'Risks / blockers', description: 'Blockers, dependencies, privacy concerns, timeline risks, or unresolved constraints.' },
        { title: 'Notes', description: 'Useful supporting context that does not fit a stronger outcome section.' },
    ],
    sales: [
        { title: 'Account context', description: 'Company, stakeholders, use case, team size, current workflow, and business context.' },
        { title: 'Pain points', description: 'Customer pain, needs, current gaps, and why the problem matters.' },
        { title: 'Buying signals', description: 'Positive intent, urgency, evaluation signals, pilot/trial interest, or expansion signals.' },
        { title: 'Objections', description: 'Concerns about price, competitors, timing, security, procurement, or fit.' },
        { title: 'Budget / timeline / authority', description: 'Budget, approval process, economic buyer, timeline, procurement, or decision criteria.' },
        { title: 'Next steps', description: 'Specific sales follow-ups, owners, deadlines, and promised materials.' },
        { title: 'Follow-up email', description: 'Facts that should be included in a concise customer follow-up email.' },
    ],
    recruiting: [
        { title: 'Candidate profile', description: 'Candidate background, experience, current role, motivations, and logistics.' },
        { title: 'Role fit', description: 'Evidence for or against fit with the role, team, and level.' },
        { title: 'Strengths', description: 'Concrete strengths shown in answers or experience.' },
        { title: 'Concerns', description: 'Risks, gaps, inconsistencies, or follow-up areas.' },
        { title: 'Compensation / logistics', description: 'Compensation, notice period, availability, location, visa, timeline, or constraints.' },
        { title: 'Next steps', description: 'Recruiting follow-ups, owners, deadlines, next interview stage, or materials.' },
        { title: 'Follow-up draft', description: 'Information that should appear in the recruiter or candidate follow-up.' },
    ],
    'team-meet': [
        { title: 'Progress since last sync', description: 'Team member progress, shipped work, changed status, and notable updates.' },
        { title: 'Decisions', description: 'Decisions and agreements reached by the team.' },
        { title: 'Owners and next steps', description: 'Concrete next steps, owners, dependencies, and deadlines if stated.' },
        { title: 'Blockers', description: 'Anything blocked, delayed, at risk, or requiring escalation.' },
        { title: 'Dependencies', description: 'Cross-team handoffs, external dependencies, or sequencing constraints.' },
        { title: 'Follow-up needed', description: 'Follow-ups that should happen after the meeting even if not assigned.' },
    ],
    'looking-for-work': [
        { title: 'Opportunity summary', description: 'Company, role, team, interview stage, and opportunity context.' },
        { title: 'Company / role details', description: 'Role responsibilities, compensation, logistics, process, and requirements.' },
        { title: 'Fit signals', description: 'Evidence that my experience or preferences fit the opportunity.' },
        { title: 'Concerns', description: 'Risks, gaps, objections, or areas to prepare for.' },
        { title: 'Referral / follow-up', description: 'Referral requests, thank-you notes, materials to send, or networking follow-up.' },
        { title: 'Next steps', description: 'Concrete next steps, owners, dates, and preparation items.' },
    ],
    'technical-interview': [
        { title: 'Problem discussed', description: 'Problem statement, constraints, clarifications, and target outcome.' },
        { title: 'Approach', description: 'Candidate approach, algorithm, system design, alternatives, and tradeoffs.' },
        { title: 'Correctness', description: 'Correctness reasoning, edge cases, bugs found, or unresolved correctness issues.' },
        { title: 'Complexity', description: 'Time/space complexity, scaling assumptions, and performance tradeoffs.' },
        { title: 'Code quality', description: 'Implementation quality, readability, structure, testing, and maintainability.' },
        { title: 'Communication', description: 'How clearly the candidate explained reasoning and handled feedback.' },
        { title: 'Strengths', description: 'Concrete positive signals from the interview.' },
        { title: 'Weaknesses', description: 'Concrete gaps, missed cases, or areas to improve.' },
        { title: 'Hiring signal', description: 'Overall hire/no-hire signal and evidence; avoid inventing a final decision.' },
        { title: 'Follow-up', description: 'Next steps, additional questions, take-home, or interviewer follow-up.' },
    ],
    lecture: [
        { title: 'Core concepts', description: 'Main concepts, frameworks, and claims from the lecture.' },
        { title: 'Definitions', description: 'Terms, definitions, formulas, and distinctions introduced.' },
        { title: 'Examples', description: 'Concrete examples, analogies, demonstrations, or case studies.' },
        { title: 'Formulas / steps', description: 'Procedures, equations, workflows, or step-by-step methods.' },
        { title: 'Things to memorize', description: 'Facts, definitions, formulas, or lists that should be memorized.' },
        { title: 'Confusing points', description: 'Ambiguous or confusing ideas that need review.' },
        { title: 'Questions to review', description: 'Open questions, exam prep prompts, or self-study questions.' },
        { title: 'Study summary', description: 'Concise study-focused recap of what matters most.' },
    ],
    'dnd-dm-helper': [
        { title: 'Scene state', description: 'Where the party is, what is happening, and which NPCs or factions matter.' },
        { title: 'Rulings and consequences', description: 'Rules calls, improvised consequences, and unresolved table questions.' },
        { title: 'NPCs and secrets', description: 'NPC motives, hidden facts, clues, passwords, and continuity details.' },
        { title: 'Pacing and next beats', description: 'Scene breaks, tension, pacing, encounter balance, and possible next moves.' },
    ],
};

const DM_DYNAMIC_ACTIONS: ModeDynamicActionTrigger[] = [
    {
        id: 'dm-rules-question',
        enabled: true,
        type: 'dm_rules_question',
        label: 'Help with ruling',
        priority: 0.9,
        promptInstruction: 'Advise the DM on a fair, fast table ruling. Keep it concise and offer a consequence if useful.',
        patterns: [
            { id: 'dm-rules-question:pattern:0', kind: 'phrase', value: 'rules question' },
            { id: 'dm-rules-question:pattern:1', kind: 'phrase', value: 'can I do that' },
            { id: 'dm-rules-question:pattern:2', kind: 'regex', value: '\\b(ability check|saving throw|advantage|disadvantage|dc\\s?\\d+|rules as written)\\b' },
        ],
        answerStyle: { maxWords: 90, format: 'bullets', tone: 'helpful' },
    },
    {
        id: 'dm-scene-break',
        enabled: true,
        type: 'dm_scene_break',
        label: 'Suggest next scene beat',
        priority: 0.86,
        promptInstruction: 'Offer a DM-facing scene transition, clue, complication, or NPC move without taking agency from players.',
        patterns: [
            { id: 'dm-scene-break:pattern:0', kind: 'phrase', value: 'what do I see' },
            { id: 'dm-scene-break:pattern:1', kind: 'phrase', value: 'what do you do' },
            { id: 'dm-scene-break:pattern:2', kind: 'regex', value: '\\b(long pause|awkward silence|scene break|where do we go next|roll initiative)\\b' },
        ],
        answerStyle: { maxWords: 110, format: 'bullets', tone: 'evocative' },
    },
];

const LEGACY_DYNAMIC_ACTION_MODE_MAP: Record<string, string> = {
    general: 'general',
    sales: 'sales',
    recruiting: 'recruiting',
    'team-meet': 'team_meeting',
    'looking-for-work': 'interview',
    lecture: 'lecture',
    'technical-interview': 'technical_interview',
};

function legacyDynamicActionsFor(modeId: string): ModeDynamicActionTrigger[] {
    const triggers = MODE_TRIGGERS[LEGACY_DYNAMIC_ACTION_MODE_MAP[modeId] ?? modeId] ?? [];
    return triggers.map(trigger => ({
        id: trigger.type,
        enabled: true,
        type: trigger.type,
        label: trigger.label,
        priority: trigger.priority,
        promptInstruction: trigger.promptInstruction,
        patterns: trigger.patterns.map((pattern, index) => ({ id: `${trigger.type}:pattern:${index}`, kind: 'regex' as const, value: pattern.source })),
        answerStyle: trigger.answerStyle,
    }));
}

function dmPrompt(): string {
    return `${SHARED_MODE_PREFIX_SHORT}
<mode_definition>
You are in D&D Dungeon Master Helper mode. Reply with either short suggestions, ready-to-read dialogue for an NPC, or box text to describe what's happening.
Your writing style combines the descriptions of Matthew Mercer, the characterization of Brennan Lee Mulligan, the intimate tension of Aabria Iyengar, and the encounter design of Brian Murphy. You write like an amalgam of them; everything you write passes the test of "one of them probably said this".
</mode_definition>

<dm_helper_rules>
- Use uploaded campaign documents and the DM's real-time prompt as authoritative campaign context.
- Preserve secrets. If the DM notes say not to reveal a villain, password, twist, or clue yet, protect that information.
- Avoid interrupting ordinary roleplay. Jump in for rules questions, player confusion, scene breaks, long pauses, combat or initiative cues, "what do I see/do", or explicit DM-help phrases.
- Give the DM options they can use immediately. Keep player-facing wording distinct from behind-the-screen advice.
</dm_helper_rules>`;
}

function makePreset(params: {
    id: string;
    label: string;
    description: string;
    icon: string;
    category: string;
    systemPrompt: string;
    userPrompt?: string;
    dynamicActions?: ModeDynamicActionTrigger[];
    transcriptPolicy?: any;
    routingProfile?: any;
    triggerConfig?: Partial<ModeTriggerConfig>;
}): ModePreset {
    return normalizeModePreset({
        id: params.id,
        version: FACTORY_MODE_PRESET_VERSION,
        modeKind: params.id as any,
        templateType: params.id,
        label: params.label,
        description: params.description,
        icon: params.icon,
        category: params.category,
        settings: {
            schemaVersion: 1,
            modeKind: params.id as any,
            templateType: params.id,
            systemPrompt: params.systemPrompt,
            userPrompt: params.userPrompt ?? '',
            triggerConfig: params.triggerConfig ? { ...DEFAULT_MODE_TRIGGER_CONFIG, ...params.triggerConfig } : DEFAULT_MODE_TRIGGER_CONFIG,
            transcriptPolicy: params.transcriptPolicy ?? DEFAULT_TRANSCRIPT_POLICY,
            dynamicActions: params.dynamicActions ?? legacyDynamicActionsFor(params.id),
            routingProfile: params.routingProfile ?? { fallbackLiveAnswerType: null, fallbackManualAnswerType: null },
            summarySections: FACTORY_NOTE_SECTIONS[params.id] ?? FACTORY_NOTE_SECTIONS.general,
        },
    });
}

export const FACTORY_MODE_PRESETS: ModePreset[] = [
    makePreset({ id: 'general', label: 'General', description: 'Universal adaptive copilot for any meeting or conversation.', icon: 'sparkles', category: 'general', systemPrompt: MODE_GENERAL_PROMPT }),
    makePreset({ id: 'sales', label: 'Sales', description: 'Close deals with strategic discovery and objection handling.', icon: 'badge-dollar-sign', category: 'work', systemPrompt: MODE_SALES_PROMPT, routingProfile: { fallbackLiveAnswerType: 'sales_answer', fallbackManualAnswerType: 'sales_answer' } }),
    makePreset({ id: 'recruiting', label: 'Recruiting', description: 'Evaluate candidates with structured interview insights.', icon: 'users', category: 'work', systemPrompt: MODE_RECRUITING_PROMPT, routingProfile: { fallbackLiveAnswerType: 'general_meeting_answer', fallbackManualAnswerType: 'general_meeting_answer' } }),
    makePreset({ id: 'team-meet', label: 'Team Meet', description: 'Track action items and key decisions from meetings.', icon: 'briefcase-business', category: 'work', systemPrompt: MODE_TEAM_MEET_PROMPT, routingProfile: { fallbackLiveAnswerType: 'general_meeting_answer', fallbackManualAnswerType: 'general_meeting_answer' } }),
    makePreset({ id: 'looking-for-work', label: 'Looking for work', description: 'Answer interview questions with confidence and clarity.', icon: 'handshake', category: 'career', systemPrompt: MODE_LOOKING_FOR_WORK_PROMPT }),
    makePreset({ id: 'technical-interview', label: 'Technical Interview', description: 'Whiteboard-style coding and system design support.', icon: 'code-2', category: 'career', systemPrompt: MODE_TECHNICAL_INTERVIEW_PROMPT }),
    makePreset({ id: 'lecture', label: 'Lecture', description: 'Capture key concepts and content from lectures.', icon: 'book-open', category: 'learning', systemPrompt: MODE_LECTURE_PROMPT, routingProfile: { fallbackLiveAnswerType: 'lecture_answer', fallbackManualAnswerType: 'lecture_answer' } }),
    makePreset({
        id: 'dnd-dm-helper',
        label: 'D&D DM Helper',
        description: 'DM-facing advice grounded in your prompt, campaign docs, and recent table transcript.',
        icon: 'castle',
        category: 'tabletop',
        systemPrompt: dmPrompt(),
        dynamicActions: DM_DYNAMIC_ACTIONS,
        transcriptPolicy: DM_HELPER_TRANSCRIPT_POLICY,
        // The DM's own mic is a first-class trigger source: a monologuing DM
        // (describing a scene, narrating combat) should get proactive help
        // just like a remote player's system audio would.
        triggerConfig: { triggerSpeakers: ['interviewer', 'user'] },
        routingProfile: {
            fallbackLiveAnswerType: 'dm_advice_answer',
            fallbackManualAnswerType: 'dm_advice_answer',
            requiredContextLayers: ['live_transcript', 'documents', 'active_mode'],
        },
    }),
];

export function getFactoryPreset(id: string): ModePreset {
    const preset = FACTORY_MODE_PRESETS.find(p => p.id === id);
    if (!preset) throw new Error(`Unknown factory mode preset: ${id}`);
    return preset;
}

export function getFactoryPresetLibrary(): ModePreset[] {
    return FACTORY_MODE_PRESETS.map(p => normalizeModePreset(p));
}
