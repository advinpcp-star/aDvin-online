// Shared rules + bot AI for 2-player Hokm (حکم دو نفره).
// UMD: works in Node (require) and browser (window.Hokm2Core).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Hokm2Core = factory();
})(typeof self !== "undefined" ? self : this, function () {
  var SUITS = ["spade", "heart", "diamond", "club"];
  var RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  var SUIT_NAME = { spade: "پیک", heart: "دل", diamond: "خشت", club: "خاج" };
  var SUIT_ICON = { spade: "♠", heart: "♥", diamond: "♦", club: "♣" };
  var RANK_LABEL = { 11: "J", 12: "Q", 13: "K", 14: "A" };
  var INITIAL_HAND_SIZE = 5;
  var DISCARD_COUNT = 2;
  var FINAL_HAND_SIZE = 13;
  var TRICKS_TO_WIN_ROUND = 7;
  var DRAFT_TURNS_TOTAL = 20;
  var TRICK_RESOLVE_MS = 1150;
  var ROUND_END_PAUSE_MS = 2200;

  function rankLabel(rank) {
    return RANK_LABEL[rank] || String(rank);
  }

  function cardLabel(card) {
    if (!card) return "";
    return rankLabel(card.rank) + " " + (SUIT_ICON[card.suit] || card.suit);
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

  function sortHand(hand) {
    return (hand || []).slice().sort(function (a, b) {
      return (SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)) || (a.rank - b.rank);
    });
  }

  // First hakem: each player draws one card; higher rank (A highest, 2 lowest) becomes hakem.
  // Equal ranks -> both cards return to the deck and the draw repeats.
  function decideFirstHakem(rng) {
    var r = typeof rng === "function" ? rng : Math.random;
    var draws = [];
    for (var guard = 0; guard < 500; guard++) {
      var a = makeCard(SUITS[Math.floor(r() * SUITS.length)], RANKS[Math.floor(r() * RANKS.length)]);
      var b = makeCard(SUITS[Math.floor(r() * SUITS.length)], RANKS[Math.floor(r() * RANKS.length)]);
      draws.push([a, b]);
      if (a.rank !== b.rank) {
        return { hakem: a.rank > b.rank ? 0 : 1, cards: [a, b], rounds: draws.length, draws: draws };
      }
    }
    return { hakem: r() < 0.5 ? 0 : 1, cards: draws[draws.length - 1], rounds: draws.length, draws: draws };
  }

  // Deal 5 cards to each player and keep the remaining 42 cards as the bank.
  function dealInitial(deck) {
    var d = deck || makeDeck();
    return {
      hands: [sortHand(d.slice(0, INITIAL_HAND_SIZE)), sortHand(d.slice(INITIAL_HAND_SIZE, INITIAL_HAND_SIZE * 2))],
      bank: d.slice(INITIAL_HAND_SIZE * 2, 52),
    };
  }

  function allowedCards(hand, lead) {
    var h = hand || [];
    if (!lead) return h.slice();
    var same = h.filter(function (c) { return c.suit === lead; });
    return same.length ? same : h.slice();
  }

  // Trump beats any non-trump; between two cards of the same category the led/trump suit decides.
  function beats(card, current, lead, trump) {
    if (!current) return true;
    var cTrump = Boolean(trump) && card.suit === trump;
    var wTrump = Boolean(trump) && current.suit === trump;
    if (cTrump && !wTrump) return true;
    if (!cTrump && wTrump) return false;
    if (card.suit !== current.suit) {
      return card.suit === lead && current.suit !== lead;
    }
    return card.rank > current.rank;
  }

  function trickWinner(trick, lead, trump) {
    if (!trick || !trick.length) return null;
    var win = trick[0];
    for (var i = 1; i < trick.length; i++) {
      if (beats(trick[i].card, win.card, lead, trump)) win = trick[i];
    }
    return win;
  }

  function isRedSuit(suit) {
    return suit === "heart" || suit === "diamond";
  }

  function botChooseTrump(hand, rng) {
    var h = hand || [];
    var bestSuit = SUITS[0];
    var bestScore = -Infinity;
    for (var i = 0; i < SUITS.length; i++) {
      var suit = SUITS[i];
      var cards = h.filter(function (c) { return c.suit === suit; });
      var score = 0;
      for (var j = 0; j < cards.length; j++) score += cards[j].rank;
      if (cards.length >= 3) score += 8;
      else if (cards.length === 2) score += 2;
      if (cards.some(function (c) { return c.rank === 14; })) score += 3;
      if (score > bestScore) { bestScore = score; bestSuit = suit; }
    }
    return bestSuit;
  }

  function keepValue(card, trump, hand) {
    var v = card.rank;
    if (trump && card.suit === trump) {
      v += 10;
      var trumpsInHand = (hand || []).filter(function (c) { return c.suit === trump; }).length;
      if (trumpsInHand >= 2) v += 2;
    } else {
      if (card.rank === 14) v += 3;
      else if (card.rank === 13) v += 1;
      else if (card.rank <= 4) v -= 1;
    }
    return v;
  }

  function botDiscardIndices(hand, trump) {
    var h = (hand || []).slice();
    var order = h.map(function (c, idx) { return { idx: idx, val: keepValue(c, trump, h) }; });
    order.sort(function (a, b) {
      if (a.val !== b.val) return a.val - b.val;
      return h[a.idx].rank - h[b.idx].rank;
    });
    return order.slice(0, DISCARD_COUNT).map(function (x) { return x.idx; }).sort(function (a, b) { return a - b; });
  }

  // Expected value of a blind random draw and the keep threshold for the first seen card.
  function botDraftChoice(ctx) {
    var first = ctx && ctx.firstCard;
    if (!first) return "keep";
    var trump = ctx.trump || null;
    var hand = ctx.hand || [];
    var val = 0;
    if (trump && first.suit === trump) {
      val = 12 + first.rank * 0.5;
    } else {
      val = first.rank;
      if (first.rank >= 14) val += 2;
      else if (first.rank <= 5) val -= 1;
    }
    // Bank composition is unknown to the bot; threshold sits near the average random card.
    return val >= 11 ? "keep" : "pass";
  }

  function cardThrowCost(card, trump) {
    if (trump && card.suit === trump) return 100 + card.rank;
    return card.rank;
  }

  function botPlayCard(ctx) {
    var hand = ctx && Array.isArray(ctx.hand) ? ctx.hand : [];
    if (!hand.length) return null;
    var lead = ctx.lead || null;
    var trick = Array.isArray(ctx.trick) ? ctx.trick : [];
    var trump = ctx.trump || null;
    var allow = allowedCards(hand, trick.length ? lead : null);
    if (!allow.length) return null;

    if (!trick.length) {
      var nonTrump = allow.filter(function (c) { return c.suit !== trump; });
      var pool = nonTrump.length ? nonTrump : allow;
      var ace = pool.filter(function (c) { return c.rank === 14; });
      if (ace.length) return ace[0];
      var king = pool.filter(function (c) { return c.rank === 13; });
      if (king.length) return king[0];
      var suitCounts = {};
      for (var i = 0; i < pool.length; i++) suitCounts[pool[i].suit] = (suitCounts[pool[i].suit] || 0) + 1;
      var sorted = pool.slice().sort(function (a, b) {
        var ca = suitCounts[a.suit], cb = suitCounts[b.suit];
        if (cb !== ca) return cb - ca;
        return a.rank - b.rank;
      });
      return sorted[0];
    }

    var oppEntry = trick[0];
    var oppCard = oppEntry ? oppEntry.card : null;
    var winning = allow.filter(function (c) { return beats(c, oppCard, lead, trump); });
    if (winning.length) {
      winning.sort(function (a, b) { return cardThrowCost(a, trump) - cardThrowCost(b, trump); });
      return winning[0];
    }
    var cheapest = allow.slice().sort(function (a, b) { return cardThrowCost(a, trump) - cardThrowCost(b, trump); });
    return cheapest[0];
  }

  return {
    SUITS: SUITS,
    RANKS: RANKS,
    SUIT_NAME: SUIT_NAME,
    SUIT_ICON: SUIT_ICON,
    RANK_LABEL: RANK_LABEL,
    INITIAL_HAND_SIZE: INITIAL_HAND_SIZE,
    DISCARD_COUNT: DISCARD_COUNT,
    FINAL_HAND_SIZE: FINAL_HAND_SIZE,
    TRICKS_TO_WIN_ROUND: TRICKS_TO_WIN_ROUND,
    DRAFT_TURNS_TOTAL: DRAFT_TURNS_TOTAL,
    TRICK_RESOLVE_MS: TRICK_RESOLVE_MS,
    ROUND_END_PAUSE_MS: ROUND_END_PAUSE_MS,
    rankLabel: rankLabel,
    cardLabel: cardLabel,
    makeCard: makeCard,
    shuffle: shuffle,
    makeDeck: makeDeck,
    sortHand: sortHand,
    decideFirstHakem: decideFirstHakem,
    dealInitial: dealInitial,
    allowedCards: allowedCards,
    beats: beats,
    trickWinner: trickWinner,
    isRedSuit: isRedSuit,
    botChooseTrump: botChooseTrump,
    keepValue: keepValue,
    botDiscardIndices: botDiscardIndices,
    botDraftChoice: botDraftChoice,
    botPlayCard: botPlayCard,
  };
});
