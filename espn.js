// Reading games and box scores from ESPN's public college basketball feed.
// The feed is free but unofficial, so every failure becomes a plain-language error.
(function (root) {
  const API = "https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball";
  const DIVISION_ONE = 50; // ESPN's group for all Division I games
  const SEASON = 2027;     // ESPN names a college season after the year it ends (2026-27)

  const pad2 = n => String(n).padStart(2, "0");
  const ymd = d => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

  async function getJson(url) {
    let response;
    try {
      response = await fetch(url);
    } catch {
      throw new Error("Couldn't reach ESPN. Check your internet connection and try again.");
    }
    if (!response.ok) throw new Error(`ESPN answered with an error (${response.status}). Try again in a minute.`);
    return response.json();
  }

  // The games in an ESPN scoreboard response: when, who, and whether they've started or finished.
  function parseGames(scoreboard) {
    return (scoreboard.events || []).map(event => {
      const competition = event.competitions[0];
      return {
        id: event.id,
        start: new Date(event.date),
        state: event.status.type.state,          // "pre", "in" or "post"
        detail: event.status.type.shortDetail,   // e.g. "Final", "2nd 12:31", "11/18 - 9:30 PM EST"
        teams: competition.competitors.map(c => ({
          id: c.team.id, name: c.team.shortDisplayName || c.team.location,
          homeAway: c.homeAway, score: c.score
        }))
      };
    });
  }

  // Every Division I game on one day.
  async function gamesOn(day) {
    return parseGames(await getJson(`${API}/scoreboard?dates=${ymd(day)}&groups=${DIVISION_ONE}&limit=400`));
  }

  // ESPN athlete id -> { min, pts, reb, ast, stl, blk, to, name, position, teamId } for everyone in a
  // game's box score. A player marked "did not play" gets all zeros, so the app treats him as 0 minutes.
  function parseBoxScore(summary) {
    const stats = new Map();
    const teams = (summary.boxscore && summary.boxscore.players) || [];
    teams.forEach(team => (team.statistics || []).forEach(table => {
      const column = name => table.labels.indexOf(name);
      const columns = { min: column("MIN"), pts: column("PTS"), reb: column("REB"), ast: column("AST"),
        stl: column("STL"), blk: column("BLK"), to: column("TO") };
      table.athletes.forEach(a => {
        const line = {};
        for (const [stat, index] of Object.entries(columns)) {
          const value = parseInt(a.stats[index], 10);
          line[stat] = a.didNotPlay || isNaN(value) ? 0 : value;
        }
        line.name = a.athlete.displayName || "";
        line.position = (a.athlete.position && a.athlete.position.abbreviation) || "";
        line.teamId = team.team ? team.team.id : "";
        stats.set(a.athlete.id, line);
      });
    }));
    return stats;
  }

  // A finished game's box score never changes, so it's saved in the browser and not downloaded again.
  // ("boxscore2": saved box scores now include each player's name and team.)
  async function boxScore(gameId, finished) {
    const key = `boxscore2:${gameId}`;
    if (finished) {
      try {
        const saved = localStorage.getItem(key);
        if (saved) return new Map(JSON.parse(saved));
      } catch { /* storage unavailable (e.g. private window): just download it */ }
    }
    const stats = parseBoxScore(await getJson(`${API}/summary?event=${gameId}`));
    if (finished) {
      try { localStorage.setItem(key, JSON.stringify([...stats])); } catch { /* storage full or unavailable */ }
    }
    return stats;
  }

  // Every game a player has played this season, oldest first, as stat lines { min, pts, reb, ast,
  // stl, blk, to } plus the game's date and opponent when ESPN gives them. Games he sat out
  // (0 minutes) are left out.
  function parseGameLog(gameLog) {
    const labels = gameLog.labels || [];
    const column = name => labels.indexOf(name);
    const columns = { min: column("MIN"), pts: column("PTS"), reb: column("REB"), ast: column("AST"),
      stl: column("STL"), blk: column("BLK"), to: column("TO") };
    const regularSeason = (gameLog.seasonTypes || []).flatMap(type => type.categories || []).flatMap(c => c.events || []);
    const games = (gameLog.events || {});
    return regularSeason.map(event => {
      const line = {};
      for (const [stat, index] of Object.entries(columns)) line[stat] = parseInt(event.stats[index], 10) || 0;
      const meta = games[event.eventId];
      if (meta) {
        line.date = meta.gameDate;
        line.opponent = `${meta.atVs === "@" ? "at" : "vs"} ${(meta.opponent && meta.opponent.abbreviation) || ""}`;
      }
      return line;
    }).filter(line => line.min > 0)
      .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  }

  // A player's game log for this season only (without the season, ESPN sends last season's
  // games for a player who hasn't played yet). Saved in the browser for the rest of the day.
  async function gameLog(espnId) {
    const key = `gamelog2:${SEASON}:${espnId}:${ymd(new Date())}`; // "gamelog2": now with dates and opponents
    try {
      const saved = localStorage.getItem(key);
      if (saved) return JSON.parse(saved);
    } catch { /* storage unavailable: just download it */ }
    const lines = parseGameLog(await getJson(
      `https://site.web.api.espn.com/apis/common/v3/sports/basketball/mens-college-basketball/athletes/${espnId}/gamelog?season=${SEASON}`));
    try { localStorage.setItem(key, JSON.stringify(lines)); } catch { /* storage full or unavailable */ }
    return lines;
  }

  const api = { parseGames, parseBoxScore, gamesOn, boxScore, parseGameLog, gameLog };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Espn = api;
})(this);
