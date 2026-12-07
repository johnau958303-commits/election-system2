'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { getDb, nowIso, toIso, transaction } = require('../db');
const { requireAdmin, validateEmail } = require('../auth');
const {
  STAGES,
  ROUND_THRESHOLD,
  serializeElection,
  serializeCandidate,
  allCandidates,
  countVotes,
  resultSummary,
  resultEntries,
  electionStatus,
  currentRoundForElection,
  getElectionBySlug,
  getElectionById,
  eligibleVoterCount,
  approvedCandidateCount,
  roundModeLocked,
  syncRoundMode,
  recordAudit,
  parseManifesto,
  validatePicture
} = require('../helpers');

// Two rounds are used when more than eight candidates are approved, but only
// the top four first-round candidates advance to the second round.
const FINALIST_LIMIT = 4;

const router = express.Router();
router.use(requireAdmin);

const STAGE_TRANSITIONS = {
  Draft: ['Nominations open', 'Candidate review', 'First round', 'Second round', 'Voting open', 'Voting closed'],
  'Nominations open': ['Draft', 'Candidate review', 'First round', 'Second round', 'Voting open', 'Voting closed'],
  'Candidate review': ['Draft', 'Nominations open', 'First round', 'Second round', 'Voting open', 'Voting closed'],
  'First round': ['Draft', 'Nominations open', 'Candidate review', 'Second round', 'Voting open', 'Voting closed', 'Results published'],
  'Second round': ['Draft', 'Nominations open', 'Candidate review', 'First round', 'Voting open', 'Voting closed', 'Results published'],
  'Voting open': ['Draft', 'Nominations open', 'Candidate review', 'First round', 'Second round', 'Voting closed', 'Results published'],
  'Voting closed': ['Draft', 'Nominations open', 'Candidate review', 'First round', 'Second round', 'Voting open', 'Results published'],
  'Results published': ['Draft', 'Nominations open', 'Candidate review', 'First round', 'Second round', 'Voting open', 'Voting closed']
};

function canTransition(from, to) {
  return from === to || (STAGE_TRANSITIONS[from] || []).includes(to);
}

function stageRoundError(election, stage) {
  const approved = approvedCandidateCount(election.id);
  if (stage === 'First round' && approved <= ROUND_THRESHOLD) {
    return `Only ${approved} approved candidate${approved === 1 ? '' : 's'}. Use "Voting open" for a single-round election.`;
  }
  if (stage === 'Voting open' && approved > ROUND_THRESHOLD) {
    return `${approved} approved candidates require a first round before the final vote.`;
  }
  if (stage === 'Second round' && approved <= ROUND_THRESHOLD) {
    return 'A second round requires more than eight approved candidates.';
  }
  return null;
}

function applyStageRoundMode(election, stage) {
  const db = getDb();
  if (stage === 'First round' || stage === 'Second round') {
    db.prepare("UPDATE elections SET round_mode = 'two' WHERE id = ?").run(election.id);
  } else if (stage === 'Voting open') {
    db.prepare("UPDATE elections SET round_mode = 'single' WHERE id = ?").run(election.id);
  }
}

function clean(value, max = 2000) {
  return String(value ?? '').trim().slice(0, max);
}

const LOCKED_STAGES = ['First round', 'Second round', 'Voting open', 'Voting closed', 'Results published'];

function candidateChangesLocked(election) {
  if (!election) return false;
  return Boolean(election.published) || LOCKED_STAGES.includes(election.stage);
}

function candidateBallotLocked(election) {
  if (!election) return false;
  if (election.published) return true;
  const votes = getDb()
    .prepare('SELECT COUNT(*) AS c FROM votes WHERE election_id = ?')
    .get(election.id);
  return Number(votes?.c) > 0;
}

function slugify(value) {
  return String(value || 'election')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'election';
}

function uniqueSlug(base) {
  const db = getDb();
  let slug = base;
  let index = 2;
  while (db.prepare('SELECT id FROM elections WHERE slug = ?').get(slug)) {
    slug = `${base}-${index++}`;
  }
  return slug;
}

