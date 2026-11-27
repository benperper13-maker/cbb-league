// The league app: loads each week's games from ESPN, shows players, picks, projections,
// standings and the weekly log. League math lives in scoring.js and picks.js.
(function () {
  const { fantasyPoints, bonusFor, weekNumber, weekDays, weeklyRanks, standings, seasonAverage, seasonTotals, formTrend } = window.Scoring;
  const CURRENT_WEEK = weekNumber(new Date());
  const LIVE_REFRESH_MS = 60000;   // while a game is live, box scores refresh this often
  const MEMBER_COLORS = ["#FF7A1A", "#4D95FF", "#2FD17C", "#C77DFF"];

  let rosters = null;              // { teams: id -> { abbr, color, altColor }, members: [{ name, players }] }
  let week = CURRENT_WEEK;
  let memberIndex = 0;
  let view = "players";            // "players", "lineup", "standings", "log" or "moves"
  let movesTab = "freeAgents";     // within Moves: "freeAgents", "trades" or "history"
  let draftRosters = null;         // the rosters as drafted (data/rosters.json); trades are applied on top
  // The shown week's games: { gamesByTeam: team id -> games, gamesById, statsByGame: game id -> Map(athlete id -> stat line) }
  let current = { gamesByTeam: new Map(), gamesById: new Map(), statsByGame: new Map() };
  const finishedWeeks = new Map(); // week -> its games, kept because a finished week never changes
  const averages = new Map();      // ESPN athlete id -> { average, games, form }, or { error: true }
  let sortBy = "draft";            // "draft" or "average"
  let openOnly = false;            // Players view shows only games that can still be picked
  let loadId = 0;                  // ignores a slow load that a newer week's load replaced
  let standingsLoad = 0;           // the same, for the season standings
  let refreshTimer = null;
  let seasonPlayers = null;        // everyone at a league school who has played: [{ espnId, name, position, teamId, games, fantasyPoints, points }]
  let freeAgentsLoad = 0;
  let tradePartner = null;         // the member picked in "Trade with"
  let pickingUp = null;            // ESPN id of the free agent whose drop choice is open          // ignores a slow season total that a newer one replaced
  let faShown = 50;                // how many free agents are listed before "Show more"
  const FA_PAGE = 50;
  const FA_MIN_GAMES = 3;           // per-game sort lists players with fewer games last

  // Picks and moves live in the shared league database (firebase-db.js). A save shows right away;
  // if the database refuses it, the message says so and the live copy puts things back.
  let LeagueDB = null;
  const saveFailed = err => setActionMessage(`Couldn't save to the league: ${err.message || err}. Check your connection and try again.`, true);
  const picksStore = {
    // A pick of a player the member no longer has (after a trade or drop) stops counting unless
    // his game has already started; picks made before a move still count for whoever made them.
    load(wk, member) {
      const saved = LeagueDB.picksFor(wk, member);
      if (!saved) return Picks.emptyPicks();
      const roster = rosters.members.find(m => m.name === member);
      const owns = key => roster.players.some(p => p.espnId === key.split(":")[1]);
      const keep = key => !key || owns(key) || hasStarted(wk, key);
      return { starters: saved.starters.filter(keep), nextUps: saved.nextUps.map(k => (keep(k) ? k : null)) };
    },
    save(wk, member, picks) {
      LeagueDB.savePicks(wk, member, picks).catch(saveFailed);
    }
  };
  const transactionsStore = {
    load: () => LeagueDB.state.transactions,
    save(next) { LeagueDB.saveTransactions(next).catch(saveFailed); }
  };
  let transactions = [];

  // Whether a pick's game has started: every game in a past week has, none in a future week has,
  // and this week's games are checked when this week is on screen.
  function hasStarted(wk, key) {
    if (wk < CURRENT_WEEK) return true;
    if (wk > CURRENT_WEEK) return false;
    if (week !== CURRENT_WEEK) return true;
    const game = current.gamesById.get(key.split(":")[0]);
    return !game || game.state !== "pre" || game.start <= new Date();
  }

  // The member this Google account claimed; only their own team can be changed.
  const me = () => LeagueDB.state.myMember;
  const canEdit = () => member().name === me();

  // The current rosters: the draft with every accepted trade applied.
  function applyTransactions() {
    rosters.members = Transactions.currentRosters(draftRosters.members, transactions);
  }
  // Any player who was ever on a roster (drafted or picked up), for naming players in trades and history.
  const anyPlayer = espnId => draftRosters.members.flatMap(m => m.players)
    .concat(transactions.filter(t => t.type === "pickup").map(t => t.add)).find(p => p.espnId === espnId);

  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtDay = d => d.toLocaleDateString([], { weekday: "short", month: "numeric", day: "numeric" });
  const fmtTime = d => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const fmtPoints = n => n.toFixed(1);
  const fmtRank = r => (Number.isInteger(r) ? String(r) : r.toFixed(1));
  // 1 -> "1st"; a shared place like 1.5 -> "T-1st".
  const ordinal = r => Number.isInteger(r)
    ? `${r}${["th", "st", "nd", "rd"][(r % 100 > 10 && r % 100 < 14) || r % 10 > 3 ? 0 : r % 10]}`
    : `T-${ordinal(Math.floor(r))}`;
  const member = () => rosters.members[memberIndex];
  const memberNames = () => rosters.members.map(m => m.name);
  const currentPicks = () => picksStore.load(week, member().name);

  // A player-game locks once its game has started (or its start time has passed).
  function isLocked(key) {
    const game = current.gamesById.get(key.split(":")[0]);
    return !game || game.state !== "pre" || game.start <= new Date();
  }

  function setStatus(text, isError) {
    const el = $("status");
    el.textContent = text;
    el.className = "status" + (isError ? " error" : "");
    el.hidden = !text;
  }
  function setActionMessage(text, isError) {
    const el = $("actionMessage");
    el.textContent = text;
    el.className = "toast" + (isError ? " error" : "");
    el.hidden = !text;
  }

  // ---------- Loading a week ----------
  // Each day's scoreboard, then the box score of every started game that involves a rostered team.
  // If some of ESPN's answers don't arrive, the rest still shows: the week's data lists what's
  // missing ({ days, boxScores }), and a week with anything missing isn't kept as finished.
  async function fetchWeek(wk) {
    if (finishedWeeks.has(wk)) return finishedWeeks.get(wk);
    const leagueTeams = new Set(rosters.members.flatMap(m => m.players.map(p => p.teamId)));
    const dailyResults = await Promise.allSettled(weekDays(wk).map(day => Espn.gamesOn(day)));
    const failedDays = dailyResults.filter(r => r.status === "rejected");
    if (failedDays.length === dailyResults.length) throw failedDays[0].reason; // nothing arrived at all
    const games = dailyResults.filter(r => r.status === "fulfilled").flatMap(r => r.value).filter(g => g.teams.some(t => leagueTeams.has(t.id)));
    const gamesByTeam = new Map();
    games.forEach(g => g.teams.forEach(t => {
      if (!gamesByTeam.has(t.id)) gamesByTeam.set(t.id, []);
      gamesByTeam.get(t.id).push(g);
    }));
    const started = games.filter(g => g.state !== "pre");
    const boxResults = await Promise.allSettled(started.map(g => Espn.boxScore(g.id, g.state === "post")));
    const statsByGame = new Map();
    boxResults.forEach((r, i) => { if (r.status === "fulfilled") statsByGame.set(started[i].id, r.value); });
    const missing = { days: failedDays.length, boxScores: boxResults.filter(r => r.status === "rejected").length };
    const data = { gamesByTeam, gamesById: new Map(games.map(g => [g.id, g])), statsByGame, missing };
    if (wk < CURRENT_WEEK && games.every(g => g.state === "post") && !missing.days && !missing.boxScores) finishedWeeks.set(wk, data);
    return data;
  }

  // A player's stat line in a game: { line } (undefined if he isn't in the box score), or
  // { missing: true } when the game's box score didn't load, so "didn't play" and "don't know"
  // are never mixed up.
  function statLine(data, game, espnId) {
    if (game.state === "pre") return { line: undefined };
    const box = data.statsByGame.get(game.id);
    return box ? { line: box.get(espnId) } : { missing: true };
  }

  // Loads the shown week. A refresh keeps what's on screen until the new data arrives;
  // switching weeks clears it first.
  async function loadWeek(refreshing = false) {
    const thisLoad = ++loadId;
    clearTimeout(refreshTimer);
    renderWeekBar();
    if (!refreshing) {
      setStatus("Loading the week's games and box scores from ESPN…");
      setActionMessage("");
      ["players", "lineup", "standings", "log"].forEach(id => { $(id).innerHTML = ""; });
      $("scoreCard").hidden = true;
    }
    $("updatedAt").textContent = "Updating…";
    $("refreshBtn").classList.add("spinning");
    try {
      const data = await fetchWeek(week);
      if (thisLoad !== loadId) return;
      current = data;
      const { days, boxScores } = data.missing || {};
      setStatus(days || boxScores
        ? `Some of ESPN's data didn't load (${[days && `${days} day${days === 1 ? "" : "s"} of games`, boxScores && `${boxScores} box score${boxScores === 1 ? "" : "s"}`].filter(Boolean).join(", ")}). Everything else is up to date. Tap ⟳ to try again.`
        : "");
      render();
      checkAlerts();
      $("updatedAt").textContent = `Updated ${fmtTime(new Date())}`;
      $("refreshBtn").classList.remove("spinning");
      scheduleLiveRefresh();
    } catch (err) {
      if (thisLoad !== loadId) return;
      $("updatedAt").textContent = "";
      $("refreshBtn").classList.remove("spinning");
      setStatus(`Couldn't ${refreshing ? "refresh" : "load"} the week: ${err.message}`, true);
    }
  }

  // While any game is live (or should have tipped off), refresh every minute.
  function scheduleLiveRefresh() {
    const now = new Date();
    const live = [...current.gamesById.values()].some(g => g.state === "in" || (g.state === "pre" && g.start <= now));
    if (live) refreshTimer = setTimeout(() => loadWeek(true), LIVE_REFRESH_MS);
  }

  // Season averages for every rostered player, six downloads at a time; they're the projections.
  async function loadAverages() {
    const queue = rosters.members.flatMap(m => m.players).filter(p => !averages.has(p.espnId));
    async function worker() {
      while (queue.length) {
        const player = queue.shift();
        try {
          const lines = await Espn.gameLog(player.espnId);
          averages.set(player.espnId, { average: seasonAverage(lines), games: lines.length, form: formTrend(lines) });
        } catch {
          averages.set(player.espnId, { error: true });
        }
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker));
    if (current.gamesById.size) render();
  }

  // ---------- Players, games and points ----------
  // The player and game behind a pick key, in a week's data. A pick stays with the member who
  // made it even after a trade, so the player is looked up across the whole league.
  function lookup(key, data = current, memberName = member().name) {
    const [gameId, espnId] = key.split(":");
    const own = rosters.members.find(m => m.name === memberName).players.find(p => p.espnId === espnId);
    const anywhere = own || rosters.members.flatMap(m => m.players).find(p => p.espnId === espnId);
    return { player: anywhere, game: data.gamesById.get(gameId), tradedAway: !own && !!anywhere };
  }

  // Points a player-game has earned so far (0 if it hasn't started or he didn't play).
  function pointsSoFar(player, game, data = current) {
    const { line } = statLine(data, game, player.espnId);
    return line && line.min > 0 ? fantasyPoints(line) : 0;
  }

  // A player-game's status for Next-Up substitutions and projections.
  function gameInfo(key, data = current) {
    const { player, game } = lookup(key, data);
    if (!player || !game) return { status: "pending", started: false, start: new Date(8.64e15), points: 0 };
    const { line, missing } = statLine(data, game, player.espnId);
    // Without the box score we can't tell whether he played, so he's never treated as a sit-out.
    const status = game.state !== "post" || missing ? "pending" : line && line.min > 0 ? "played" : "dnp";
    return { status, started: game.state !== "pre", start: game.start, points: pointsSoFar(player, game, data) };
  }

  // A player's projection for a game he hasn't played: his season average (null before his first game).
  const projectionOf = espnId => { const a = averages.get(espnId); return a && !a.error ? a.average : null; };
  const projectionFor = key => projectionOf(key.split(":")[1]);

  // A member's week: points so far and projected total, both after Next-Up subs.
  function weekScore(wk, name, data) {
    const picks = picksStore.load(wk, name);
    const info = k => gameInfo(k, data);
    return { result: Picks.resolveLineup(picks, info), projected: Picks.projectedTotal(picks, info, projectionFor), picks };
  }

  // Team badge colors from ESPN, with black or white text, whichever reads better on the color.
  function badge(teamId) {
    const team = (rosters.teams || {})[teamId] || {};
    const hex = team.color || "555555";
    const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.25;
    return `<span class="badge" style="background:#${esc(hex)};color:${light ? "#0B0E13" : "#FFFFFF"}">${esc(team.abbr || "")}</span>`;
  }

  // "vs Duke" or "at Duke", from the player's side.
  function opponentText(player, game) {
    const opponent = game.teams.find(t => t.id !== player.teamId) || game.teams[0];
    return `${opponent.homeAway === "home" ? "at" : "vs"} ${esc(opponent.name)}`;
  }
  const statLineText = line =>
    `${line.min} min · ${line.pts} pts, ${line.reb} reb, ${line.ast} ast, ${line.stl} stl, ${line.blk} blk, ${line.to} to`;

  // Start / Next-Up buttons for a game, or what it's picked as once it has locked.
  function pickControls(key) {
    const picks = currentPicks();
    const slot = picks.nextUps.indexOf(key);
    const starting = picks.starters.includes(key);
    if (isLocked(key) || !canEdit()) {
      const tag = starting ? (isLocked(key) ? "Started" : "Starting") : slot >= 0 ? `Next-Up #${slot + 1}` : "";
      return tag ? `<div class="pick-row"><span class="pick-tag locked">${isLocked(key) ? "🔒 " : ""}${tag}</span></div>` : "";
    }
    if (starting) return `<div class="pick-row"><span class="pick-tag">✓ Starting</span>` +
      `<button type="button" class="pick-btn" data-action="removeStarter" data-key="${key}">Remove</button></div>`;
    if (slot >= 0) return `<div class="pick-row"><span class="pick-tag">Next-Up #${slot + 1}</span>` +
      `<button type="button" class="pick-btn" data-action="removeNextUp" data-slot="${slot}">Remove</button></div>`;
    return `<div class="pick-row"><button type="button" class="pick-btn start" data-action="addStarter" data-key="${key}">Start</button>` +
      `<button type="button" class="pick-btn next" data-action="addNextUp" data-key="${key}">Next-Up</button></div>`;
  }

  // One game for one player: when and who, then his stat line and points (or his projection, or
  // why there are none), then pick controls.
  function gameRow(player, game) {
    const key = Picks.pickKey(game.id, player.espnId);
    const picks = currentPicks();
    const picked = picks.starters.includes(key) || picks.nextUps.includes(key) ? " picked" : "";
    const vs = opponentText(player, game);
    const controls = pickControls(key);
    if (game.state === "pre") {
      const projection = projectionOf(player.espnId);
      return `<li class="game${picked}"><span class="game-when">${fmtDay(game.start)} ${fmtTime(game.start)} · ${vs}</span>` +
        `<span class="game-line">Not played yet</span>` +
        `<span class="game-points proj">${projection === null ? "—" : fmtPoints(projection)}<small>Proj</small></span>${controls}</li>`;
    }
    const { line, missing } = statLine(current, game, player.espnId);
    const live = game.state === "in";
    const when = `${fmtDay(game.start)} · ${vs} · ${live ? esc(game.detail) : "Final"}`;
    if (missing) {
      return `<li class="game${picked}"><span class="game-when">${when}</span>` +
        `<span class="game-line">ESPN's box score didn't load. Tap ⟳ to try again.</span><span class="game-points"><small>?</small></span>${controls}</li>`;
    }
    if (!line || line.min === 0) {
      const note = live ? "Hasn't played yet in this game" : "0 minutes: didn't play";
      return `<li class="game ${live ? "live" : "sat"}${picked}"><span class="game-when">${when}</span>` +
        `<span class="game-line">${note}</span><span class="game-points">${live ? "<small>—</small>" : "0 min"}</span>${controls}</li>`;
    }
    const bonus = bonusFor(line);
    return `<li class="game${live ? " live" : ""}${picked}"><span class="game-when">${when}</span>` +
      `<span class="game-line">${statLineText(line)}${bonus ? `<span class="bonus">${bonus}</span>` : ""}</span>` +
      `<span class="game-points">${fmtPoints(fantasyPoints(line))}<small>${live ? "So far" : "Pts"}</small></span>${controls}</li>`;
  }

  // 🔥 / 🧊 when a player's last 3 games are well above or below his earlier ones.
  function formTag(form) {
    if (!form || !form.trend) return "";
    const hot = form.trend === "hot";
    return `<span class="form-tag ${form.trend}" title="Last 3 games: ${fmtPoints(form.recent)} per game, ${fmtPoints(form.earlier)} before">` +
      `${hot ? "🔥 Hot" : "🧊 Cold"} · ${fmtPoints(form.recent)} last 3</span>`;
  }

  // The top of a player card: team badge, name and team, season average.
  function playerHead(player, extra = "", side = "") {
    const a = averages.get(player.espnId);
    const avg = !a ? "…" : a.error ? "?" : a.average === null ? "—" : fmtPoints(a.average);
    const avgTitle = a && !a.error && a.average !== null ? `${a.games} game${a.games === 1 ? "" : "s"} this season`
      : a && a.average === null ? "No games played yet this season" : "Season average";
    return `<div class="player-head">${badge(player.teamId)}<div class="player-info" data-profile="${player.espnId}" role="button" tabindex="0" aria-label="Open ${esc(player.name)}'s profile"><div class="player-name">${esc(player.name)} <span class="more" aria-hidden="true">›</span></div>` +
      `<div class="player-team">${esc(player.team)}${extra}</div>${formTag(a && a.form)}</div>` +
      `<div class="player-side"><span class="avg" title="${avgTitle}">AVG<strong>${avg}</strong></span>${side}</div></div>`;
  }

  // ---------- The header parts ----------
  function renderWeekBar() {
    const days = weekDays(week);
    const tag = week === CURRENT_WEEK ? "This week" : week === CURRENT_WEEK + 1 ? "Next week" : "";
    $("weekName").textContent = `Week ${week}`;
    $("weekDates").innerHTML = `${fmtDay(days[0])} – ${fmtDay(days[6])}${tag ? ` · <span class="week-tag">${tag}</span>` : ""}`;
    $("prevWeek").disabled = week <= 1;
    $("nextWeek").disabled = week > CURRENT_WEEK; // one week ahead, to set next week's lineup
  }

  function renderTabs() {
    $("memberTabs").innerHTML = rosters.members.map((m, i) =>
      `<button type="button" class="member-chip" role="tab" aria-selected="${i === memberIndex}" data-index="${i}">` +
      `<span class="avatar" style="background:${MEMBER_COLORS[i % MEMBER_COLORS.length]}" aria-hidden="true">${esc(m.name[0])}</span>${esc(m.name)}</button>`).join("");
    document.querySelectorAll("#viewTabs button").forEach(b => {
      if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    });
  }

  // The selected member's week: points so far, projected total, projected place, pick counts.
  function renderScoreCard() {
    const scores = Object.fromEntries(memberNames().map(name => [name, weekScore(week, name, current)]));
    const mine = scores[member().name];
    const finished = week < CURRENT_WEEK;
    const places = weeklyRanks(Object.fromEntries(memberNames().map(n => [n, finished ? scores[n].result.total : scores[n].projected])));
    const anyPicks = memberNames().some(n => scores[n].picks.starters.length);
    const place = places[member().name];
    const nextUps = mine.picks.nextUps.filter(Boolean).length;
    const share = mine.projected > 0 ? Math.min(100, (mine.result.total / mine.projected) * 100) : 0;
    $("scoreCard").innerHTML =
      `<div><div class="score-name">${esc(member().name)} · Week ${week}</div>` +
      `<div class="score-points">${fmtPoints(mine.result.total)}<small>${finished ? "final" : "pts so far"}</small></div></div>` +
      `<div class="score-place"><strong>${anyPicks ? ordinal(place) : "—"}</strong><span>${finished ? "Place" : "Proj. place"}</span></div>` +
      `<div class="bar" aria-hidden="true"><i style="width:${share.toFixed(0)}%"></i></div>` +
      `<div class="score-meta"><span>Projected <strong>${fmtPoints(mine.projected)}</strong></span>` +
      `<span>Starters <strong>${mine.picks.starters.length}/${Picks.MAX_STARTERS}</strong> · Next-Up <strong>${nextUps}/${Picks.NEXT_UP_SLOTS}</strong></span></div>` +
      lineupReminder(mine.picks);
    $("scoreCard").hidden = false;
  }

  // One line on your own score card while you still have starter spots open and games left to
  // pick: how many of each, and when the next one tips off (and locks).
  function lineupReminder(picks) {
    if (!canEdit() || week < CURRENT_WEEK) return "";
    const open = member().players.flatMap(player => (current.gamesByTeam.get(player.teamId) || [])
      .filter(game => !isLocked(Picks.pickKey(game.id, player.espnId)))
      .map(game => ({ key: Picks.pickKey(game.id, player.espnId), start: game.start })))
      .filter(g => !picks.starters.includes(g.key) && !picks.nextUps.includes(g.key))
      .sort((a, b) => a.start - b.start);
    const spots = Picks.MAX_STARTERS - picks.starters.length;
    if (!spots || !open.length) return "";
    return `<p class="reminder">⏰ <strong>${spots}</strong> starter spot${spots === 1 ? "" : "s"} open · ` +
      `<strong>${open.length}</strong> game${open.length === 1 ? "" : "s"} left to pick · next tip-off ${fmtDay(open[0].start)} ${fmtTime(open[0].start)}</p>`;
  }

  // ---------- Players ----------
  function renderPlayers() {
    const averageOf = p => (averages.get(p.espnId) || {}).average ?? -Infinity;
    const players = member().players.slice();
    if (sortBy === "average") players.sort((a, b) => averageOf(b) - averageOf(a));
    const cards = players.map(player => {
      // The summary covers his whole week; the filter only hides games that can't be picked anymore.
      const games = (current.gamesByTeam.get(player.teamId) || []).slice().sort((a, b) => a.start - b.start);
      const shown = games.filter(g => !openOnly || !isLocked(Picks.pickKey(g.id, player.espnId)));
      if (openOnly && !shown.length) return "";
      const weekTotal = games.reduce((sum, g) => sum + pointsSoFar(player, g), 0);
      const anyStarted = games.some(g => g.state !== "pre");
      const summary = !games.length ? "No games"
        : `${games.length} game${games.length === 1 ? "" : "s"}` + (anyStarted ? ` · ${fmtPoints(weekTotal)} pts` : "");
      return `<li class="card">${playerHead(player, "", `<div class="player-week">${summary}</div>`)}` +
        (shown.length ? `<ul class="games">${shown.map(g => gameRow(player, g)).join("")}</ul>`
          : `<p class="no-games">No games this week.</p>`) + `</li>`;
    }).filter(Boolean);
    $("players").innerHTML = cards.length ? cards.join("")
      : `<li class="empty">No games left to pick this week. Uncheck "Only games open to pick" to see every game.</li>`;
  }

  // ---------- Lineup ----------
  // A picked player-game as a card: an optional heading (like a Next-Up's number), the player, his game,
  // optional buttons, and an optional note (like a substitution).
  function pickCard(key, heading, buttons = "", note = null) {
    const { player, game, tradedAway } = lookup(key);
    if (!player || !game) return `<li class="card empty-slot"><div class="slot-head">${heading}<span class="empty">A player or game that's no longer in the league</span>${buttons}</div></li>`;
    const traded = tradedAway ? ` · <span class="traded">Traded away</span>` : "";
    const noteHtml = note ? `<p class="sub-note${note.in ? " in" : ""}">${esc(note.text)}</p>` : "";
    return `<li class="card">${heading || buttons ? `<div class="slot-head">${heading}${buttons}</div>` : ""}` +
      `${playerHead(player, traded)}${noteHtml}<ul class="games">${gameRow(player, game)}</ul></li>`;
  }

  function renderLineup() {
    const picks = currentPicks();
    const starters = picks.starters.map(k => lookup(k)).filter(s => s.game)
      .sort((a, b) => a.game.start - b.game.start)
      .map(s => Picks.pickKey(s.game.id, s.player.espnId));
    const result = Picks.resolveLineup(picks, k => gameInfo(k));
    const subFor = new Map(result.subs.map(sub => [sub.out, sub]));
    const subbingIn = new Map(result.subs.filter(sub => sub.in).map(sub => [sub.in, sub]));
    const nameOf = key => (lookup(key).player || { name: "a player" }).name;
    const starterNote = key => {
      const sub = subFor.get(key);
      if (!sub) return null;
      return { text: sub.in ? `Sat out → replaced by Next-Up #${sub.slot + 1}, ${nameOf(sub.in)}` : "Sat out · no Next-Up left to replace him" };
    };
    const slots = picks.nextUps.map((key, i) => {
      const num = `<span class="slot-num">#${i + 1}</span>`;
      if (!key) return "";
      const locked = isLocked(key) || !canEdit();
      const moves = `<div class="slot-moves">` +
        `<button type="button" data-action="moveNextUp" data-slot="${i}" data-direction="-1" aria-label="Move Next-Up #${i + 1} up"${locked || i === 0 ? " disabled" : ""}>↑</button>` +
        `<button type="button" data-action="moveNextUp" data-slot="${i}" data-direction="1" aria-label="Move Next-Up #${i + 1} down"${locked || i === Picks.NEXT_UP_SLOTS - 1 ? " disabled" : ""}>↓</button></div>`;
      const sub = subbingIn.get(key);
      return pickCard(key, num, moves, sub ? { text: `Subbing in for ${nameOf(sub.out)}`, in: true } : null);
    });
    const emptySlots = picks.nextUps.map((k, i) => (k ? null : i + 1)).filter(Boolean);
    const canOptimize = canEdit() && week >= CURRENT_WEEK;
    $("lineup").innerHTML =
      `<div class="lineup-tools">` +
      (canOptimize ? `<button type="button" class="pick-btn start" data-action="optimize" title="Start your 30 best-projected games; the next 10 become Next-Ups">⚡ Auto-fill</button>` : "") +
      `<button type="button" class="pick-btn" data-action="copyLineup">📋 Copy</button></div>` +
      `<textarea id="lineupText" class="copy-box" readonly hidden aria-label="Lineup as text"></textarea>` +
      `<h2 class="section-title">Starters <span>${starters.length} of ${Picks.MAX_STARTERS}</span></h2>` +
      (starters.length ? `<ul class="cards">${starters.map(key => pickCard(key, "", "", starterNote(key))).join("")}</ul>`
        : `<p class="empty">No starters yet. In Players, tap Start on the games you want to count.</p>`) +
      `<h2 class="section-title">Next-Ups <span>${picks.nextUps.filter(Boolean).length} of ${Picks.NEXT_UP_SLOTS}</span></h2>` +
      `<p class="hint">Backups: if a starter plays 0 minutes, the top Next-Up takes his place.</p>` +
      (slots.some(Boolean) ? `<ul class="cards">${slots.join("")}</ul>` : "") +
      (emptySlots.length ? `<p class="empty">Empty: ${slotRanges(emptySlots)} · tap Next-Up on a game in Players to fill.</p>` : "");
  }

  // Slot numbers as short ranges: [1, 2, 3, 5] -> "#1–#3, #5".
  function slotRanges(numbers) {
    const parts = [];
    numbers.forEach(n => {
      const last = parts[parts.length - 1];
      if (last && n === last[1] + 1) last[1] = n; else parts.push([n, n]);
    });
    return parts.map(([a, b]) => (a === b ? `#${a}` : `#${a}–#${b}`)).join(", ");
  }

  // ---------- Standings ----------
  async function renderStandings() {
    const thisLoad = ++standingsLoad;
    const finished = week < CURRENT_WEEK;
    const scores = memberNames().map(name => ({ name, ...weekScore(week, name, current) }));
    const anyPicks = scores.some(s => s.picks.starters.length);
    const places = weeklyRanks(Object.fromEntries(scores.map(s => [s.name, finished ? s.result.total : s.projected])));
    scores.sort((a, b) => places[a.name] - places[b.name]);
    const maxProjected = Math.max(1, ...scores.map(s => Math.max(s.projected, s.result.total)));
    const board = scores.map(s => {
      const place = places[s.name];
      return `<li class="board-row"><span class="place${place === 1 ? " first" : ""}">${fmtRank(place)}</span>` +
        `<div><div class="board-name">${esc(s.name)}</div><div class="board-sub">${s.picks.starters.length} starters` +
        (finished ? "" : ` · ${fmtPoints(s.result.total)} so far`) + `</div></div>` +
        `<div class="board-points">${fmtPoints(finished ? s.result.total : s.projected)}<small>${finished ? "Final" : "Projected"}</small></div>` +
        (finished ? "" : `<div class="bar" aria-hidden="true"><i style="width:${(s.result.total / maxProjected * 100).toFixed(0)}%"></i></div>`) + `</li>`;
    }).join("");
    $("standings").innerHTML =
      `<h2 class="section-title">Week ${week} <span>${finished ? "Final places" : "Projected places"}</span></h2>` +
      (anyPicks ? (finished ? "" : `<p class="hint">Points so far plus season-average projections for every starter still to play. The bar shows how much of the projection is already scored.</p>`) +
        `<ul class="board">${board}</ul>`
        : `<p class="empty">No one has picks for week ${week} yet.</p>`) +
      `<h2 class="section-title">Season standings</h2>` +
      `<p class="hint">Each finished week, most points gets 1, second 2, and so on; ties split the places (two tied for 1st each get 1.5). Lowest total wins; more fantasy points breaks a tie.</p>` +
      `<div id="standingsBody"><p class="status">Adding up finished weeks…</p></div>`;

    const weeksWithPicks = [];
    for (let wk = 1; wk < CURRENT_WEEK; wk++) {
      if (memberNames().some(name => picksStore.load(wk, name).starters.length)) weeksWithPicks.push(wk);
    }
    let body;
    try {
      const weeks = await Promise.all(weeksWithPicks.map(fetchWeek));
      const finishedWeeks = weeksWithPicks.map((wk, i) =>
        ({ week: wk, totals: Object.fromEntries(memberNames().map(name => [name, weekScore(wk, name, weeks[i]).result.total])) }));
      const table = standings(finishedWeeks);
      body = !table.length ? `<p class="empty">No finished weeks with picks yet. Standings start once a week with picks is over.</p>`
        : `<table class="table"><thead><tr><th>#</th><th>Member</th><th>Place pts</th><th>Fantasy pts</th></tr></thead><tbody>` +
          table.map((row, i) => `<tr${i === 0 ? ` class="leader"` : ""}><td>${i + 1}</td><td>${esc(row.member)}</td>` +
            `<td class="num">${fmtRank(row.rankPoints)}</td><td class="num">${fmtPoints(row.fantasyPoints)}</td></tr>`).join("") +
          `</tbody></table><p class="hint">From ${weeksWithPicks.length} finished week${weeksWithPicks.length === 1 ? "" : "s"} with picks: ${weeksWithPicks.join(", ")}.</p>` +
          weeklyWinners(finishedWeeks);
    } catch (err) {
      body = `<p class="status error">Couldn't add up the standings: ${esc(err.message)}</p>`;
    }
    if (thisLoad !== standingsLoad || view !== "standings") return;
    $("standingsBody").innerHTML = body;
  }

  // Each finished week's winner, newest first (everyone tied for the most points is listed).
  function weeklyWinners(finishedWeeks) {
    return `<h2 class="section-title">Weekly winners</h2><ul class="log winners">` + finishedWeeks.slice().reverse().map(({ week: wk, totals }) => {
      const best = Math.max(...Object.values(totals));
      const winners = Object.keys(totals).filter(name => totals[name] === best);
      return `<li class="log-row"><div><div class="log-name">🏆 ${winners.map(esc).join(" & ")}${winners.length > 1 ? " (tie)" : ""}</div>` +
        `<div class="log-detail">Week ${wk} · ${fmtDay(weekDays(wk)[0])} – ${fmtDay(weekDays(wk)[6])}</div></div>` +
        `<div class="log-points">${fmtPoints(best)}</div></li>`;
    }).join("") + `</ul>`;
  }

  // ---------- Log ----------
  // One counted (or sat-out) game in the weekly log.
  function logRow(key, memberName, note) {
    const { player, game } = lookup(key, current, memberName);
    if (!player || !game) return "";
    const { line, missing } = statLine(current, game, player.espnId);
    const detail = game.state === "pre" ? "Not played yet" : missing ? "Box score didn't load"
      : !line || line.min === 0 ? (game.state === "in" ? "In progress; hasn't played yet" : "0 minutes: sat out")
      : statLineText(line) + (bonusFor(line) ? ` · ${bonusFor(line)}` : "");
    const projection = projectionOf(player.espnId);
    const points = game.state !== "pre" ? fmtPoints(pointsSoFar(player, game))
      : projection === null ? "—" : `<span title="Projected">${fmtPoints(projection)}*</span>`;
    return `<li class="log-row"><div><div class="log-name">${esc(player.name)} <span>${esc(player.team)}</span></div>` +
      `<div class="log-detail">${fmtDay(game.start)} ${opponentText(player, game)}${game.state === "in" ? ` · ${esc(game.detail)}` : ""} · ${detail}</div>` +
      (note ? `<div class="sub-note${note.in ? " in" : ""}">${esc(note.text)}</div>` : "") +
      `</div><div class="log-points">${points}</div></li>`;
  }

  function memberLog(name, result, place) {
    const startOf = key => (current.gamesById.get(key.split(":")[0]) || { start: 0 }).start;
    const subIn = new Map(result.subs.filter(sub => sub.in).map(sub => [sub.in, sub]));
    const nameOf = key => (lookup(key, current, name).player || { name: "a player" }).name;
    const rows = result.counted.slice().sort((a, b) => startOf(a) - startOf(b)).map(key => {
      const sub = subIn.get(key);
      return logRow(key, name, sub ? { text: `Next-Up #${sub.slot + 1}, in for ${nameOf(sub.out)}`, in: true } : null);
    });
    const satOut = result.subs.map(sub => logRow(sub.out, name,
      { text: sub.in ? `Sat out → replaced by ${nameOf(sub.in)}` : "Sat out · no Next-Up left" }));
    const games = rows.length + satOut.length;
    return `<section class="log-member"><h3>${esc(name)} <span>${fmtPoints(result.total)} pts · place ${fmtRank(place)}</span></h3>` +
      (games ? `<ul class="log">${rows.join("")}${satOut.join("")}</ul>` : `<p class="empty">No starters this week.</p>`) + `</section>`;
  }

  // This week's awards: game of the week, each member's best game left on the bench, and bonus counts.
  function awardsCard(results) {
    const entries = [];
    results.forEach(({ name, result }) => {
      const counted = new Set(result.counted);
      const keys = new Set(result.counted);
      rosters.members.find(m => m.name === name).players.forEach(player =>
        (current.gamesByTeam.get(player.teamId) || []).forEach(g => keys.add(Picks.pickKey(g.id, player.espnId))));
      keys.forEach(key => {
        const { player, game } = lookup(key, current, name);
        if (!player || !game || game.state === "pre") return;
        const { line } = statLine(current, game, player.espnId);
        if (!line || line.min === 0) return;
        entries.push({ member: name, key, player, game, line, points: fantasyPoints(line), counted: counted.has(key), bonus: bonusFor(line) });
      });
    });
    const awards = Scoring.weeklyAwards(entries, memberNames());
    const gameText = e => `${esc(e.player.name)} <span class="board-sub">${fmtDay(e.game.start)} ${opponentText(e.player, e.game)} · ${e.line.pts} pts, ${e.line.reb} reb, ${e.line.ast} ast</span>`;
    const top = awards.gameOfWeek;
    return `<section class="card awards"><h3>🏆 Game of the week</h3>` +
      (top ? `<p><strong>${fmtPoints(top.points)}</strong> · ${gameText(top)} <span class="board-sub">for ${esc(top.member)}</span></p>` : `<p class="empty">No counted games played yet.</p>`) +
      `<h3>🪑 Left on the bench</h3><ul class="log">` + memberNames().map(name => {
        const e = awards.bench[name];
        return `<li class="log-row"><div><div class="log-name">${esc(name)}</div><div class="log-detail">${e ? gameText(e) : "Nothing better left unstarted"}</div></div>` +
          `<div class="log-points">${e ? fmtPoints(e.points) : "—"}</div></li>`;
      }).join("") + `</ul>` +
      `<h3>⭐ Double- and triple-doubles</h3><p class="bonus-line">` + memberNames().map(name => {
        const b = awards.bonuses[name];
        return `<span><strong>${esc(name)}</strong> ${b.DD} DD${b.TD ? ` · ${b.TD} TD` : ""}</span>`;
      }).join("") + `</p></section>`;
  }

  function renderLog() {
    const results = memberNames().map(name => ({ name, result: weekScore(week, name, current).result }));
    const ranks = weeklyRanks(Object.fromEntries(results.map(r => [r.name, r.result.total])));
    results.sort((a, b) => ranks[a.name] - ranks[b.name]);
    const inProgress = week >= CURRENT_WEEK;
    const anyPicks = memberNames().some(name => picksStore.load(week, name).starters.length);
    $("log").innerHTML = `<h2 class="section-title">Week ${week} log <span>${inProgress ? "So far" : "Final"}</span></h2>` +
      (!anyPicks ? `<p class="empty">No one has picks for week ${week} yet, so there's nothing to log.</p>`
        : `<table class="table"><thead><tr><th>#</th><th>Member</th><th>${inProgress ? "So far" : "Points"}</th></tr></thead><tbody>` +
          results.map(r => `<tr><td>${fmtRank(ranks[r.name])}</td><td>${esc(r.name)}</td><td class="num">${fmtPoints(r.result.total)}</td></tr>`).join("") +
          `</tbody></table>` + awardsCard(results) +
          `<p class="hint">Every game that counted for each member, after Next-Up subs. * is a projection for a game not played yet.</p>` +
          results.map(r => memberLog(r.name, r.result, ranks[r.name])).join(""));
  }

  // ---------- Free agents ----------
  // Adds up every box score from week 1 through this week, then keeps players at league schools
  // who aren't on any roster. Finished weeks are kept, so only this week is downloaded again.
  async function loadFreeAgents() {
    const thisLoad = ++freeAgentsLoad;
    const leagueTeams = new Set(Object.keys(rosters.teams || {}));
    const boxScores = [];
    try {
      for (let wk = 1; wk <= CURRENT_WEEK; wk++) {
        if (!seasonPlayers) $("faStatus").textContent = `Adding up the season from ESPN box scores: week ${wk} of ${CURRENT_WEEK}…`;
        const data = await fetchWeek(wk);
        boxScores.push(...data.statsByGame.values());
      }
    } catch (err) {
      if (thisLoad !== freeAgentsLoad) return;
      $("faStatus").className = "status error";
      $("faStatus").textContent = `Couldn't add up the season: ${err.message}`;
      return;
    }
    if (thisLoad !== freeAgentsLoad) return;
    seasonPlayers = [...seasonTotals(boxScores).values()].filter(p => leagueTeams.has(p.teamId));
    $("faStatus").className = "status";
    $("faStatus").textContent = "";
    if (view === "moves" && movesTab === "freeAgents") renderFreeAgentList();
  }

  function renderFreeAgentList() {
    const rostered = new Set(rosters.members.flatMap(m => m.players.map(p => p.espnId)));
    const freeAgents = seasonPlayers.filter(p => !rostered.has(p.espnId));
    const query = $("faSearch").value.trim().toLowerCase();
    const schoolOf = p => ((rosters.teams || {})[p.teamId] || {});
    const teamName = p => schoolOf(p).name || schoolOf(p).abbr || "";
    const perGame = p => p.fantasyPoints / p.games;
    // Per game, one big game shouldn't outrank a whole season: players with fewer than
    // FA_MIN_GAMES games are listed after everyone else.
    const byPerGame = (a, b) => (b.games >= FA_MIN_GAMES) - (a.games >= FA_MIN_GAMES) || perGame(b) - perGame(a);
    const byTotal = (a, b) => b.fantasyPoints - a.fantasyPoints;
    const matches = freeAgents
      .filter(p => !query || p.name.toLowerCase().includes(query) || teamName(p).toLowerCase().includes(query) || (schoolOf(p).abbr || "").toLowerCase() === query)
      .sort((a, b) => ($("faSort").value === "perGame" ? byPerGame(a, b) : 0) || byTotal(a, b));
    $("faCount").textContent = `${matches.length} player${matches.length === 1 ? "" : "s"}`;
    const pickups = renderPickupBanner();
    // Drop choices: the member's players, lowest season average first.
    const avgOf = espnId => { const a = averages.get(espnId); return a && !a.error && a.average !== null ? a.average : -1; };
    const dropOptions = member().players.slice().sort((a, b) => avgOf(a.espnId) - avgOf(b.espnId))
      .map(p => `<option value="${p.espnId}">${esc(p.name)} (${esc(p.team)}${avgOf(p.espnId) >= 0 ? `, avg ${fmtPoints(avgOf(p.espnId))}` : ""})</option>`).join("");
    const pickupControls = p => !pickups.canPick ? ""
      : pickingUp === p.espnId
        ? `<div class="drop-row"><select data-drop-for="${p.espnId}" aria-label="Player to drop">${dropOptions}</select>` +
          `<button type="button" class="pick-btn start" data-pickup="${p.espnId}">Drop & add</button>` +
          `<button type="button" class="pick-btn" data-pickup-cancel>Cancel</button></div>`
        : `<button type="button" class="pick-btn next" data-pickup-start="${p.espnId}">Pick up</button>`;
    $("faList").innerHTML = matches.slice(0, faShown).map((p, i) =>
      `<li class="board-row fa-row"><span class="fa-rank">${i + 1}</span>${badge(p.teamId)}` +
      `<div data-profile="${p.espnId}" role="button" tabindex="0" aria-label="Open ${esc(p.name)}'s profile"><div class="board-name">${esc(p.name)}${p.position ? ` <span class="board-sub">${esc(p.position)}</span>` : ""}</div>` +
      `<div class="board-sub">${esc(teamName(p))} · ${p.games} game${p.games === 1 ? "" : "s"} · ${(p.points / p.games).toFixed(1)} real PPG</div></div>` +
      `<div class="fa-points"><strong>${fmtPoints(p.fantasyPoints)}</strong><span>${fmtPoints(perGame(p))} per game</span></div>` +
      pickupControls(p) + `</li>`).join("") ||
      `<li class="empty">No free agents match "${esc(query)}".</li>`;
    $("faMore").hidden = matches.length <= faShown;
  }

  // Whether pickups are open now, and how many the selected member has left tonight.
  function renderPickupBanner() {
    const window = Transactions.pickupWindow(new Date());
    const used = Transactions.pickupsIn(transactions, member().name, window);
    const left = Transactions.MAX_PICKUPS_PER_NIGHT - used;
    const night = `${fmtDay(window.start)}, ${fmtTime(window.start)}–${fmtTime(new Date(window.end - 60000))}`;
    $("pickupBanner").className = "pickup-banner" + (window.open ? " open" : "");
    $("pickupBanner").innerHTML = window.open
      ? `<strong>Pickups are open</strong> until ${fmtTime(new Date(window.end - 60000))}. ${esc(member().name)} has ${left} of ${Transactions.MAX_PICKUPS_PER_NIGHT} left tonight; each pickup drops a player.`
      : `<strong>Pickups closed</strong> · Next pickup night: ${night}. Pickups open every other Sunday, 3 per member, each with a drop.`;
    return { canPick: window.open && left > 0 };
  }

  async function onPickup(espnId) {
    const fa = seasonPlayers.find(p => p.espnId === espnId);
    const drop = $("faList").querySelector(`select[data-drop-for="${espnId}"]`).value;
    const team = (rosters.teams || {})[fa.teamId] || {};
    const add = { espnId: fa.espnId, name: fa.name, teamId: fa.teamId, team: team.name || team.abbr || "" };
    try {
      transactions = Transactions.pickUp(draftRosters.members, transactions, { member: member().name, add, drop });
      transactionsStore.save(transactions);
    } catch (err) {
      setActionMessage(err.message, true);
      return;
    }
    const dropped = anyPlayer(drop);
    pickingUp = null;
    applyTransactions();
    setActionMessage(`${member().name} picked up ${add.name} and dropped ${dropped ? dropped.name : "a player"}.`);
    render();
    loadAverages();
  }

  function renderFreeAgents() {
    if (seasonPlayers) renderFreeAgentList();
    else $("faList").innerHTML = "";
    loadFreeAgents();
  }

  // ---------- Trades ----------
  const playerLabel = espnId => {
    const p = anyPlayer(espnId);
    return p ? `${esc(p.name)} <span class="board-sub">${esc(p.team)}</span>` : "a player";
  };
  const playerList = list => list.map(playerLabel).join(", ");
  const fmtWhen = iso => { const d = new Date(iso); return `${fmtDay(d)} ${fmtTime(d)}`; };

  function playerChecklist(name, players, side) {
    return `<ul class="pick-list">` + players.map(p => {
      const a = averages.get(p.espnId);
      const avg = a && !a.error && a.average !== null ? `Avg ${fmtPoints(a.average)}` : "No average yet";
      return `<li><label><input type="checkbox" data-side="${side}" value="${p.espnId}">${badge(p.teamId)}` +
        `<span class="who">${esc(p.name)}<span>${esc(p.team)} · ${avg}</span></span></label></li>`;
    }).join("") + `</ul>`;
  }

  function renderTrades() {
    const me = member().name;
    const others = memberNames().filter(n => n !== me);
    const partner = others.includes(tradePartner) ? tradePartner : others[0];
    tradePartner = partner;
    const theirs = rosters.members.find(m => m.name === partner).players;
    const waiting = transactions.filter(t => t.type === "trade" && t.status === "proposed" && t.to === me);
    const mine = transactions.filter(t => t.type === "trade" && t.status === "proposed" && t.from === me);
    const offerCard = (t, actions) => `<li class="card trade-card">` +
      `<div class="trade-line"><strong>${esc(t.from)}</strong> gives ${playerList(t.give)}</div>` +
      `<div class="trade-line"><strong>${esc(t.to)}</strong> gives ${playerList(t.get)}</div>` +
      `<div class="trade-meta">Proposed ${fmtWhen(t.proposedAt)}</div><div class="trade-actions">${actions}</div></li>`;
    $("tradesPane").innerHTML =
      `<h2 class="section-title">Waiting for ${esc(me)} <span>${waiting.length}</span></h2>` +
      (waiting.length ? `<ul class="cards">${waiting.map(t => offerCard(t,
        `<button type="button" class="pick-btn start" data-trade="accepted" data-id="${t.id}">Accept</button>` +
        `<button type="button" class="pick-btn" data-trade="declined" data-id="${t.id}">Decline</button>`)).join("")}</ul>`
        : `<p class="empty">No trade offers for ${esc(me)}.</p>`) +
      `<h2 class="section-title">Propose a trade</h2>` +
      `<div class="card trade-builder"><label class="field">Trade with<select id="tradePartner">` +
      others.map(n => `<option${n === partner ? " selected" : ""}>${esc(n)}</option>`).join("") + `</select></label>` +
      `<div class="trade-sides"><div class="trade-side"><h3>${esc(me)} gives</h3>${playerChecklist(me, member().players, "give")}</div>` +
      `<div class="trade-side"><h3>${esc(partner)} gives</h3>${playerChecklist(partner, theirs, "get")}</div></div>` +
      `<button type="button" class="pick-btn start" id="proposeTrade" disabled>Propose trade</button></div>` +
      `<h2 class="section-title">${esc(me)}'s offers <span>${mine.length}</span></h2>` +
      (mine.length ? `<ul class="cards">${mine.map(t => offerCard(t,
        `<span class="status-tag proposed">Waiting for ${esc(t.to)}</span>` +
        `<button type="button" class="pick-btn" data-trade="cancelled" data-id="${t.id}">Cancel</button>`)).join("")}</ul>`
        : `<p class="empty">No offers waiting on anyone.</p>`);
  }

  async function onTradeAction(e) {
    const button = e.target.closest("button[data-trade]");
    if (!button) return;
    const response = button.dataset.trade;
    try {
      transactions = Transactions.respondToTrade(draftRosters.members, transactions, button.dataset.id, response);
      transactionsStore.save(transactions);
    } catch (err) {
      setActionMessage(err.message, true);
      return;
    }
    applyTransactions();
    setActionMessage({ accepted: "Trade accepted. Rosters are updated.", declined: "Trade declined.", cancelled: "Offer cancelled." }[response]);
    render();
  }

  function onProposeTrade() {
    const checked = side => [...$("tradesPane").querySelectorAll(`input[data-side="${side}"]:checked`)].map(i => i.value);
    try {
      transactions = Transactions.proposeTrade(draftRosters.members, transactions,
        { from: member().name, to: tradePartner, give: checked("give"), get: checked("get") });
      transactionsStore.save(transactions);
    } catch (err) {
      setActionMessage(err.message, true);
      return;
    }
    setActionMessage(`Trade offered to ${tradePartner}. It happens once they accept (select ${tradePartner} to answer it).`);
    render();
  }

  function renderHistory() {
    const decided = transactions.filter(t => t.type === "pickup" || (t.type === "trade" && t.status !== "proposed")).slice().reverse();
    $("historyPane").innerHTML = `<h2 class="section-title">History <span>${decided.length} move${decided.length === 1 ? "" : "s"}</span></h2>` +
      `<p class="hint">Trades and pickups made in the app, newest first. Earlier trades (like Jake West for Jordan Smith Jr. on Nov 19) are already in the drafted rosters.</p>` +
      (decided.length ? `<ul class="cards">${decided.map(t => t.type === "pickup"
        ? `<li class="card trade-card"><div><span class="status-tag accepted">Pickup</span> <span class="trade-meta">${fmtWhen(t.at)}</span></div>` +
          `<div class="trade-line"><strong>${esc(t.member)}</strong> added ${playerLabel(t.add.espnId)}</div>` +
          `<div class="trade-line">and dropped ${playerLabel(t.drop)}</div></li>`
        : `<li class="card trade-card">` +
          `<div><span class="status-tag ${t.status}">${t.status === "accepted" ? "Trade" : `Trade ${t.status}`}</span> <span class="trade-meta">${fmtWhen(t.decidedAt)}</span></div>` +
          `<div class="trade-line"><strong>${esc(t.from)}</strong> gives ${playerList(t.give)}</div>` +
          `<div class="trade-line"><strong>${esc(t.to)}</strong> gives ${playerList(t.get)}</div></li>`).join("")}</ul>`
        : `<p class="empty">No trades or pickups yet.</p>`);
  }

  function renderMoves() {
    // Trades and pickups are always made as the signed-in member.
    memberIndex = Math.max(0, memberNames().indexOf(me()));
    document.querySelectorAll("#movesTabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.moves === movesTab));
    $("freeAgentsPane").hidden = movesTab !== "freeAgents";
    $("tradesPane").hidden = movesTab !== "trades";
    $("historyPane").hidden = movesTab !== "history";
    if (movesTab === "freeAgents") renderFreeAgents();
    else if (movesTab === "trades") renderTrades();
    else renderHistory();
  }

  // ---------- Alerts ----------
  // While the app is open, each starter who ends a game with 0 minutes raises one alert at the top
  // of the page. Alerts already shown are remembered on this device.
  const seenAlerts = new Set((() => { try { return JSON.parse(localStorage.getItem("alertsSeen")) || []; } catch { return []; } })());
  let shownAlerts = [];

  function checkAlerts() {
    if (week !== CURRENT_WEEK) return;
    const fresh = [];
    memberNames().forEach(name => {
      weekScore(week, name, current).result.subs.forEach(sub => {
        const id = `${week}:${name}:${sub.out}`;
        if (seenAlerts.has(id)) return;
        seenAlerts.add(id);
        const out = lookup(sub.out, current, name).player;
        const subIn = sub.in && lookup(sub.in, current, name).player;
        if (!out) return;
        fresh.push(`${out.name} (${name}) played 0 minutes. ` +
          (subIn ? `Next-Up #${sub.slot + 1} ${subIn.name} is in.` : "No Next-Up was left to replace him."));
      });
    });
    try { localStorage.setItem("alertsSeen", JSON.stringify([...seenAlerts])); } catch { /* not remembered; fine */ }
    if (!fresh.length) return;
    const now = fmtTime(new Date());
    shownAlerts = fresh.map(text => ({ text, at: now })).concat(shownAlerts);
    renderAlerts();
  }

  function renderAlerts() {
    $("alerts").hidden = !shownAlerts.length;
    $("alerts").innerHTML = `<h2>Sit-out alerts <button type="button" class="pick-btn" id="dismissAlerts">Dismiss</button></h2>` +
      `<ul>${shownAlerts.map(a => `<li>${esc(a.text)}<span>${esc(a.at)}</span></li>`).join("")}</ul>`;
  }

  // ---------- Guide ----------
  // One line per tab: what it's for and the main thing to do there.
  function openGuide() {
    const row = (icon, title, text) => `<li class="guide-row"><span class="guide-icon" aria-hidden="true">${icon}</span><div><strong>${title}</strong><p>${text}</p></div></li>`;
    $("guide").innerHTML = `<div class="profile-inner"><div class="profile-head"><div><h2>How it works</h2>` +
      `<p>Pick 30 games a week. The member with the most points wins the week.</p></div>` +
      `<button type="button" class="icon-btn" data-close-guide aria-label="Close">✕</button></div><ul class="guide">` +
      row("👥", "Players", "Your roster and this week's games. Tap <b>Start</b> to count a game, or <b>Next-Up</b> for a backup. Tap a player's name for his stats.") +
      row("📋", "Lineup", "The games you picked. <b>⚡ Auto-fill</b> picks your best-projected games for you; <b>📋 Copy</b> shares your lineup.") +
      row("🏆", "Standings", "Where everyone is projected to finish this week, and the season table.") +
      row("🕒", "Log", "Every game that counted, and the week's awards.") +
      row("⇄", "Moves", "Free agents, pickups (every other Sunday, 11–11:59 PM) and trades.") +
      `</ul><p class="hint">Picks lock when a game tips off. If a starter plays 0 minutes, your top Next-Up replaces him automatically.</p>` +
      `<button type="button" class="pick-btn start" data-close-guide>Got it</button></div>`;
    if (!$("guide").open) $("guide").showModal();
  }

  // ---------- Putting it together ----------
  function render() {
    renderTabs();
    const perMember = view === "players" || view === "lineup";
    // Trades are made as the selected member, so the member chips show there too.
    $("memberTabs").hidden = !perMember;
    if (perMember) renderScoreCard(); else $("scoreCard").hidden = true;
    ["players", "lineup", "standings", "log", "moves"].forEach(id => { $(id).hidden = view !== id; });
    $("playerTools").hidden = view !== "players";
    // Moves cover the whole season, so the week switcher doesn't apply there.
    document.querySelector(".week-bar").hidden = view === "moves";
    if (view === "players") renderPlayers();
    else if (view === "lineup") renderLineup();
    else if (view === "standings") renderStandings();
    else if (view === "log") renderLog();
    else renderMoves();
  }

  // ---------- Making picks ----------
  function onPickAction(e) {
    const button = e.target.closest("button[data-action]");
    if (!button || !canEdit()) return;
    const { action, key } = button.dataset;
    const slot = +button.dataset.slot;
    let picks = currentPicks();
    if (action === "optimize") { optimizeLineup(picks); return; }
    if (action === "copyLineup") { copyLineup(picks); return; }
    try {
      if (action === "addStarter") picks = Picks.addStarter(picks, key, isLocked);
      else if (action === "removeStarter") picks = Picks.removeStarter(picks, key, isLocked);
      else if (action === "addNextUp") picks = Picks.addNextUp(picks, key, isLocked);
      else if (action === "removeNextUp") picks = Picks.removeNextUp(picks, slot, isLocked);
      else if (action === "moveNextUp") picks = Picks.moveNextUp(picks, slot, +button.dataset.direction, isLocked);
      picksStore.save(week, member().name, picks);
    } catch (err) {
      setActionMessage(err.message, true);
      return;
    }
    const { player } = lookup(key || picks.nextUps[slot] || "");
    const what = { addStarter: "Starting", removeStarter: "Removed from starters:", addNextUp: "Added to Next-Up:",
      removeNextUp: "Removed a Next-Up", moveNextUp: "Moved a Next-Up" }[action];
    setActionMessage(player && action !== "moveNextUp" && action !== "removeNextUp" ? `${what} ${player.name}. Saved to the league.` : `${what}. Saved to the league.`);
    render();
  }

  // The member's best projected lineup, after a confirm that shows what it changes.
  function optimizeLineup(picks) {
    const options = member().players.flatMap(player => (current.gamesByTeam.get(player.teamId) || [])
      .map(game => ({ key: Picks.pickKey(game.id, player.espnId), projection: projectionOf(player.espnId) })));
    const best = Picks.bestLineup(picks, options, isLocked);
    const info = k => gameInfo(k);
    const before = Picks.projectedTotal(picks, info, projectionFor);
    const after = Picks.projectedTotal(best, info, projectionFor);
    if (!window.confirm(`Replace your open picks with the best projected lineup?\n\nProjected total: ${fmtPoints(before)} → ${fmtPoints(after)}\n` +
      `Starters: ${best.starters.length} · Next-Ups: ${best.nextUps.filter(Boolean).length}`)) return;
    picksStore.save(week, member().name, best);
    setActionMessage(`Lineup filled: projected ${fmtPoints(after)} (was ${fmtPoints(before)}). Saved to the league.`);
    render();
  }

  // ---------- Player profile ----------
  // A bar for every game this season (green for a double- or triple-double), with his average dashed.
  function gameChart(lines, average) {
    if (!lines.length) return `<p class="empty">No games played yet this season.</p>`;
    const W = 320, H = 130, top = 16, bottom = 22, gap = 3;
    const points = lines.map(l => fantasyPoints(l));
    const max = Math.max(10, ...points);
    const barW = (W - gap * (lines.length - 1)) / lines.length;
    const y = v => top + (1 - Math.max(0, v) / max) * (H - top - bottom);
    const bars = lines.map((line, i) => {
      const x = i * (barW + gap), v = points[i];
      const when = line.date ? new Date(line.date).toLocaleDateString([], { month: "numeric", day: "numeric" }) : `Game ${i + 1}`;
      return `<rect class="game-bar${bonusFor(line) ? " bonus" : ""}" x="${x.toFixed(1)}" y="${y(v).toFixed(1)}" width="${barW.toFixed(1)}" height="${(H - bottom - y(v)).toFixed(1)}" rx="2">` +
        `<title>${esc(when)} ${esc(line.opponent || "")}: ${fmtPoints(v)} fantasy pts (${line.pts} pts, ${line.reb} reb, ${line.ast} ast)</title></rect>` +
        (lines.length <= 12 ? `<text class="value" x="${(x + barW / 2).toFixed(1)}" y="${(y(v) - 4).toFixed(1)}" text-anchor="middle">${Math.round(v)}</text>` +
          `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(when)}</text>` : "");
    }).join("");
    const avgY = y(average).toFixed(1);
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Fantasy points in each of ${lines.length} games this season, average ${fmtPoints(average)}">` +
      `${bars}<line class="avg-line" x1="0" x2="${W}" y1="${avgY}" y2="${avgY}" /></svg>` +
      `<div class="chart-key"><span><i style="background:var(--accent)"></i>Fantasy points</span><span><i style="background:var(--good)"></i>Double- or triple-double</span><span>- - - Average ${fmtPoints(average)}</span></div>`;
  }

  async function openProfile(espnId) {
    const known = rosters.members.flatMap(m => m.players).find(p => p.espnId === espnId)
      || anyPlayer(espnId) || (seasonPlayers || []).find(p => p.espnId === espnId);
    if (!known) return;
    const team = (rosters.teams || {})[known.teamId] || {};
    const owner = rosters.members.find(m => m.players.some(p => p.espnId === espnId));
    const position = (seasonPlayers || []).find(p => p.espnId === espnId)?.position;
    const head = `<div class="profile-head">${badge(known.teamId)}<div><h2>${esc(known.name)}</h2>` +
      `<p>${esc(team.name || known.team || "")}${position ? ` · ${esc(position)}` : ""} · ${owner ? `${esc(owner.name)}'s team` : "Free agent"}</p></div>` +
      `<button type="button" class="icon-btn" data-close-profile aria-label="Close">✕</button></div>`;
    $("profile").innerHTML = `<div class="profile-inner">${head}<p class="status">Loading his season from ESPN…</p></div>`;
    if (!$("profile").open) $("profile").showModal();
    let lines;
    try {
      lines = await Espn.gameLog(espnId);
    } catch (err) {
      $("profile").innerHTML = `<div class="profile-inner">${head}<p class="status error">Couldn't load his season: ${esc(err.message)}</p></div>`;
      return;
    }
    const games = lines.length;
    const average = seasonAverage(lines) ?? 0;
    const per = stat => games ? (lines.reduce((sum, l) => sum + l[stat], 0) / games).toFixed(1) : "—";
    const total = lines.reduce((sum, l) => sum + fantasyPoints(l), 0);
    const upcoming = (current.gamesByTeam.get(known.teamId) || []).filter(g => g.state === "pre").sort((a, b) => a.start - b.start);
    $("profile").innerHTML = `<div class="profile-inner">${head}` +
      `<div class="profile-stats">` +
      `<div><strong>${games ? fmtPoints(average) : "—"}</strong><span>Fantasy avg</span></div>` +
      `<div><strong>${fmtPoints(total)}</strong><span>Fantasy total</span></div>` +
      `<div><strong>${games}</strong><span>Games</span></div>` +
      `<div><strong>${per("pts")}</strong><span>Points / game</span></div>` +
      `<div><strong>${per("reb")}</strong><span>Rebounds / game</span></div>` +
      `<div><strong>${per("ast")}</strong><span>Assists / game</span></div></div>` +
      (() => { const form = formTrend(lines); return form.trend
        ? `<p class="form-line ${form.trend}">${form.trend === "hot" ? "🔥 Hot" : "🧊 Cold"}: ${fmtPoints(form.recent)} per game over his last 3, ${fmtPoints(form.earlier)} before that.</p>` : ""; })() +
      `<h2 class="section-title">Game by game</h2>${gameChart(lines, average)}` +
      `<h2 class="section-title">Still to play in week ${week}</h2>` +
      (upcoming.length ? `<ul class="log">${upcoming.map(g => `<li class="log-row"><div><div class="log-name">${fmtDay(g.start)} ${fmtTime(g.start)}</div>` +
        `<div class="log-detail">${opponentText(known, g)}</div></div><div class="log-points">${games ? fmtPoints(average) : "—"}<small class="board-sub"> proj</small></div></li>`).join("")}</ul>`
        : `<p class="empty">No more games in week ${week}.</p>`) + `</div>`;
  }

  // The lineup as plain text, for pasting into the group chat.
  function lineupText(picks) {
    const days = weekDays(week);
    const info = k => gameInfo(k);
    const result = Picks.resolveLineup(picks, info);
    const line = key => {
      const { player, game } = lookup(key);
      if (!player || !game) return null;
      const abbr = (rosters.teams || {})[player.teamId]?.abbr || player.team;
      const plain = opponentText(player, game).replace(/&amp;/g, "&");
      const g = info(key);
      const value = g.status === "dnp" ? "0 min" : g.started ? fmtPoints(g.points) : projectionFor(key) === null ? "no proj" : `proj ${fmtPoints(projectionFor(key))}`;
      return { start: game.start, text: `${fmtDay(game.start)} ${player.name} (${abbr}) ${plain}: ${value}` };
    };
    const starters = picks.starters.map(line).filter(Boolean).sort((a, b) => a.start - b.start);
    const nextUps = picks.nextUps.map((k, i) => (k ? `${i + 1}. ${line(k)?.text || "?"}` : null)).filter(Boolean);
    return [`${member().name} · Week ${week} lineup (${fmtDay(days[0])} – ${fmtDay(days[6])})`,
      `Projected ${fmtPoints(Picks.projectedTotal(picks, info, projectionFor))} · ${fmtPoints(result.total)} so far`,
      `Starters (${picks.starters.length}/${Picks.MAX_STARTERS}):`,
      ...starters.map(s => `• ${s.text}`),
      nextUps.length ? `Next-Up:\n${nextUps.join("\n")}` : "Next-Up: none"].join("\n");
  }

  async function copyLineup(picks) {
    const text = lineupText(picks);
    try {
      await navigator.clipboard.writeText(text);
      setActionMessage("Lineup copied. Paste it into your group chat.");
    } catch {
      // Some browsers don't let pages copy; show the text so it can be copied by hand.
      $("lineupText").value = text;
      $("lineupText").hidden = false;
      $("lineupText").select();
      setActionMessage("Couldn't copy automatically. The lineup is in the box below: select it and copy.");
    }
  }

  // ---------- Wiring ----------
  $("memberTabs").addEventListener("click", e => {
    const tab = e.target.closest("button"); if (!tab) return;
    memberIndex = +tab.dataset.index;
    setActionMessage("");
    render();
  });
  $("viewTabs").addEventListener("click", e => {
    const tab = e.target.closest("button"); if (!tab) return;
    view = tab.dataset.view;
    setActionMessage("");
    render();
    window.scrollTo(0, 0);
  });
  // Tapping (or pressing Enter on) a player's name opens his profile.
  document.addEventListener("click", e => {
    const target = e.target.closest("[data-profile]");
    if (target && !e.target.closest("button")) openProfile(target.dataset.profile);
  });
  document.addEventListener("keydown", e => {
    const target = e.target.closest && e.target.closest("[data-profile]");
    if (target && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openProfile(target.dataset.profile); }
  });
  $("profile").addEventListener("click", e => {
    // A tap outside the sheet (on the dimmed backdrop) or on ✕ closes it.
    if (e.target === $("profile") || e.target.closest("[data-close-profile]")) $("profile").close();
  });
  $("players").addEventListener("click", onPickAction);
  $("lineup").addEventListener("click", onPickAction);
  $("prevWeek").addEventListener("click", () => { week -= 1; loadWeek(); });
  $("nextWeek").addEventListener("click", () => { week += 1; loadWeek(); });
  $("refreshBtn").addEventListener("click", () => loadWeek(true));
  $("helpBtn").addEventListener("click", openGuide);
  $("guide").addEventListener("click", e => {
    if (e.target === $("guide") || e.target.closest("[data-close-guide]")) $("guide").close();
  });
  $("alerts").addEventListener("click", e => {
    if (e.target.closest("#dismissAlerts")) { shownAlerts = []; renderAlerts(); }
  });
  $("sortBest").addEventListener("click", e => {
    sortBy = sortBy === "average" ? "draft" : "average";
    e.currentTarget.setAttribute("aria-pressed", sortBy === "average");
    renderPlayers();
  });
  $("openOnly").addEventListener("click", e => {
    openOnly = !openOnly;
    e.currentTarget.setAttribute("aria-pressed", openOnly);
    renderPlayers();
  });
  $("faSearch").addEventListener("input", () => { faShown = FA_PAGE; if (seasonPlayers) renderFreeAgentList(); });
  $("faSort").addEventListener("change", () => { faShown = FA_PAGE; if (seasonPlayers) renderFreeAgentList(); });
  $("movesTabs").addEventListener("click", e => {
    const tab = e.target.closest("button"); if (!tab) return;
    movesTab = tab.dataset.moves;
    setActionMessage("");
    render();
  });
  $("tradesPane").addEventListener("click", e => {
    if (e.target.closest("#proposeTrade")) onProposeTrade(); else onTradeAction(e);
  });
  $("tradesPane").addEventListener("change", e => {
    if (e.target.id === "tradePartner") { tradePartner = e.target.value; renderTrades(); return; }
    const any = side => $("tradesPane").querySelector(`input[data-side="${side}"]:checked`);
    $("proposeTrade").disabled = !(any("give") && any("get"));
  });
  $("faMore").addEventListener("click", () => { faShown += FA_PAGE; renderFreeAgentList(); });
  $("faList").addEventListener("click", e => {
    const start = e.target.closest("[data-pickup-start]"), confirm = e.target.closest("[data-pickup]");
    if (start) { pickingUp = start.dataset.pickupStart; renderFreeAgentList(); }
    else if (e.target.closest("[data-pickup-cancel]")) { pickingUp = null; renderFreeAgentList(); }
    else if (confirm) onPickup(confirm.dataset.pickup);
  });

  // ---------- Signing in ----------
  // Until this Google account has claimed a member, only the sign-in screen shows.
  let started = false;
  function renderGate() {
    const { user, myMember, claims, ready, error } = LeagueDB.state;
    const inLeague = !!(user && myMember && ready && !error);
    $("signIn").hidden = inLeague;
    // Before the app has started, the league parts stay hidden; after that, render() decides.
    if (!started) document.querySelectorAll(".league-only").forEach(el => { el.hidden = !inLeague; });
    $("accountBtn").hidden = !user;
    if (user) {
      $("accountBtn").textContent = myMember ? myMember[0] : "?";
      $("accountBtn").setAttribute("aria-label", `Signed in as ${myMember || user.email || "you"}. Sign out`);
      $("accountBtn").title = $("accountBtn").getAttribute("aria-label");
    }
    if (user && error) {
      $("signIn").innerHTML = `<h2 class="section-title">Signed in, but the league can't load</h2>` +
        `<p class="status error">${esc(error)}</p>` +
        `<p class="hint">Signed in as ${esc(user.email || "your Google account")}. After fixing it, reload this page.</p>`;
    } else if (!user) {
      $("signIn").innerHTML = `<h2 class="section-title">Welcome to the league</h2>` +
        `<p class="hint">Sign in with your Google account to see the league and set your lineup.</p>` +
        `<button type="button" class="pick-btn start" id="signInBtn">Sign in with Google</button>`;
    } else if (!myMember) {
      const names = memberNames();
      $("signIn").innerHTML = `<h2 class="section-title">Who are you?</h2>` +
        `<p class="hint">Pick your name once. After that only you, signed in as ${esc(user.email || "this account")}, can change your team.</p>` +
        `<div class="members">${names.map((n, i) => {
          const taken = claims.has(n);
          return `<button type="button" class="member-chip" data-claim="${esc(n)}"${taken ? " disabled" : ""}>` +
            `<span class="avatar" style="background:${MEMBER_COLORS[i % MEMBER_COLORS.length]}" aria-hidden="true">${esc(n[0])}</span>` +
            `${esc(n)}${taken ? " (taken)" : ""}</button>`;
        }).join("")}</div>`;
    } else {
      $("signIn").innerHTML = `<p class="status">Loading the league…</p>`;
    }
    if (inLeague && !started) {
      started = true;
      memberIndex = Math.max(0, memberNames().indexOf(myMember));
      renderTabs();
      loadWeek();
      // The guide opens by itself the first time someone uses the app on a device.
      try { if (!localStorage.getItem("seenGuide")) { localStorage.setItem("seenGuide", "1"); openGuide(); } } catch { /* fine */ }
      loadAverages();
    }
  }

  // Picks or moves changed (here or on someone else's phone): update the rosters and redraw.
  let redrawQueued = false;
  function onLeagueChange() {
    transactions = transactionsStore.load();
    applyTransactions();
    renderGate();
    if (!started || redrawQueued) return;
    redrawQueued = true;
    requestAnimationFrame(() => { redrawQueued = false; if (current.gamesById.size) render(); });
  }

  $("signIn").addEventListener("click", async e => {
    try {
      if (e.target.closest("#signInBtn")) await LeagueDB.signIn();
      const claim = e.target.closest("[data-claim]");
      if (claim) await LeagueDB.claim(claim.dataset.claim);
    } catch (err) {
      setActionMessage(err.code === "permission-denied"
        ? "That name was just claimed, or this account already has one. Pick another or ask the league."
        : `Couldn't sign in: ${err.message}`, true);
    }
  });
  $("accountBtn").addEventListener("click", async () => {
    const who = LeagueDB.state.myMember || "this account";
    if (!window.confirm(`Signed in as ${who}. Sign out?`)) return;
    await LeagueDB.signOut();
    location.reload();
  });

  // firebase-db.js calls this once it has loaded (it's a module, so it runs after this file).
  window.startLeagueApp = () => {
    LeagueDB = window.LeagueDB;
    fetch("data/rosters.json")
      .then(r => { if (!r.ok) throw new Error(`the server answered ${r.status}`); return r.json(); })
      .then(data => {
        rosters = data;
        draftRosters = { ...data, members: data.members.map(m => ({ ...m, players: [...m.players] })) };
        setStatus("");
        LeagueDB.onChange(onLeagueChange);
        onLeagueChange();
      })
      .catch(err => setStatus(`Couldn't load the rosters (${err.message}). Open the app from a web server, not by double-clicking it.`, true));
  };
  setTimeout(() => {
    if (!LeagueDB) setStatus("Couldn't reach the league database. Check your internet connection and reload.", true);
  }, 10000);
})();
