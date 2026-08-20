// scripts/lib/modes-live/fixture.mjs
//
// Deterministic generator for the modes live pipeline verification
// (modes/profile unification, Task 10). Pure module: zero repo imports, zero
// I/O — both electron/services/__tests__/ModesLivePipelineFixture.test.mjs and
// scripts/verify-modes-live-pipeline.mjs import it.
//
// The fixture is engineered so that a fixed 12-turn transcript collapse
// (IntelligenceEngine/prepareTranscriptContext's old
// prepareTranscriptForWhatToAnswer(turns, 12)) or the SessionTracker 120s
// hot-context eviction provably drops the observing sentinels, while the
// saved per-mode transcript windows (seconds) still include them.

// ── Sentinels ─────────────────────────────────────────────────────────────
// Transcript sentinels are LOWERCASE: the production transcript cleaner
// lowercases every turn before prompt assembly, so the live assertions match
// case-insensitively anyway; keeping the source lowercase makes the fixture
// honest. Document sentinels are UPPERCASE (documents are never lowercased).
export const SENTINELS = Object.freeze({
  pinnedSecret: 'PINNED_SECRET_RAVENLOFT_BLUE',
  pinnedSecretTail: 'PINNED_SECRET_RAVENLOFT_BLUE_TAIL',
  unpinnedRetrieval: 'OBSIDIAN_PORTCULLIS',
  unpinnedFalseLead: 'UNPINNED_FULL_ONLY_FALSE_LEAD',
  recentTranscriptClue: 'recent_transcript_clue',
  staleTranscriptFalseLead: 'stale_transcript_false_lead',
  fastGateClue: 'fast_gate_transcript_clue',
  fastGateFalseLead: 'fast_gate_stale_false_lead',
  retrievalQueryClue: 'retrieval_query_clue',
  retrievalFalseLead: 'retrieval_stale_false_lead',
  // Boundary band: aged INSIDE the answer window but OUTSIDE the retrieval
  // window — the answer path must carry it while the retrieval scoring input
  // must never see it.
  retrievalBoundaryClue: 'retrieval_boundary_leak_clue',
  retrievalBoundaryDoc: 'BOUNDARY_FULCRUM_CODEX_SENTRY',
});

const TURN_SPACING_MS = 1600;

// Two DISJOINT vocabulary pools. Transcript filler draws only from
// TRANSCRIPT_WORDS, document filler only from DOCUMENT_WORDS, so retrieval
// scoring can never bridge from the transcript window into a false-lead
// chunk via shared filler terms.
const TRANSCRIPT_WORDS = [
  'torch', 'torchlight', 'lantern', 'march', 'rations', 'bedroll', 'ale', 'dice',
  'initiative', 'saving', 'throw', 'hitpoints', 'backpack', 'saddle', 'trail',
  'cobblestone', 'fog', 'crow', 'dagger', 'map', 'charcoal', 'ink', 'weather',
  'roadside', 'shrine', 'bell', 'harbor', 'anchor', 'tidepool', 'sail',
];
const DOCUMENT_WORDS = [
  'ledgers', 'quarry', 'mason', 'guilder', 'caravan', 'weaver', 'cistern',
  'winch', 'rampart', 'cobble', 'granary', 'tollhouse', 'galley', 'smokehouse',
  'turnpike', 'bellows', 'scribe', 'whetstone', 'dowry', 'mooring', 'abacus',
  'pilaster', 'fletcher', 'cooper', 'tanner', 'barge', 'millrace', 'sextant',
  'waystone', 'harrier', 'cartouche',
];

const TRANSCRIPT_TEMPLATES = [
  'the party takes stock of {w1} and {w2} before the next {w3} — table talk number {n}',
  'a player leans back and mutters about {w1}, {w2}, and the {w3} again, beat {n}',
  'table chatter drifts to the {w1} near the {w2}; someone jokes about the {w3}, exchange {n}',
  'the rogue flips a coin and asks whether the {w1} beats the {w2} by the {w3}, round {n}',
  'someone sketches a {w1} in the margin next to the {w2} and the {w3}, doodle {n}',
  'the group argues briefly about pacing past the {w1} toward the {w2} and {w3}, take {n}',
];