function initialsFor(name) {
  return String(name || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((part) => part[0])
    .join('')
    .toUpperCase();
}

function plusDays(iso, days) {
  const date = new Date(iso);
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

function parsePositiveId(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function roundVoteCount(electionId, round) {
  return Number(
    getDb()
      .prepare('SELECT COUNT(*) AS c FROM votes WHERE election_id = ? AND round = ?')
      .get(electionId, round).c
  );
}

function dateField(body, keys, existingValue, options, label) {
  const key = keys.find((name) => body[name] !== undefined);
  if (key !== undefined) {
    const raw = body[key];
    if (raw === null || String(raw).trim() === '') return { value: null };
    const converted = toIso(raw, options);
    if (!converted) return { error: `Enter a valid ${label}.` };
    return { value: converted };
  }
  return { value: existingValue || null };
}

function parseIntegerField(raw, fallback, min, max, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { value: fallback };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { error: `${label} must be a whole number between ${min} and ${max}.` };
  }
  return { value: num };
}

function electionInput(body, existing) {
  const title = clean(body.electionTitle ?? body.title, 120);
  if (title.length < 3) return { error: 'Enter an election title.' };
  const description =
    body.description !== undefined ? clean(body.description, 1000) : existing?.description || '';
  const seatsParsed = parseIntegerField(body.seats, existing?.seats || 1, 1, 50, 'Number of seats');
  if (seatsParsed.error) return { error: seatsParsed.error };
  const seats = seatsParsed.value;
  const method =
    body.method !== undefined
      ? clean(body.method, 80) || 'Single candidate selection'
      : existing?.method || 'Single candidate selection';

  const nomOpenParsed = dateField(
    body,
    ['nomOpen', 'nominationOpen'],
    existing?.nomination_open,
    undefined,
    'nomination opening date'
  );
  if (nomOpenParsed.error) return { error: nomOpenParsed.error };
  const nomCloseParsed = dateField(
    body,
    ['nomClose', 'nominationClose'],
    existing?.nomination_close,
    { endOfDay: true },
    'nomination deadline'
  );
  if (nomCloseParsed.error) return { error: nomCloseParsed.error };
  const voteOpenParsed = dateField(
    body,
    ['voteOpen', 'votingOpen'],
    existing?.voting_open,
    undefined,
    'voting opening date'
  );
  if (voteOpenParsed.error) return { error: voteOpenParsed.error };
  const voteCloseParsed = dateField(
    body,
    ['voteClose', 'votingClose'],
    existing?.voting_close,
    undefined,
    'voting closing date'
  );
  if (voteCloseParsed.error) return { error: voteCloseParsed.error };
  const resultsAtParsed = dateField(
    body,
    ['publishAt', 'resultsAt'],
    existing?.results_at,
    undefined,
    'results announcement date'
  );
  if (resultsAtParsed.error) return { error: resultsAtParsed.error };

  const nominationOpen = nomOpenParsed.value;
  const nominationClose = nomCloseParsed.value;
  const votingOpen = voteOpenParsed.value;
  const votingClose = voteCloseParsed.value;
  const resultsAt = resultsAtParsed.value;

  const countParsed = parseIntegerField(
    body.candidateCount ?? body.candidate_count,
    existing?.candidate_count || 4,
    1,
    50,
    'Candidate count'
  );
  if (countParsed.error) return { error: countParsed.error };
  const candidateCount = countParsed.value;

  const roundMode = ['single', 'two'].includes(String(body.roundMode || ''))
    ? String(body.roundMode)
    : existing?.round_mode || 'single';
  const voterMode = ['open', 'roll'].includes(String(body.voterMode ?? body.voter_mode ?? ''))
    ? String(body.voterMode ?? body.voter_mode)
    : existing?.voter_mode || 'open';

  if (nominationOpen && nominationClose && new Date(nominationOpen) > new Date(nominationClose)) {
    return { error: 'The nomination deadline must be after the opening date.' };
  }
  if (votingOpen && votingClose && new Date(votingOpen) > new Date(votingClose)) {
    return { error: 'Voting must close after it opens.' };
  }

  const r2OpenParsed = dateField(
    body,
    ['round2Open'],
    existing?.round2_open,
    undefined,
    'second-round opening date'
  );
  if (r2OpenParsed.error) return { error: r2OpenParsed.error };
  const r2CloseParsed = dateField(
    body,
    ['round2Close'],
    existing?.round2_close,
    undefined,
    'second-round closing date'
  );
  if (r2CloseParsed.error) return { error: r2CloseParsed.error };
  let round2Open = r2OpenParsed.value;
  let round2Close = r2CloseParsed.value;
  if (round2Open && round2Close && new Date(round2Open) > new Date(round2Close)) {
    return { error: 'The second round must close after it opens.' };
  }
  if (roundMode === 'two') {
    if (!round2Open && votingClose) round2Open = votingClose;
    if (!round2Close) {
      round2Close = resultsAt || (round2Open ? plusDays(round2Open, 3) : null);
    }
  }

  const entryMode = String(body.entryMode ?? existing?.entry_mode ?? 'students');
  if (!['students', 'admin'].includes(entryMode)) {
    return { error: 'Invalid candidate entry method.' };
  }
  const eligibleGroup =
    clean(body.voterGroup ?? body.eligibleGroup, 80) ||
    existing?.eligible_group ||
    'All registered voters';
  const votingRules =
    body.votingRules !== undefined
      ? String(body.votingRules || '')
      : existing?.voting_rules ||
        [
          'Each eligible voter may cast one vote for one candidate.',
          'Review your selected candidate before confirming your vote.',
          'Voting is available during the stated voting period.',
          'The candidate with the highest number of accepted votes is elected.',
          'A tied result will be identified in the published results.'
        ].join('\n');

  return {
    data: {
      title,
      description,
      seats,
      method,
      nomination_open: nominationOpen,
      nomination_close: nominationClose,
      voting_open: votingOpen,
      voting_close: votingClose,
      round2_open: round2Open,
      round2_close: round2Close,
      results_at: resultsAt,
      candidate_count: candidateCount,
      round_mode: roundMode,
      voter_mode: voterMode,
      entry_mode: entryMode,
      eligible_group: eligibleGroup,
      voting_rules: votingRules
    }
  };
}

function adminElectionPayload(row) {
  const election = serializeElection(row);
  if (row.published) {
    const summary = resultSummary(row.id);
    election.winner = summary.winner;
    election.tie = summary.tie;
    election.results = summary;
  }
  return election;
}

router.get('/overview', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM elections ORDER BY id').all();
  const elections = rows.map(adminElectionPayload);
  const pending = db
    .prepare(
      `SELECT c.*, e.title AS election_title, e.slug AS election_slug
         FROM candidates c JOIN elections e ON e.id = c.election_id
        WHERE c.status = 'pending'
        ORDER BY c.submitted_at DESC`
    )
    .all();
  res.json({
    elections,
    pendingNominations: pending.map((row) => ({
      ...serializeCandidate(row, { includeReview: true }),
      electionTitle: row.election_title,
      electionSlug: row.election_slug
    })),
    stats: {
      openElections: elections.filter((e) => e.status === 'voting_open').length,
      nominations: Number(db.prepare('SELECT COUNT(*) AS c FROM candidates').get().c),
      published: elections.filter((e) => e.published).length,
      pending: pending.length,
      eligibleVoters: eligibleVoterCount()
    }
  });
});

router.get('/elections/:slug', (req, res) => {
  const row = getElectionBySlug(req.params.slug);
  if (!row) return res.status(404).json({ error: 'Election not found.' });
  const round = currentRoundForElection(row);
  res.json({
    election: adminElectionPayload(row),
    round,
    candidates: allCandidates(row.id).map((candidate) =>
      serializeCandidate(candidate, { includeReview: true })
    ),
    count: countVotes(row.id, round)
  });
});

router.post('/elections', (req, res) => {
  const body = req.body || {};
  const parsed = electionInput(body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const data = parsed.data;
  const db = getDb();
  const slug = uniqueSlug(slugify(data.title));
  const requestedStage = STAGES.includes(body.stage) ? body.stage : 'Draft';
  if (['First round', 'Second round', 'Results published'].includes(requestedStage)) {
    return res.status(409).json({
      error: 'Create the election first, then move it through the stage controls.',
      code: 'INVALID_STAGE_TRANSITION'
    });
  }
  const stage = requestedStage;
  const info = db
    .prepare(
      `INSERT INTO elections
        (slug, title, description, seats, method, nomination_open, nomination_close,
         voting_open, voting_close, round2_open, round2_close, results_at, stage,
         entry_mode, candidate_count, round_mode, voter_mode, eligible_group, voting_rules,
         published, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .run(
      slug,
      data.title,
      data.description,
      data.seats,
      data.method,
      data.nomination_open,
      data.nomination_close,
      data.voting_open,
      data.voting_close,
      data.round2_open,
      data.round2_close,
      data.results_at,
      stage,
      data.entry_mode,
      data.candidate_count,
      data.round_mode,
      data.voter_mode,
      data.eligible_group,
      data.voting_rules,
      nowIso()
    );
  const row = getElectionById(Number(info.lastInsertRowid));
  syncRoundMode(row.id);
  recordAudit(req.user.id, 'election.created', {
    electionId: row.id,
    detail: `stage=${row.stage}`
  });
  res.status(201).json({ election: adminElectionPayload(getElectionById(row.id)) });
});

router.put('/elections/:slug', (req, res) => {
  const existing = getElectionBySlug(req.params.slug);
  if (!existing) return res.status(404).json({ error: 'Election not found.' });
  const parsed = electionInput(req.body || {}, existing);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const data = parsed.data;
  if (candidateBallotLocked(existing)) {
    if (
      data.seats !== existing.seats ||
      data.voter_mode !== existing.voter_mode ||
      data.round_mode !== existing.round_mode
    ) {
      return res.status(409).json({
        error: 'Seats, voter mode and round mode cannot be changed once votes have been cast or results published.',
        code: 'VOTING_STARTED'
      });
    }
  }
  const stage = existing.stage;
  getDb()
    .prepare(
      `UPDATE elections SET
         title = ?, description = ?, seats = ?, method = ?,
         nomination_open = ?, nomination_close = ?, voting_open = ?, voting_close = ?,
         round2_open = ?, round2_close = ?, results_at = ?, stage = ?,
         entry_mode = ?, candidate_count = ?, round_mode = ?, voter_mode = ?,
         eligible_group = ?, voting_rules = ?
       WHERE id = ?`
    )
    .run(
      data.title,
      data.description,
      data.seats,
      data.method,
      data.nomination_open,
      data.nomination_close,
      data.voting_open,
      data.voting_close,
      data.round2_open,
      data.round2_close,
      data.results_at,
      stage,
      data.entry_mode,
      data.candidate_count,
      data.round_mode,
      data.voter_mode,
      data.eligible_group,
      data.voting_rules,
      existing.id
    );
  syncRoundMode(existing.id);
  const row = getElectionById(existing.id);
  recordAudit(req.user.id, 'election.updated', { electionId: row.id });
  res.json({ election: adminElectionPayload(row) });
});

function advanceFinalists(election) {
  const db = getDb();
  const candidates = countVotes(election.id, 1).candidates;
  if (!candidates.length) return { advanced: 0, tie: false };
  const totalVotes = candidates.reduce((sum, candidate) => sum + candidate.votes, 0);
  let selected = [];
  let boundaryTie = false;
  if (totalVotes === 0) {
    selected = candidates.slice(0, FINALIST_LIMIT);
  } else {
    selected = candidates.slice(0, FINALIST_LIMIT);
    const cutoff = selected[selected.length - 1].votes;
    if (cutoff > 0) {
      const extra = candidates
        .slice(FINALIST_LIMIT)
        .filter((candidate) => candidate.votes === cutoff);
      if (extra.length > 0) {
        boundaryTie = true;
        selected = [...selected, ...extra];
      }
    }
  }
  const ids = new Set(selected.map((candidate) => candidate.id));
  transaction(() => {
    const update = db.prepare('UPDATE candidates SET advanced = ? WHERE id = ?');
    for (const candidate of candidates) {
      update.run(ids.has(candidate.id) ? 1 : 0, candidate.id);
    }
  });
  return {
    advanced: selected.length,
    tie: boundaryTie,
    finalists: selected.map((candidate) => candidate.name)
  };
}

function electOutcomes(candidates, seats) {
  if (!candidates.length) return { outcomes: new Map(), elected: [], tie: false };
  const seatCount = Math.max(1, Number(seats) || 1);
  const ranked = [...candidates].sort(
    (a, b) => Number(b.votes) - Number(a.votes) || a.id - b.id
  );
  const winners = ranked.slice(0, seatCount);
  const cutoff = Number(winners[winners.length - 1].votes);
  const atCutoff = ranked.filter((candidate) => Number(candidate.votes) === cutoff);
  const winnersAtCutoff = winners.filter((candidate) => Number(candidate.votes) === cutoff);
  const boundaryTie = cutoff > 0 && atCutoff.length > winnersAtCutoff.length;
  const outcomes = new Map();
  const elected = [];

  for (const candidate of ranked) {
    const votes = Number(candidate.votes);
    if (votes > cutoff) {
      outcomes.set(candidate.id, 'elected');
      elected.push(candidate);
    } else if (votes === cutoff) {
      if (cutoff === 0) {
        outcomes.set(candidate.id, 'not_elected');
      } else {
        outcomes.set(candidate.id, boundaryTie ? 'tied' : 'elected');
        if (!boundaryTie) elected.push(candidate);
      }
    } else {
      outcomes.set(candidate.id, 'not_elected');
    }
  }

  return { outcomes, elected, tie: boundaryTie };
}

function publishElection(election, round) {
  const db = getDb();
  const count = countVotes(election.id, round);
  if (!count.candidates.length) {
    return { error: 'This election has no approved candidates.' };
  }
  const topVotes = count.candidates[0].votes;
  if (topVotes === 0) {
    return { error: 'There are no accepted votes to publish.' };
  }
  const elected = electOutcomes(count.candidates, election.seats);
  const publishedAt = nowIso();
  transaction(() => {
    db.prepare('DELETE FROM result_entries WHERE election_id = ? AND round = ?').run(
      election.id,
      round
    );
    const insert = db.prepare(
      `INSERT INTO result_entries
        (election_id, round, candidate_id, votes, outcome, eligible_voters, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const candidate of count.candidates) {
      insert.run(
        election.id,
        round,
        candidate.id,
        candidate.votes,
        elected.outcomes.get(candidate.id) || 'not_elected',
        count.eligibleVoters,
        publishedAt
      );
    }
    db.prepare("UPDATE elections SET published = 1, stage = 'Results published' WHERE id = ?").run(
      election.id
    );
  });
  return {
    count,
    winner: elected.elected.length ? elected.elected.map((candidate) => candidate.name).join(' & ') : null,
    tie: elected.tie
  };
}

router.patch('/elections/:slug/stage', (req, res) => {
  const db = getDb();
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  const stage = String(req.body?.stage || '');
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Invalid election stage.' });
  if (!canTransition(election.stage, stage)) {
    return res.status(409).json({
      error: `The election cannot move from ${election.stage} to ${stage}.`,
      code: 'INVALID_STAGE_TRANSITION'
    });
  }
  if (stage !== election.stage) {
    const roundError = stageRoundError(election, stage);
    if (roundError) {
      return res.status(409).json({ error: roundError, code: 'ROUND_RULE' });
    }
  }
  if (stage === 'Results published') {
    if (election.published) {
      return res.status(409).json({
        error: 'Results for this election have already been published.',
        code: 'ALREADY_PUBLISHED'
      });
    }
    if (
      election.round_mode === 'two' &&
      (election.stage === 'First round' ||
        (election.stage === 'Voting closed' && roundVoteCount(election.id, 2) === 0))
    ) {
      return res.status(409).json({
        error: 'Run the second round before publishing the final results.',
        code: 'SECOND_ROUND_REQUIRED'
      });
    }
    const status = electionStatus(election);
    if (status === 'voting_open') {
      return res.status(409).json({
        error: 'Voting is still open. Close voting before publishing results.',
        code: 'VOTING_OPEN'
      });
    }
    if (status === 'upcoming') {
      return res.status(409).json({
        error: 'Voting has not opened yet. Results cannot be published.',
        code: 'VOTING_NOT_CLOSED'
      });
    }
  }

  const messages = [];
  if (
    stage === 'Second round' &&
    approvedCandidateCount(election.id) > ROUND_THRESHOLD &&
    roundVoteCount(election.id, 2) === 0
  ) {
    const advanced = advanceFinalists(election);
    messages.push(
      advanced.tie
        ? `A tie was detected at the finalist cutoff; ${advanced.advanced} candidates advanced.`
        : `Second-round finalists confirmed (${advanced.advanced}).`
    );
  }

  if (stage === 'Results published') {
    const round = election.round_mode === 'two' ? 2 : 1;
    const published = publishElection(election, round);
    if (published.error) return res.status(409).json({ error: published.error });
    recordAudit(req.user.id, 'results.published', {
      electionId: election.id,
      detail: `round=${round}`
    });
    return res.json({
      election: adminElectionPayload(getElectionById(election.id)),
      message: published.tie
        ? 'Results published with a tied result.'
        : `Results published. Elected: ${published.winner}.`
    });
  }

  transaction(() => {
    if (election.published) {
      db.prepare('DELETE FROM result_entries WHERE election_id = ?').run(election.id);
      db.prepare('UPDATE elections SET published = 0 WHERE id = ?').run(election.id);
    }
    db.prepare('UPDATE elections SET stage = ?, stage_override = 1 WHERE id = ?').run(
      stage,
      election.id
    );
    applyStageRoundMode(election, stage);
    if (!['First round', 'Second round', 'Voting open', 'Voting closed', 'Results published'].includes(stage)) {
      syncRoundMode(election.id);
    }
  });
  recordAudit(req.user.id, 'election.stage', {
    electionId: election.id,
    detail: `${election.stage} -> ${stage}`
  });

  res.json({
    election: adminElectionPayload(getElectionById(election.id)),
    message: messages.length ? messages.join(' ') : `Election stage updated to ${stage}.`
  });
});

router.get('/audit', (req, res) => {
  const db = getDb();
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  const slug = String(req.query.election || '').trim();
  let electionId = null;
  if (slug) {
    const election = getElectionBySlug(slug);
    if (!election) return res.status(404).json({ error: 'Election not found.' });
    electionId = election.id;
  }
  const base = `SELECT a.*, u.username AS actor_username, e.title AS election_title,
                       c.name AS candidate_name
                  FROM audit_log a
                  LEFT JOIN users u ON u.id = a.actor_id
                  LEFT JOIN elections e ON e.id = a.election_id
                  LEFT JOIN candidates c ON c.id = a.candidate_id`;
  const rows = electionId
    ? db.prepare(`${base} WHERE a.election_id = ? ORDER BY a.id DESC LIMIT ?`).all(electionId, limit)
    : db.prepare(`${base} ORDER BY a.id DESC LIMIT ?`).all(limit);
  res.json({
    entries: rows.map((row) => ({
      id: row.id,
      action: row.action,
      actorId: row.actor_id,
      actorUsername: row.actor_username,
      electionId: row.election_id,
      electionTitle: row.election_title,
      candidateId: row.candidate_id,
      candidateName: row.candidate_name,
      detail: row.detail,
      createdAt: row.created_at
    }))
  });
});

router.get('/elections/:slug/count', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  let round = Number(req.query.round || 0);
  if (![1, 2].includes(round)) {
    round = currentRoundForElection(election);
  }
  if (round === 2 && election.round_mode !== 'two') round = 1;
  res.json({
    election: adminElectionPayload(election),
    round,
    count: countVotes(election.id, round),
    publishedResults: election.published ? resultEntries(election.id, round) : []
  });
});

router.post('/elections/:slug/publish', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (election.published) {
    return res.status(409).json({
      error: 'Results for this election have already been published.',
      code: 'ALREADY_PUBLISHED'
    });
  }
  if (!canTransition(election.stage, 'Results published')) {
    return res.status(409).json({
      error: `The election cannot publish results from ${election.stage}.`,
      code: 'INVALID_STAGE_TRANSITION'
    });
  }
  if (
    election.round_mode === 'two' &&
    (election.stage === 'First round' ||
      (election.stage === 'Voting closed' && roundVoteCount(election.id, 2) === 0))
  ) {
    return res.status(409).json({
      error: 'Run the second round before publishing the final results.',
      code: 'SECOND_ROUND_REQUIRED'
    });
  }
  const status = electionStatus(election);
  if (status === 'voting_open') {
    return res.status(409).json({
      error: 'Voting is still open. Close voting before publishing results.',
      code: 'VOTING_OPEN'
    });
  }
  if (status === 'upcoming') {
    return res.status(409).json({
      error: 'Voting has not opened yet. Results cannot be published.',
      code: 'VOTING_NOT_CLOSED'
    });
  }
  const round = election.round_mode === 'two' ? 2 : 1;
  const published = publishElection(election, round);
  if (published.error) return res.status(409).json({ error: published.error });
  recordAudit(req.user.id, 'results.published', {
    electionId: election.id,
    detail: `round=${round}`
  });
  res.json({
    election: adminElectionPayload(getElectionById(election.id)),
    count: published.count,
    winner: published.winner,
    tie: published.tie,
    message: published.tie
      ? 'Results published with a tied result.'
      : `Results published. Elected: ${published.winner}.`
  });
});

