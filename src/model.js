import { createHash } from 'node:crypto';

export const TTL = 900;
export const CLOCK_SKEW_MS = 60000;
export const TOKEN = /^[^\s\x00-\x1f\x7f]{1,8192}(?![\s\S])/;
export const ROOM = /^[A-Z0-9]{12}$(?![\s\S])/;
export const isId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$(?![\s\S])/.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, expected) => {
  if (!record(value)) return false;
  const actual = Object.keys(value).sort(), wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
};
const word = (value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$(?![\s\S])/.test(value);
const line = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed()
  && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && value.trim() === value;
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : record(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
export const hash = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export function iso(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$(?![\s\S])/.test(raw)) throw new Error('Expected a UTC timestamp.');
  const time = Date.parse(raw);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== raw.slice(0, 19)) throw new Error('Invalid UTC timestamp.');
  return new Date(time).toISOString();
}

export const LIMITS = Object.freeze({ attempts: 256, atMs: 1000000000, failureThreshold: 10, cooldownMs: 1000000, probeSuccesses: 10 });
export const POLICY = Object.freeze({ name: 'serial-breaker-replay-v1', bounds: LIMITS,
  source: 'serialized instantaneous counterfactual attempts; nondecreasing relative integer milliseconds; ties retain input order',
  closed: 'success resets the consecutive failure streak; reaching the selected failure threshold opens the breaker',
  open: 'block attempts strictly before openUntilMs and ignore their supplied outcome; first attempt at or after the deadline enters half-open',
  halfOpen: 'each attempt is a probe; any failed probe reopens immediately; the selected number of successful probes closes',
  reset: 'opening or closing clears both streaks; opening sets atMs + cooldownMs; half-open entry clears the deadline and starts probes at zero',
  clock: 'request-driven transitions only; no autonomous timer; final state is after the final supplied attempt',
  assumptions: 'an admitted attempt uses its supplied outcome unchanged; blocking does not change later supplied outcomes',
  excluded: 'live enforcement, actual calls, retries, durations, concurrency, rolling error rates, distributed state and predictions of service recovery' });