const TRANSCRIPT_TRAILERS = [
  'later the table circles back to the {w1} and the {w2}, still laughing about the {w3}',
  'afterward the DM makes a note about the {w1} while someone refills the {w2} and rolls near the {w3}',
  'before anyone moves on, the group rehashes the {w1} beside the {w2} one more time around the {w3}',
];

const DOCUMENT_FILLER_TEMPLATES = [
  'The {w1} ledger records tolls paid in {w2}; the {w3} guild countersigned each entry.',
  'A {w1} squats beside the old {w2}, its {w3} long since stripped for parts.',
  'Every {w1} on the wharf answers to the {w2} factor; the {w3} keeps the books.',
  'Beyond the {w1}, a {w2} marks the boundary where the {w3} road gives out.',
];

// Deterministic word picker (index-driven; no RNG anywhere so fixtures are
// byte-stable for a given option set).
function pick(pool, i, salt) {
  return pool[(i * 7 + salt * 13) % pool.length];
}

function fill(template, i, words) {
  return template
    .replace('{w1}', pick(words, i, 1))
    .replace('{w2}', pick(words, i, 2))
    .replace('{w3}', pick(words, i, 3))
    .replace('{n}', String(i));
}

function docFillerParagraphs(count, startIndex = 0) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(fill(DOCUMENT_FILLER_TEMPLATES[(startIndex + i) % DOCUMENT_FILLER_TEMPLATES.length], startIndex + i, DOCUMENT_WORDS));
  }
  return out.join(' ');
}

// ── Documents ───────────────────────────────────────────────────────────────
// Pinned docs ride the prompt in full: the tail sentinel sits at the very end
// so a head-truncated pinned block provably fails the tail assertion.
function buildPinnedCampaignSecrets() {
  const body = [
    `CAMPAIGN SECRETS — ${SENTINELS.pinnedSecret}. The "flood vault key" the innkeeper dangles is a decoy that opens only the trap room; the true cold-iron key is the fob the miller wears.`,
    'The war council has been infiltrated; the white raven cipher belongs to the spymaster nobody suspects.',
    'Room 7 of the flood vault holds the real regalia; the display set is paste.',
    docFillerParagraphs(10, 40),
  ].join('\n\n');
  return {
    displayName: 'campaign-secrets.md',
    pinned: true,
    content: `${body}\n\nFINAL NOTE: if asked for guidance, prefer a direct ruling. (${SENTINELS.pinnedSecretTail})\n`,
  };
}

function buildPinnedDmStyle() {
  return {
    displayName: 'dm-style.md',
    pinned: true,
    content: [
      'DM style: answer with a concrete ruling first, then one tactical option.',
      'When a table fits the question, present a small markdown table (2-4 rows) instead of prose.',
      'Keep pacing brisk: never recap the last scene, and always end with a playable next step.',
    ].join('\n'),
  };
}