router.get('/elections/:slug/nominations', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  res.json({
    election: adminElectionPayload(election),
    candidates: allCandidates(election.id).map((candidate) =>
      serializeCandidate(candidate, { includeReview: true })
    )
  });
});

router.get('/candidates/:id', (req, res) => {
  const candidateId = parsePositiveId(req.params.id);
  if (!candidateId) return res.status(404).json({ error: 'Candidate not found.' });
  const candidate = getDb()
    .prepare('SELECT * FROM candidates WHERE id = ?')
    .get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found.' });
  const election = getElectionById(candidate.election_id);
  const applicant = candidate.user_id
    ? getDb()
        .prepare('SELECT id, username, full_name, email FROM users WHERE id = ?')
        .get(candidate.user_id)
    : null;
  res.json({
    candidate: serializeCandidate(candidate, { includeReview: true }),
    applicant: applicant
      ? {
          id: applicant.id,
          username: applicant.username,
          fullName: applicant.full_name,
          email: applicant.email
        }
      : null,
    election: adminElectionPayload(election)
  });
});

router.patch('/candidates/:id/status', (req, res) => {
  const db = getDb();
  const candidateId = parsePositiveId(req.params.id);
  if (!candidateId) return res.status(404).json({ error: 'Nomination not found.' });
  const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Nomination not found.' });
  const election = getElectionById(candidate.election_id);
  if (candidateChangesLocked(election)) {
    return res.status(409).json({
      error: 'Candidate approvals are locked once voting has started.',
      code: 'REVIEW_CLOSED'
    });
  }
  const status = String(req.body?.status || '');
  if (!['pending', 'approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Invalid nomination status.' });
  }
  const note = clean(req.body?.note, 1000) || null;
  const expectedUpdatedAt = req.body?.expectedUpdatedAt
    ? String(req.body.expectedUpdatedAt)
    : null;
  const reviewedAt = nowIso();
  const result = db
    .prepare(
      `UPDATE candidates
          SET status = ?, review_note = ?, reviewed_at = ?, reviewed_by = ?, updated_at = ?
        WHERE id = ? AND status = ?${expectedUpdatedAt ? ' AND updated_at = ?' : ''}`
    )
    .run(
      status,
      note,
      reviewedAt,
      req.user.id,
      reviewedAt,
      candidate.id,
      candidate.status,
      ...(expectedUpdatedAt ? [expectedUpdatedAt] : [])
    );
  if (Number(result.changes) === 0) {
    return res.status(409).json({
      error: 'This application changed while you were reviewing it. Reload and review the latest version.',
      code: 'REVIEW_CONFLICT'
    });
  }
  const row = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidate.id);
  syncRoundMode(candidate.election_id);
  recordAudit(req.user.id, `nomination.${status}`, {
    electionId: candidate.election_id,
    candidateId: candidate.id,
    detail: note || ''
  });
  res.json({
    candidate: serializeCandidate(row, { includeReview: true }),
    message:
      status === 'approved'
        ? 'Nomination approved. The candidate is now on the ballot.'
        : status === 'rejected'
          ? 'Nomination rejected.'
          : 'Nomination returned for changes.'
  });
});

