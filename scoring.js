// The league's math, shared by the app (index.html) and the tests (tests.html).
// Kept free of page code so the tests can check it directly.
(function (root) {
  // Week 1 starts on the Monday the college season opened (local time).
  const SEASON_START = new Date(2026, 10, 2);
  const DAY_MS = 86400000;

  // Fantasy points for each stat, and the one bonus a game can earn.
  const POINTS_PER = { pts: 1, reb: 1.2, ast: 1.5, stl: 2.5, blk: 2.5, to: -2 };
  const DOUBLE_DOUBLE_BONUS = 5;
  const TRIPLE_DOUBLE_BONUS = 20;
  const BONUS_STATS = ["pts", "reb", "ast", "stl", "blk"];

  // "TD", "DD", or null: how many of points, rebounds, assists, steals and blocks reached 10.
  function bonusFor(stats) {
    const tens = BONUS_STATS.filter(k => (stats[k] || 0) >= 10).length;
    return tens >= 3 ? "TD" : tens === 2 ? "DD" : null;
  }

  // Fantasy points for one player's game, rounded to a tenth (so 7 rebounds is 8.4, not 8.399999).
  function fantasyPoints(stats) {
    let total = 0;
    for (const [stat, worth] of Object.entries(POINTS_PER)) total += (stats[stat] || 0) * worth;
    const bonus = bonusFor(stats);
    if (bonus === "TD") total += TRIPLE_DOUBLE_BONUS;
    else if (bonus === "DD") total += DOUBLE_DOUBLE_BONUS;
    return Math.round(total * 10) / 10;
  }

  const midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());

  // League week (Monday to Sunday) that a date falls in; 1 is the first week of the season.
  // Days are counted by calendar date so daylight-saving changes don't shift a week.
  function weekNumber(date) {
    const days = Math.round((midnight(date) - SEASON_START) / DAY_MS);
    return Math.max(1, Math.floor(days / 7) + 1);
  }

  // The seven days (local midnights, Monday first) of a league week.
  function weekDays(week) {
    return Array.from({ length: 7 }, (_, i) =>
      new Date(SEASON_START.getFullYear(), SEASON_START.getMonth(), SEASON_START.getDate() + (week - 1) * 7 + i));
  }

  // Places for one week, from { member: points }: most points gets 1, second gets 2, and so on.
  // Members who tie share the average of the places they cover (two tied for 1st each get 1.5).
  function weeklyRanks(totals) {
    const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    const ranks = {};
    for (let first = 0; first < sorted.length;) {
      let last = first;
      while (last + 1 < sorted.length && sorted[last + 1][1] === sorted[first][1]) last++;
      for (let i = first; i <= last; i++) ranks[sorted[i][0]] = (first + last) / 2 + 1;
      first = last + 1;
    }
    return ranks;
  }

  // Season standings from finished weeks ([{ week, totals }]): the lowest total of weekly
  // places wins, and more total fantasy points breaks a tie.
  function standings(weeks) {
    const rows = new Map();
    weeks.forEach(({ totals }) => {
      const ranks = weeklyRanks(totals);
      for (const [member, points] of Object.entries(totals)) {
        const row = rows.get(member) || { member, rankPoints: 0, fantasyPoints: 0, weeks: 0 };
        row.rankPoints += ranks[member];
        row.fantasyPoints = Math.round((row.fantasyPoints + points) * 10) / 10;
        row.weeks += 1;
        rows.set(member, row);
      }
    });
    return [...rows.values()].sort((a, b) => a.rankPoints - b.rankPoints || b.fantasyPoints - a.fantasyPoints);
  }

  // Average fantasy points per game played, or null before his first game.
  function seasonAverage(lines) {
    if (!lines.length) return null;
    return Math.round(lines.reduce((sum, line) => sum + fantasyPoints(line), 0) / lines.length * 10) / 10;
  }

  // Every player's season so far, added up from box scores (each a Map of athlete id -> stat line
  // with name and teamId). Games with 0 minutes don't count as games played.
  function seasonTotals(boxScores) {
    const totals = new Map();
    boxScores.forEach(box => box.forEach((line, espnId) => {
      if (line.min <= 0) return;
      const row = totals.get(espnId) || { espnId, name: line.name, position: line.position, teamId: line.teamId, games: 0, fantasyPoints: 0, points: 0 };
      row.games += 1;
      row.fantasyPoints = Math.round((row.fantasyPoints + fantasyPoints(line)) * 10) / 10;
      row.points += line.pts;
      totals.set(espnId, row);
    }));
    return totals;
  }

  // A week's awards from every played game of every member's rostered players:
  // entries are [{ member, key, points, counted, bonus }] (bonus is "DD", "TD" or null).
  //   gameOfWeek: the highest-scoring game that counted for anyone (or null)
  //   bench:      member -> his best game that didn't count (or null)
  //   bonuses:    member -> { DD, TD } among games that counted
  function weeklyAwards(entries, members) {
    const best = list => list.reduce((top, e) => (!top || e.points > top.points ? e : top), null);
    const awards = { gameOfWeek: best(entries.filter(e => e.counted)), bench: {}, bonuses: {} };
    members.forEach(member => {
      const mine = entries.filter(e => e.member === member);
      awards.bench[member] = best(mine.filter(e => !e.counted));
      awards.bonuses[member] = {
        DD: mine.filter(e => e.counted && e.bonus === "DD").length,
        TD: mine.filter(e => e.counted && e.bonus === "TD").length
      };
    });
    return awards;
  }

  // Recent form from a player's games (oldest first): his last 3 games against the ones before.
  // "hot" when the last 3 average at least 30% and 8 fantasy points more than his earlier games,
  // "cold" when that much less; null otherwise, or with fewer than 2 earlier games to compare.
  // (30% and 8 points tags about 1 player in 6; 20% and 5 tagged a third of the league.)
  const RECENT_GAMES = 3;
  function formTrend(lines) {
    if (lines.length < RECENT_GAMES + 2) return { trend: null, recent: null, earlier: null };
    const avg = list => list.reduce((sum, l) => sum + fantasyPoints(l), 0) / list.length;
    const recent = avg(lines.slice(-RECENT_GAMES)), earlier = avg(lines.slice(0, -RECENT_GAMES));
    const round = n => Math.round(n * 10) / 10;
    const trend = recent >= earlier * 1.3 && recent - earlier >= 8 ? "hot"
      : recent <= earlier * 0.7 && earlier - recent >= 8 ? "cold" : null;
    return { trend, recent: round(recent), earlier: round(earlier) };
  }

  const api = { POINTS_PER, bonusFor, fantasyPoints, weekNumber, weekDays, weeklyRanks, standings, seasonAverage, seasonTotals, weeklyAwards, formTrend };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Scoring = api;
})(this);
