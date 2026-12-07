'use strict';

const express = require('express');
const { getDb, now, nowIso, transaction } = require('../db');
const { requireAuth } = require('../auth');
const {
  getElectionBySlug,
  serializeElection,
  serializeCandidate,
  currentRoundForElection
} = require('../helpers');

const router = express.Router();

function roundFor(election, requested) {
  if (election.round_mode !== 'two') return 1;
  const value = Number(requested || currentRoundForElection(election));
  return value === 2 ? 2 : 1;
}

function windowFor(election, round) {
  if (election.round_mode === 'two' && round === 2) {
    return { open: election.round2_open, close: election.round2_close };
  }
  return { open: election.voting_open, close: election.voting_close };
}

function accountEmail(req) {
  return String(req.userRow?.email || req.user.email || '')
    .trim()
    .toLowerCase();
}

function findVoterRollEntry(election, email) {
  if (!email) return null;
  return getDb()
    .prepare('SELECT * FROM voter_roll WHERE election_id = ? AND lower(email) = lower(?)')
    .get(election.id, email);
}

function validateVoterRoll(req, election, round, rollEntry) {
  if (!rollEntry) {
    return {
      status: 403,
      body: {
        error:
          'Your account email is not on the voter roll for this election. Please contact the election administrator.',
        code: 'NOT_ON_VOTER_ROLL'
      }
    };
  }
  if (rollEntry.revoked_at) {
    return {
      status: 403,
      body: {
        error:
          'Your voter roll entry has been revoked. Please contact the election administrator.',
        code: 'VOTER_ROLL_REVOKED'
      }
    };
  }
  if (rollEntry.bound_user_id && Number(rollEntry.bound_user_id) !== Number(req.user.id)) {
    return {
      status: 403,
      body: {
        error: 'This voter roll entry is already linked to another account.',
        code: 'VOTER_ROLL_BOUND_TO_OTHER_ACCOUNT'
      }
    };
  }
  const usedAt = round === 2 ? rollEntry.round2_used_at : rollEntry.round1_used_at;
  if (usedAt) {
    return {
      status: 409,
      body: {
        error: 'You have already voted in this round. Each voter may vote once per round.',
        code: 'ALREADY_VOTED'
      }
    };
  }
  return null;
}

