// Shared rules + bot AI for 4-player Hokm (حکم چهار نفره).
// UMD: works in Node (require) and browser (window.HokmCore).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.HokmCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  var SUITS = ["diamond", "heart", "spade", "club"];
  var RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  var SUIT_NAME = { spade: "پیک", heart: "دل", diamond: "خشت", club: "گشنیز" };
  var SUIT_ICON = { spade: "♠", heart: "♥", diamond: "♦", club: "♣" };
  var RULE_NAME = {
    normal: "حکم عادی",
    nars: "نرس (بدون بریدن)",
    tak_nars: "تک‌نرس (بدون بریدن)",
    saras: "سرس (بدون بریدن)",
  };
  var RANK_LABEL = { 11: "J", 12: "Q", 13: "K", 14: "A" };
  var NARS_RANK = { 2: 14, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1, 14: 2 };
  var TAK_NARS_RANK = { 14: 14, 2: 13, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1 };

  var INITIAL_HAND_SIZE = 5;
  var FINAL_HAND_SIZE = 13;
  var TRICKS_TO_WIN_ROUND = 7;
  var TRICK_RESOLVE_MS = 1150;
  var BOT_TRUMP_MS = 1000;
  var BOT_PLAY_MS = 800;
  var SEAT_COUNT = 4;

  // Human-like think time ranges (ms) for bot turns; jittered per turn so bots
  // never act in lockstep and never feel instant.
  var BOT_DELAY_RANGES = {
    trump: [2000, 3300],
    pick_trump: [2000, 3300],
    play: [1400, 2700],
    play_card: [1400, 2700],
  };

  function botDelayMs(kind, rng) {
    var range = BOT_DELAY_RANGES[String(kind || "play")] || BOT_DELAY_RANGES.play;
    var r = typeof rng === "function" ? rng : Math.random;
    return Math.round(range[0] + r() * (range[1] - range[0]));
  }

  function powerOf(rule, rank) {
    if (rule === "nars") return NARS_RANK[rank] || rank;
    if (rule === "tak_nars") return TAK_NARS_RANK[rank] || rank;
    return rank;
  }

  function isNoCutRule(rule) {
    return rule === "nars" || rule === "tak_nars" || rule === "saras";
  }

  function rankLabel(rank) {
    return RANK_LABEL[rank] || String(rank);
  }

  function makeCard(suit, rank) {
    return { suit: suit, rank: rank, id: suit + "_" + rank };
  }

  function shuffle(list, rng) {
    var r = typeof rng === "function" ? rng : Math.random;
    for (var i = list.length - 1; i > 0; i--) {
      var j = Math.floor(r() * (i + 1));
      var t = list[i];
      list[i] = list[j];
      list[j] = t;
    }
    return list;
  }

  function makeDeck(rng) {
    var deck = [];
    for (var s = 0; s < SUITS.length; s++) {
      for (var r = 0; r < RANKS.length; r++) deck.push(makeCard(SUITS[s], RANKS[r]));
    }
    return shuffle(deck, rng);
  }

  function sortHand(hand, rule) {
    var rl = rule || "normal";
    return (hand || []).slice().sort(function (a, b) {
      return (SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)) || (powerOf(rl, a.rank) - powerOf(rl, b.rank));
    });
  }

  // Deal 5 cards to each of the 4 seats; the remaining 32 cards form the stock.
  function dealInitial(deck) {
    var d = deck || makeDeck();
    return {
      hands: [
        sortHand(d.slice(0, 5)),
        sortHand(d.slice(5, 10)),
        sortHand(d.slice(10, 15)),
        sortHand(d.slice(15, 20)),
      ],
      deckRest: d.slice(20, 52),
    };
  }

  function allowedCards(hand, lead) {
    var h = hand || [];
    if (!lead) return h.slice();
    var same = h.filter(function (c) { return c.suit === lead; });
    return same.length ? same : h.slice();
  }

  // opts: { rule, trump, lead }
  function beats(card, current, opts) {
    if (!card) return false;
    if (!current) return true;
    var rule = (opts && opts.rule) || "normal";
    var lead = opts && opts.lead;
    var trump = rule === "normal" && opts ? opts.trump : null;
    if (isNoCutRule(rule)) {
      if (card.suit !== lead) return false;
      if (current.suit !== lead) return true;
      return powerOf(rule, card.rank) > powerOf(rule, current.rank);
    }
    var curTrump = Boolean(trump) && card.suit === trump;
    var winTrump = Boolean(trump) && current.suit === trump;
    if (curTrump && !winTrump) return true;
    if (!curTrump && winTrump) return false;
    if (card.suit !== current.suit) return false;
    return powerOf(rule, card.rank) > powerOf(rule, current.rank);
  }

  function trickWinner(trick, opts) {
    if (!trick || !trick.length) return null;
    var win = trick[0];
    for (var i = 1; i < trick.length; i++) {
      if (beats(trick[i].card, win.card, opts)) win = trick[i];
    }
    return win;
  }

  // Round scoring + next hakem, identical to the classic 4-player rules:
  // hakem's team winning (7 tricks) keeps hakem; the other team winning rotates hakem to the next seat.
  // Kot (7-0): 2 points when the hakem team does it, 3 points when the opposing team does it.
  function roundOutcome(tricksA, tricksB, hakem) {
    var hakemTeamA = hakem % 2 === 0;
    var teamAWon = tricksA >= TRICKS_TO_WIN_ROUND ? true : tricksB >= TRICKS_TO_WIN_ROUND ? false : tricksA >= tricksB;
    var kot;
    var points;
    var addA = 0;
    var addB = 0;
    var hakemNext = hakem;
    if (teamAWon) {
      kot = tricksB === 0;
      points = !hakemTeamA ? (kot ? 3 : 1) : (kot ? 2 : 1);
      addA = points;
      if (!hakemTeamA) hakemNext = (hakem + 1) % SEAT_COUNT;
    } else {
      kot = tricksA === 0;
      points = hakemTeamA ? (kot ? 3 : 1) : (kot ? 2 : 1);
      addB = points;
      if (hakemTeamA) hakemNext = (hakem + 1) % SEAT_COUNT;
    }
    return { winnerTeam: teamAWon ? "A" : "B", kot: kot, points: points, addA: addA, addB: addB, hakemNext: hakemNext };
  }

  function normalSuitScore(cards) {
    var score = 0;
    for (var i = 0; i < cards.length; i++) {
      var r = cards[i].rank;
      score += r >= 14 ? 5.5 : r >= 13 ? 3.8 : r >= 12 ? 2.6 : r >= 11 ? 1.8 : r >= 10 ? 1 : 0.3;
    }
    if (cards.length >= 5) score += 3.5;
    else if (cards.length === 4) score += 2.5;
    else if (cards.length === 3) score += 1.5;
    else if (cards.length === 2) score += 0.7;
    else if (cards.length === 1) score += 0.2;
    return score;
  }

  function specialHandScore(hand, rule) {
    var score = 0;
    for (var i = 0; i < hand.length; i++) {
      var p = powerOf(rule, hand[i].rank);
      score += Math.pow((p - 1) / 13, 3) * 7;
    }
    return score;
  }

  // Bot / timeout trump selection. opts.specials controls which rules are allowed.
  function chooseTrump(hand, specials, rng) {
    var h = hand || [];
    var sp = specials || { normal: true };
    var candidates = [];
    if (sp.normal !== false) {
      var bestSuit = SUITS[0];
      var bestScore = -1;
      for (var s = 0; s < SUITS.length; s++) {
        var suit = SUITS[s];
        var suitCards = h.filter(function (c) { return c.suit === suit; });
        var sc = normalSuitScore(suitCards);
        // Side-suit aces/kings are quick winners that help draw trumps.
        for (var k = 0; k < h.length; k++) {
          if (h[k].suit === suit) continue;
          if (h[k].rank === 14) sc += 0.6;
          else if (h[k].rank === 13) sc += 0.25;
        }
        if (sc > bestScore) {
          bestScore = sc;
          bestSuit = suit;
        }
      }
      candidates.push({ rule: "normal", suit: bestSuit, score: bestScore * 1.2 });
    }
    if (sp.nars) candidates.push({ rule: "nars", suit: null, score: specialHandScore(h, "nars") });
    if (sp.tak_nars) candidates.push({ rule: "tak_nars", suit: null, score: specialHandScore(h, "tak_nars") });
    if (sp.saras) candidates.push({ rule: "saras", suit: null, score: specialHandScore(h, "saras") * 0.9 });
    if (!candidates.length) return { rule: "normal", suit: SUITS[0] };
    var r = typeof rng === "function" ? rng : Math.random;
    candidates.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      var pa = a.rule === "normal" ? 0 : 1;
      var pb = b.rule === "normal" ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return r() - 0.5;
    });
    var best = candidates[0];
    return { rule: best.rule, suit: best.rule === "normal" ? best.suit : null };
  }

  // Bot card choice. ctx: { hand, trick, lead, trump, rule, seat, played, voids,
  // handCounts, trickNo, hakem, tricksA, tricksB } (memory fields optional).
  function botPlayCard(ctx) {
    var hand = (ctx && ctx.hand) || [];
    if (!hand.length) return null;
    var rule = (ctx && ctx.rule) || "normal";
    var trump = rule === "normal" ? ((ctx && ctx.trump) || null) : null;
    var trick = ctx && Array.isArray(ctx.trick) ? ctx.trick : [];
    var lead = trick.length ? (ctx.lead || trick[0].card.suit) : null;
    var seat = Number(ctx && ctx.seat) || 0;
    var allow = allowedCards(hand, lead);
    if (!allow.length) return null;

    var opts = { rule: rule, trump: trump, lead: lead };
    var noCut = isNoCutRule(rule);
    var pow = function (c) { return powerOf(rule, c.rank); };
    var isTrumpCard = function (c) { return !noCut && Boolean(trump) && c.suit === trump; };
    var throwCost = function (c) { return isTrumpCard(c) ? 100 + pow(c) : pow(c); };

    // ---- Card memory: every card already played this round + our own hand ----
    var ownIds = {};
    for (var hi = 0; hi < hand.length; hi++) ownIds[hand[hi].id] = true;
    var playedIds = {};
    var playedList = ctx && Array.isArray(ctx.played) ? ctx.played : [];
    for (var pi = 0; pi < playedList.length; pi++) playedIds[playedList[pi]] = true;

    var voids = ctx && ctx.voids && typeof ctx.voids === "object" ? ctx.voids : null;
    var partnerSeat = (seat + 2) % SEAT_COUNT;
    var isVoid = function (pl, suit) { return Boolean(voids && voids[pl] && voids[pl][suit]); };

    var unseenHigher = function (suit, p) {
      var count = 0;
      for (var r = 0; r < RANKS.length; r++) {
        var rank = RANKS[r];
        if (powerOf(rule, rank) <= p) continue;
        var id = suit + "_" + rank;
        if (ownIds[id] || playedIds[id]) continue;
        count++;
      }
      return count;
    };
    var trumpsOut = 0;
    if (!noCut && trump) {
      var trumpSeen = 0;
      for (var tr = 0; tr < RANKS.length; tr++) {
        var tid = trump + "_" + RANKS[tr];
        if (ownIds[tid] || playedIds[tid]) trumpSeen++;
      }
      trumpsOut = Math.max(0, 13 - trumpSeen);
    }
    var oppSeats = [(seat + 1) % SEAT_COUNT, (seat + 3) % SEAT_COUNT];
    var oppVoidIn = function (suit) {
      for (var oi = 0; oi < oppSeats.length; oi++) if (isVoid(oppSeats[oi], suit)) return true;
      return false;
    };

    var isBoss = function (c) { return unseenHigher(c.suit, pow(c)) === 0; };
    // A sure winner cannot be beaten by any remaining card in the round.
    var isSure = function (c) {
      if (!isBoss(c)) return false;
      if (isTrumpCard(c) || noCut) return true;
      if (trumpsOut === 0) return true;
      // Side-suit boss: only safe when both opponents are known void and can't trump.
      var allOppVoid = isVoid(oppSeats[0], c.suit) && isVoid(oppSeats[1], c.suit);
      return allOppVoid && trumpsOut === 0;
    };

    var lowPick = function (list) {
      var pool = list.filter(function (c) { return !isTrumpCard(c); });
      if (!pool.length) pool = list.slice();
      var safe = pool.filter(function (c) { return !isSure(c); });
      if (safe.length) pool = safe;
      pool.sort(function (a, b) { return pow(a) - pow(b); });
      return pool[0] || list[0];
    };

    // Void-aware discard: short weak suits first, never throw a boss/trump
    // when another card is available.
    var discardPick = function (list) {
      var pool = list.slice();
      if (!pool.length) return null;
      var safe = pool.filter(function (c) { return !isBoss(c); });
      if (safe.length) pool = safe;
      var suitInfo = {};
      for (var i = 0; i < hand.length; i++) {
        var hc = hand[i];
        var info = suitInfo[hc.suit] || (suitInfo[hc.suit] = { len: 0, top: 0 });
        info.len++;
        if (pow(hc) > info.top) info.top = pow(hc);
      }
      var score = function (c) {
        var info = suitInfo[c.suit] || { len: 1, top: pow(c) };
        var s = 0;
        if (isTrumpCard(c)) s += 400;
        s += info.len * 12;
        s += info.top * 1.5;
        s += pow(c) * 0.4;
        return s;
      };
      pool.sort(function (a, b) { return score(a) - score(b) || pow(a) - pow(b); });
      return pool[0];
    };

    // ---- Leading ----
    if (!trick.length) {
      var myTrumps = allow.filter(isTrumpCard).sort(function (a, b) { return pow(b) - pow(a); });
      var nonTrump = allow.filter(function (c) { return !isTrumpCard(c); });

      // Draw trumps: with 2+ trumps and command (top trump or 3+ trumps), lead
      // the highest trump while trumps are still out.
      if (!noCut && trump && myTrumps.length && trumpsOut > 0) {
        var topTrump = myTrumps[0];
        if (myTrumps.length >= 3 || pow(topTrump) >= 13) return topTrump;
      }
      if (!nonTrump.length) {
        // Only trumps left: cash the highest one.
        return myTrumps[0] || allow[0];
      }

      // Cash a side-suit boss from a suit opponents can still follow.
      var bosses = nonTrump.filter(function (c) { return isBoss(c) && !(trumpsOut > 0 && oppVoidIn(c.suit)); });
      if (bosses.length) {
        bosses.sort(function (a, b) { return pow(b) - pow(a); });
        return bosses[0];
      }

      // Otherwise lead low from the longest non-trump suit (avoid lone bosses).
      var suitCounts = {};
      for (var i2 = 0; i2 < nonTrump.length; i2++) {
        suitCounts[nonTrump[i2].suit] = (suitCounts[nonTrump[i2].suit] || 0) + 1;
      }
      var leadPool = nonTrump.filter(function (c) { return !isBoss(c); });
      if (!leadPool.length) leadPool = nonTrump;
      leadPool.sort(function (a, b) {
        var ca = suitCounts[a.suit];
        var cb = suitCounts[b.suit];
        if (cb !== ca) return cb - ca;
        return pow(a) - pow(b);
      });
      return leadPool[0];
    }

    // ---- Following ----
    var winEntry = trickWinner(trick, opts);
    if (!winEntry) return lowPick(allow);
    var winCard = winEntry.card;
    var winPower = pow(winCard);
    var partnerWinning = winEntry.player % 2 === seat % 2;
    var playersAfter = 3 - trick.length;
    var winning = allow.filter(function (c) { return beats(c, winCard, opts); });
    winning.sort(function (a, b) { return throwCost(a) - throwCost(b); });
    var followsLead = allow.some(function (c) { return c.suit === lead; });

    if (partnerWinning) {
      if (playersAfter > 0 && !isSure(winCard)) {
        // Partner's card is vulnerable: cover with the cheapest sure winner
        // when partner's card is low.
        var coverSure = winning.filter(function (c) { return c.suit === winCard.suit && isSure(c); });
        if (winPower <= 10 && coverSure.length) return coverSure[0];
      }
      return discardPick(allow);
    }

    // We are void in the led suit: decide whether to cut (normal rule only).
    if (!followsLead) {
      if (!noCut && trump && winning.length) {
        var cutCard = winning.filter(isTrumpCard)[0];
        if (cutCard) {
          var cutPow = pow(cutCard);
          var worthCut =
            playersAfter === 0
              ? winPower >= 9 || cutPow <= 12
              : winPower >= 12 || (cutPow <= 10 && playersAfter <= 1) || (cutPow <= 12 && winPower >= 10);
          if (worthCut) return cutCard;
        }
      }
      return discardPick(allow);
    }

    if (!winning.length) return lowPick(allow);

    // Second hand low: don't burn honors on the opponent's lead early in the trick.
    if (trick.length === 1) {
      var cheapWin = winning[0];
      if (!isTrumpCard(cheapWin) && pow(cheapWin) <= 11) return cheapWin;
      if (winPower >= 13 && isSure(cheapWin) && playersAfter === 0) return cheapWin;
      return lowPick(allow);
    }

    // Third/fourth hand: cheapest winning card, preferring a sure winner when
    // opponents still play after us.
    var cheapest = winning[0];
    if (isSure(cheapest)) return cheapest;
    if (playersAfter > 0) {
      var sureWins = winning.filter(function (c) { return isSure(c); });
      if (sureWins.length && pow(cheapest) >= 12) return sureWins[0];
      if (pow(cheapest) <= 11) return cheapest;
      if (sureWins.length) return sureWins[0];
    }
    return cheapest;
  }

  return {
    SUITS: SUITS,
    RANKS: RANKS,
    SUIT_NAME: SUIT_NAME,
    SUIT_ICON: SUIT_ICON,
    RULE_NAME: RULE_NAME,
    RANK_LABEL: RANK_LABEL,
    NARS_RANK: NARS_RANK,
    TAK_NARS_RANK: TAK_NARS_RANK,
    INITIAL_HAND_SIZE: INITIAL_HAND_SIZE,
    FINAL_HAND_SIZE: FINAL_HAND_SIZE,
    TRICKS_TO_WIN_ROUND: TRICKS_TO_WIN_ROUND,
    TRICK_RESOLVE_MS: TRICK_RESOLVE_MS,
    BOT_TRUMP_MS: BOT_TRUMP_MS,
    BOT_PLAY_MS: BOT_PLAY_MS,
    BOT_DELAY_RANGES: BOT_DELAY_RANGES,
    botDelayMs: botDelayMs,
    SEAT_COUNT: SEAT_COUNT,
    powerOf: powerOf,
    isNoCutRule: isNoCutRule,
    rankLabel: rankLabel,
    makeCard: makeCard,
    shuffle: shuffle,
    makeDeck: makeDeck,
    sortHand: sortHand,
    dealInitial: dealInitial,
    allowedCards: allowedCards,
    beats: beats,
    trickWinner: trickWinner,
    roundOutcome: roundOutcome,
    normalSuitScore: normalSuitScore,
    specialHandScore: specialHandScore,
    chooseTrump: chooseTrump,
    botPlayCard: botPlayCard,
  };
});