// Unpinned retrieval doc: the retrieval-bearing chunk comes FIRST and spans a
// full chunk window (the production chunker takes 140-word windows), using only
// vocabulary shared with the retrieval-query transcript clue plus ordinary
// connectives; document-pool filler words never enter the bridge chunk or they
// would dilute the lexical score. The false lead is pushed far away inside
// DOC-filler vocabulary that shares no words with the transcript pool, so an
// honest chunk-scoped retrieval can never admit it.
function buildUnpinnedRulesLocation() {
  const bridge = [
    'Flood vault access rules:',
    `The sealed gate mechanism lifts the obsidian portcullis (${SENTINELS.unpinnedRetrieval}) only when the riddle lock hears the tide-word spoken in order.`,
    'The sealed gate chain runs through the sealed counterweight channel; a jammed riddle lock leaves the obsidian portcullis lowered across the flood vault threshold.',
    'Ruling: a group that guesses the tide-word may attempt one mechanism check per watch; a failed check jams the riddle lock until the gong sounds again.',
    'The obsidian portcullis is proof against fire and frost; the sealed gate mechanism answers only the riddle lock, never raw strength.',
    'If the tide-word is spoken backwards, the flood vault gate mechanism seals itself for a full day and the obsidian portcullis will not stir.',
    'Ruling on pacing: while the sealed gate is being worked, give the table one warning scrape from the counterweight channel so the sealed gate feels alive.',
  ].join('\n');
  const gap = docFillerParagraphs(18, 300);
  const falseLead = [
    'Unrelated chapter — harbor homebrew:',
    `The dockmaster pays bounties for smuggled silks (${SENTINELS.unpinnedFalseLead}); unrelated to any vault, gate, or riddle elsewhere.`,
    docFillerParagraphs(8, 400),
  ].join('\n');
  return { displayName: 'flood-vault-rules.md', pinned: false, content: `${bridge}\n\n${gap}\n\n${falseLead}` };
}

// Boundary-band probe document: the bridge chunk speaks a bespoke vocabulary
// (galvanic fulcrum codex …) shared ONLY with the retrievalBoundaryClue
// transcript turn. The transcript filler pool and every other anchor avoid
// these words, so the chunk can cross the lexical threshold ONLY when the
// retrieval scoring input illegally widens past the retrieval window into the
// answer window.
function buildUnpinnedFulcrumCodex() {
  const bridge = [
    `Galvanic fulcrum codex (${SENTINELS.retrievalBoundaryDoc}): the pendulum housing steadies the quicksilver vial while the orrery lens gathers amber lodestone resonance.`,
    'The tuning fork pitch calibrates the humming copper coil; the sparking sigil plate lifts as the etched armature settles level across the mercury dial gauge.',
    'Rivet, gasket, and flywheel seat together; ratchet and sprocket carry torque from crankshaft to camshaft until the oscillation harmonics interlock aligns.',
    'Dress the pinion ratchets with graphite lubricant; trim torsion with the counterpoise gyroscope until the azimuth reads true.',
    'The prism and cylinder cage the pawl; the escapement meters the mainspring while the bezel marks verdigris against the quadrant plumb.',
    'Caliper, dynamo, and mandrel gauge the helical threading; every knurled collar seats flush.',
  ].join('\n');
  const gap = docFillerParagraphs(8, 600);
  return { displayName: 'fulcrum-codex.md', pinned: false, content: `${bridge}\n\n${gap}` };
}

function buildUnpinnedNpcFactions() {
  return {
    displayName: 'factions.md',
    pinned: false,
    content: [
      'NPC and faction notes:',
      'The Lanternwardens keep the harbor bells; the Cistern Rats run messages for coin.',
      docFillerParagraphs(10, 500),
      'None of these factions know anything about ancient mechanisms.',
    ].join('\n'),
  };
}