router.post('/elections/:slug/votes', requireAuth, (req, res) => {
  const db = getDb();
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  if (req.user.role === 'admin') {
    return res
      .status(403)
      .json({ error: 'Administrator accounts cannot vote.', code: 'ADMIN_CANNOT_VOTE' });
  }
  if (!req.user.isEligible) {
    return res.status(403).json({
      error: 'Your account is not eligible to vote in this election.',
      code: 'NOT_ELIGIBLE'
    });
  }

  const round = roundFor(election, req.body?.round);
  if (election.round_mode === 'two') {
    if ((round === 1 && election.stage !== 'First round') || (round === 2 && election.stage !== 'Second round')) {
      return res.status(403).json({
        error: 'Voting is not open for this round.',
        code: 'WRONG_ROUND'
      });
    }
  } else if (election.stage !== 'Voting open') {
    return res.status(403).json({
      error: 'Voting is not open for this election.',
      code: 'VOTING_NOT_OPEN'
    });
  }

  if (!election.stage_override) {
    const period = windowFor(election, round);
    const current = now();
    if (period.open && current < new Date(period.open)) {
      return res.status(403).json({
        error: 'The voting period has not started yet.',
        code: 'VOTING_NOT_OPEN'
      });
    }
    if (period.close && current > new Date(period.close)) {
      return res.status(403).json({
        error: 'The voting period has ended.',
        code: 'VOTING_CLOSED'
      });
    }
  }

  const candidateId = Number(req.body?.candidateId);
  if (!Number.isInteger(candidateId) || candidateId <= 0) {
    return res.status(400).json({ error: 'Choose a valid candidate for this election.' });
  }

  const votedAt = nowIso();
  try {
    const outcome = transaction((txDb) => {
      const freshElection = txDb
        .prepare('SELECT * FROM elections WHERE id = ?')
        .get(election.id);
      if (!freshElection) {
        return { status: 404, body: { error: 'Election not found.' } };
      }
      if (freshElection.round_mode === 'two') {
        if (
          (round === 1 && freshElection.stage !== 'First round') ||
          (round === 2 && freshElection.stage !== 'Second round')
        ) {
          return {
            status: 403,
            body: { error: 'Voting is not open for this round.', code: 'WRONG_ROUND' }
          };
        }
      } else if (freshElection.stage !== 'Voting open') {
        return {
          status: 403,
          body: { error: 'Voting is not open for this election.', code: 'VOTING_NOT_OPEN' }
        };
      }

      const candidate = txDb
        .prepare("SELECT * FROM candidates WHERE id = ? AND election_id = ? AND status = 'approved'")
        .get(candidateId, freshElection.id);
      if (!candidate) {
        return { status: 400, body: { error: 'Choose a valid candidate for this election.' } };
      }
      if (round === 2 && !candidate.advanced) {
        return {
          status: 400,
          body: { error: 'That candidate did not advance to the second round.' }
        };
      }

      let currentRoll = null;
      if (freshElection.voter_mode === 'roll') {
        currentRoll = findVoterRollEntry(freshElection, accountEmail(req));
        const rollError = validateVoterRoll(req, freshElection, round, currentRoll);
        if (rollError) return rollError;
      }

      const existing = txDb
        .prepare('SELECT id FROM votes WHERE election_id = ? AND voter_id = ? AND round = ?')
        .get(freshElection.id, req.user.id, round);
      if (existing) {
        return {
          status: 409,
          body: {
            error: 'You have already voted in this election. Each voter may vote once per round.',
            code: 'ALREADY_VOTED'
          }
        };
      }

      if (currentRoll) {
        const usedColumn = round === 2 ? 'round2_used_at' : 'round1_used_at';
        txDb
          .prepare(
            `UPDATE voter_roll
                SET bound_user_id = COALESCE(bound_user_id, ?),
                    bound_at = COALESCE(bound_at, ?),
                    ${usedColumn} = ?,
                    updated_at = ?
              WHERE id = ?`
          )
          .run(req.user.id, votedAt, votedAt, votedAt, currentRoll.id);
      }

      const info = txDb
        .prepare(
          `INSERT INTO votes
            (election_id, round, voter_id, candidate_id, voter_roll_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          freshElection.id,
          round,
          req.user.id,
          candidate.id,
          currentRoll ? currentRoll.id : null,
          votedAt
        );
      return {
        status: 201,
        voteId: Number(info.lastInsertRowid),
        election: freshElection,
        candidate
      };
    });

    if (outcome.status !== 201) {
      return res.status(outcome.status).json(outcome.body);
    }

    const { voteId, election: finalElection, candidate } = outcome;
    res.status(201).json({
      vote: {
        id: voteId,
        reference: `VOTE-${String(voteId).padStart(6, '0')}`,
        electionId: finalElection.id,
        electionTitle: finalElection.title,
        electionSlug: finalElection.slug,
        round,
        roundLabel:
          finalElection.round_mode === 'two'
            ? round === 2
              ? 'Second round'
              : 'First round'
            : 'Single round',
        candidateId: candidate.id,
        candidateName: candidate.name,
        candidateInitials: candidate.initials,
        status: 'Accepted',
        createdAt: votedAt
      },
      election: serializeElection(finalElection),
      candidate: serializeCandidate(candidate)
    });
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) {
      return res.status(409).json({
        error: 'You have already voted in this election. Each voter may vote once per round.',
        code: 'ALREADY_VOTED'
      });
    }
    throw error;
  }
});

router.get('/elections/:slug/my-vote', requireAuth, (req, res) => {
  const db = getDb();
  const election = getElectionBySlug(req.params.slug);
  if (!election) return res.status(404).json({ error: 'Election not found.' });
  const round = roundFor(election, req.query.round);
  const row = db
    .prepare(
      `SELECT v.*, c.name, c.initials FROM votes v
         JOIN candidates c ON c.id = v.candidate_id
        WHERE v.election_id = ? AND v.voter_id = ? AND v.round = ?`
    )
    .get(election.id, req.user.id, round);
  res.json({
    vote: row
      ? {
          reference: `VOTE-${String(row.id).padStart(6, '0')}`,
          candidateId: row.candidate_id,
          candidateName: row.name,
          candidateInitials: row.initials,
          round,
          createdAt: row.created_at
        }
      : null
  });
});

module.exports = router;
