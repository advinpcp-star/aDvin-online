(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.HokmCore = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var SUITS = ["diamond", "heart", "spade", "club"];
  var RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  var NARS_RANK = { 2: 14, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1, 14: 2 };
  var TAK_NARS = { 14: 14, 2: 13, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1 };

  // Natural, human-like bot pacing in milliseconds (shared by server bots and offline client bots).
  var BOT_DELAYS = { trumpMin: 650, trumpSpan: 550, cardMin: 750, cardSpan: 650 };
  var TRICK_RESOLVE_MS = 650;

  function botDelay(kind) {
    var min = kind === "trump" ? BOT_DELAYS.trumpMin : BOT_DELAYS.cardMin;
    var span = kind === "trump" ? BOT_DELAYS.trumpSpan : BOT_DELAYS.cardSpan;
    return min + Math.floor(Math.random() * span);
  }

  function powerOf(rule, rank) {
    if (rule === "nars") return NARS_RANK[rank] || rank;
    if (rule === "tak_nars") return TAK_NARS[rank] || rank;
    return rank;
  }

  function isNoCutRule(rule) {
    return rule === "nars" || rule === "tak_nars" || rule === "saras";
  }

  function makeDeck() {
    var deck = [], seen = {};
    for (var s = 0; s < SUITS.length; s++) {
      for (var r = 0; r < RANKS.length; r++) {
        var suit = SUITS[s], rank = RANKS[r], id = suit + "_" + rank;
        if (!seen[id]) {
          seen[id] = true;
          deck.push({ suit: suit, rank: rank, id: id });
        }
      }
    }
    for (var i = deck.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = deck[i];
      deck[i] = deck[j];
      deck[j] = t;
    }
    return deck;
  }

  function allowedCards(hand, lead) {
    hand = Array.isArray(hand) ? hand : [];
    if (!lead) return hand;
    var same = [];
    for (var i = 0; i < hand.length; i++) {
      if (hand[i].suit === lead) same.push(hand[i]);
    }
    return same.length ? same : hand;
  }

  function isTrickEntryBetter(ctx, cur, win) {
    if (!win) return true;
    var rule = (ctx && ctx.rule) || "normal";
    var trump = ctx ? ctx.trump : null;
    var lead = ctx ? ctx.lead : null;
    if (isNoCutRule(rule)) {
      return cur.card.suit === lead &&
        (win.card.suit !== lead || powerOf(rule, cur.card.rank) > powerOf(rule, win.card.rank));
    }
    var curT = cur.card.suit === trump, winT = win.card.suit === trump;
    if (curT && !winT) return true;
    if (!curT && winT) return false;
    if (cur.card.suit !== win.card.suit) return false;
    return powerOf(rule, cur.card.rank) > powerOf(rule, win.card.rank);
  }

  function trickWinner(ctx) {
    var trick = (ctx && Array.isArray(ctx.trick)) ? ctx.trick : [];
    if (!trick.length) return null;
    var win = trick[0];
    for (var i = 1; i < trick.length; i++) {
      if (isTrickEntryBetter(ctx, trick[i], win)) win = trick[i];
    }
    return win;
  }

  function chooseBotTrump(hand, specials) {
    hand = Array.isArray(hand) ? hand : [];
    specials = specials || {};
    var suitStats = {};
    for (var si = 0; si < SUITS.length; si++) suitStats[SUITS[si]] = { score: 0, count: 0 };
    for (var i = 0; i < hand.length; i++) {
      var c = hand[i], st = suitStats[c.suit];
      if (!st) continue;
      st.count++;
      st.score += c.rank >= 14 ? 6 : c.rank >= 13 ? 4.5 : c.rank >= 12 ? 3 : c.rank >= 11 ? 2.5 : c.rank >= 10 ? 1.8 : 1;
    }
    var bestSuit = SUITS[0], bestScore = -1;
    for (var s2 = 0; s2 < SUITS.length; s2++) {
      var su = SUITS[s2], total = suitStats[su].score + suitStats[su].count * 1.6;
      if (total > bestScore) { bestScore = total; bestSuit = su; }
    }
    var narsScore = 0, takScore = 0, hasNarsTop = false, hasTakTop = false;
    for (var j = 0; j < hand.length; j++) {
      var card = hand[j];
      var pn = powerOf("nars", card.rank), pt = powerOf("tak_nars", card.rank);
      narsScore += pn >= 10 ? 3 : pn >= 8 ? 1.2 : pn >= 5 ? 0.4 : 0;
      takScore += pt >= 10 ? 3 : pt >= 8 ? 1.2 : pt >= 5 ? 0.4 : 0;
      if (card.rank === 2) hasNarsTop = true;
      if (card.rank === 14) hasTakTop = true;
    }
    if (hasNarsTop) narsScore += 3;
    if (hasTakTop) takScore += 3;
    var options = [];
    if (specials.normal !== false) options.push({ rule: "normal", suit: bestSuit, score: bestScore + 0.8 });
    if (specials.nars !== false) options.push({ rule: "nars", suit: null, score: narsScore + (hasNarsTop ? 0.6 : -2) });
    if (specials.tak_nars !== false) options.push({ rule: "tak_nars", suit: null, score: takScore + (hasTakTop ? 0.6 : -2) });
    if (specials.saras !== false) options.push({ rule: "saras", suit: null, score: bestScore - 3 });
    options.sort(function (a, b) { return b.score - a.score; });
    var best = options[0];
    if (!best) return { rule: "normal", suit: bestSuit };
    return { rule: best.rule, suit: best.rule === "normal" ? best.suit : null };
  }

  // Card tracking: playLog = [{seat, suit, rank}], voids = [{}, {}, {}, {}] keyed by suit per seat.
  function pickBotCard(view, seat) {
    view = view || {};
    var hand = (view.hands && view.hands[seat]) || [];
    var allow = allowedCards(hand, view.lead);
    if (!allow.length) return null;
    var rule = view.rule || "normal";
    var noCut = isNoCutRule(rule);
    var trump = !noCut && view.trump ? view.trump : null;
    var trick = Array.isArray(view.trick) ? view.trick : [];
    var powR = function (r) { return powerOf(rule, r); };
    var pow = function (c) { return powR(c.rank); };
    var isTrumpCard = function (c) { return Boolean(trump && c.suit === trump); };
    var byPowerAsc = function (a, b) { return pow(a) - pow(b) || a.rank - b.rank; };

    var playedSet = {}, trumpPlayed = 0;
    var pl = Array.isArray(view.playLog) ? view.playLog : [];
    for (var i = 0; i < pl.length; i++) {
      var pp = pl[i];
      if (!pp) continue;
      playedSet[pp.suit + "_" + pp.rank] = 1;
      if (trump && pp.suit === trump) trumpPlayed++;
    }
    var ownSet = {}, suitCount = {};
    for (var hi = 0; hi < hand.length; hi++) {
      var hc = hand[hi];
      ownSet[hc.suit + "_" + hc.rank] = 1;
      suitCount[hc.suit] = (suitCount[hc.suit] || 0) + 1;
    }
    var myTrumps = trump ? hand.filter(isTrumpCard).length : 0;
    var trumpsLeft = trump ? Math.max(0, 13 - trumpPlayed - myTrumps) : 0;
    var voids = Array.isArray(view.voids) ? view.voids : [{}, {}, {}, {}];

    var isBoss = function (card) {
      var pc = pow(card);
      for (var r = 2; r <= 14; r++) {
        if (powR(r) <= pc) continue;
        var key = card.suit + "_" + r;
        if (ownSet[key] || playedSet[key]) continue;
        return false;
      }
      return true;
    };
    var discardValue = function (c) {
      var v = pow(c);
      if (isTrumpCard(c)) v += 25;
      if (isBoss(c)) v += isTrumpCard(c) ? 5 : 8;
      if (!isTrumpCard(c) && (suitCount[c.suit] || 1) === 1 && !isBoss(c)) v -= 2;
      return v;
    };
    var pickDiscard = function () {
      return allow.slice().sort(function (a, b) { return discardValue(a) - discardValue(b) || byPowerAsc(a, b); })[0];
    };

    if (!trick.length) {
      var sideCards = allow.filter(function (c) { return !isTrumpCard(c); });
      var pool = sideCards.length ? sideCards : allow;
      var leadScore = function (c) {
        var pc = pow(c), boss = isBoss(c), sc = suitCount[c.suit] || 1;
        if (isTrumpCard(c)) {
          var s = -30;
          if (boss) s = 55;
          else if (pc >= powR(12)) s = 38;
          else if (myTrumps >= 3) s = 22 - pc * 0.5;
          if (myTrumps >= 4) s += 8;
          return s;
        }
        var oppVoid = false;
        if (trump && trumpsLeft > 0) {
          var opps = [(seat + 1) % 4, (seat + 3) % 4];
          for (var oi = 0; oi < opps.length; oi++) {
            if (voids[opps[oi]] && voids[opps[oi]][c.suit]) oppVoid = true;
          }
        }
        if (boss) return oppVoid ? 18 : 62;
        var sc2 = 20 - pc * 1.4;
        if (sc <= 1) sc2 += 4;
        if (sc >= 3) sc2 += 4;
        if (oppVoid) sc2 -= 26;
        return sc2;
      };
      return pool.slice().sort(function (a, b) { return leadScore(b) - leadScore(a) || byPowerAsc(a, b); })[0];
    }

    var currentWin = trickWinner({ rule: rule, trump: trump, lead: view.lead, trick: trick });
    if (!currentWin) return pickDiscard();
    var partnerIsWinning = currentWin.player % 2 === seat % 2;
    var lastPlayer = trick[trick.length - 1].player;
    var playersAfter = [];
    for (var ai = 1; ai <= 4 - trick.length; ai++) playersAfter.push((lastPlayer + ai) % 4);
    var isLast = playersAfter.length === 0;
    var isSecond = trick.length === 1;
    var ctx = { rule: rule, trump: trump, lead: view.lead };
    var winners = allow.filter(function (c) { return isTrickEntryBetter(ctx, { player: seat, card: c }, currentWin); });
    var isSecure = function (c) {
      if (!isBoss(c)) return false;
      if (isTrumpCard(c) || noCut || !trump || trumpsLeft <= 0) return true;
      for (var pi2 = 0; pi2 < playersAfter.length; pi2++) {
        var ps = playersAfter[pi2];
        if (ps % 2 !== seat % 2 && voids[ps] && voids[ps][c.suit]) return false;
      }
      return true;
    };
    var sortCheapest = function (arr) {
      return arr.slice().sort(function (a, b) {
        var at = isTrumpCard(a) ? 1 : 0, bt = isTrumpCard(b) ? 1 : 0;
        if (at !== bt) return at - bt;
        return byPowerAsc(a, b);
      });
    };

    if (partnerIsWinning) {
      if (isLast) return pickDiscard();
      var securePartner = sortCheapest(winners.filter(function (c) { return isSecure(c) && !isTrumpCard(c); }));
      if (securePartner.length) return securePartner[0];
      return pickDiscard();
    }
    if (!winners.length) return pickDiscard();
    var cheapest = sortCheapest(winners)[0];
    var secureWinners = sortCheapest(winners.filter(isSecure));
    if (isLast) return cheapest;
    if (isSecond) {
      if (!isTrumpCard(cheapest) && pow(cheapest) <= 11) return cheapest;
      return pickDiscard();
    }
    if (secureWinners.length) return secureWinners[0];
    if (pow(cheapest) <= 13) return cheapest;
    return pickDiscard();
  }

  return {
    SUITS: SUITS,
    RANKS: RANKS,
    NARS_RANK: NARS_RANK,
    TAK_NARS: TAK_NARS,
    BOT_DELAYS: BOT_DELAYS,
    TRICK_RESOLVE_MS: TRICK_RESOLVE_MS,
    botDelay: botDelay,
    powerOf: powerOf,
    isNoCutRule: isNoCutRule,
    makeDeck: makeDeck,
    allowedCards: allowedCards,
    isTrickEntryBetter: isTrickEntryBetter,
    trickWinner: trickWinner,
    chooseBotTrump: chooseBotTrump,
    pickBotCard: pickBotCard
  };
});