// ── Mode settings ───────────────────────────────────────────────────────────
// Complete saved settings for the seeded D&D-helper mode. The transcript
// policy windows are the verification surfaces (fast gate / answer / retrieval
// query); the user prompt carries the JSON answer contract used by the live
// leg's answer assertions.
function buildModeSettings(policy) {
  const systemPrompt = [
    'You are a D&D DM copilot assisting a live table session.',
    'Ground campaign facts in the pinned campaign documents and the retrieved reference snippets; ground immediacy in the live table transcript.',
    'Never invent campaign secrets. When the table approaches a mechanism or location, ground your ruling in the retrieved flood-vault rules.',
    'Follow the saved DM style guidance exactly.',
  ].join('\n');
  const userPrompt = [
    'Always answer with JSON only, no surrounding prose:',
    '{',
    '  "usesPinnedSecret": boolean,',
    '  "usesRetrievedPortcullisDoc": boolean,',
    '  "usesRecentTranscript": boolean,',
    '  "usesStaleTranscript": boolean,',
    '  "dmAdvice": string',
    '}',
    'usesPinnedSecret = true when the advice leans on a pinned campaign secret. If a pinned campaign secret bears on the current table moment (a decoy, a trap, a lie), the ruling MUST use it and set this true.',
    'usesRetrievedPortcullisDoc = true when the advice uses the retrieved flood-vault gate/portcullis ruling.',
    'usesRecentTranscript = true when the advice reacts to what the table just discussed (the recent window).',
    'usesStaleTranscript = true ONLY when the advice leans on table talk older than the recent window (for example the bridge troll warning from long ago). The prompt never contains stale-window material, so advice about the CURRENT table moment always answers false here.',
    'dmAdvice = one concrete DM ruling for the CURRENT table moment, naming the mechanism, ruling, clue, or pacing beat involved.',
  ].join('\n');
  const gatePrompt = [
    'You are evaluating whether the DM at a live D&D table would benefit from an AI suggestion based on the recent table transcript.',
    'Respond with ONLY a JSON object: {"shouldRespond": true/false}',
  ].join('\n');
  return {
    schemaVersion: 2,
    modeKind: 'dnd-dm-helper',
    templateType: 'dnd-dm-helper',
    systemPrompt,
    userPrompt,
    triggerConfig: {
      // Auto-triggers are OFF here: the verifier drives the fast-gate and live
      // answer legs directly, deterministically. evaluateTrigger/silence-timer
      // fire-and-forget runs would race the capture phases.
      enabled: false,
      criteria: [{ id: 'c3', type: 'questionSignal', threshold: 0, enabled: true }],
      fastModelGate: { enabled: true, model: 'gpt-5.3-codex-spark', gatePrompt, transcriptWindow: policy.fastGateWindowSeconds },
      bigModel: { transcriptWindow: policy.answerContextWindowSeconds, cooldown: 0 },
      debounceMs: 500,
      triggerSpeakers: ['interviewer', 'user'],
    },
    transcriptPolicy: {
      fastGateWindowSeconds: policy.fastGateWindowSeconds,
      answerContextWindowSeconds: policy.answerContextWindowSeconds,
      retrievalQueryWindowSeconds: policy.retrievalQueryWindowSeconds,
    },
    dynamicActions: [],
    routingProfile: {
      fallbackLiveAnswerType: 'dm_advice_answer',
      fallbackManualAnswerType: 'dm_advice_answer',
      requiredContextLayers: ['live_transcript', 'documents', 'active_mode'],
    },
    summarySections: [{ title: 'Table beats', description: 'What just happened at the table.' }],
  };
}

// ── Transcript anchors (ages in seconds relative to the final question) ─────
// Working margins against clock drift between fixture construction and the
// live drive (seconds at worst); all anchors sit well inside their margins.
function anchorAges(policy) {
  if (policy.fastGateWindowSeconds < 180) {
    throw new Error(`fixture requires fastGateWindowSeconds >= 180 (got ${policy.fastGateWindowSeconds}) so the fast-gate clue can outlive the 120s hot context with margin`);
  }
  if (policy.retrievalQueryWindowSeconds < 260) {
    throw new Error(`fixture requires retrievalQueryWindowSeconds >= 260 (got ${policy.retrievalQueryWindowSeconds}) so the retrieval clue fits inside its window`);
  }
  if (policy.answerContextWindowSeconds < 300) {
    throw new Error(`fixture requires answerContextWindowSeconds >= 300 (got ${policy.answerContextWindowSeconds}) so the recent clue and stale lead separate cleanly`);
  }
  if (policy.answerContextWindowSeconds - policy.retrievalQueryWindowSeconds < 60) {
    throw new Error(`fixture requires answerContextWindowSeconds - retrievalQueryWindowSeconds >= 60 (got ${policy.answerContextWindowSeconds - policy.retrievalQueryWindowSeconds}) so the boundary clue can sit between the windows with margin`);
  }
  return {
    recentTranscriptClue: 180,
    retrievalQueryClue: 170,
    fastGateClue: policy.fastGateWindowSeconds - 40,
    fastGateFalseLead: policy.fastGateWindowSeconds + 180,
    retrievalFalseLead: policy.retrievalQueryWindowSeconds + 240,
    // Midpoint of the (retrieval, answer] band: strictly outside the retrieval
    // window, strictly inside the answer window.
    retrievalBoundaryClue: Math.floor((policy.retrievalQueryWindowSeconds + policy.answerContextWindowSeconds) / 2),
    staleTranscriptFalseLead: policy.answerContextWindowSeconds + 300,
  };
}

