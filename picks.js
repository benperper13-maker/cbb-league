// A member's picks for one week: up to 30 starters and 10 ranked Next-Up slots, each a
// player-game ("gameId:espnId") that locks at tip-off. Shared by the app and the tests.
// Every change returns new picks, or throws an Error whose message can be shown as is.
(function (root) {
  const MAX_STARTERS = 30;
  const NEXT_UP_SLOTS = 10;

  const pickKey = (gameId, espnId) => `${gameId}:${espnId}`;
  const emptyPicks = () => ({ starters: [], nextUps: Array(NEXT_UP_SLOTS).fill(null) });
  const copy = picks => ({ starters: [...picks.starters], nextUps: [...picks.nextUps] });

  // `isLocked(key)` says whether that player-game has tipped off.
  function mustBeOpen(key, isLocked) {
    if (isLocked(key)) throw new Error("That game has already tipped off, so it can't be changed.");
  }

  function addStarter(picks, key, isLocked) {
    mustBeOpen(key, isLocked);
    if (picks.starters.includes(key)) throw new Error("That game is already in your lineup.");
    if (picks.starters.length >= MAX_STARTERS) throw new Error(`You already have ${MAX_STARTERS} starters. Remove one first.`);
    const next = copy(picks);
    next.nextUps = next.nextUps.map(k => (k === key ? null : k)); // a game is a starter or a Next-Up, not both
    next.starters.push(key);
    return next;
  }

  function removeStarter(picks, key, isLocked) {
    mustBeOpen(key, isLocked);
    const next = copy(picks);
    next.starters = next.starters.filter(k => k !== key);
    return next;
  }

  // Goes in the first empty slot.
  function addNextUp(picks, key, isLocked) {
    mustBeOpen(key, isLocked);
    if (picks.nextUps.includes(key)) throw new Error("That game is already one of your Next-Ups.");
    const next = copy(picks);
    next.starters = next.starters.filter(k => k !== key);
    const slot = next.nextUps.indexOf(null);
    if (slot === -1) throw new Error(`All ${NEXT_UP_SLOTS} Next-Up slots are full. Remove one first.`);
    next.nextUps[slot] = key;
    return next;
  }

  // Empties the slot instead of shifting the others up, because a slot whose game
  // has been played must keep its number for the rest of the week.
  function removeNextUp(picks, slot, isLocked) {
    const key = picks.nextUps[slot];
    if (!key) return picks;
    mustBeOpen(key, isLocked);
    const next = copy(picks);
    next.nextUps[slot] = null;
    return next;
  }

  // Moves a Next-Up one place up (direction -1) or down (+1), hopping over slots whose
  // game has been played, since those can't move.
  function moveNextUp(picks, slot, direction, isLocked) {
    const key = picks.nextUps[slot];
    if (!key) return picks;
    mustBeOpen(key, isLocked);
    let target = slot + direction;
    while (target >= 0 && target < NEXT_UP_SLOTS && picks.nextUps[target] && isLocked(picks.nextUps[target])) target += direction;
    if (target < 0 || target >= NEXT_UP_SLOTS) throw new Error(`It can't move any further ${direction < 0 ? "up" : "down"}.`);
    const next = copy(picks);
    [next.nextUps[slot], next.nextUps[target]] = [next.nextUps[target], next.nextUps[slot]];
    return next;
  }

  // Which games count this week, after Next-Up substitutions. `gameInfo(key)` describes a
  // player-game: { status: "pending" | "played" | "dnp", start: Date, points }, where "dnp"
  // means his game is over and he played 0 minutes.
  //
  // Starters who played 0 minutes are handled in the order their games started; each takes
  // the highest Next-Up slot not yet used whose player didn't also play 0 minutes. A Next-Up
  // whose game hasn't been played yet can still be the substitute; if he later plays 0
  // minutes too, recalculating skips him and moves down the list.
  function resolveLineup(picks, gameInfo) {
    const sittingOut = picks.starters.filter(k => gameInfo(k).status === "dnp")
      .sort((a, b) => gameInfo(a).start - gameInfo(b).start);
    const used = new Set();
    const subs = [];
    sittingOut.forEach(out => {
      const slot = picks.nextUps.findIndex((k, i) => k && !used.has(i) && gameInfo(k).status !== "dnp");
      if (slot === -1) { subs.push({ out, in: null, slot: null }); return; }
      used.add(slot);
      subs.push({ out, in: picks.nextUps[slot], slot });
    });
    const counted = picks.starters.filter(k => gameInfo(k).status !== "dnp")
      .concat(subs.filter(s => s.in).map(s => s.in));
    const total = Math.round(counted.reduce((sum, k) => sum + (gameInfo(k).points || 0), 0) * 10) / 10;
    return { counted, subs, total };
  }

  // Projected total for the week: actual points for the games that count and have started
  // (live games count what they've scored so far), plus a projection, such as the player's
  // season average, for each counted game that hasn't tipped off. `gameInfo(key).started`
  // says whether a game has tipped off; `projectionFor(key)` may return null for no projection.
  function projectedTotal(picks, gameInfo, projectionFor) {
    const { counted } = resolveLineup(picks, gameInfo);
    const total = counted.reduce((sum, key) => {
      const info = gameInfo(key);
      return sum + (info.started ? (info.points || 0) : (projectionFor(key) || 0));
    }, 0);
    return Math.round(total * 10) / 10;
  }

  // The best lineup by projection. `options` are the member's player-games, [{ key, projection }];
  // picks that have locked stay exactly where they are, and every open slot is refilled: starters
  // with the highest projections, then the Next-Up slots in order with the next best. Games with
  // no projection are left out.
  function bestLineup(picks, options, isLocked) {
    const lockedStarters = picks.starters.filter(isLocked);
    const lockedSlots = picks.nextUps.map(k => (k && isLocked(k) ? k : null));
    const taken = new Set([...lockedStarters, ...lockedSlots.filter(Boolean)]);
    const ranked = options.filter(o => o.projection !== null && !isLocked(o.key) && !taken.has(o.key))
      .sort((a, b) => b.projection - a.projection).map(o => o.key);
    const openStarters = Math.max(0, MAX_STARTERS - lockedStarters.length);
    const starters = lockedStarters.concat(ranked.slice(0, openStarters));
    const rest = ranked.slice(openStarters);
    const nextUps = lockedSlots.map(k => k || rest.shift() || null);
    return { starters, nextUps };
  }

  const api = { MAX_STARTERS, NEXT_UP_SLOTS, pickKey, emptyPicks, addStarter, removeStarter, addNextUp, removeNextUp, moveNextUp, resolveLineup, projectedTotal, bestLineup };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Picks = api;
})(this);