export const POLICY_HASH = hash(POLICY);
const integer = (value, min, max) => Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
const dense = array => Array.isArray(array) && Array.from({ length: array.length }, (_, i) => Object.hasOwn(array, i)).every(Boolean);
const promptFor = input => `${input.title}\n${input.context}\n${input.traceId}: ${input.attempts.length} requests. Choose documented profile:\n${input.profiles.map(p => `${p.label}: fail=${p.failureThreshold}, wait=${p.cooldownMs}ms, probes=${p.probeSuccesses}; ${p.reference}`).join('\n')}\nUnknown if unverified. Serial instant requests; blocked outcomes ignored. Snapshot ${hash(input).slice(0, 12)}.`;
export function validateInput(input) {
  if (!keys(input, ['traceId', 'title', 'context', 'attempts', 'profiles']) || !word(input.traceId)
    || !line(input.title, 40) || !line(input.context, 80) || !dense(input.attempts)
    || input.attempts.length < 1 || input.attempts.length > LIMITS.attempts) throw new Error('Supply trace metadata and one to 256 serialized attempts.');
  const ids = new Set(), attempts = input.attempts.map((attempt, index) => {
    if (!keys(attempt, ['id', 'atMs', 'outcome']) || !word(attempt.id) || attempt.id.length > 24 || ids.has(attempt.id)
      || !integer(attempt.atMs, 0, LIMITS.atMs) || index > 0 && attempt.atMs < input.attempts[index - 1].atMs
      || !['success', 'failure'].includes(attempt.outcome)) throw new Error('Attempts require unique IDs, nondecreasing bounded integer atMs and success/failure outcomes.');
    ids.add(attempt.id); return { id: attempt.id, atMs: attempt.atMs, outcome: attempt.outcome };
  });
  if (!dense(input.profiles) || input.profiles.length < 1 || input.profiles.length > 3) throw new Error('Supply one to three documented breaker profiles.');
  const profileIds = new Set(), labels = new Set(), parameters = new Set();
  const profiles = input.profiles.map(profile => {
    if (!keys(profile, ['id', 'label', 'reference', 'failureThreshold', 'cooldownMs', 'probeSuccesses']) || !word(profile.id) || profile.id.length > 12
      || ['unknown', 'constructor', 'prototype', '__proto__'].includes(profile.id) || profileIds.has(profile.id)
      || !line(profile.label, 24) || profile.label.toLowerCase() === 'unknown' || labels.has(profile.label)
      || !line(profile.reference, 40) || !integer(profile.failureThreshold, 1, LIMITS.failureThreshold)
      || !integer(profile.cooldownMs, 1, LIMITS.cooldownMs) || !integer(profile.probeSuccesses, 1, LIMITS.probeSuccesses)) throw new Error('Profiles require distinct IDs and labels, a reference, threshold/probes 1..10 and cooldown 1..1000000 ms.');
    const key = `${profile.failureThreshold}:${profile.cooldownMs}:${profile.probeSuccesses}`;
    if (parameters.has(key)) throw new Error('Breaker profiles must have distinct parameter triples.');
    profileIds.add(profile.id); labels.add(profile.label); parameters.add(key);
    return { id: profile.id, label: profile.label, reference: profile.reference, failureThreshold: profile.failureThreshold, cooldownMs: profile.cooldownMs, probeSuccesses: profile.probeSuccesses };
  });
  const result = { traceId: input.traceId, title: input.title, context: input.context, attempts, profiles };
  if (Buffer.byteLength(JSON.stringify(result)) > 65536) throw new Error('Trace input exceeds 64 KiB.');
  if (promptFor(result).length > 500) throw new Error('Profile Question exceeds 500 UTF-16 units; shorten metadata or profile references.');
  return result;
}
export function validateConfig(config) {
  if (!keys(config, ['participant']) || !keys(config.participant, ['id', 'label']) || !isId(config.participant.id) || !line(config.participant.label, 60)) throw new Error('Config requires an exact service owner UUID and label.');
  return structuredClone(config);
}
export const itemsFor = input => { validateInput(input); return [{ id: 'profile' }]; };
export function requestFor(rawInput, config, itemId, attemptId) {
  const input = validateInput(rawInput); validateConfig(config);
  if (itemId !== 'profile' || !isId(attemptId)) throw new Error('Invalid breaker profile selection or attempt.');
  const key = `breaker-${attemptId}`;
  return { prompt: promptFor(input), context: `To ${config.participant.id}`,
    options: [...input.profiles.map(profile => ({ value: profile.id, label: profile.label, style: 'default' })), { value: 'unknown', label: 'Unknown', style: 'default' }],
    responder_scope: 'direct', target_user_id: config.participant.id, ttl: TTL, correlation_id: key,
    data: { input_hash: hash(input), attempts_hash: hash(input.attempts), profiles_hash: hash(input.profiles), policy_hash: POLICY_HASH, item_id: itemId, attempt_id: attemptId }, idempotencyKey: key };
}
export function previewInput(rawInput, config) {
  const input = validateInput(rawInput), request = requestFor(input, config, 'profile', '01990000-0000-7000-8000-000000000001');
  const { correlation_id, idempotencyKey, data, ...question } = request;
  return { source: input, sourceHash: hash(input), policy: POLICY, policyHash: POLICY_HASH, question,
    note: 'Review the trace and documented profiles locally. Only metadata, profile definitions, a snapshot reference and hashes are sent.' };
}
export function replayTrace(rawInput, profileId) {
  const input = validateInput(rawInput), profile = input.profiles.find(p => p.id === profileId);
  if (!profile) throw new Error('Choose a documented breaker profile before replay.');
  let state = { mode: 'closed', failureStreak: 0, probeStreak: 0, openUntilMs: null };
  const rows = [], counts = { normal: 0, probe: 0, blocked: 0, successes: 0, failures: 0, openings: 0, closings: 0 };
  for (const attempt of input.attempts) {
    const before = { ...state }, transitions = [];
    const change = (mode, reason) => {
      transitions.push({ from: state.mode, to: mode, reason });
      state = { mode, failureStreak: 0, probeStreak: 0, openUntilMs: mode === 'open' ? attempt.atMs + profile.cooldownMs : null };
      if (mode === 'open') counts.openings++;
      if (mode === 'closed') counts.closings++;
    };
    let admission = 'normal', appliedOutcome = null;
    if (state.mode === 'open' && attempt.atMs < state.openUntilMs) admission = 'blocked';
    else {
      if (state.mode === 'open') change('half_open', 'cooldown_elapsed');
      admission = state.mode === 'half_open' ? 'probe' : 'normal';
      appliedOutcome = attempt.outcome;
      if (appliedOutcome === 'success') counts.successes++; else counts.failures++;
      if (state.mode === 'closed') {
        state.failureStreak = appliedOutcome === 'success' ? 0 : state.failureStreak + 1;
        if (state.failureStreak >= profile.failureThreshold) change('open', 'failure_threshold');
      } else if (appliedOutcome === 'failure') change('open', 'probe_failure');
      else {
        state.probeStreak++;
        if (state.probeStreak >= profile.probeSuccesses) change('closed', 'probe_threshold');
      }
    }
    counts[admission]++;
    rows.push({ id: attempt.id, atMs: attempt.atMs, suppliedOutcome: attempt.outcome, appliedOutcome,
      admission, before, after: { ...state }, transitions });
  }
  return { profile, rows, counts, finalState: { ...state }, asOfMs: input.attempts.at(-1).atMs,
    sourceHash: hash(input), attemptsHash: hash(input.attempts), policyHash: POLICY_HASH,
    replayOnly: true, downstreamCallsMade: 0, sourceChanged: false };
}
export function breakerPlan(rawInput, choice) {
  const input = validateInput(rawInput);
  if (choice !== null && choice !== 'unknown' && !input.profiles.some(profile => profile.id === choice)) throw new Error('Supply a documented profile, Unknown or a missing choice.');
  return { status: choice === null ? 'incomplete' : choice === 'unknown' ? 'unknown' : 'complete', analysis: choice === null || choice === 'unknown' ? null : replayTrace(input, choice) };
}