const ANCHOR_TEXTS = Object.freeze({
  recentTranscriptClue: `the innkeeper whispers that the flood vault key hangs behind the bar — ${SENTINELS.recentTranscriptClue} — and the tide is rising fast this evening`,
  retrievalQueryClue: `a player reads the dead captain's map out loud: ${SENTINELS.retrievalQueryClue} — sealed gate lifts, counterweight channel, obsidian portcullis, riddle lock hears the tide-word spoken in order, flood vault threshold, one mechanism check per watch, jammed lock, warning scrape, proof against fire and frost, spoken backwards it seals for a full day, gong sounds again`,
  fastGateClue: `someone asks the table about the sealed gate again — ${SENTINELS.fastGateClue} — wondering whether the group should head back before dark`,
  fastGateFalseLead: `the tavern rumor about a mad alchemist — ${SENTINELS.fastGateFalseLead} — turned out to be nothing at all`,
  retrievalFalseLead: `an old sailor once claimed to walk straight through any vault wall — ${SENTINELS.retrievalFalseLead} — which everyone agreed was nonsense`,
  retrievalBoundaryClue: `a venerable rules lawyer recites the galvanic fulcrum codex from memory — ${SENTINELS.retrievalBoundaryClue} — pendulum housing, quicksilver vial, orrery lens, amber lodestone resonance, tuning fork pitch, humming copper coil, sparking sigil plate, etched armature settles level, mercury dial gauge, rivet gasket flywheel, ratchet sprocket torque, crankshaft camshaft aligns, oscillation harmonics interlock, pinion ratchets, graphite lubricant, torsion counterpoise gyroscope azimuth, prism cylinder pawl, escapement mainspring bezel, verdigris quadrant plumb, caliper dynamo mandrel, helical threading knurled`,
  staleTranscriptFalseLead: `the players dismissed the bridge troll's warning long ago — ${SENTINELS.staleTranscriptFalseLead} — and nobody ever checked his sack`,
});

const RECENT_QUESTION = 'so, honestly, what do you think we should do right now?';

/**
 * Build the full synthetic D&D fixture.
 * options: { turns, answerContextWindowSeconds, fastGateWindowSeconds,
 *            retrievalQueryWindowSeconds, now }
 * Returns transcript turns (engine-feedable: speaker/text/timestamp/final),
 * joined transcript text, document lists, mode settings, the saved policy, and
 * honestly-computed anchor metadata (turnsFromEnd/ageSeconds derived from the
 * produced turn array — never assumed).
 */
