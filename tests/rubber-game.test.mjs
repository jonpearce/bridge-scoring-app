// Casual rubber bridge (Dec 2026): open-ended hands, partner swaps, per-person totals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRubberGame } from '../lib/rubber.js';

const first = { N: 'P1', E: 'P2', S: 'P3', W: 'P4' };
const swapped = { N: 'P1', E: 'P3', S: 'P2', W: 'P4' };
const threeNT = (seats) => ({ seats, level: 3, strain: 'NT', doubled: '', declarer: 'N', tricks: 9 });

test('two games make a rubber; partners may then change', () => {
  assert.equal(scoreRubberGame([threeNT(first)]).betweenRubbers, false);
  const sc = scoreRubberGame([threeNT(first), threeNT(first)]);
  assert.equal(sc.betweenRubbers, true);
  assert.deepEqual(sc.totals, { P1: 900, P2: 0, P3: 900, P4: 0 });
});

test('finishing gives an unfinished rubber its bonus, and totals follow each person', () => {
  const part = { seats: swapped, level: 2, strain: 'S', doubled: '', declarer: 'N', tricks: 8 };
  const sc = scoreRubberGame([threeNT(first), threeNT(first), part], true);
  assert.equal(sc.rubbers.length, 2);
  assert.deepEqual(sc.totals, { P1: 900 + 60 + 100, P2: 160, P3: 900, P4: 0 });
});

test('a passed-in hand moves the deal on and scores nothing', () => {
  const sc = scoreRubberGame([{ seats: first, passedOut: true }]);
  assert.equal(sc.nextDealer, 'E');
  assert.equal(sc.hands[0].points, 0);
});

test('a rubber cannot mix two partnerships', () => {
  assert.throws(() => scoreRubberGame([threeNT(first), threeNT(swapped)]));
});

test('a corrected dealer carries on round the table from there', () => {
  const sc = scoreRubberGame([{ seats: first, passedOut: true }, { seats: first, passedOut: true, dealer: 'W' }]);
  assert.equal(sc.hands[1].dealer, 'W');
  assert.equal(sc.nextDealer, 'N');
});