router.post('/elections/:slug/candidates', (req, res) => {
  const db = getDb();
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (candidateBallotLocked(election)) {
    return res.status(409).json({
      error: 'Candidates cannot be added once votes have been cast.',
      code: 'VOTING_STARTED'
    });
  }
  if (election.stage === 'Second round') {
    return res.status(409).json({
      error: 'Candidates cannot be added during the second round.',
      code: 'REVIEW_CLOSED'
    });
  }
  if (
    election.round_mode === 'single' &&
    roundModeLocked(election) &&
    approvedCandidateCount(election.id) >= ROUND_THRESHOLD
  ) {
    return res.status(409).json({
      error: 'Cannot exceed eight approved candidates while single-round voting is open.',
      code: 'ROUND_RULE'
    });
  }
  const body = req.body || {};
  const name = clean(body.name ?? body.adminCandidateName, 80);
  if (name.length < 2) return res.status(400).json({ error: 'Enter the candidate name.' });
  const bio = clean(body.bio ?? body.adminIntroduction, 2000);
  const tag = clean(body.tag ?? body.adminSlogan, 160);
  const portfolio = clean(body.portfolio, 2000);
  const memberId = clean(body.memberId ?? body.member_id, 30) || null;
  const manifesto = parseManifesto(body.manifesto ?? body.adminStatement);
  const picture = validatePicture(body.picture);
  if (picture.error) return res.status(400).json({ error: picture.error });
  if (memberId) {
    const taken = db
      .prepare('SELECT id FROM candidates WHERE election_id = ? AND lower(member_id) = lower(?)')
      .get(election.id, memberId);
    if (taken) {
      return res.status(409).json({
        error: 'That membership or student ID is already used in this election.',
        code: 'MEMBER_ID_TAKEN'
      });
    }
  }
  let info;
  try {
    info = db
      .prepare(
        `INSERT INTO candidates
          (election_id, user_id, name, initials, tag, bio, manifesto, portfolio, picture, contacts,
           member_id, status, advanced, submitted_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, '{}', ?, 'approved', 0, ?, ?)`
      )
      .run(
        election.id,
        name,
        initialsFor(name),
        tag,
        bio,
        JSON.stringify(manifesto),
        portfolio,
        picture.value,
        memberId,
        nowIso(),
        nowIso()
      );
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) {
      return res.status(409).json({
        error: 'That membership or student ID is already used in this election.',
        code: 'MEMBER_ID_TAKEN'
      });
    }
    throw error;
  }
  const row = db.prepare('SELECT * FROM candidates WHERE id = ?').get(Number(info.lastInsertRowid));
  syncRoundMode(election.id);
  recordAudit(req.user.id, 'candidate.added', {
    electionId: election.id,
    candidateId: row.id
  });
  res.status(201).json({
    candidate: serializeCandidate(row, { includeReview: true }),
    message: 'Candidate added.'
  });
});

