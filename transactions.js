// Roster changes after the draft: trades and free-agent pickups (each with a drop), kept as a dated list
// of transactions. A member's current roster is the drafted roster with every accepted
// transaction applied in order. Shared by the app and the tests. Changes throw an Error whose
// message can be shown as is.
(function (root) {
  // League rule: pickups are open every other Sunday from 11:00 to 11:59 PM, starting Nov 29, 2026;
  // each member may make up to 3 that night, and every pickup comes with a drop.
  const FIRST_PICKUP_NIGHT = new Date(2026, 10, 29, 23, 0);
  const PICKUP_EVERY_DAYS = 14;
  const PICKUP_WINDOW_MINUTES = 60;
  const MAX_PICKUPS_PER_NIGHT = 3;

  // The pickup window that is open at `now`, or else the next one: { start, end, open }.
  // Windows are counted by calendar date so daylight-saving changes don't move them off 11 PM.
  function pickupWindow(now = new Date()) {
    for (let i = 0; ; i++) {
      const start = new Date(FIRST_PICKUP_NIGHT.getFullYear(), FIRST_PICKUP_NIGHT.getMonth(),
        FIRST_PICKUP_NIGHT.getDate() + i * PICKUP_EVERY_DAYS, 23, 0);
      const end = new Date(start.getTime() + PICKUP_WINDOW_MINUTES * 60000);
      if (now < end) return { start, end, open: now >= start };
    }
  }

  // The rosters after applying accepted transactions in order.
  // `members` is [{ name, players: [{ espnId, ... }] }]; returns the same shape, as copies.
  function currentRosters(members, transactions) {
    const rosters = members.map(m => ({ ...m, players: [...m.players] }));
    const byName = name => rosters.find(m => m.name === name);
    transactions.filter(t => t.status === "accepted").forEach(t => {
      if (t.type === "trade") {
        const from = byName(t.from), to = byName(t.to);
        const give = from.players.filter(p => t.give.includes(p.espnId));
        const get = to.players.filter(p => t.get.includes(p.espnId));
        from.players = from.players.filter(p => !t.give.includes(p.espnId)).concat(get);
        to.players = to.players.filter(p => !t.get.includes(p.espnId)).concat(give);
      } else if (t.type === "pickup") {
        const m = byName(t.member);
        m.players = m.players.filter(p => p.espnId !== t.drop).concat({ ...t.add });
      }
    });
    return rosters;
  }

  const owns = (rosters, name, espnId) => rosters.find(m => m.name === name).players.some(p => p.espnId === espnId);

  // How many pickups a member has made in a window.
  const pickupsIn = (transactions, member, window) => transactions.filter(t => t.type === "pickup" && t.member === member &&
    new Date(t.at) >= window.start && new Date(t.at) < window.end).length;

  // A free-agent pickup: `member` adds `add` ({ espnId, name, teamId, team }) and drops one of his players.
  function pickUp(members, transactions, { member, add, drop }, now = new Date()) {
    const window = pickupWindow(now);
    if (!window.open) throw new Error("Pickups are only open every other Sunday, 11:00 to 11:59 PM.");
    const rosters = currentRosters(members, transactions);
    if (rosters.some(m => m.players.some(p => p.espnId === add.espnId))) throw new Error(`${add.name} is already on a roster.`);
    if (!drop) throw new Error("Choose a player to drop: rosters stay at 25.");
    if (!owns(rosters, member, drop)) throw new Error(`${member} doesn't have the player chosen to drop.`);
    if (pickupsIn(transactions, member, window) >= MAX_PICKUPS_PER_NIGHT) {
      throw new Error(`${member} has used all ${MAX_PICKUPS_PER_NIGHT} pickups for tonight.`);
    }
    const id = `p${now.getTime()}${Math.random().toString(36).slice(2, 6)}`;
    return transactions.concat({ id, type: "pickup", status: "accepted", member, add: { ...add }, drop, at: now.toISOString() });
  }

  // A new trade proposal: `from` gives `give` (ESPN ids) to `to` for `get`.
  function proposeTrade(members, transactions, { from, to, give, get }, now = new Date()) {
    if (from === to) throw new Error("Pick another member to trade with.");
    if (!give.length || !get.length) throw new Error("A trade needs at least one player from each side.");
    const rosters = currentRosters(members, transactions);
    if (!give.every(id => owns(rosters, from, id))) throw new Error(`${from} no longer has every player offered.`);
    if (!get.every(id => owns(rosters, to, id))) throw new Error(`${to} no longer has every player asked for.`);
    const id = `t${now.getTime()}${Math.random().toString(36).slice(2, 6)}`;
    return transactions.concat({ id, type: "trade", status: "proposed", from, to, give: [...give], get: [...get], proposedAt: now.toISOString() });
  }

  // The member a trade was offered to accepts or declines it; the one who proposed it can cancel it.
  // A trade can only be accepted while both sides still have the players in it.
  function respondToTrade(members, transactions, tradeId, response, now = new Date()) {
    const trade = transactions.find(t => t.id === tradeId);
    if (!trade || trade.status !== "proposed") throw new Error("That trade isn't waiting for an answer anymore.");
    if (response === "accepted") {
      const rosters = currentRosters(members, transactions);
      const stillValid = trade.give.every(id => owns(rosters, trade.from, id)) && trade.get.every(id => owns(rosters, trade.to, id));
      if (!stillValid) throw new Error("One of the players in this trade has already moved, so it can't go through. Decline it instead.");
    }
    if (!["accepted", "declined", "cancelled"].includes(response)) throw new Error(`Unknown response: ${response}`);
    return transactions.map(t => (t.id === tradeId ? { ...t, status: response, decidedAt: now.toISOString() } : t));
  }

  const api = { MAX_PICKUPS_PER_NIGHT, pickupWindow, pickupsIn, currentRosters, proposeTrade, respondToTrade, pickUp };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Transactions = api;
})(this);