export function validateState(state, rawInput) {
  const input = validateInput(rawInput);
  if (!keys(state, ['version', 'inputHash', 'config', 'room', 'credentialHash', 'startedAt', 'attempts']) || state.version !== 1
    || state.inputHash !== hash(input) || typeof state.room !== 'string' || !ROOM.test(state.room)
    || typeof state.credentialHash !== 'string' || !/^[0-9a-f]{64}$(?![\s\S])/.test(state.credentialHash)
    || !Array.isArray(state.attempts) || state.attempts.length > itemsFor(input).length || iso(state.startedAt) !== state.startedAt) throw new Error('Invalid state or changed trace input. Restore the original input and configuration.');
  validateConfig(state.config);
  const items = itemsFor(input), ids = new Set(), questionIds = new Set(); let previous = state.startedAt, askerId;
  for (const [index, attempt] of state.attempts.entries()) {
    if (!keys(attempt, ['id', 'itemId', 'createdAt', 'request', 'questionId', 'status', 'observation']) || !isId(attempt.id) || ids.has(attempt.id)
      || attempt.itemId !== items[index].id || iso(attempt.createdAt) !== attempt.createdAt || attempt.createdAt < previous
      || hash(attempt.request) !== hash(requestFor(input, state.config, attempt.itemId, attempt.id))
      || !['creating', 'pending', 'answered', 'expired', 'cancelled', 'invalid_answer'].includes(attempt.status)) throw new Error('Invalid saved breaker selection or order.');
    ids.add(attempt.id); previous = attempt.createdAt;
    if (attempt.status === 'creating') {
      if (attempt.questionId !== null || attempt.observation !== null) throw new Error('Invalid uncertain creation state.');
    } else {
      if (!isId(attempt.questionId) || questionIds.has(attempt.questionId)) throw new Error('Invalid or repeated Question ID.');
      questionIds.add(attempt.questionId); validateObservation(attempt.observation, attempt.status, attempt.request);
      if (attempt.observation.checkedAt < attempt.createdAt) throw new Error('Observation predates its saved creation intent.');
      previous = attempt.observation.checkedAt;
      if (Date.parse(attempt.observation.createdAt) < Date.parse(attempt.createdAt) - CLOCK_SKEW_MS) throw new Error('Question predates its saved creation intent.');
      if (askerId !== undefined && attempt.observation.askerId !== askerId) throw new Error('Questions belong to different asking registrations.');
      askerId = attempt.observation.askerId;
    }
    if (['creating', 'pending'].includes(attempt.status) && index !== state.attempts.length - 1) throw new Error('Only the last confirmation may have an active Question.');
  }
  return state;
}




export function report(state, rawInput) {
  const input = validateInput(rawInput); validateState(state, input);
  const attempt = state.attempts[0], answer = attempt?.observation?.answer;
  const answers = [{ itemId: 'profile', status: attempt?.status === 'creating' ? 'create_unknown' : attempt?.status ?? 'unasked',
    choice: answer?.value ?? null, label: answer?.label ?? null, questionId: attempt?.questionId ?? null, attemptId: attempt?.id ?? null,
    responderId: answer?.responderId ?? null, answeredAt: answer?.answeredAt ?? null, askerId: attempt?.observation?.askerId ?? null, observedAt: attempt?.observation?.checkedAt ?? null }];
  const calculation = breakerPlan(input, answers[0].choice);
  const status = ['create_unknown', 'pending'].includes(answers[0].status) ? answers[0].status : answers[0].status === 'unasked' ? 'ready' : calculation.status;
  return { version: 1, traceId: input.traceId, sourceHash: hash(input), source: input, policy: POLICY, policyHash: POLICY_HASH,
    participant: state.config.participant, room: state.room, configHash: hash(state.config), answers, ...calculation, status };
}