router.put('/candidates/:id', (req, res) => {
  const db = getDb();
  const candidateId = parsePositiveId(req.params.id);
  if (!candidateId) return res.status(404).json({ error: 'Candidate not found.' });
  const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found.' });
  const election = getElectionById(candidate.election_id);
  if (candidateBallotLocked(election)) {
    return res.status(409).json({
      error: 'Candidate details are locked once votes have been cast.',
      code: 'VOTING_STARTED'
    });
  }
  const body = req.body || {};
  const name = clean(body.name ?? body.adminCandidateName, 80) || candidate.name;
  if (name.length < 2) return res.status(400).json({ error: 'Enter the candidate name.' });
  const bio =
    body.bio !== undefined || body.adminIntroduction !== undefined
      ? clean(body.bio ?? body.adminIntroduction, 2000)
      : candidate.bio;
  const tag =
    body.tag !== undefined || body.adminSlogan !== undefined
      ? clean(body.tag ?? body.adminSlogan, 160)
      : candidate.tag;
  const portfolio =
    body.portfolio !== undefined ? clean(body.portfolio, 2000) : candidate.portfolio || '';
  const memberId =
    body.memberId !== undefined || body.member_id !== undefined
      ? clean(body.memberId ?? body.member_id, 30) || null
      : candidate.member_id || null;
  const manifesto =
    body.manifesto !== undefined || body.adminStatement !== undefined
      ? parseManifesto(body.manifesto ?? body.adminStatement)
      : parseManifesto(candidate.manifesto);
  let picture = candidate.picture;
  if (body.picture !== undefined) {
    const parsed = validatePicture(body.picture);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    picture = parsed.value;
  }
  const status = body.status && ['pending', 'approved', 'rejected'].includes(body.status)
    ? body.status
    : candidate.status;
  if (status !== candidate.status && candidateChangesLocked(election)) {
    return res.status(409).json({
      error: 'Candidate approvals are locked once voting has started.',
      code: 'REVIEW_CLOSED'
    });
  }
  if (memberId) {
    const taken = db
      .prepare('SELECT id FROM candidates WHERE election_id = ? AND lower(member_id) = lower(?) AND id != ?')
      .get(candidate.election_id, memberId, candidate.id);
    if (taken) {
      return res.status(409).json({
        error: 'That membership or student ID is already used in this election.',
        code: 'MEMBER_ID_TAKEN'
      });
    }
  }

  try {
    db.prepare(
      `UPDATE candidates
          SET name = ?, initials = ?, tag = ?, bio = ?, manifesto = ?, portfolio = ?,
              member_id = ?, picture = ?, status = ?, updated_at = ?
        WHERE id = ?`
    ).run(
      name,
      initialsFor(name),
      tag,
      bio,
      JSON.stringify(manifesto),
      portfolio,
      memberId,
      picture,
      status,
      nowIso(),
      candidate.id
    );
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) {
      return res.status(409).json({
        error: 'That membership or student ID is already used in this election.',
        code: 'MEMBER_ID_TAKEN'
      });
    }
    throw error;
  }
  const row = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidate.id);
  syncRoundMode(candidate.election_id);
  recordAudit(req.user.id, 'candidate.updated', {
    electionId: candidate.election_id,
    candidateId: candidate.id
  });
  res.json({ candidate: serializeCandidate(row, { includeReview: true }), message: 'Candidate description saved.' });
});