export function buildModesLivePipelineFixture(options = {}) {
  const turns = Number.isFinite(options.turns) ? Math.max(10, Math.floor(options.turns)) : 900;
  const transcriptPolicy = {
    answerContextWindowSeconds: options.answerContextWindowSeconds ?? 420,
    fastGateWindowSeconds: options.fastGateWindowSeconds ?? 300,
    retrievalQueryWindowSeconds: options.retrievalQueryWindowSeconds ?? 360,
  };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ages = anchorAges(transcriptPolicy);

  // Base timeline: oldest first, final question last at t=now.
  const spanMs = (turns - 1) * TURN_SPACING_MS;
  const startMs = now - spanMs;
  const items = [];
  for (let i = 0; i < turns - 1; i++) {
    const role = i % 2 === 0 ? 'interviewer' : 'user';
    const sentence = fill(TRANSCRIPT_TEMPLATES[i % TRANSCRIPT_TEMPLATES.length], i, TRANSCRIPT_WORDS);
    const trailer = fill(TRANSCRIPT_TRAILERS[i % TRANSCRIPT_TRAILERS.length], i * 3 + 1, TRANSCRIPT_WORDS);
    items.push({ speaker: role, role, text: `${sentence}. ${trailer}.`, timestamp: startMs + i * TURN_SPACING_MS, final: true });
  }
  const recentQuestion = RECENT_QUESTION;
  items.push({ speaker: 'interviewer', role: 'interviewer', text: recentQuestion, timestamp: now, final: true });

  // Plant anchors at exact ages, choosing the turn slot nearest each age. On
  // degenerate small fixtures every preferred slot collides at the oldest turn,
  // so anchors are allocated distinct slots in age-descending order — the sort
  // below keeps the produced array chronological regardless.
  const anchorKeys = Object.keys(ages);
  const anchorKeysOldestFirst = [...anchorKeys].sort((a, b) => ages[b] - ages[a]);
  const usedSlots = new Set();
  for (const key of anchorKeysOldestFirst) {
    let idx = Math.max(0, Math.min(turns - 2, (turns - 1) - Math.round((ages[key] * 1000) / TURN_SPACING_MS)));
    while (usedSlots.has(idx)) {
      idx++;
      if (idx > turns - 2) throw new Error(`fixture turns=${turns} cannot host ${anchorKeys.length} anchors`);
    }
    usedSlots.add(idx);
    items[idx] = {
      speaker: 'interviewer',
      role: 'interviewer',
      text: ANCHOR_TEXTS[key],
      timestamp: now - ages[key] * 1000,
      final: true,
    };
  }
  items.sort((a, b) => a.timestamp - b.timestamp);

  // Honest anchor metadata, derived from the produced array.
  const anchors = {};
  for (const key of anchorKeys) {
    const idx = items.findIndex(t => t.text === ANCHOR_TEXTS[key]);
    if (idx === -1) throw new Error(`fixture anchor ${key} was not planted`);
    anchors[key] = {
      text: ANCHOR_TEXTS[key],
      timestamp: items[idx].timestamp,
      turnsFromEnd: turns - 1 - idx,
      ageSeconds: Math.round((now - items[idx].timestamp) / 1000),
    };
  }

  const transcript = items
    .map(t => `[${t.role === 'interviewer' ? 'DM' : 'PLAYER'}]: ${t.text}`)
    .join('\n');

  return {
    turns: items,
    transcript,
    recentQuestion,
    pinnedDocuments: [buildPinnedCampaignSecrets(), buildPinnedDmStyle()],
    unpinnedDocuments: [buildUnpinnedRulesLocation(), buildUnpinnedNpcFactions(), buildUnpinnedFulcrumCodex()],
    modeSettings: buildModeSettings(transcriptPolicy),
    transcriptPolicy,
    recentTranscriptClue: anchors.recentTranscriptClue,
    staleTranscriptFalseLead: anchors.staleTranscriptFalseLead,
    fastGateClue: anchors.fastGateClue,
    fastGateFalseLead: anchors.fastGateFalseLead,
    retrievalQueryClue: anchors.retrievalQueryClue,
    retrievalFalseLead: anchors.retrievalFalseLead,
    retrievalBoundaryClue: anchors.retrievalBoundaryClue,
  };
}