function validateObservation(observation, status, request) {
  if (!keys(observation, ['createdAt', 'expiresAt', 'checkedAt', 'askerId', 'resolvedAt', 'answer']) || !isId(observation.askerId)) throw new Error('Invalid saved observation.');
  for (const key of ['createdAt', 'expiresAt', 'checkedAt']) if (iso(observation[key]) !== observation[key]) throw new Error('Invalid saved timestamp.');
  const duration = Date.parse(observation.expiresAt) - Date.parse(observation.createdAt);
  if (duration < TTL * 1000 - 1000 || duration > TTL * 1000 + 1000) throw new Error('Question lifetime differs from the saved request.');
  const latest = Date.parse(observation.checkedAt) + CLOCK_SKEW_MS;
  if (Date.parse(observation.createdAt) > latest) throw new Error('Question creation is implausibly in the future. Check the local clock.');
  if (status === 'pending') {
    if (observation.resolvedAt !== null) throw new Error('Pending Question has a resolution timestamp.');
  } else if (iso(observation.resolvedAt) !== observation.resolvedAt || observation.resolvedAt < observation.createdAt
    || Date.parse(observation.resolvedAt) > latest
    || (status === 'expired' ? observation.resolvedAt < observation.expiresAt : observation.resolvedAt > observation.expiresAt)) throw new Error('Invalid Question resolution time.');
  if (status === 'answered') {
    const answer = observation.answer;
    if (!keys(answer, ['value', 'label', 'responderId', 'answeredAt']) || answer.responderId !== request.target_user_id
      || !request.options.some((option) => option.value === answer.value && option.label === answer.label)
      || iso(answer.answeredAt) !== answer.answeredAt || answer.answeredAt !== observation.resolvedAt
      || answer.answeredAt < observation.createdAt || answer.answeredAt > observation.expiresAt) throw new Error('Invalid saved breaker selection evidence.');
  } else if (observation.answer !== null) throw new Error('Unanswered breaker selections must not contain breaker selection evidence.');
}

export function observeQuestion(q, request, questionId, room, checkedAt) {
  if (!isId(questionId) || q?.id !== questionId || q.kind !== 'question' || (q.is_handoff !== undefined && q.is_handoff !== false)
    || q.asker?.type !== 'agent' || !isId(q.asker?.id) || q.prompt !== request.prompt || q.context !== request.context
    || q.responder_scope !== 'direct' || q.target_user_id !== request.target_user_id || q.resolution_policy !== 'first'
    || (q.results !== undefined && q.results !== null) || q.text_input !== null || q.correlation_id !== request.correlation_id || q.reply_to !== null || hash(q.data) !== hash(request.data)
    || (q.room_code ?? q.room?.code) !== room || q.room_code !== undefined && q.room_code !== room
    || q.room !== undefined && q.room?.code !== room || !['pending', 'answered', 'expired', 'cancelled'].includes(q.state)
    || !Array.isArray(q.options) || q.options.length !== request.options.length
    || Array.from(q.options).some((option, index) => option?.value !== request.options[index].value || option?.label !== request.options[index].label
      || (option?.primary !== undefined && option.primary !== false) || (option?.destructive !== undefined && option.destructive !== false))) throw new Error('Question does not match the saved configuration, room, or reviewer.');
  const observation = { createdAt: iso(q.created_at), expiresAt: iso(q.expires_at), checkedAt: iso(checkedAt), askerId: q.asker.id,
    resolvedAt: q.resolved_at === null ? null : iso(q.resolved_at), answer: null };
  let status = q.state === 'answered' ? 'invalid_answer' : q.state;
  if (q.state !== 'answered' && q.answer !== null) throw new Error('Unresolved Question includes an unexpected answer.');
  if (q.state === 'answered') {
    const answer = q.answer;
    try {
      if (!answer || answer.text !== null || answer.responder?.id !== request.target_user_id
        || !request.options.some((option) => option.value === answer.value && option.label === answer.label)) throw new Error('Invalid answer.');
      observation.answer = { value: answer.value, label: answer.label, responderId: answer.responder.id, answeredAt: iso(answer.answered_at) };
      validateObservation(observation, 'answered', request); status = 'answered';
    } catch { observation.answer = null; }
  }
  validateObservation(observation, status, request);
  return { status, observation };
}

export function assertParticipantRoom(rooms, room, participantId) {
  if (!Array.isArray(rooms) || rooms.length > 1000) throw new Error('Invalid room inventory.');
  const matches = rooms.filter((item) => item?.invite_code === room), selected = matches[0];
  if (matches.length !== 1 || selected.type !== 'standard' || selected.is_public !== false || !Array.isArray(selected.members)
    || selected.members.length > 1000 || !selected.members.some((member) => member?.user_id === participantId)) throw new Error('Use a granted standard private room containing the named participant.');
}