router.delete('/candidates/:id', (req, res) => {
  const db = getDb();
  const candidateId = parsePositiveId(req.params.id);
  if (!candidateId) return res.status(404).json({ error: 'Candidate not found.' });
  const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found.' });
  const election = getElectionById(candidate.election_id);
  if (candidateBallotLocked(election)) {
    return res.status(409).json({
      error: 'Candidates cannot be removed once votes have been cast or results published.',
      code: 'VOTING_STARTED'
    });
  }
  db.prepare('DELETE FROM candidates WHERE id = ?').run(candidate.id);
  syncRoundMode(candidate.election_id);
  recordAudit(req.user.id, 'candidate.deleted', {
    electionId: candidate.election_id,
    candidateId: candidate.id,
    detail: candidate.name
  });
  res.json({ ok: true, message: 'Candidate removed.' });
});

function serializeVoterRollRow(row) {
  return {
    id: row.id,
    externalId: row.external_id,
    fullName: row.full_name,
    email: row.email,
    boundUserId: row.bound_user_id,
    boundAt: row.bound_at,
    round1UsedAt: row.round1_used_at,
    round2UsedAt: row.round2_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// Each roll entry still stores a unique placeholder hash so the legacy
// unique index on (election_id, code_hash) keeps working. It is never used
// for voting any more: eligibility is decided by the account email.
function placeholderCodeHash() {
  return crypto.randomBytes(24).toString('hex');
}

function voterRollPayload(election) {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM voter_roll WHERE election_id = ? ORDER BY id')
    .all(election.id);
  const total = rows.length;
  const active = rows.filter((row) => !row.revoked_at).length;
  return {
    election: adminElectionPayload(election),
    voters: rows.map(serializeVoterRollRow),
    summary: {
      total,
      active,
      revoked: rows.filter((row) => row.revoked_at).length,
      bound: rows.filter((row) => row.bound_user_id).length,
      round1Used: rows.filter((row) => row.round1_used_at).length,
      round2Used: rows.filter((row) => row.round2_used_at).length
    }
  };
}

router.get('/elections/:slug/voter-roll', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  res.json(voterRollPayload(election));
});

router.post('/elections/:slug/voter-roll/import', (req, res) => {
  const db = getDb();
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (election.published) {
    return res.status(409).json({ error: 'The voter roll cannot change after results are published.' });
  }
  const voters = (req.body || {}).voters;
  if (!Array.isArray(voters) || voters.length === 0) {
    return res.status(400).json({ error: 'Import at least one voter.' });
  }
  if (voters.length > 1000) {
    return res.status(400).json({ error: 'Import at most 1,000 voters at a time.' });
  }

  const seenExternal = new Set();
  const seenEmail = new Set();
  const parsed = [];
  for (let index = 0; index < voters.length; index += 1) {
    const raw = voters[index] || {};
    const externalId = clean(raw.externalId ?? raw.external_id ?? raw.id, 80);
    const fullName = clean(raw.fullName ?? raw.full_name ?? raw.name, 80);
    const email = clean(raw.email, 120).toLowerCase();
    if (externalId.length < 1) {
      return res.status(400).json({ error: `Row ${index + 1}: external ID is required.` });
    }
    if (fullName.length < 2) {
      return res.status(400).json({ error: `Row ${index + 1}: full name is required.` });
    }
    const emailError = validateEmail(email);
    if (emailError) return res.status(400).json({ error: `Row ${index + 1}: ${emailError}` });
    if (seenExternal.has(externalId.toLowerCase())) {
      return res.status(400).json({ error: `Row ${index + 1}: duplicate external ID.` });
    }
    if (seenEmail.has(email)) {
      return res.status(400).json({ error: `Row ${index + 1}: duplicate email address.` });
    }
    seenExternal.add(externalId.toLowerCase());
    seenEmail.add(email);
    parsed.push({ externalId, fullName, email });
  }

  const outcome = transaction((txDb) => {
    const existingRows = txDb
      .prepare('SELECT * FROM voter_roll WHERE election_id = ?')
      .all(election.id);
    const byExternal = new Map(
      existingRows.map((row) => [String(row.external_id).toLowerCase(), row])
    );
    const byEmail = new Map(existingRows.map((row) => [String(row.email).toLowerCase(), row]));
    const desiredEmailById = new Map();
    for (const voter of parsed) {
      const existing = byExternal.get(voter.externalId.toLowerCase());
      if (existing) desiredEmailById.set(Number(existing.id), voter.email);
    }
    function emailConflict(owner, ownerId, email) {
      if (!owner || Number(owner.id) === Number(ownerId)) return null;
      const finalEmail = desiredEmailById.has(Number(owner.id))
        ? desiredEmailById.get(Number(owner.id))
        : String(owner.email).toLowerCase();
      return finalEmail === email ? owner : null;
    }
    const additions = [];
    const updates = [];
    const unchanged = [];

    for (const voter of parsed) {
      const existing = byExternal.get(voter.externalId.toLowerCase());
      if (!existing) {
        const emailOwner = emailConflict(byEmail.get(voter.email), null, voter.email);
        if (emailOwner) {
          return {
            status: 409,
            error: `The email ${voter.email} is already used by external ID ${emailOwner.external_id}.`
          };
        }
        additions.push(voter);
        continue;
      }
      const emailOwner = emailConflict(byEmail.get(voter.email), existing.id, voter.email);
      if (emailOwner) {
        return {
          status: 409,
          error: `The email ${voter.email} is already used by external ID ${emailOwner.external_id}.`
        };
      }
      const emailChanged = String(existing.email).toLowerCase() !== voter.email;
      if (emailChanged && (existing.bound_user_id || existing.round1_used_at || existing.round2_used_at)) {
        return {
          status: 409,
          error: `External ID ${existing.external_id} has already been linked or used. Its email cannot be changed.`
        };
      }
      if (!emailChanged && existing.full_name === voter.fullName) {
        unchanged.push(existing);
        continue;
      }
      updates.push({ existing, ...voter });
    }

    txDb.prepare("UPDATE elections SET voter_mode = 'roll' WHERE id = ?").run(election.id);
    const parkEmail = txDb.prepare('UPDATE voter_roll SET email = ? WHERE id = ?');
    for (const item of updates) {
      if (String(item.existing.email).toLowerCase() === item.email) continue;
      parkEmail.run(
        `__import-${item.existing.id}-${Date.now()}-${Math.random().toString(36).slice(2)}@invalid.local`,
        item.existing.id
      );
    }
    const insert = txDb.prepare(
      `INSERT INTO voter_roll
        (election_id, external_id, full_name, email, code_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const voter of additions) {
      const stamp = nowIso();
      insert.run(
        election.id,
        voter.externalId,
        voter.fullName,
        voter.email,
        placeholderCodeHash(),
        stamp,
        stamp
      );
    }
    const update = txDb.prepare(
      `UPDATE voter_roll
          SET full_name = ?, email = ?, updated_at = ?
        WHERE id = ?`
    );
    for (const item of updates) {
      update.run(item.fullName, item.email, nowIso(), item.existing.id);
    }
    return { status: 200, additions, updates, unchanged };
  });

  if (outcome.status !== 200) {
    return res.status(outcome.status).json({ error: outcome.error });
  }
  const { additions, updates, unchanged } = outcome;

  const refreshed = getElectionById(election.id);
  recordAudit(req.user.id, 'voter_roll.imported', {
    electionId: election.id,
    detail: `added=${additions.length} updated=${updates.length} unchanged=${unchanged.length}`
  });
  res.json({
    ...voterRollPayload(refreshed),
    message: `Voter roll imported. Added ${additions.length}, updated ${updates.length}, unchanged ${unchanged.length}. Voters can now vote with their registered email address.`
  });
});

router.post('/elections/:slug/voter-roll/:id/revoke', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (election.published) {
    return res.status(409).json({ error: 'The voter roll cannot change after results are published.' });
  }
  const rowId = parsePositiveId(req.params.id);
  if (!rowId) return res.status(404).json({ error: 'Voter roll entry not found.' });
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM voter_roll WHERE id = ? AND election_id = ?')
    .get(rowId, election.id);
  if (!row) return res.status(404).json({ error: 'Voter roll entry not found.' });
  if (!row.revoked_at) {
    db.prepare(
      "UPDATE voter_roll SET revoked_at = ?, email_status = 'revoked', updated_at = ? WHERE id = ?"
    ).run(nowIso(), nowIso(), row.id);
    recordAudit(req.user.id, 'voter_roll.revoked', {
      electionId: election.id,
      detail: `voter_roll_id=${row.id}`
    });
  }
  const refreshed = db.prepare('SELECT * FROM voter_roll WHERE id = ?').get(row.id);
  res.json({
    voter: serializeVoterRollRow(refreshed),
    message: 'That voter has been removed from the roll and can no longer vote.'
  });
});

router.delete('/elections/:slug/voter-roll', (req, res) => {
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (election.published) {
    return res.status(409).json({ error: 'The voter roll cannot be cleared after results are published.' });
  }
  const db = getDb();
  const votes = Number(
    db.prepare('SELECT COUNT(*) AS c FROM votes WHERE election_id = ?').get(election.id).c
  );
  if (votes > 0) {
    return res.status(409).json({
      error: 'The voter roll cannot be cleared after votes have been cast in this election.'
    });
  }
  transaction(() => {
    db.prepare('DELETE FROM voter_roll WHERE election_id = ?').run(election.id);
    db.prepare("UPDATE elections SET voter_mode = 'open' WHERE id = ?").run(election.id);
  });
  recordAudit(req.user.id, 'voter_roll.cleared', { electionId: election.id });
  res.json({ ok: true, message: 'Voter roll cleared.' });
});

module.exports = router;
