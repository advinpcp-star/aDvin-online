// Dedicated bot engine: all bot decisions, card memory and turn scheduling live here,
// so bot pacing and server load are controlled in one isolated module.
const hokmCore = require("./public/hokm-core.js");

function thinkDelay(kind) {
  return hokmCore.botDelay(kind);
}

function trickResolveDelayMs() {
  return hokmCore.TRICK_RESOLVE_MS;
}

function ensureMemory(match) {
  if (!match.botMemory || typeof match.botMemory !== "object") {
    match.botMemory = { played: [], voids: [{}, {}, {}, {}] };
  }
  if (!Array.isArray(match.botMemory.played)) match.botMemory.played = [];
  if (!Array.isArray(match.botMemory.voids)) match.botMemory.voids = [{}, {}, {}, {}];
  return match.botMemory;
}

function chooseTrump(match, hakem) {
  const hand = (match.hands && match.hands[hakem]) || [];
  return hokmCore.chooseBotTrump(hand, match.specials || {});
}

function chooseCard(match, seat) {
  const mem = ensureMemory(match);
  return hokmCore.pickBotCard({
    rule: match.rule,
    trump: match.trump,
    lead: match.lead,
    trick: match.trick || [],
    hands: match.hands,
    playLog: mem.played,
    voids: mem.voids,
  }, seat);
}

// Schedules exactly one pending timer per match (bot move or human turn auto-play).
// A match never has more than one timer: clearTimeout runs before every arm, and the
// callback verifies the match is still the same live match before doing any work.
function scheduleNextTurn(room, host, hooks) {
  const match = host && host.match;
  const h = hooks || {};
  if (!match || match.phase === "ended") return;
  if (typeof h.clearMatchTimer === "function") h.clearMatchTimer(match);
  else if (match.botTimer) { clearTimeout(match.botTimer); match.botTimer = null; }

  const isAlive = function () { return Boolean(host && host.match === match); };

  if (match.phase === "trump") {
    const hakemSeat = match.seats && match.seats[match.hakem];
    if (!hakemSeat) return;
    const runTrump = function () {
      if (!isAlive() || match.phase !== "trump") return;
      const pick = chooseTrump(match, match.hakem);
      if (pick && typeof h.applyTrumpPick === "function") {
        h.applyTrumpPick(room, host, match.hakem, pick.rule, pick.suit);
      }
    };
    if (hakemSeat.isBot) {
      match.turnDeadline = 0;
      match.botTimer = setTimeout(runTrump, thinkDelay("trump"));
    } else {
      const delayMs = Math.max(3000, (Number(match.turnSec) || 30) * 1000);
      match.turnDeadline = Date.now() + delayMs;
      if (typeof h.broadcastMatchState === "function") h.broadcastMatchState(room, host);
      match.botTimer = setTimeout(runTrump, delayMs);
    }
    return;
  }

  if (match.phase === "playing") {
    const curSeat = match.seats && match.seats[match.turn];
    const curHand = (match.hands && match.hands[match.turn]) || [];
    if (!curSeat || curHand.length === 0) return;
    const runCard = function () {
      if (!isAlive() || match.phase !== "playing") return;
      if (!match.hands[match.turn] || match.hands[match.turn].length === 0) return;
      const card = chooseCard(match, match.turn);
      if (card && typeof h.applyPlayCard === "function") {
        h.applyPlayCard(room, host, match.turn, card.id);
      }
    };
    if (curSeat.isBot) {
      match.turnDeadline = 0;
      match.botTimer = setTimeout(runCard, thinkDelay("card"));
    } else {
      const delayMs = Math.max(3000, (Number(match.turnSec) || 30) * 1000);
      match.turnDeadline = Date.now() + delayMs;
      if (typeof h.broadcastMatchState === "function") h.broadcastMatchState(room, host);
      match.botTimer = setTimeout(runCard, delayMs);
    }
  }
}

module.exports = {
  thinkDelay,
  trickResolveDelayMs,
  ensureMemory,
  chooseTrump,
  chooseCard,
  scheduleNextTurn,
};
