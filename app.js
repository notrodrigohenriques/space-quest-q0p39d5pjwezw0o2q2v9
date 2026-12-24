/* Ragnar's Space Quest — child-facing only. Draft quests must never render. */
(() => {
  const TZ = "America/Regina";
  const STORE = "ragnar-quest-state-v1";
  const MIGRATIONS_KEY = "ragnar-quest-migrations";
  const DB_NAME = "ragnar-quest";
  const DB_VER = 2;
  const XP_PER_PAGE = 10;
  const STARS_PER_PAGE = 3;

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const demoMode = params.get("demo");

  let data = null;
  let state = null;
  let pendingBlob = null;
  let pinUiMode = "enter";
  let lastDataSnapshot = "";
  let refreshTimer = null;
  let refreshInFlight = null;
  let lastRefreshAt = 0;
  let uploadNoteState = null;
  let pendingQuestDate = null;
  let pendingResnap = null;
  let qcLastUrl = null;
  let stackViewIndex = 0;
  let caughtUpNotice = null;
  let permissionWatcherBound = false;
  let refreshGesturesBound = false;
  const DATA_POLL_MS = 5 * 60 * 1000;
  const REFRESH_DEBOUNCE_MS = 750;

  function todayISO(override) {
    if (override) return override;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: data?.timezone || TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }

  function friendlyDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 18));
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      weekday: "long",
      month: "long",
      day: "numeric",
    }).format(dt);
  }

  function loadLocalState() {
    try {
      return JSON.parse(localStorage.getItem(STORE) || "null") || {};
    } catch {
      return {};
    }
  }

  function saveLocalState() {
    localStorage.setItem(STORE, JSON.stringify(state));
    syncStateToIdb();
  }

  function isStandalone() {
    return window.navigator.standalone === true ||
      window.matchMedia("(display-mode: standalone)").matches ||
      params.get("standalone") === "1";
  }

  function openQuestPending() {
    return stackCards().length > 0;
  }

  function badgeCountForToday() {
    return openQuestPending() ? 1 : 0;
  }

  async function updateAppBadge() {
    const count = badgeCountForToday();
    try {
      if (count > 0 && "setAppBadge" in navigator) {
        await navigator.setAppBadge(count);
      } else if (count === 0 && "clearAppBadge" in navigator) {
        await navigator.clearAppBadge();
      }
    } catch (err) {
      /* badging is best-effort, especially before a Home Screen install */
    }
  }

  function emptyProgress() {
    return { xp: 0, stars: 0, streak: 0, lastCompletedDate: null, completed: {}, excused: {}, awardedBadges: [] };
  }

  function mergeProgress(server, local, demo) {
    const s = server || emptyProgress();
    const l = local || {};
    const out = {
      xp: Math.max(s.xp || 0, l.xp || 0),
      stars: Math.max(s.stars || 0, l.stars || 0),
      streak: Math.max(s.streak || 0, l.streak || 0),
      lastCompletedDate: laterDate(s.lastCompletedDate, l.lastCompletedDate),
      completed: { ...(s.completed || {}), ...(l.completed || {}) },
      excused: { ...(s.excused || {}), ...(l.excused || {}) },
      awardedBadges: Array.from(new Set([...(s.awardedBadges || data.awardedBadges || []), ...(l.awardedBadges || [])])),
      pin: l.pin || null,
    };
    if (demo && data.demo) {
      Object.assign(out.completed, data.demo.completed || {});
      out.awardedBadges = Array.from(new Set([...out.awardedBadges, ...(data.demo.awardedBadges || [])]));
      const n = Object.keys(out.completed).length;
      out.xp = Math.max(out.xp, n * XP_PER_PAGE);
      out.stars = Math.max(out.stars, n * STARS_PER_PAGE);
      out.streak = Math.max(out.streak, Math.min(n, 2));
    }
    return out;
  }

  function laterDate(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return a >= b ? a : b;
  }

  function currentLevel() {
    const levels = data.levels || [];
    let found = levels[0] || { level: 1, name: "Space Cadet", xp: 0 };
    for (const lv of levels) {
      if ((state.xp || 0) >= lv.xp) found = lv;
    }
    const next = levels.find((lv) => lv.xp > found.xp);
    return { ...found, next };
  }

  function approvedQuestFor(date) {
    const list = Array.isArray(data.quests) ? data.quests : [];
    const found = list.find((q) => q && q.date === date && q.status === "approved" && q.prompt);
    if (found) return found;
    if (demoMode && data.demo?.quest && data.demo.quest.status === "approved") {
      const q = data.demo.quest;
      if (q.date === date) return q;
    }
    return null;
  }

  function effectiveToday() {
    if (demoMode && data.demo?.today) return data.demo.today;
    return todayISO();
  }

  function isCompleted(date) {
    return Boolean(state.completed && state.completed[date]);
  }

  function isExcused(date) {
    return Boolean(state.excused && state.excused[date]);
  }

  function addDays(iso, n) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + n);
    return dt.toISOString().slice(0, 10);
  }

  function shortPageDate(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !n)) return String(iso || "");
    const [y, m, d] = parts;
    return new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      month: "short",
      day: "numeric",
    }).format(new Date(Date.UTC(y, m - 1, d, 18)));
  }

  function weekdayLong(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !n)) return String(iso || "");
    const [y, m, d] = parts;
    return new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      weekday: "long",
    }).format(new Date(Date.UTC(y, m - 1, d, 18)));
  }

  function weekdayShortDate(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !n)) return shortPageDate(iso);
    const [y, m, d] = parts;
    return new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(new Date(Date.UTC(y, m - 1, d, 18)));
  }

  function catchUpDeadline(date) {
    return addDays(date, 1);
  }

  function inCatchUpWindow(date, today) {
    return Boolean(date && today && date < today && today <= catchUpDeadline(date));
  }

  function isMissedDay(date, today) {
    if (!date || !today || date >= today) return false;
    if (isCompleted(date) || isExcused(date)) return false;
    return Boolean(approvedQuestFor(date));
  }

  function missedDates(today) {
    const day = today || effectiveToday();
    const list = Array.isArray(data.quests) ? data.quests : [];
    return list
      .map((q) => q && q.date)
      .filter((d) => isMissedDay(d, day))
      .sort();
  }

  /* Up to 2 most recent misses, oldest of those first. Older ones stay off the stack for Grown-ups. */
  function stackedMissedDates(today) {
    const all = missedDates(today);
    return all.length > 2 ? all.slice(-2) : all;
  }

  function exampleTodayQuest(today) {
    if (params.get("shot") !== "backfill2") return null;
    const planet = (data.planets || []).find((p) => p.date === today);
    return {
      date: today,
      status: "approved",
      title: "One Thing From Today",
      prompt: "Pick one thing from today and tell it so someone who missed it can picture it. Write 8 or more sentences. Tell what it looked like, and add a colour, a sound, or what happened next.",
      powerUp: "Add a colour, a sound, or what happened next, so someone else can picture it.",
      powerUpName: "Picture It",
      example: true,
      planetName: (planet && planet.name) || "Indigo",
    };
  }

  function todayQuest(today) {
    return approvedQuestFor(today) || exampleTodayQuest(today);
  }

  function stackCards() {
    const today = effectiveToday();
    const cards = [];
    stackedMissedDates(today).forEach((date) => {
      const quest = approvedQuestFor(date);
      if (quest) cards.push({ date, quest, kind: "catchup" });
    });
    if (!isCompleted(today) && !isExcused(today)) {
      const quest = todayQuest(today);
      if (quest) cards.push({ date: today, quest, kind: quest.example ? "example" : "today" });
    }
    return cards;
  }

  function snapAllowed(date) {
    const cards = stackCards();
    if (!cards.length) return false;
    const top = cards[0];
    return top.date === date && !isCompleted(date);
  }

  /* Catching up within a day, or skipping a day as excused, keeps the streak. */
  function computeStreak(completed, today) {
    const day = today || effectiveToday();
    const done = completed || (state && state.completed) || {};
    let cur = done[day] ? day : addDays(day, -1);
    let n = 0;
    let guard = 0;
    while (guard < 400) {
      guard += 1;
      if (done[cur]) {
        n += 1;
        cur = addDays(cur, -1);
        continue;
      }
      if (isExcused(cur)) {
        cur = addDays(cur, -1);
        continue;
      }
      if (inCatchUpWindow(cur, day) && approvedQuestFor(cur)) {
        cur = addDays(cur, -1);
        continue;
      }
      if (!approvedQuestFor(cur)) {
        const start = data && data.cycle && data.cycle.start;
        if (start && cur < start) break;
        cur = addDays(cur, -1);
        if (start && cur < start) break;
        continue;
      }
      break;
    }
    return n;
  }

  function excuseQuest(date) {
    if (!date || isCompleted(date) || isExcused(date)) return false;
    if (!approvedQuestFor(date)) return false;
    state.excused = state.excused || {};
    state.excused[date] = { at: new Date().toISOString(), source: "parent-pin" };
    state.streak = computeStreak(state.completed, effectiveToday());
    return true;
  }

  function undoCompletion(date) {
    const rec = state.completed && state.completed[date];
    if (!rec) return false;
    const xp = Number(rec.xp || XP_PER_PAGE);
    const stars = Number(rec.stars || STARS_PER_PAGE);
    delete state.completed[date];
    state.xp = Math.max(0, (state.xp || 0) - xp);
    state.stars = Math.max(0, (state.stars || 0) - stars);
    const remaining = Object.keys(state.completed || {});
    if (state.lastCompletedDate === date) {
      remaining.sort();
      state.lastCompletedDate = remaining.length ? remaining[remaining.length - 1] : null;
    }
    state.streak = computeStreak(state.completed, effectiveToday());
    let badges = new Set(state.awardedBadges || []);
    if (!remaining.length) badges.delete("page-snapper");
    if (state.streak < 3) badges.delete("streak-3");
    if (state.streak < 7) badges.delete("streak-7");
    if (state.streak < 30) badges.delete("streak-30");
    state.awardedBadges = Array.from(badges);
    return true;
  }

  async function photosForDate(date) {
    try {
      const db = await openDB();
      const rows = await new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains("photos")) {
          resolve([]);
          return;
        }
        const tx = db.transaction("photos", "readonly");
        const r = tx.objectStore("photos").getAll();
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
      });
      db.close();
      return (rows || []).filter((row) => row && row.date === date);
    } catch (err) {
      return [];
    }
  }

  function loadMigrations() {
    try { return JSON.parse(localStorage.getItem(MIGRATIONS_KEY) || "[]"); } catch { return []; }
  }

  function saveMigrations(list) {
    localStorage.setItem(MIGRATIONS_KEY, JSON.stringify(list));
  }

  async function runMigrations() {
    const done = loadMigrations();
    const id = "undo-2026-11-26-grownups-test";
    if (done.includes(id)) return false;
    const date = "2026-11-26";
    const rec = state.completed && state.completed[date];
    if (!rec) {
      done.push(id);
      saveMigrations(done);
      return false;
    }
    const photos = await photosForDate(date);
    const hasPhoto = rec.source === "photo" || photos.length > 0;
    if (hasPhoto) {
      done.push(id);
      saveMigrations(done);
      return false;
    }
    const changed = undoCompletion(date);
    if (changed) saveLocalState();
    done.push(id);
    saveMigrations(done);
    return changed;
  }

  function maybeAwardBadges(date) {
    const badges = new Set(state.awardedBadges || []);
    badges.add("page-snapper");
    const streak = computeStreak(state.completed, effectiveToday());
    if (streak >= 3) badges.add("streak-3");
    if (streak >= 7) badges.add("streak-7");
    if (streak >= 30) badges.add("streak-30");
    state.awardedBadges = Array.from(badges);
    state.streak = streak;
  }

  function renderHud() {
    if (!$("hud")) return;
    state.streak = computeStreak(state.completed, effectiveToday());
    const lv = currentLevel();
    $("hud").innerHTML = `
      <div class="chip" title="Level"><strong>Lv ${lv.level}</strong> ${escapeHtml(lv.name)}</div>
      <div class="chip">⭐ <strong>${(state.stars || 0) + bonusStarTotal()}</strong></div>
      <div class="chip">🔥 <strong>${state.streak || 0}</strong> day streak</div>
    `;
  }

  function planetNameFor(date, quest) {
    if (quest && quest.planetName) return quest.planetName;
    const planet = (data.planets || []).find((p) => p.date === date);
    return (planet && planet.name) || "";
  }

  function questSheetHtml(card, opts) {
    const { date, quest, kind } = card;
    const today = effectiveToday();
    const planet = planetNameFor(date, quest);
    const allowed = snapAllowed(date);
    const locked = !allowed;
    const topCatchup = stackCards().find((c) => c.kind === "catchup");
    const lockHint = locked && topCatchup && topCatchup.date !== date
      ? `Finish your ${shortPageDate(topCatchup.date)} page first`
      : "";
    const kicker = kind === "catchup"
      ? `Catch-up Quest${planet ? " · " + planet : ""}`
      : `Today’s Quest${planet ? " · " + planet : ""}`;
    const flags = [];
    if (kind === "catchup") flags.push(`<span class="card-flag catchup">Catch-up</span>`);
    if (kind === "example") flags.push(`<span class="card-flag example">Example</span>`);
    if (kind === "today" || kind === "example") flags.push(`<span class="card-flag today">Today</span>`);
    const dateLabel = kind === "catchup" || kind === "example" || kind === "today"
      ? `<p class="quest-date">${escapeHtml(shortPageDate(date) === shortPageDate(today) && kind !== "catchup" ? formatKidDate(date).replace(/^[^,]+, /, "") : shortPageDate(date) )}</p>`
      : "";
    const displayDate = weekdayShortDate(date);
    const flagsHtml = `<div class="card-flags">${flags.join("")}<p class="quest-date">${escapeHtml(displayDate)}</p></div>`;
    const btnLabel = `📸 Snap my ${shortPageDate(date)} page`;
    const button = locked
      ? `<button type="button" class="btn primary block" disabled aria-disabled="true">${escapeHtml(btnLabel)}</button>
         <p class="snap-lock-hint">${escapeHtml(lockHint)}</p>`
      : `<button type="button" class="btn primary block snap-btn" data-date="${escapeHtml(date)}">${escapeHtml(btnLabel)}</button>
         <p class="snap-tip">Tip: hold the iPad right above your page, so the writing fills the screen.</p>
         ${opts && opts.showNote ? `<p class="upload-note" id="uploadNote"></p>` : ""}`;
    const role = opts && opts.back ? `button` : undefined;
    const aria = kind === "catchup"
      ? `Catch-up quest for ${displayDate}`
      : `Today’s quest`;
    return `
      ${flagsHtml}
      <p class="kicker">${escapeHtml(kicker)}</p>
      <h2 class="quest-title">${escapeHtml(quest.title || "Write your page")}</h2>
      <p class="quest-prompt">${escapeHtml(quest.prompt)}</p>
      ${quest.powerUp ? `<div class="powerup">
        <div class="bolt" aria-hidden="true">⚡</div>
        <p><span class="label">Power-up${quest.powerUpName ? " · " + escapeHtml(quest.powerUpName) : ""}</span>${escapeHtml(quest.powerUp)}</p>
      </div>` : ""}
      ${button}`;
  }

  function catchupIntro(cards) {
    const catchups = cards.filter((c) => c.kind === "catchup");
    const hasToday = cards.some((c) => c.kind === "today" || c.kind === "example");
    if (!catchups.length) return "";
    if (catchups.length === 1) {
      const day = weekdayLong(catchups[0].date);
      return hasToday
        ? `You have a catch-up page from ${day}. Finish it first, then today’s quest unlocks!`
        : `You have a catch-up page from ${day}.`;
    }
    const days = catchups.map((c) => weekdayLong(c.date));
    const list = days.length === 2 ? `${days[0]} and ${days[1]}` : days.join(", ");
    return hasToday
      ? `You have catch-up pages from ${list}. Finish those first, then today’s quest unlocks!`
      : `You have catch-up pages from ${list}.`;
  }

  function tabLabel(card, catchupNumber) {
    if (card.kind === "catchup") {
      return {
        mark: `<span class="seg-mark num" aria-hidden="true">${catchupNumber}</span>`,
        copy: `<span class="seg-copy"><strong>Catch-up</strong> · ${escapeHtml(weekdayShortDate(card.date))}</span>`,
        locked: false,
        aria: `Catch-up, ${weekdayShortDate(card.date)}`,
      };
    }
    const locked = !snapAllowed(card.date);
    return {
      mark: locked
        ? `<span class="seg-mark lock" aria-hidden="true">🔒</span>`
        : `<span class="seg-mark" aria-hidden="true">🚀</span>`,
      copy: `<span class="seg-copy"><strong>Today</strong> · ${escapeHtml(weekdayShortDate(card.date))}</span>`,
      locked,
      aria: locked
        ? `Today, ${weekdayShortDate(card.date)}, locked until catch-up is done`
        : `Today, ${weekdayShortDate(card.date)}`,
    };
  }

  /* ===== Homeport Holiday Break (Dec 24-27, 2026; Voyage 2 starts Mon Dec 28) =====
     data.json -> holidayBreak. While active, the "Today's Quest" area shows the
     Holiday Break card (Voyage 1 celebration + Launch Ragnar's World). The planet
     map, scorecards, badges and Message Mission Control stay as they are. */
  function holidayBreakConfig() {
    const h = data && data.holidayBreak;
    if (!h || typeof h !== "object" || h.enabled !== true) return null;
    return h;
  }

  function holidayBreakActive() {
    const h = holidayBreakConfig();
    if (!h) return false;
    const today = effectiveToday();
    const from = h.from || h.startDate;
    const to = h.to || from;
    const next = h.nextVoyageDate;
    if (!from || !to) return false;
    if (next && today >= next) return false;
    if (today > to) return false;
    if (today >= from) return true;
    // startDate (e.g. Dec 23): only once that day's page is turned in.
    if (h.startDate && today >= h.startDate && today < from) {
      return h.activeAfterTodayDone === true ? isCompleted(today) : true;
    }
    return false;
  }

  function holidayBreakMessageHtml(msg) {
    return escapeHtml(String(msg || "")).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  }

  function holidayBreakHtml() {
    const h = holidayBreakConfig() || {};
    const reward = (data && data.voyageReward) || {};
    const planets = (data && data.planets) || [];
    const lit = planets.filter((p) => isCompleted(p.date)).length;
    const total = planets.length || 28;
    const days = (data.cycle && data.cycle.days) || total;
    const streak = Math.max(computeStreak(state.completed, effectiveToday()) || 0, Number(state.streak) || 0);
    const stars = (state.stars || 0) + bonusStarTotal();
    const xp = state.xp || 0;
    const lv = currentLevel();
    const have = new Set(state.awardedBadges || []);
    const earned = (data.badges || []).filter((b) => have.has(b.id));
    const art = typeof rewardPlanetArt === "function" ? rewardPlanetArt("h") : "";
    const launchUrl = rewardSafeUrl(reward.launchUrl, "roblox://experiences/start?placeId=125711690034443");
    const fallbackUrl = rewardSafeUrl(reward.fallbackUrl, "https://www.roblox.com/games/125711690034443");
    const msg = h.message || "You finished every single planet of Voyage 1! Take a break for Christmas—**Voyage 2 launches Monday, Dec 28**.";
    return `<section class="card holiday-card" id="holidayBreakCard" aria-labelledby="holidayTitle">
      <div class="hb-head">
        <div class="hb-art" aria-hidden="true">
          <span class="hb-planet">${art}</span>
          <span class="hb-deco hb-tree">🎄</span>
          <span class="hb-deco hb-rocket">🚀</span>
        </div>
        <div class="hb-titles">
          <p class="hb-eyebrow">🏆 ${escapeHtml(h.eyebrow || "Voyage 1 Complete!")}</p>
          <h2 class="hb-title" id="holidayTitle">${escapeHtml(h.title || "Homeport Holiday Break!")}</h2>
        </div>
      </div>
      <ul class="hb-stats" aria-label="Your Voyage 1 achievements">
        <li class="hb-stat"><span class="hb-stat-main">🔥 ${streak}-day streak</span><span class="hb-stat-sub">${lit}/${total} planets lit!</span></li>
        <li class="hb-stat"><span class="hb-stat-main">⭐ ${stars} stars</span><span class="hb-stat-sub">collected</span></li>
        <li class="hb-stat"><span class="hb-stat-main">⚡ ${xp} XP</span><span class="hb-stat-sub">Level ${lv.level} ${escapeHtml(lv.name)}</span></li>
        <li class="hb-stat"><span class="hb-stat-main">🏅 ${earned.length} badges</span><span class="hb-stat-sub">earned</span></li>
      </ul>
      ${earned.length ? `<ul class="hb-badges" aria-label="Badges you earned">${earned.map((b) => `<li class="hb-badge" title="${escapeHtml(b.name)}"><span aria-hidden="true">${b.emoji || "🏅"}</span><span class="hb-badge-name">${escapeHtml(b.name)}</span></li>`).join("")}</ul>` : ""}
      <p class="hb-msg">${holidayBreakMessageHtml(msg)}</p>
      <div class="hb-actions">
        <a class="btn primary hb-launch" id="holidayLaunch" href="${escapeHtml(launchUrl)}"><span aria-hidden="true">🚀</span> ${escapeHtml(reward.launchLabel || "Launch Ragnar's World")}</a>
        <a class="hb-fallback" id="holidayFallback" href="${escapeHtml(fallbackUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(reward.fallbackLabel || "Open on Roblox.com")}</a>
      </div>
      <p class="hb-foot">Tap any lit planet on your Voyage ${(data.cycle && data.cycle.id) || 1} map to see its scorecard. (${days} days complete!)</p>
    </section>`;
  }

  function renderQuest() {
    const area = $("questArea") || $("questCard");
    if (!area) return;
    if (holidayBreakActive()) {
      area.innerHTML = holidayBreakHtml();
      area.classList.add("holiday-active");
      return;
    }
    area.classList.remove("holiday-active");
    const today = effectiveToday();
    const cards = stackCards();
    const doneToday = isCompleted(today);
    const todayQ = todayQuest(today);

    if (!cards.length) {
      const start = data.cycle && data.cycle.start;
      const beforeStart = start && today < start;
      const planet = (data.planets || []).find((p) => p.date === today);
      const banner = caughtBannerHtml();
      if (doneToday && todayQ) {
        area.innerHTML = `${banner}<section class="card quest-card" id="questCard">
          <div class="done-banner">Mission complete — ${escapeHtml((planet && planet.name) || "today’s planet")} is lit!</div>
          <p class="kicker">Today’s Quest${planet ? " · " + escapeHtml(planet.name) : ""}</p>
          <h2 class="quest-title">${escapeHtml(todayQ.title || "Write your page")}</h2>
          <p class="muted">You already turned in today’s page. Nice work, explorer.</p>
        </section>`;
        return;
      }
      area.innerHTML = `${banner}<section class="card quest-card" id="questCard">
        <div class="waiting">
          <p class="kicker">Today’s Quest</p>
          <h2>${beforeStart ? "Your voyage starts soon" : "A new quest is on its way"}</h2>
          <p>${beforeStart
            ? "Your first planet will light up when a quest is ready. Keep your pencil close!"
            : "When today’s quest is ready, it will appear right here."}</p>
        </div>
      </section>`;
      return;
    }

    if (stackViewIndex >= cards.length) stackViewIndex = 0;
    if (stackViewIndex < 0) stackViewIndex = 0;
    const selected = cards[stackViewIndex] || cards[0];
    const showTabs = cards.length > 1;
    const intro = catchupIntro(cards);
    const banner = caughtBannerHtml();
    let catchupNumber = 0;
    const tabsHtml = showTabs
      ? `<div class="seg-tabs count-${cards.length}" role="tablist" aria-label="Which quest to look at" style="--tab-count:${cards.length}">
        ${cards.map((card, i) => {
          if (card.kind === "catchup") catchupNumber += 1;
          const label = tabLabel(card, catchupNumber);
          const on = i === stackViewIndex;
          const lockedCls = label.locked ? " locked" : "";
          return `<button type="button" class="seg-tab${on ? " on" : ""}${lockedCls}" role="tab" id="questTab-${card.date}" data-index="${i}" aria-selected="${on ? "true" : "false"}" aria-controls="questCard" aria-label="${escapeHtml(label.aria)}">${label.mark}${label.copy}</button>`;
        }).join("")}
      </div>`
      : "";

    area.innerHTML = `
      ${intro ? `<p class="stack-intro">${escapeHtml(intro)}</p>` : ""}
      ${banner}
      ${tabsHtml}
      <section class="card quest-card" id="questCard" role="tabpanel" aria-labelledby="questTab-${selected.date}">${questSheetHtml(selected, { showNote: true })}</section>`;

    area.querySelectorAll(".snap-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const date = btn.getAttribute("data-date");
        if (!snapAllowed(date)) return;
        pendingQuestDate = date;
        pendingResnap = null;
        const note = $("previewDateNote");
        if (note) note.textContent = `If the writing is easy to see, you’re ready. This will be saved as your ${shortPageDate(date)} page.`;
        $("pagePhoto").click();
      });
    });
    area.querySelectorAll(".seg-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = Number(btn.getAttribute("data-index"));
        if (!Number.isFinite(next) || next === stackViewIndex) return;
        stackViewIndex = next;
        renderQuest();
      });
    });
    const note = $("uploadNote");
    if (note && uploadNoteState) {
      note.className = uploadNoteState.className;
      note.textContent = uploadNoteState.text;
    }
  }

  function caughtBannerHtml() {
    if (!caughtUpNotice || !caughtUpNotice.date) return "";
    const when = shortPageDate(caughtUpNotice.date);
    const remaining = stackCards();
    const next = remaining[0];
    let detail = "";
    if (next && (next.kind === "today" || next.kind === "example")) {
      detail = " Today’s quest is unlocked, and your streak is still going.";
    } else if (next && next.kind === "catchup") {
      detail = ` Your ${shortPageDate(next.date)} page is next.`;
    } else {
      detail = " Your streak is still going.";
    }
    return `<div class="caught-banner" role="status"><span class="caught-check" aria-hidden="true">✓</span><p><strong>${escapeHtml(when)} caught up.</strong>${escapeHtml(detail)}</p></div>`;
  }

  /* Strengths refresh (mockup): an item can be a plain string, or { text, new: true }.
     data.strengthsHistory (optional) = past strengths, shown on My profile so older wins aren't lost. */
  function strengthItem(s) {
    return typeof s === "string" ? { text: s, new: false } : { text: (s && s.text) || "", new: !!(s && s.new) };
  }
  const NEW_TAG = '<span class="new-tag">New!</span>';
  function renderStrengths() {
    const maxShown = Number(data.strengthsMax) > 0 ? Number(data.strengthsMax) : 3;
    $("strengths").innerHTML = (data.strengths || [])
      .slice(0, maxShown)
      .map(strengthItem)
      .map((s) => `<li${s.new ? ' class="is-new"' : ""}>${escapeHtml(s.text)}${s.new ? " " + NEW_TAG : ""}</li>`)
      .join("");
    $("levelUp").textContent = data.levelUpNext || "";
  }
  function renderStrengthsHistory() {
    const card = $("pastStrengthsCard");
    if (!card) return;
    const hist = Array.isArray(data.strengthsHistory) ? data.strengthsHistory : [];
    card.hidden = !hist.length;
    $("pastStrengths").innerHTML = hist.map((h) => {
      const when = h && h.until ? `<span class="past-when">${escapeHtml(h.until)}</span>` : "";
      return `<li>${escapeHtml((h && h.text) || h)}${when}</li>`;
    }).join("");
  }

  function roundedStarPath(cx, cy, outerR, innerR, rounding) {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const angle = (-90 + i * 36) * Math.PI / 180;
      const r = i % 2 === 0 ? outerR : innerR;
      pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
    }
    const n = pts.length;
    let d = "";
    for (let i = 0; i < n; i++) {
      const prev = pts[(i + n - 1) % n];
      const curr = pts[i];
      const next = pts[(i + 1) % n];
      const v1x = prev[0] - curr[0], v1y = prev[1] - curr[1];
      const v2x = next[0] - curr[0], v2y = next[1] - curr[1];
      const l1 = Math.hypot(v1x, v1y) || 1;
      const l2 = Math.hypot(v2x, v2y) || 1;
      const d1 = Math.min(rounding, l1 * 0.45);
      const d2 = Math.min(rounding, l2 * 0.45);
      const p1x = curr[0] + v1x / l1 * d1;
      const p1y = curr[1] + v1y / l1 * d1;
      const p2x = curr[0] + v2x / l2 * d2;
      const p2y = curr[1] + v2y / l2 * d2;
      d += (i === 0 ? "M" : "L") + p1x.toFixed(2) + "," + p1y.toFixed(2);
      d += "Q" + curr[0].toFixed(2) + "," + curr[1].toFixed(2) + " " + p2x.toFixed(2) + "," + p2y.toFixed(2);
    }
    return d + "Z";
  }

  function mapleStarSvg(planet, locked) {
    const id = "ms" + String((planet && planet.id) || "star");
    const path = roundedStarPath(37, 37, 36.8, 22.1, 11);
    const fill = locked ? "#2a315c" : ((planet && planet.color) || "#ffc14d");
    const shade = locked
      ? ""
      : `<g clip-path="url(#${id}c)"><path d="${path}" fill="rgba(0,0,0,.18)" transform="translate(10 8)"/></g>`;
    return `<svg class="orb-star" viewBox="0 0 74 74" aria-hidden="true" focusable="false">
      <defs><clipPath id="${id}c"><path d="${path}"/></clipPath></defs>
      <path d="${path}" fill="${fill}"/>
      ${shade}
    </svg>`;
  }

  /* ===== Voyage map art: every planet is a flat shape from one family =====
     Flat fill, the same lower-right crescent shade as the round planets, cream centre star when
     lit, gold badge, soft drop shadow, 74px footprint. Data: planets[].shape (+ optional colors[]). */
  const NOSHADE = "#2a315c";
  const GLYPH = { // [dx, dy, scale] for the centre ★ / 🚀 / •
    sparkle: [0, 1, 0.7], cloud: [0, 4, 1], spotted: [0, 0, 1], banded: [0, 0, 1], twotone: [0, 0, 1],
    asteroid: [0, 0, 1], ringed: [0, -2, 0.9], orbit: [3, 3, 0.95], comet: [13, 13, 0.85],
    crescent: [-21, 3, 0.68], egg: [0, -3, 0.95], hexagon: [0, 0, 1],
  };
  function artMix(hex, k) { // darken toward black by k
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * (1 - k)));
    return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  }
  function artAttrs(o, stroke, sw) {
    o = o || {};
    let s = "";
    if (o.fill) s += ` fill="${o.fill}"` + (stroke ? ` stroke="${o.fill}" stroke-width="${sw}" stroke-linejoin="round"` : "");
    if (o.tf) s += ` transform="${o.tf}"`;
    return s;
  }
  function polyPts(n, cx, cy, outerR, innerR, rot) {
    const pts = [];
    const m = innerR ? n * 2 : n;
    for (let i = 0; i < m; i++) {
      const a = (rot + i * (360 / m)) * Math.PI / 180;
      const r = innerR ? (i % 2 === 0 ? outerR : innerR) : outerR;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return pts;
  }
  function roundedPoly(pts, rounding) {
    const n = pts.length;
    let d = "";
    for (let i = 0; i < n; i++) {
      const prev = pts[(i + n - 1) % n], curr = pts[i], next = pts[(i + 1) % n];
      const v1x = prev[0] - curr[0], v1y = prev[1] - curr[1], v2x = next[0] - curr[0], v2y = next[1] - curr[1];
      const l1 = Math.hypot(v1x, v1y) || 1, l2 = Math.hypot(v2x, v2y) || 1;
      const d1 = Math.min(rounding, l1 * 0.45), d2 = Math.min(rounding, l2 * 0.45);
      d += (i === 0 ? "M" : "L") + (curr[0] + v1x / l1 * d1).toFixed(2) + "," + (curr[1] + v1y / l1 * d1).toFixed(2);
      d += "Q" + curr[0].toFixed(2) + "," + curr[1].toFixed(2) + " " + (curr[0] + v2x / l2 * d2).toFixed(2) + "," + (curr[1] + v2y / l2 * d2).toFixed(2);
    }
    return d + "Z";
  }
  function blobPath(seed, cx, cy, base) {
    // lumpy asteroid: smooth closed curve through 9 wobbly points (seeded, so it never changes)
    let s = seed * 9301 + 49297;
    const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
    const n = 9, pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i * 360 / n + (rnd() - 0.5) * 16 - 90) * Math.PI / 180;
      const r = base * (0.82 + rnd() * 0.2);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i + n - 1) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d += `C${c1[0].toFixed(2)},${c1[1].toFixed(2)} ${c2[0].toFixed(2)},${c2[1].toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`;
    }
    return d + "Z";
  }
  function crescentPath(c1, r1, c2, r2) {
    const dx = c2[0] - c1[0], dy = c2[1] - c1[1], d = Math.hypot(dx, dy);
    const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
    const mx = c1[0] + a * dx / d, my = c1[1] + a * dy / d;
    const p1 = [mx + h * dy / d, my - h * dx / d], p2 = [mx - h * dy / d, my + h * dx / d];
    const f = (p) => p[0].toFixed(2) + "," + p[1].toFixed(2);
    return `M${f(p1)}A${r1},${r1} 0 1 0 ${f(p2)}A${r2},${r2} 0 1 1 ${f(p1)}Z`;
  }
  const disc = (cx, cy, r) => (o) => `<circle cx="${cx}" cy="${cy}" r="${r}"${artAttrs(o)}/>`;
  const dot = (cx, cy, r, fill) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
  const SHAPES = {
    spotted: (c) => [{ geo: disc(37, 37, 37), fill: c[0], deco: dot(19, 25, 6.5, c[1]) + dot(55, 20, 4, c[1]) + dot(52, 54, 8.5, c[1]) + dot(17, 52, 4, c[1]) }],
    banded: (c) => [{ geo: disc(37, 37, 37), fill: c[0],
      deco: `<rect x="-12" y="13" width="100" height="12" fill="${c[1]}" transform="rotate(-14 37 37)"/><rect x="-12" y="49" width="100" height="9" fill="${c[2] || c[1]}" transform="rotate(-14 37 37)"/>` }],
    twotone: (c) => [{ geo: disc(37, 37, 37), fill: c[0], deco: `<path d="M-10,80 L80,-10 L90,90Z" fill="${c[1]}"/>` }],
    ringed: (c) => {
      const ring = c[1] || artMix(c[0], 0.25);
      const g = 'transform="rotate(20 37 40)"';
      const arc = (sweep, col) => `<path d="M1.5,40 A35.5,11 0 0 ${sweep} 72.5,40" fill="none" stroke="${col}" stroke-width="7" stroke-linecap="round" ${g}/>`;
      return [
        { raw: arc(1, artMix(ring, 0.22)), sil: (f) => `<ellipse cx="37" cy="40" rx="35.5" ry="11" fill="none" stroke="${f}" stroke-width="7" ${g}/>` },
        { geo: disc(37, 34, 25), fill: c[0] },
        { raw: arc(0, ring) },
      ];
    },
    orbit: (c) => [
      { geo: disc(41, 41, 27), fill: c[0] },
      { geo: disc(14, 14, 10), fill: c[1] || artMix(c[0], 0.2) },
    ],
    comet: (c) => {
      const H = [50, 50], R = 23, tip = [4, 5];
      const ux = tip[0] - H[0], uy = tip[1] - H[1], L = Math.hypot(ux, uy), px = -uy / L, py = ux / L;
      const tail = (k, tipK) => {
        const t = [H[0] + ux * tipK, H[1] + uy * tipK];
        const U = [H[0] + px * R * k, H[1] + py * R * k], D = [H[0] - px * R * k, H[1] - py * R * k];
        const q = (A) => { const m = [(A[0] + t[0]) / 2, (A[1] + t[1]) / 2], ax = [(H[0] + t[0]) / 2, (H[1] + t[1]) / 2]; return [m[0] + (ax[0] - m[0]) * 0.45, m[1] + (ax[1] - m[1]) * 0.45]; };
        const qa = q(U), qd = q(D), f = (p) => p[0].toFixed(1) + "," + p[1].toFixed(1);
        return `M${f(U)}Q${f(qa)} ${f(t)}Q${f(qd)} ${f(D)}Z`;
      };
      return [
        { raw: `<path d="${tail(0.9, 1)}" fill="${c[1] || artMix(c[0], -0.3)}" stroke="${c[1] || "#bfe6ff"}" stroke-width="3" stroke-linejoin="round"/>`, sil: (f) => `<path d="${tail(0.9, 1)}" fill="${f}" stroke="${f}" stroke-width="3" stroke-linejoin="round"/>` },
        { raw: `<path d="${tail(0.48, 0.64)}" fill="${c[2] || "#eaf6ff"}" stroke="${c[2] || "#eaf6ff"}" stroke-width="2" stroke-linejoin="round"/>` },
        { geo: disc(H[0], H[1], R), fill: c[0] },
      ];
    },
    crescent: (c) => { const d = crescentPath([37, 37], 34, [55, 28], 27); return [{ geo: (o) => `<path d="${d}"${artAttrs(o, true, 3)}/>`, fill: c[0] }]; },
    asteroid: (c, p) => { const d = blobPath(p.id, 37, 37, 36.5); const k = c[1] || artMix(c[0], 0.14);
      return [{ geo: (o) => `<path d="${d}"${artAttrs(o)}/>`, fill: c[0], deco: dot(21, 27, 5.5, k) + dot(53, 52, 7, k) + dot(52, 19, 3.5, k) + dot(21, 54, 3, k) }]; },
    egg: (c) => { const d = "M37,2 C56,2 69,27 69,46 C69,61 55,72 37,72 C19,72 5,61 5,46 C5,27 18,2 37,2Z";
      return [{ geo: (o) => `<path d="${d}"${artAttrs(o)}/>`, fill: c[0], deco: `<path d="M-5,57 L8,49 L20,57 L33,49 L46,57 L59,49 L72,57 L84,51 V90 H-5Z" fill="${c[1] || artMix(c[0], 0.2)}"/>` }]; },
    cloud: (c) => [{ geo: (o) => { const a = artAttrs(o); return `<rect x="3" y="38" width="68" height="27" rx="13.5"${a}/><circle cx="23" cy="40" r="15"${a}/><circle cx="41" cy="30" r="21"${a}/><circle cx="58" cy="41" r="14"${a}/>`; }, fill: c[0] }],
    sparkle: (c) => { const d = roundedPoly(polyPts(4, 37, 37, 38, 19.5, -90), 10); return [{ geo: (o) => `<path d="${d}"${artAttrs(o)}/>`, fill: c[0] }]; },
    hexagon: (c) => { const d = roundedPoly(polyPts(6, 37, 37, 38, 0, 0), 9), d2 = roundedPoly(polyPts(6, 37, 37, 21, 0, 0), 5);
      return [{ geo: (o) => `<path d="${d}"${artAttrs(o)}/>`, fill: c[0], deco: `<path d="${d2}" fill="${c[1] || artMix(c[0], 0.15)}"/>` }]; },
  };
  function artSvg(p, locked) {
    const c = (p.colors && p.colors.length ? p.colors : [p.color]);
    const layers = SHAPES[p.shape](c, p);
    const id = "pa" + p.id;
    let defs = "", out = "";
    layers.forEach((L, i) => {
      const lid = id + "_" + i;
      if (L.raw) { out += locked ? (L.sil ? L.sil(NOSHADE) : "") : L.raw; return; }
      if (locked) { out += L.geo({ fill: NOSHADE }); return; }
      defs += `<clipPath id="${lid}c">${L.geo({})}</clipPath>`
        + `<mask id="${lid}m" maskUnits="userSpaceOnUse" x="-30" y="-30" width="134" height="134"><rect x="-30" y="-30" width="134" height="134" fill="#fff"/>${L.geo({ fill: "#000", tf: "translate(-10 -8)" })}</mask>`;
      out += L.geo({ fill: L.fill });
      if (L.deco) out += `<g clip-path="url(#${lid}c)">${L.deco}</g>`;
      out += `<g clip-path="url(#${lid}c)"><rect x="-30" y="-30" width="134" height="134" fill="rgba(0,0,0,.18)" mask="url(#${lid}m)"/></g>`;
    });
    return `<svg class="orb-art" viewBox="0 0 74 74" aria-hidden="true" focusable="false"><defs>${defs}</defs>${out}</svg>`;
  }
  function artGlyph(p, glyph) {
    if (!glyph) return "";
    const g = GLYPH[p.shape] || [0, 0, 1];
    return `<span class="orb-glyph" style="transform:translate(${g[0]}px,${g[1]}px);font-size:${Math.round(26 * g[2])}px">${glyph}</span>`;
  }

  function renderMap() {
    const today = effectiveToday();
    const planets = data.planets || [];
    $("planetMap").innerHTML = planets.map((p) => {
      const done = isCompleted(p.date);
      const skipped = isExcused(p.date);
      const locked = p.date > today && !done;
      const isToday = p.date === today;
      const missed = isMissedDay(p.date, today);
      const isStar = p.shape === "star";
      const isArt = isStar || Boolean(SHAPES[p.shape]);
      const cls = ["planet", isArt ? "art" : "", isStar ? "star" : "", p.shape ? "shape-" + p.shape : "", done ? "done" : "", locked ? "locked" : "", isToday ? "today" : "", skipped ? "skipped" : ""]
        .filter(Boolean).join(" ");
      const label = locked ? "Not yet" : done ? "Lit! · tap" : skipped ? "Skipped" : missed ? "Catch-up" : isToday ? "Today" : p.name;
      const glyph = done ? "★" : isToday ? "🚀" : locked ? "•" : "";
      const mark = isStar
        ? mapleStarSvg(p, locked) + (glyph ? `<span class="orb-glyph">${glyph}</span>` : "")
        : isArt ? artSvg(p, locked) + artGlyph(p, glyph) : glyph;
      const inner = `
        <span class="orb" style="background:${p.color}" aria-hidden="true">${mark}</span>
        <span class="pname">${escapeHtml(p.name)}</span>
        <span class="pname muted">${escapeHtml(label)}</span>`;
      if (done) {
        const card = scorecardFor(p.date);
        const chapter = (card && card.title) || p.name;
        return `<li class="${cls}">
          <button type="button" class="planet-btn" data-date="${escapeHtml(p.date)}" aria-label="See your scores for ${escapeHtml(chapter)}, ${escapeHtml(formatKidDate(p.date))}">${inner}
          </button>
        </li>`;
      }
      return `<li class="${cls}">${inner}</li>`;
    }).join("");
    const doneCount = planets.filter((p) => isCompleted(p.date)).length;
    const tapHint = doneCount ? " · Tap a lit planet to see your score" : "";
    $("mapCaption").textContent = `${doneCount} of ${planets.length} planets lit · Voyage 1${tapHint}`;
  }

  function scorecardFor(date) {
    const cards = (data && data.scorecards) || {};
    return cards[date] || null;
  }

  function areaLabel(key) {
    const small = new Set(["and", "or", "of", "the", "a", "an"]);
    return String(key || "")
      .split(/[-_\s]+/)
      .filter(Boolean)
      .map((w, idx) => {
        const lower = w.toLowerCase();
        if (idx > 0 && small.has(lower)) return lower;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(" ");
  }

  function formatKidDate(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !n)) return String(iso || "");
    const [y, m, d] = parts;
    return new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      weekday: "long",
      month: "short",
      day: "numeric",
    }).format(new Date(Date.UTC(y, m - 1, d, 18)));
  }

  function scoreAreas(card) {
    const raw = card && card.scores && typeof card.scores === "object" ? card.scores : {};
    return Object.keys(raw).filter((k) => typeof raw[k] === "number" && isFinite(raw[k]));
  }

  let scoreReturnFocus = null;

  /* Popups are capped to the visible height. Setting it from innerHeight (instead of CSS dvh/svh)
     keeps them reachable on older iPadOS and in the home-screen app. */
  function syncAppHeight() {
    /* While the feedback popup is open it follows the visible area (above the iPad keyboard).
       A plain window resize must not reset --app-h to the full screen height. */
    const fb = $("fbOverlay");
    if (fb && !fb.hidden && window.visualViewport) { fbFitViewport(); return; }
    const h = window.innerHeight || document.documentElement.clientHeight;
    if (h) document.documentElement.style.setProperty("--app-h", Math.round(h) + "px");
  }
  syncAppHeight();
  window.addEventListener("resize", syncAppHeight);
  window.addEventListener("orientationchange", () => { syncAppHeight(); setTimeout(syncAppHeight, 300); });


  /* Quest mark (bonus only). scores.quest = { hit, of, asks: [{ text, hit }] }.
     It is never one of the four scored areas (scoreAreas() only lists numbers) and never lowers a score. */
  function questOf(card) {
    const q = card && card.scores && card.scores.quest;
    if (!q || typeof q !== "object") return null;
    const asks = Array.isArray(q.asks)
      ? q.asks.filter((a) => a && typeof a.text === "string" && a.text).map((a) => ({ text: a.text, hit: a.hit === true }))
      : [];
    const of = asks.length || (Number.isFinite(q.of) ? Math.max(0, Math.round(q.of)) : 0);
    if (!of) return null;
    const hit = asks.length ? asks.filter((a) => a.hit).length : Math.max(0, Math.min(of, Math.round(Number(q.hit) || 0)));
    return { asks, of, hit, all: hit === of };
  }

  /* +1 bonus star when every ask is hit. Worked out from the scorecards each time, never stored,
     so it cannot be counted twice and the server star total is never touched. */
  function bonusStarFor(date) {
    const q = questOf(scorecardFor(date));
    return q && q.all && isCompleted(date) ? 1 : 0;
  }
  function bonusStarTotal() {
    return Object.keys((data && data.scorecards) || {}).reduce((n, date) => n + bonusStarFor(date), 0);
  }

  function renderQuestMark(card, date) {
    const box = $("scoreQuest");
    if (!box) return;
    const q = questOf(card);
    if (!q) { box.hidden = true; box.innerHTML = ""; return; }
    const bonus = bonusStarFor(date);
    const rows = q.asks.map((a) => `<li class="quest-ask ${a.hit ? "hit" : "open"}">
        <span class="quest-mark" aria-hidden="true">${a.hit ? "✓" : ""}</span>
        <span class="quest-text">${escapeHtml(a.text)}<span class="sr-only"> — ${a.hit ? "you did it" : "try it next time"}</span></span>
      </li>`).join("");
    box.innerHTML = `<div class="quest-head">
        <p class="quest-title">Quest <strong>${q.hit}</strong> of ${q.of}</p>
        ${bonus ? '<span class="quest-bonus">★ +1 bonus star</span>' : ""}
      </div>${rows ? `<ul class="quest-asks">${rows}</ul>` : ""}`;
    box.hidden = false;
  }

  function openScoreCard(date) {
    const overlay = $("scoreOverlay");
    if (!overlay || !isCompleted(date)) return;
    const card = scorecardFor(date);
    const planet = (data.planets || []).find((p) => p.date === date);
    const title = (card && card.title) || (planet && planet.name) || "Your page";
    $("scoreDate").textContent = formatKidDate(date);
    $("scoreTitle").textContent = title;
    const areasEl = $("scoreAreas");
    const keys = scoreAreas(card);
    if (!keys.length) {
      areasEl.innerHTML = "";
      $("scoreNote").hidden = true;
      $("scoreNote").textContent = "";
      let empty = $("scoreEmpty");
      if (!empty) {
        empty = document.createElement("p");
        empty.id = "scoreEmpty";
        empty.className = "score-empty";
        areasEl.after(empty);
      }
      empty.hidden = false;
      empty.textContent = "Your score will land here after this page is graded.";
    } else {
      const empty = $("scoreEmpty");
      if (empty) empty.hidden = true;
      areasEl.innerHTML = keys.map((key) => {
        const n = Math.max(0, Math.min(10, Math.round(card.scores[key])));
        const stars = Array.from({ length: 10 }, (_, i) =>
          `<span class="score-star${i < n ? " on" : ""}" aria-hidden="true">★</span>`
        ).join("");
        return `<div class="score-area">
          <p class="score-area-name">${escapeHtml(areaLabel(key))}</p>
          <p class="score-area-num"><strong>${n}</strong> out of 10</p>
          <div class="score-stars" role="img" aria-label="${n} out of 10">${stars}</div>
          <div class="score-meter" aria-hidden="true"><span style="width:${n * 10}%"></span></div>
        </div>`;
      }).join("");
      const note = (card && card.note) ? String(card.note) : "";
      $("scoreNote").hidden = !note;
      $("scoreNote").textContent = note;
    }
    renderQuestMark(card, date);
    const active = document.activeElement;
    if (active && active.closest && active.closest(".planet-btn")) {
      scoreReturnFocus = active;
    } else {
      scoreReturnFocus = document.querySelector(`.planet-btn[data-date="${CSS.escape ? CSS.escape(date) : date}"]`);
    }
    syncAppHeight();
    overlay.hidden = false;
    document.body.classList.add("score-open");
    const closeBtn = $("scoreClose");
    if (closeBtn) {
      try { closeBtn.focus({ preventScroll: true }); }
      catch (err) { closeBtn.focus(); }
    }
    const cardBody = overlay.querySelector(".score-modal-body");
    if (cardBody) cardBody.scrollTop = 0;
  }

  function closeScoreCard() {
    const overlay = $("scoreOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.classList.remove("score-open");
    const back = scoreReturnFocus;
    scoreReturnFocus = null;
    if (back && typeof back.focus === "function") {
      try { back.focus(); } catch (_) {}
    }
  }

  function renderBadges() {
    const have = new Set(state.awardedBadges || []);
    $("badges").innerHTML = (data.badges || []).map((b) => {
      const on = have.has(b.id);
      return `<li class="badge ${on ? "earned" : "locked"}">
        <span class="emo">${b.emoji || "🏅"}</span>
        <span class="bname">${escapeHtml(b.name)}</span>
        <span class="bhint">${on ? "You earned this!" : escapeHtml(b.hint || "")}</span>
      </li>`;
    }).join("");
  }

  const PROFILE_AREAS = [
    { key: "handwriting", label: "Handwriting", color: "#ffd166" },
    { key: "details", label: "Details", color: "#7ec8ff" },
    { key: "sentence-variety", label: "Sentence variety", color: "#c4b5fd" },
    { key: "spelling-and-punctuation", label: "Spelling and punctuation", color: "#7dffc4" },
  ];
  const GRADE3_LINE = 7;

  function scoreDays() {
    const cards = (data && data.scorecards) || {};
    return Object.keys(cards)
      .sort()
      .map((date) => ({ date, title: cards[date].title, scores: cards[date].scores || {} }));
  }

  function shortChartLabel(iso, many) {
    const parts = String(iso || "").split("-");
    const m = Number(parts[1]);
    const d = Number(parts[2]);
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    if (!m || !d) return String(iso || "");
    return many ? `${m}/${d}` : `${months[m - 1]} ${d}`;
  }

  function avgNums(nums) {
    if (!nums.length) return null;
    return nums.reduce((a, b) => a + b, 0) / nums.length;
  }

  function fmtAvg(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    return (Math.round(n * 10) / 10).toFixed(1).replace(/\.0$/, "");
  }

  function chartSVG(days, key, color) {
    const w = 320, h = 118, padL = 22, padR = 10, padT = 16, padB = 22;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;
    const yOf = (v) => padT + innerH * (1 - v / 10);
    const xs = days.map((_, i) => padL + (days.length === 1 ? innerW / 2 : (i * innerW) / (days.length - 1)));
    const vals = days.map((d) => Number(d.scores[key]));
    const gy = yOf(GRADE3_LINE);
    const pts = vals.map((v, i) => `${xs[i].toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
    const dots = vals.map((v, i) =>
      `<circle class="score-dot" cx="${xs[i].toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="4.5" style="fill:${color}"></circle>`
    ).join("");
    const labels = days.map((d, i) => {
      const show = days.length <= 6 || i === 0 || i === days.length - 1 || (i + 1) % 3 === 0;
      if (!show) return "";
      const label = shortChartLabel(d.date, days.length > 7);
      return `<text class="axis-label" x="${xs[i].toFixed(1)}" y="${h - 6}" text-anchor="middle">${label}</text>`;
    }).join("");
    return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeHtml(areaLabel(key))} scores">
    <line x1="${padL}" y1="${gy}" x2="${w - padR}" y2="${gy}" stroke="#ffd166" stroke-width="1.6" stroke-dasharray="4 4"></line>
    <text class="guide-label" x="${w - padR}" y="${gy - 5}" text-anchor="end">7 · Grade 3</text>
    <polyline fill="none" stroke="${color}" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" points="${pts}"></polyline>
    ${dots}
    ${labels}
  </svg>`;
  }

  function profileCopy(days) {
    if (!days.length) {
      return {
        banner: "Your scores will show up here after a page is graded.",
        stronger: "Getting stronger will appear once you have 14 days of scores.",
      };
    }
    if (days.length < 14) {
      return {
        banner: `Trend needs 14 days (this week vs the week before). You have ${days.length} so far, so here is your average next to the Grade 3 line (7).`,
        stronger: "Getting stronger isn’t ready yet — we need 14 days to see what rose the most. Keep practising handwriting, especially the ends of your lines.",
      };
    }
    const last7 = days.slice(-7);
    const prior7 = days.slice(-14, -7);
    let best = null;
    for (const area of PROFILE_AREAS) {
      const a = avgNums(last7.map((d) => Number(d.scores[area.key])).filter((n) => !Number.isNaN(n)));
      const b = avgNums(prior7.map((d) => Number(d.scores[area.key])).filter((n) => !Number.isNaN(n)));
      if (a == null || b == null) continue;
      const delta = a - b;
      if (!best || delta > best.delta) best = { area, delta, a, b };
    }
    if (best && best.delta > 0) {
      return {
        banner: "This week compared with the week before.",
        stronger: `Getting stronger: ${best.area.label}! Your last 7 days averaged ${fmtAvg(best.a)}, up from ${fmtAvg(best.b)}.`,
      };
    }
    return {
      banner: "This week compared with the week before.",
      stronger: "Keep practising the areas still under the Grade 3 line.",
    };
  }

  function renderProfile() {
    const streakEl = $("profileStreak");
    const grid = $("chartGrid");
    if (!streakEl || !grid) return;
    streakEl.innerHTML = `🔥 <strong>${state.streak || 0}</strong> day streak`;
    const days = scoreDays();
    const copy = profileCopy(days);
    if ($("trendBanner")) $("trendBanner").textContent = copy.banner;
    if ($("strongerText")) $("strongerText").textContent = copy.stronger;
    if (!days.length) {
      grid.innerHTML = "";
      return;
    }
    grid.innerHTML = PROFILE_AREAS.map((area) => {
      const values = days.map((d) => Number(d.scores[area.key])).filter((n) => !Number.isNaN(n));
      const a = avgNums(values);
      return `<article class="chart-card">
      <h3>${escapeHtml(area.label)}</h3>
      <p class="chart-avg">Average so far: <strong>${fmtAvg(a)}</strong> / 10</p>
      ${chartSVG(days, area.key, area.color)}
      <p class="chart-legend"><span class="dot-score" style="--c:${area.color}">Your scores</span><span class="dot-guide">Grade 3 line</span></p>
    </article>`;
    }).join("");
  }

  function currentViewParam() {
    return new URLSearchParams(location.search).get("view") || "home";
  }

  function showProfile(opts) {
    const push = !opts || opts.push !== false;
    const home = $("homeView");
    const profile = $("profileView");
    if (!home || !profile) return;
    closeScoreCard();
    home.hidden = true;
    profile.hidden = false;
    window.scrollTo(0, 0);
    if (push && currentViewParam() !== "profile") {
      const q = new URLSearchParams(location.search);
      q.set("view", "profile");
      history.pushState({ view: "profile" }, "", `${location.pathname}?${q}${location.hash}`);
    }
  }

  function showHome(opts) {
    const push = !opts || opts.push !== false;
    const home = $("homeView");
    const profile = $("profileView");
    if (!home || !profile) return;
    profile.hidden = true;
    home.hidden = false;
    window.scrollTo(0, 0);
    if (push && currentViewParam() === "profile") {
      const q = new URLSearchParams(location.search);
      q.delete("view");
      const qs = q.toString();
      history.pushState({ view: "home" }, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
  }

  function renderAll() {
    if ($("greet")) $("greet").textContent = `Hi, ${data.childName || "explorer"}!`;
    renderHud();
    renderQuest();
    renderStrengths();
    renderStrengthsHistory();
    renderMap();
    renderBadges();
    renderProfile();
    if (currentViewParam() === "profile") showProfile({ push: false });
    maybeShowInstallTip();
    // If alerts are already allowed, flip the banner synchronously so the
    // "Turn on" button never flashes while we wait on the service worker.
    if (isStandalone() && notificationPermission() === "granted") {
      setAlertsOnState();
    }
    renderAlerts();
    renderResnap();
    renderVoyageReward();
    updateAppBadge();
    const shot = params.get("shot");
    if (shot === "map") document.body.classList.add("shot-map");
    if (shot === "badges") document.body.classList.add("shot-badges");
    if (shot === "score" || shot === "scorecard") {
      document.body.classList.add("shot-score");
      const date = params.get("date") || state.lastCompletedDate || effectiveToday();
      if (isCompleted(date)) openScoreCard(date);
    }
    if (shot === "backfill" || shot === "backfill2") {
      document.body.classList.add("shot-backfill");
      const tip = $("installTip");
      if (tip) tip.hidden = true;
    }
    if (demoMode === "snap") {
      $("previewImage").src = "./icons/sample-page.jpg";
      $("previewOverlay").hidden = false;
    }
  }

  function afterStateChange() {
    saveLocalState();
    renderAll();
    updateAppBadge();
  }

  function maybeShowInstallTip() {
    $("installTip").hidden = isStandalone() || Boolean(demoMode) || params.get("test") === "1";
  }

  function notificationConfig() {
    const n = data.notifications || {};
    return {
      url: n.url || (data.upload && data.upload.url) || "",
      token: n.subscribeToken || "",
      vapidPublicKey: n.vapidPublicKey || "",
    };
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function postBackend(payload) {
    const { url } = notificationConfig();
    if (!url) return { ok: false, error: "not-configured" };
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
        redirect: "follow",
      });
      // Apps Script often 302s to googleusercontent without CORS, so the
      // browser may give an opaque response or reject even when the server saved.
      if (res.type === "opaque" || res.type === "opaqueredirect") {
        return { ok: false, opaque: true };
      }
      const json = await res.json().catch(() => null);
      if (json && typeof json === "object") return json;
      return { ok: Boolean(res.ok) };
    } catch (err) {
      return { ok: false, opaque: true, error: "network" };
    }
  }

  let testMockSubscription = null;

  async function getExistingSubscription() {
    if (params.get("test") === "1" && testMockSubscription) return testMockSubscription;
    try {
      if (!("serviceWorker" in navigator) || !window.PushManager) return null;
      const reg = await navigator.serviceWorker.ready;
      return await reg.pushManager.getSubscription();
    } catch (err) {
      return null;
    }
  }

  function notificationPermission() {
    try {
      if (typeof Notification !== "undefined" && Notification.permission) {
        return Notification.permission;
      }
    } catch (err) { /* ignore */ }
    return "default";
  }

  async function queryNotificationPermission() {
    const direct = notificationPermission();
    if (direct === "granted" || direct === "denied") return direct;
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const status = await navigator.permissions.query({ name: "notifications" });
        if (status && status.state === "granted") return "granted";
        if (status && status.state === "denied") return "denied";
        if (status && status.state === "prompt") return "default";
      }
    } catch (err) { /* iOS may not support this query */ }
    return direct;
  }

  function hideAlertsButton() {
    const btn = $("alertsBtn");
    if (!btn) return;
    btn.hidden = true;
    btn.setAttribute("hidden", "");
    btn.setAttribute("aria-hidden", "true");
    btn.disabled = true;
    btn.style.display = "none";
  }

  function showAlertsButton() {
    const btn = $("alertsBtn");
    if (!btn) return;
    btn.hidden = false;
    btn.removeAttribute("hidden");
    btn.removeAttribute("aria-hidden");
    btn.disabled = false;
    btn.style.display = "";
  }

  function setAlertsOnState() {
    const card = $("alertsCard");
    const help = $("alertsHelp");
    const note = $("alertsNote");
    const onEl = $("alertsOn");
    hideAlertsButton();
    if (help) help.hidden = true;
    if (note) note.hidden = true;
    // Hide the whole turn-on card. A tiny status line is enough.
    if (card) {
      card.hidden = true;
      card.classList.add("is-on");
    }
    if (!isStandalone()) {
      if (onEl) onEl.hidden = true;
      return;
    }
    if (onEl) onEl.hidden = false;
  }

  async function renderAlerts() {
    const card = $("alertsCard");
    if (!card) return;
    const supported = "Notification" in window && "serviceWorker" in navigator &&
      window.PushManager;
    const standalone = isStandalone();
    if (!supported || !standalone) {
      card.hidden = true;
      return;
    }
    // Immediate sync path: never leave the Turn on button up once Allow was tapped.
    if (notificationPermission() === "granted") {
      setAlertsOnState();
      return;
    }
    const perm = await queryNotificationPermission();
    if (perm === "granted" || notificationPermission() === "granted") {
      setAlertsOnState();
      return;
    }
    card.hidden = false;
    card.classList.remove("is-on");
    const help = $("alertsHelp");
    const note = $("alertsNote");
    const onEl = $("alertsOn");
    if (onEl) onEl.hidden = true;
    if (help) help.hidden = false;
    if (perm === "denied") {
      hideAlertsButton();
      help.textContent = "That’s okay. You can turn on alerts later in iPad Settings if you change your mind.";
      if (note) note.hidden = true;
    } else {
      showAlertsButton();
      help.textContent = "I can ping you when a new writing mission is ready.";
      if (note) note.hidden = true;
    }
  }

  async function onPermissionMaybeChanged() {
    const perm = await queryNotificationPermission();
    if (perm === "granted" || notificationPermission() === "granted") {
      setAlertsOnState();
      updateAppBadge();
      ensureSubscription();
      return;
    }
    await renderAlerts();
    updateAppBadge();
  }

  function watchPermissionChanges() {
    if (permissionWatcherBound) return;
    permissionWatcherBound = true;
    try {
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: "notifications" }).then((status) => {
          status.addEventListener("change", () => { onPermissionMaybeChanged(); });
          if (status.state === "granted") onPermissionMaybeChanged();
        }).catch(() => {});
      }
    } catch (err) { /* ignore */ }
  }

  async function enableAlerts(ev) {
    if (ev) ev.preventDefault();
    const btn = $("alertsBtn");
    const note = $("alertsNote");
    if (btn) btn.disabled = true;
    try {
      if (!("Notification" in window)) return;
      const perm = await Notification.requestPermission();
      const grantedNow = perm === "granted" || notificationPermission() === "granted" ||
        (await queryNotificationPermission()) === "granted";
      if (!grantedNow) {
        await renderAlerts();
        return;
      }
      // Flip the banner immediately after Allow — do not wait on subscribe or fetch.
      setAlertsOnState();
      updateAppBadge();
      await navigator.serviceWorker.register("./sw.js");
      const reg = await navigator.serviceWorker.ready;
      const cfg = notificationConfig();
      if (!cfg.vapidPublicKey) throw new Error("no-vapid");
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey),
        });
      }
      if (cfg.url && cfg.token && sub) {
        await postBackend({
          action: "subscribe",
          token: cfg.token,
          subscription: sub.toJSON(),
        });
      }
      setAlertsOnState();
      updateAppBadge();
    } catch (err) {
      if (notificationPermission() === "granted" || (await queryNotificationPermission()) === "granted") {
        setAlertsOnState();
        updateAppBadge();
        return;
      }
      if (note) {
        note.hidden = false;
        note.className = "upload-note wait";
        note.textContent = "I couldn’t turn on alerts this time. We can try again later.";
      }
    } finally {
      if (notificationPermission() === "granted") hideAlertsButton();
      else if (btn) btn.disabled = false;
    }
  }

  async function ensureSubscription() {
    if (!("Notification" in window) || Notification.permission !== "granted") {
      await renderAlerts();
      return;
    }
    setAlertsOnState();
    if (!("serviceWorker" in navigator) || !window.PushManager) return;
    const cfg = notificationConfig();
    try {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub && cfg.vapidPublicKey) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey),
        });
      }
      if (sub && cfg.url && cfg.token) {
        await postBackend({
          action: "subscribe",
          token: cfg.token,
          subscription: sub.toJSON(),
        });
      }
    } catch (err) {
      /* retry on a later launch */
    }
    await renderAlerts();
  }

  function snapshotData(obj) {
    try { return JSON.stringify(obj); } catch (err) { return ""; }
  }

  async function refreshFromServer(reason) {
    if (params.get("shot")) return false;
    if (refreshInFlight) return refreshInFlight;
    const run = (async () => {
      lastRefreshAt = Date.now();
      try {
        const fresh = await loadData();
        const snap = snapshotData(fresh);
        if (!snap) return false;
        if (snap === lastDataSnapshot) {
          await onPermissionMaybeChanged();
          return false;
        }
        lastDataSnapshot = snap;
        data = fresh;
        const local = loadLocalState();
        state = mergeProgress(data.progress, local, Boolean(demoMode));
        applyDemoStateTweaks();
        renderAll();
        return true;
      } catch (err) {
        await onPermissionMaybeChanged();
        return false;
      } finally {
        refreshInFlight = null;
      }
    })();
    refreshInFlight = run;
    return run;
  }

  function scheduleRefresh(reason) {
    const wait = Math.max(0, REFRESH_DEBOUNCE_MS - (Date.now() - lastRefreshAt));
    clearTimeout(scheduleRefresh._t);
    scheduleRefresh._t = setTimeout(() => { refreshFromServer(reason); }, wait);
  }

  function startDataPoll() {
    stopDataPoll();
    refreshTimer = setInterval(() => {
      if (document.visibilityState === "visible") refreshFromServer("poll");
    }, DATA_POLL_MS);
  }

  function stopDataPoll() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function maybeUpdateServiceWorker() {
    if (!("serviceWorker" in navigator) || params.get("shot")) return;
    navigator.serviceWorker.getRegistration("./sw.js").then((reg) => {
      if (reg) return reg.update();
    }).catch(() => {});
  }

  function onAppVisible(reason) {
    if (document.visibilityState && document.visibilityState !== "visible" && reason === "visibility") {
      return;
    }
    // Instant UI update for alerts/badge — do not wait for the network.
    const perm = notificationPermission();
    if (perm === "granted") {
      setAlertsOnState();
      updateAppBadge();
      ensureSubscription();
    } else {
      onPermissionMaybeChanged();
    }
    maybeUpdateServiceWorker();
    if (reason === "focus") scheduleRefresh(reason);
    else refreshFromServer(reason);
    if (document.visibilityState === "visible") startDataPoll();
  }

  function bindRefreshListeners() {
    if (refreshGesturesBound) return;
    refreshGesturesBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") onAppVisible("visibility");
      else stopDataPoll();
    });
    window.addEventListener("pageshow", (ev) => {
      onAppVisible(ev.persisted ? "pageshow-bfcache" : "pageshow");
    });
    window.addEventListener("focus", () => onAppVisible("focus"));
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (ev) => {
        const msg = ev.data || {};
        if (msg.type === "push" || msg.type === "refresh-data") {
          refreshFromServer("push");
        }
      });
      // Reload on a *new* controlling SW, not the first claim after install.
      let hadController = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController) {
          hadController = true;
          return;
        }
        if (window.__sqSwReloading) return;
        window.__sqSwReloading = true;
        location.reload();
      });
    }
    const header = $("appHeader");
    if (header) {
      header.addEventListener("click", (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest("button, a, input")) return;
        refreshFromServer("header");
      });
    }
    let pullStartY = 0;
    let pulling = false;
    window.addEventListener("touchstart", (ev) => {
      if (window.scrollY <= 0 && ev.touches && ev.touches[0]) {
        pullStartY = ev.touches[0].clientY;
        pulling = true;
      } else {
        pulling = false;
      }
    }, { passive: true });
    window.addEventListener("touchend", (ev) => {
      if (!pulling) return;
      pulling = false;
      const y = (ev.changedTouches && ev.changedTouches[0] && ev.changedTouches[0].clientY) || 0;
      if (window.scrollY <= 0 && y - pullStartY > 72) refreshFromServer("pull");
    }, { passive: true });
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("photos")) {
          db.createObjectStore("photos", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("appState")) {
          db.createObjectStore("appState", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function syncStateToIdb() {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains("appState")) {
          resolve();
          return;
        }
        const tx = db.transaction("appState", "readwrite");
        tx.objectStore("appState").put({
          key: "progress",
          completed: (state && state.completed) || {},
          excused: (state && state.excused) || {},
          updatedAt: new Date().toISOString(),
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (err) {
      /* IDB sync is best-effort */
    }
  }

  async function savePhotoRecord(record) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("photos", "readwrite");
      tx.objectStore("photos").put(record);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  async function pendingUploads() {
    const db = await openDB();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction("photos", "readonly");
      const r = tx.objectStore("photos").getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return rows.filter((row) => row.status === "pending" || row.status === "failed");
  }

  async function markPhotoStatus(id, status, extra) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("photos", "readwrite");
      const store = tx.objectStore("photos");
      const g = store.get(id);
      g.onsuccess = () => {
        const row = g.result;
        if (row) store.put({ ...row, status, ...extra });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  function readFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function compressImage(file, maxEdge = 2000, quality = 0.82) {
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    width = Math.round(width * scale);
    height = Math.round(height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    bitmap.close();
    return blob || file;
  }

  function showPreview(url) {
    $("previewImage").src = url;
    $("previewOverlay").hidden = false;
  }

  function hidePreview() {
    $("previewOverlay").hidden = true;
    $("previewImage").src = "";
    pendingBlob = null;
  }

  /* ===== Instant photo check (runs on the iPad, before anything is saved or sent) =====
     Looks at a small copy of the photo: size, how dark, how sharp, how much of the frame is paper,
     and whether a hand is in the way. Thresholds were tuned on Ragnar's real journal photos. */
  const QC = {
    minLongEdge: 1000,   // px, after the 2000px compress
    minShortEdge: 700,
    darkP95: 75,         // paper brightness (95th percentile of luminance, 0-255)
    sharpMin: 70,        // variance of the Laplacian over the paper area
    fillMin: 0.63,       // share of the frame that is paper
    handMax: 0.04,       // share of the frame that is skin-coloured
    target: 700,         // analysis copy is the photo averaged down to about this many px on the long edge
  };

  async function analyzePhoto(blob) {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width;
    const H = bmp.height;
    const full = document.createElement("canvas");
    full.width = W;
    full.height = H;
    const fctx = full.getContext("2d", { willReadFrequently: true });
    fctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    const px = fctx.getImageData(0, 0, W, H).data;
    // Area-average down by a whole number so every browser gets the same small picture.
    const k = Math.max(1, Math.round(Math.max(W, H) / QC.target));
    const w = Math.floor(W / k);
    const h = Math.floor(H / k);
    const n = w * h;
    const lum = new Float32Array(n);
    const paper = new Uint8Array(n);
    const hist = new Uint32Array(256);
    const R = new Float32Array(n);
    const G = new Float32Array(n);
    const B = new Float32Array(n);
    const area = k * k;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = 0; dy < k; dy += 1) {
          let i = ((y * k + dy) * W + x * k) * 4;
          for (let dx = 0; dx < k; dx += 1) {
            r += px[i];
            g += px[i + 1];
            b += px[i + 2];
            i += 4;
          }
        }
        const j = y * w + x;
        R[j] = r / area;
        G[j] = g / area;
        B[j] = b / area;
        const l = 0.299 * R[j] + 0.587 * G[j] + 0.114 * B[j];
        lum[j] = l;
        hist[Math.min(255, l | 0)] += 1;
      }
    }
    // 95th percentile of brightness = how bright the paper is in this photo
    let acc = 0;
    let p95 = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= n * 0.95) { p95 = v; break; }
    }
    let paperCount = 0;
    let skinCount = 0;
    for (let j = 0; j < n; j += 1) {
      const mx = Math.max(R[j], G[j], B[j]);
      const mn = Math.min(R[j], G[j], B[j]);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      if (lum[j] > 0.45 * p95 && sat < 0.35) { paper[j] = 1; paperCount += 1; }
      else if (R[j] > G[j] * 1.3 && G[j] > B[j] * 1.1 && sat > 0.33 && sat < 0.7 && lum[j] > 55 && R[j] > 100) skinCount += 1;
    }
    // Sharpness: variance of the Laplacian, only near paper (so the dark desk does not count)
    const rad = 6;
    const ii = new Int32Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y += 1) {
      let row = 0;
      for (let x = 0; x < w; x += 1) {
        row += paper[y * w + x];
        ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1] + row;
      }
    }
    let cnt = 0;
    let sum = 0;
    let sum2 = 0;
    for (let y = 1; y < h - 1; y += 1) {
      const y0 = Math.max(0, y - rad);
      const y1 = Math.min(h, y + rad + 1);
      for (let x = 1; x < w - 1; x += 1) {
        const x0 = Math.max(0, x - rad);
        const x1 = Math.min(w, x + rad + 1);
        const boxN = (x1 - x0) * (y1 - y0);
        const boxP = ii[y1 * (w + 1) + x1] - ii[y0 * (w + 1) + x1] - ii[y1 * (w + 1) + x0] + ii[y0 * (w + 1) + x0];
        if (boxP * 2 <= boxN) continue;
        const j = y * w + x;
        const lap = lum[j - w] + lum[j + w] + lum[j - 1] + lum[j + 1] - 4 * lum[j];
        cnt += 1;
        sum += lap;
        sum2 += lap * lap;
      }
    }
    const sharp = cnt > 200 ? sum2 / cnt - (sum / cnt) * (sum / cnt) : 0;
    const fill = paperCount / n;
    const hand = skinCount / n;
    const long = Math.max(W, H);
    const short = Math.min(W, H);
    const reasons = [];
    if (long < QC.minLongEdge || short < QC.minShortEdge) reasons.push("small");
    if (p95 < QC.darkP95) reasons.push("dark");
    else if (sharp < QC.sharpMin) reasons.push("blurry");
    if (p95 >= QC.darkP95 && fill < QC.fillMin) reasons.push("far");
    if (p95 >= QC.darkP95 && hand > QC.handMax) reasons.push("hand");
    return { w: W, h: H, p95, fill, hand, sharp, reasons, primary: reasons[0] || null };
  }

  const QC_COPY = {
    far: { title: "Too far away!", tip: "Move closer so your page fills the screen.", orb: "far" },
    blurry: { title: "Too blurry!", tip: "Hold the iPad super still, then snap.", orb: "blur" },
    dark: { title: "Too dark!", tip: "Turn on a light so your writing shows up.", orb: "dark" },
    hand: { title: "A hand is in the way!", tip: "Move your fingers off the page, then snap again.", orb: "hand" },
    small: { title: "This picture is tiny!", tip: "Use the camera to take a new one.", orb: "far" },
  };

  function showQcWarning(qc, url) {
    const copy = QC_COPY[qc.primary] || QC_COPY.far;
    const orb = $("qcOrb");
    orb.setAttribute("data-art", copy.orb);
    orb.innerHTML = fbOrbSvg(copy.orb, false);
    $("qcTitle").textContent = copy.title;
    $("qcTip").textContent = copy.tip;
    const extra = qc.primary !== "hand" && qc.reasons.includes("hand") ? QC_COPY.hand.tip : "";
    $("qcExtra").textContent = extra;
    $("qcExtra").hidden = !extra;
    $("qcImage").src = url;
    syncAppHeight();
    $("qcOverlay").hidden = false;
    document.body.classList.add("qc-open");
    const m = $("qcOverlay").querySelector(".qc-modal");
    if (m) m.scrollTop = 0;
    const retake = $("qcRetake");
    if (retake) { try { retake.focus({ preventScroll: true }); } catch (err) { retake.focus(); } }
  }

  function hideQcWarning() {
    $("qcOverlay").hidden = true;
    $("qcImage").removeAttribute("src");
    document.body.classList.remove("qc-open");
  }

  function qcRetake() {
    hideQcWarning();
    if (qcLastUrl) { URL.revokeObjectURL(qcLastUrl); qcLastUrl = null; }
    pendingBlob = null;
    $("pagePhoto").click();
  }

  function qcSendAnyway() {
    const url = qcLastUrl;
    qcLastUrl = null;
    hideQcWarning();
    if (url && pendingBlob) showPreview(url);
  }

  async function onPhotoChosen(file) {
    if (!file) return;
    pendingBlob = await compressImage(file);
    const url = URL.createObjectURL(pendingBlob);
    let qc = null;
    try {
      qc = await analyzePhoto(pendingBlob);
    } catch (err) {
      qc = null; // the check must never get in the way of a photo
    }
    if (qc && qc.primary) {
      qcLastUrl = url;
      showQcWarning(qc, url);
      return;
    }
    showPreview(url);
  }

  async function confirmPhoto() {
    if (!pendingBlob) return;
    if (pendingResnap) {
      await confirmResnapPhoto();
      return;
    }
    const date = pendingQuestDate || (stackCards()[0] && stackCards()[0].date);
    const quest = date && (approvedQuestFor(date) || (todayQuest(date) && date === effectiveToday() ? todayQuest(date) : null));
    if (!date || !quest || quest.example || !snapAllowed(date)) return;
    $("confirmBtn").disabled = true;
    const id = `${date}-${Date.now()}`;
    const record = {
      id,
      date,
      createdAt: new Date().toISOString(),
      type: pendingBlob.type || "image/jpeg",
      blob: pendingBlob,
      status: "pending",
    };
    await savePhotoRecord(record);
    completeQuest(date, "photo");
    hidePreview();
    $("confirmBtn").disabled = false;
    pendingQuestDate = null;
    stackViewIndex = 0;
    playCelebration(date);
    uploadWithRetry(record);
  }

  /* ===== Resnap request: "Mission Control needs a clearer photo of your <date> page" =====
     Set by a grown-up with data.json -> "resnap": { "date", "reason", "requestedAt" }.
     It clears itself on this iPad once a photo for that date, taken after requestedAt, has uploaded.
     No stars or XP are given a second time. */
  const RESNAP_KEY = "ragnar-quest-resnap-v1";
  let resnapJustSent = null;

  function resnapStore() {
    try { return JSON.parse(localStorage.getItem(RESNAP_KEY) || "{}") || {}; } catch { return {}; }
  }

  function resnapSave(obj) {
    try { localStorage.setItem(RESNAP_KEY, JSON.stringify(obj)); } catch (err) { /* best effort */ }
  }

  /* The active request from data.json, or null. requestedAt may be an ISO string or epoch ms. */
  function resnapRequest() {
    const r = data && data.resnap;
    if (!r || typeof r !== "object") return null;
    const date = String(r.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    let at = typeof r.requestedAt === "number" ? r.requestedAt : Date.parse(String(r.requestedAt || ""));
    const store = resnapStore();
    if (!Number.isFinite(at)) {
      // no usable time: count from the first moment this iPad saw the request
      const seen = store.seen && store.seen[date];
      at = seen || Date.now();
      if (!seen) { store.seen = { ...(store.seen || {}), [date]: at }; resnapSave(store); }
    }
    return { date, reason: String(r.reason || "").slice(0, 160), at };
  }

  async function resnapStatus(req) {
    const store = resnapStore();
    if (store.done && store.done[req.date] >= req.at) return "done";
    const rows = await photoRows().catch(() => []);
    const mine = rows.filter((row) => row.date === req.date && Date.parse(row.createdAt) >= req.at);
    if (mine.some((row) => row.status === "uploaded")) {
      resnapSave({ ...store, done: { ...(store.done || {}), [req.date]: Date.now() } });
      return "done";
    }
    if (mine.length) return mine.some((row) => row.status === "pending") && resnapJustSent ? "sending" : "waiting";
    return "ask";
  }

  async function photoRows() {
    const db = await openDB();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction("photos", "readonly");
      const r = tx.objectStore("photos").getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return rows;
  }

  async function renderResnap() {
    const card = $("resnapCard");
    if (!card) return;
    const req = resnapRequest();
    if (!req || !isCompleted(req.date)) {
      // not requested, or that day is still an ordinary open quest: the normal quest card handles it
      card.hidden = true;
      return;
    }
    let status = await resnapStatus(req);
    if (status === "done" && resnapJustSent !== req.date) { card.hidden = true; return; }
    if (status === "done") status = "thanks";
    const label = shortPageDate(req.date);
    const title = $("rsTitle");
    const text = $("rsText");
    const btn = $("rsBtn");
    card.setAttribute("data-state", status);
    if (status === "thanks") {
      title.textContent = `Thanks for the new ${label} photo!`;
      text.textContent = "Mission Control has your clearer page.";
      btn.hidden = true;
    } else if (status === "sending") {
      title.textContent = `Sending your new ${label} photo…`;
      text.textContent = "Hang on, explorer.";
      btn.hidden = true;
    } else if (status === "waiting") {
      title.textContent = `Your new ${label} photo is saved.`;
      text.textContent = "We’ll send it as soon as the internet is back.";
      btn.hidden = true;
    } else {
      title.textContent = `Retake your ${label} photo`;
      text.textContent = req.reason || "The writing was hard to see. Try again, closer and steady!";
      btn.hidden = false;
      btn.textContent = "📸 Retake";
      btn.setAttribute("aria-label", `Retake my ${label} page`);
    }
    card.hidden = false;
  }

  function startResnap() {
    const req = resnapRequest();
    if (!req) return;
    pendingResnap = req;
    pendingQuestDate = req.date;
    const note = $("previewDateNote");
    if (note) note.textContent = `This new photo replaces your ${shortPageDate(req.date)} page. No extra stars, just a clearer picture.`;
    $("pagePhoto").click();
  }

  async function confirmResnapPhoto() {
    const req = pendingResnap;
    if (!req || !pendingBlob) return;
    $("confirmBtn").disabled = true;
    const record = {
      id: `${req.date}-${Date.now()}`,
      date: req.date,
      createdAt: new Date().toISOString(),
      type: pendingBlob.type || "image/jpeg",
      blob: pendingBlob,
      status: "pending",
      resnap: true,
    };
    await savePhotoRecord(record);
    hidePreview();
    $("confirmBtn").disabled = false;
    pendingQuestDate = null;
    pendingResnap = null;
    resnapJustSent = req.date;
    renderResnap();
    uploadWithRetry(record);
  }

  function completeQuest(date, source) {
    if (isCompleted(date)) {
      maybeAwardBadges(date);
      saveLocalState();
      renderAll();
      return;
    }
    state.completed[date] = { stars: STARS_PER_PAGE, xp: XP_PER_PAGE, source, at: new Date().toISOString() };
    state.xp = (state.xp || 0) + XP_PER_PAGE;
    state.stars = (state.stars || 0) + STARS_PER_PAGE;
    state.lastCompletedDate = date;
    maybeAwardBadges(date);
    saveLocalState();
    renderAll();
  }

  function playCelebration(date) {
    const planet = (data.planets || []).find((p) => p.date === date);
    const lv = currentLevel();
    const wasCatchup = date < effectiveToday();
    if (wasCatchup) {
      caughtUpNotice = { date };
      stackViewIndex = 0;
      renderQuest();
      return;
    }
    caughtUpNotice = null;
    $("celeTitle").textContent = "You did it!";
    $("celeDetail").textContent = planet
      ? `${planet.name} is lit. Your page is on its way to the family journal.`
      : "Your page is on its way to the family journal.";
    $("celeAwards").innerHTML = `
      <span class="award-pill">⭐ +${STARS_PER_PAGE} stars</span>
      <span class="award-pill">✨ +${XP_PER_PAGE} XP</span>
      <span class="award-pill">Lv ${lv.level} ${escapeHtml(lv.name)}</span>
    `;
    const burst = $("burst");
    burst.innerHTML = "";
    const colors = ["#ffd166", "#ff7a59", "#7dffc4", "#7ec8ff", "#c4b5fd", "#fff"];
    for (let i = 0; i < 36; i += 1) {
      const spark = document.createElement("span");
      spark.className = "spark";
      const angle = (Math.PI * 2 * i) / 36;
      const dist = 140 + (i % 5) * 40;
      spark.style.left = "50%";
      spark.style.top = "40%";
      spark.style.background = colors[i % colors.length];
      spark.style.setProperty("--x", `${Math.cos(angle) * dist}px`);
      spark.style.setProperty("--y", `${Math.sin(angle) * dist}px`);
      spark.style.animationDelay = `${(i % 8) * 0.03}s`;
      burst.appendChild(spark);
    }
    $("celeOverlay").hidden = false;
  }

  async function blobToBase64(blob) {
    const dataUrl = await readFile(blob);
    return String(dataUrl).split(",")[1] || "";
  }

  function uploadConfig(date) {
    const url = (data.upload && data.upload.url) || "";
    const quest = approvedQuestFor(date);
    const token = (quest && quest.uploadToken) || (data.upload && data.upload.token) || "";
    return { url, token };
  }

  async function uploadWithRetry(record) {
    const note = $("uploadNote");
    const { url, token } = uploadConfig(record.date);
    if (!url || !token) {
      if (note) {
        note.className = "upload-note wait";
        note.textContent = "Saved on this iPad. A grown-up will hook up the family journal send later.";
      }
      uploadNoteState = { className: "upload-note wait", text: "Saved on this iPad. A grown-up will hook up the family journal send later." };
      return;
    }
    if (note) {
      note.className = "upload-note wait";
      note.textContent = "Sending your page to the family journal…";
    }
    uploadNoteState = { className: "upload-note wait", text: (note && note.textContent) || "Sending your page to the family journal…" };
    try {
      const imageBase64 = await blobToBase64(record.blob);
      const body = JSON.stringify({
        token,
        date: record.date,
        filename: `${record.date}-ragnar-page.jpg`,
        mime: "image/jpeg",
        imageBase64,
      });
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body,
      });
      if (!res.ok) throw new Error("upload-failed");
      const json = await res.json().catch(() => ({}));
      if (json && json.ok === false) throw new Error(json.error || "upload-failed");
      await markPhotoStatus(record.id, "uploaded", { uploadedAt: new Date().toISOString() });
      if (record.resnap) {
        const store = resnapStore();
        resnapSave({ ...store, done: { ...(store.done || {}), [record.date]: Date.now() } });
        renderResnap();
      }
      if (note) {
        note.className = "upload-note ok";
        note.textContent = "Your page is in the family journal!";
      }
      uploadNoteState = { className: "upload-note ok", text: "Your page is in the family journal!" };
      renderQuest();
      updateAppBadge();
    } catch (err) {
      await markPhotoStatus(record.id, "failed");
      if (record.resnap) renderResnap();
      if (note) {
        note.className = "upload-note wait";
        note.textContent = "Saved on this iPad. We’ll send it when the internet is back.";
      }
      uploadNoteState = { className: "upload-note wait", text: "Saved on this iPad. We’ll send it when the internet is back." };
      renderQuest();
    }
  }

  async function flushQueue() {
    const rows = await pendingUploads().catch(() => []);
    for (const row of rows) {
      await uploadWithRetry(row);
    }
  }

  function openPinFlow(ev) {
    if (ev) ev.preventDefault();
    pinUiMode = state.pin ? "enter" : "set";
    showPinDialog();
  }

  function showPinDialog() {
    const input = $("pinInput");
    const ok = $("pinOk");
    const help = $("pinHelp");
    const title = $("pinTitle");
    const err = $("pinError");
    const actions = $("pinActions");
    if (err) {
      err.hidden = true;
      err.textContent = "";
    }
    const undoBtn = $("pinUndo");
    if (undoBtn) undoBtn.hidden = true;
    if (actions) {
      actions.hidden = true;
      actions.innerHTML = "";
    }
    if (pinUiMode === "saved") {
      title.textContent = "PIN saved";
      help.textContent = "This PIN stays on this iPad only. Open Grown-ups again if you need to mark a quest done, or skip a missed day, without the camera.";
      input.value = "";
      input.hidden = true;
      ok.hidden = false;
      ok.textContent = "OK";
    } else if (pinUiMode === "undo") {
      title.textContent = "Today’s quest is already done";
      help.textContent = "You can undo that if it was a mistake. The quest will show again for Ragnar.";
      input.value = "";
      input.hidden = true;
      ok.hidden = true;
      if (undoBtn) undoBtn.hidden = false;
    } else if (pinUiMode === "manage") {
      title.textContent = "Grown-ups";
      input.value = "";
      input.hidden = true;
      ok.hidden = true;
      renderGrownupActions();
    } else {
      input.hidden = false;
      input.value = "";
      ok.hidden = false;
      ok.textContent = "Continue";
      if (pinUiMode === "enter") {
        title.textContent = "Grown-ups";
        help.textContent = "Enter the 4-digit PIN to mark a quest done if the camera cannot be used, or to skip a missed day without breaking the streak.";
      } else {
        title.textContent = "Set a grown-up PIN";
        help.textContent = "Choose a 4-digit PIN. It stays on this iPad only. Use it if the camera cannot snap a page, or to skip a missed day.";
      }
    }
    $("pinOverlay").hidden = false;
    if (pinUiMode === "enter" || pinUiMode === "set") {
      setTimeout(() => {
        try { input.focus({ preventScroll: true }); } catch (err) { input.focus(); }
      }, 150);
    }
  }

  function renderGrownupActions() {
    const help = $("pinHelp");
    const actions = $("pinActions");
    const today = effectiveToday();
    const missed = missedDates(today);
    const todayQ = approvedQuestFor(today);
    if (!actions) return;
    const bits = [];
    if (missed.length) {
      help.textContent = "Skip a missed day to take it off the stack without breaking the streak. You can also mark it done if the page was written but the camera cannot be used.";
      missed.forEach((date) => {
        const q = approvedQuestFor(date);
        const title = (q && q.title) || "quest";
        bits.push(`<p class="muted">${escapeHtml(shortPageDate(date))} · ${escapeHtml(title)}</p>`);
        bits.push(`<button type="button" class="btn ghost" data-grownup="done" data-date="${escapeHtml(date)}">Mark ${escapeHtml(shortPageDate(date))} done, no photo</button>`);
        bits.push(`<button type="button" class="btn ghost" data-grownup="excuse" data-date="${escapeHtml(date)}">Skip ${escapeHtml(shortPageDate(date))} (keeps the streak)</button>`);
      });
    } else if (todayQ && isCompleted(today)) {
      help.textContent = "Today’s quest is already marked done. You can undo that if it was a mistake.";
    } else if (todayQ && !isCompleted(today) && snapAllowed(today)) {
      help.textContent = "You can mark today’s quest done if the camera cannot be used.";
    } else if (todayQ && !isCompleted(today)) {
      help.textContent = "Today’s Snap stays locked until the catch-up is done or skipped.";
    } else {
      help.textContent = "There’s no missed day or approved quest to mark or skip right now.";
    }
    if (todayQ && !isCompleted(today) && snapAllowed(today)) {
      bits.push(`<button type="button" class="btn primary" data-grownup="done" data-date="${escapeHtml(today)}">Mark today done, no photo</button>`);
    }
    if (todayQ && isCompleted(today)) {
      bits.push(`<button type="button" class="btn ghost" data-grownup="undo" data-date="${escapeHtml(today)}">Undo today’s mark</button>`);
    }
    actions.innerHTML = bits.join("");
    actions.hidden = bits.length === 0;
    actions.querySelectorAll("[data-grownup]").forEach((btn) => {
      btn.addEventListener("click", () => onGrownupAction(btn.getAttribute("data-grownup"), btn.getAttribute("data-date")));
    });
  }

  function onGrownupAction(action, date) {
    if (action === "excuse") {
      if (excuseQuest(date)) afterStateChange();
      $("pinOverlay").hidden = true;
      return;
    }
    if (action === "done") {
      if (!approvedQuestFor(date) || isCompleted(date)) return;
      $("pinOverlay").hidden = true;
      completeQuest(date, "parent-pin");
      playCelebration(date);
      return;
    }
    if (action === "undo") {
      if (undoCompletion(date)) afterStateChange();
      $("pinOverlay").hidden = true;
    }
  }

  function handlePin() {
    const err = $("pinError");
    if (pinUiMode === "saved") {
      $("pinOverlay").hidden = true;
      return;
    }
    if (pinUiMode === "manage" || pinUiMode === "undo") {
      $("pinOverlay").hidden = true;
      return;
    }
    const value = ($("pinInput").value || "").trim();
    if (err) err.hidden = true;
    if (!/^\d{4}$/.test(value)) {
      if (err) {
        err.hidden = false;
        err.textContent = "Please use exactly 4 digits.";
      }
      return;
    }
    if (!state.pin) {
      state.pin = value;
      afterStateChange();
      pinUiMode = "saved";
      showPinDialog();
      return;
    }
    if (value !== state.pin) {
      if (err) {
        err.hidden = false;
        err.textContent = "That PIN does not match.";
      }
      return;
    }
    pinUiMode = "manage";
    showPinDialog();
  }

  function handleUndoDone() {
    const today = effectiveToday();
    if (!isCompleted(today)) {
      $("pinOverlay").hidden = true;
      return;
    }
    if (undoCompletion(today)) afterStateChange();
    $("pinOverlay").hidden = true;
  }

  /* ===== Message Mission Control: Ragnar's feedback =====
     A tiny form (bug / idea / love it + a few words). Notes are saved on the iPad first, then sent
     to a relay (data.json -> feedback.url) that holds the real secret. Offline or failed sends stay
     in the queue and are retried; the relay ignores repeats by id. */
  const APP_VERSION = "v24"; /* keep in step with the sw.js cache name */
  const FB_QUEUE_KEY = "ragnar-quest-feedback-queue-v1";
  const FB_MAX_CHARS = 600;
  const FB_QUEUE_MAX = 20;
  const FB_KEEP_MS = 14 * 24 * 3600 * 1000;
  const FB_PERMANENT = { "bad-category": 1, "empty": 1, "too-large": 1 };
  const FB_CREAM = "#fff6e5";
  const FB_LABEL = { bug: "bug report", idea: "idea", love: "love note" };
  let fbCat = "";
  let fbCatsExpanded = false; /* v2: true after tapping the slim category pill to see the three tiles again */
  let fbBusy = false;
  let fbFlushing = null;
  let fbFails = 0;
  let fbTimer = null;
  let fbMemQueue = null;

  function fbConfig() {
    const f = (data && data.feedback) || {};
    return { url: String(f.url || ""), key: String(f.key || "") };
  }

  function fbLoad() {
    if (fbMemQueue) return fbMemQueue;
    try {
      const a = JSON.parse(localStorage.getItem(FB_QUEUE_KEY) || "[]");
      return Array.isArray(a) ? a : [];
    } catch (err) { return []; }
  }

  function fbSave(list) {
    const now = Date.now();
    const keep = list.filter((i) => i && now - (i.queuedAt || now) < FB_KEEP_MS).slice(-FB_QUEUE_MAX);
    try { localStorage.setItem(FB_QUEUE_KEY, JSON.stringify(keep)); fbMemQueue = null; }
    catch (err) { fbMemQueue = keep; }
    fbRenderQueued();
    return keep;
  }

  function fbRenderQueued() {
    const el = $("mcQueued");
    if (!el) return;
    const n = fbLoad().length;
    el.hidden = !n;
    el.textContent = n ? `✈️ ${n} message${n === 1 ? "" : "s"} waiting to fly` : "";
  }

  function fbScreen() {
    const profile = $("profileView");
    return profile && !profile.hidden ? "profile" : "home";
  }

  function fbId() {
    try {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    } catch (err) { /* fall through */ }
    return "fb-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  /* Send one note. Returns "sent", "drop" (the relay will never accept it) or "retry". */
  async function fbPost(item) {
    const { url, key } = fbConfig();
    if (!url || !key) return "retry";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          key, id: item.id, message: item.message, category: item.category,
          screen: item.screen, sentAt: item.sentAt, appVersion: item.appVersion,
        }),
        redirect: "follow",
      });
      const json = await res.json().catch(() => null);
      if (json && json.ok === true) return "sent";
      if (json && FB_PERMANENT[json.error]) return "drop";
      return "retry";
    } catch (err) {
      return "retry";
    }
  }

  function fbFlush() {
    if (fbFlushing) return fbFlushing;
    fbFlushing = (async () => {
      let allSent = true;
      try {
        for (;;) {
          const list = fbLoad();
          if (!list.length) break;
          const item = list[0];
          const out = await fbPost(item);
          if (out === "retry") {
            allSent = false;
            fbSave(list.map((i, idx) => (idx === 0 ? Object.assign({}, i, { tries: (i.tries || 0) + 1 }) : i)));
            break;
          }
          fbSave(list.slice(1));
        }
      } finally {
        fbFlushing = null;
      }
      fbFails = allSent ? 0 : fbFails + 1;
      fbScheduleRetry();
      return allSent;
    })();
    return fbFlushing;
  }

  function fbScheduleRetry() {
    if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; }
    if (!fbLoad().length) return;
    const delay = Math.min(5 * 60 * 1000, 20000 * Math.pow(2, Math.max(0, fbFails - 1)));
    fbTimer = setTimeout(() => { fbTimer = null; fbFlush(); }, delay);
  }

  /* Flat orbs: same recipe as the voyage planets (flat fill, lower-right shade, cream glyph). */
  function fbOrbSvg(kind, star) {
    const uid = "fb" + kind + (star ? "s" : "") + Math.random().toString(36).slice(2, 6);
    const disc = { dish: "#3fd0c9", bug: "#ff7a59", idea: "#ffc14d", love: "#ff8fa3", far: "#ff7a59", blur: "#8f7bff", dark: "#5b6bd6", hand: "#ff8fa3", camera: "#ffc14d" }[kind];
    const cr = FB_CREAM;
    const glyph = {
      dish: `
        <rect x="28.4" y="42" width="5.2" height="15" rx="2.6" fill="#e9d6b4"/>
        <rect x="21" y="55" width="20" height="6.5" rx="3.2" fill="#e9d6b4"/>
        <path d="M31 38 L44.5 20.7" stroke="${cr}" stroke-width="3.2" stroke-linecap="round"/>
        <g transform="translate(31 38) rotate(38)"><path d="M-19 0 A19 19 0 0 0 19 0 Z" fill="${cr}"/></g>
        <circle cx="44.5" cy="20.7" r="4.6" fill="#ffd166"/>
        <path d="M47.1 11 A10 10 0 0 1 54.5 19.8" fill="none" stroke="${cr}" stroke-width="3.2" stroke-linecap="round"/>
        <path d="M48.2 5.6 A15 15 0 0 1 59.6 19.2" fill="none" stroke="${cr}" stroke-width="3.2" stroke-linecap="round" opacity=".75"/>`,
      bug: `
        <g stroke="${cr}" stroke-width="3.4" stroke-linecap="round" fill="none">
          <path d="M27 33 L19 29 M26 41 L17 41 M27 49 L19 54 M47 33 L55 29 M48 41 L57 41 M47 49 L55 54 M33 18 L30 12 M41 18 L44 12"/>
        </g>
        <ellipse cx="37" cy="42" rx="11.5" ry="14.5" fill="${cr}"/>
        <circle cx="37" cy="25" r="7" fill="${cr}"/>
        <circle cx="33" cy="38" r="2.6" fill="#ff7a59"/><circle cx="41.5" cy="43" r="2.6" fill="#ff7a59"/><circle cx="35" cy="49" r="2.2" fill="#ff7a59"/>`,
      idea: `
        <g stroke="${cr}" stroke-width="3.4" stroke-linecap="round">
          <path d="M37 9 L37 14 M18 18 L22 22 M56 18 L52 22 M12 33 L17 33 M62 33 L57 33"/>
        </g>
        <circle cx="37" cy="33" r="14" fill="${cr}"/>
        <path d="M30 44 L44 44 L42 54 L32 54 Z" fill="${cr}"/>
        <rect x="31" y="55" width="12" height="5.5" rx="2.5" fill="#e9d6b4"/>
        <path d="M33 31 Q37 24 41 31" fill="none" stroke="#ffc14d" stroke-width="3" stroke-linecap="round"/>`,
      love: `
        <path d="M37 55 C16 41 19 24 30 24 C34 24 36.5 26.5 37 29 C37.5 26.5 40 24 44 24 C55 24 58 41 37 55 Z" fill="${cr}"/>`,
      far: `
        <g stroke="${cr}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" fill="none">
          <path d="M15 27 V17 H25 M49 17 H59 V27 M59 47 V57 H49 M25 57 H15 V47"/>
        </g>
        <rect x="29" y="29" width="16" height="16" rx="2.6" fill="${cr}"/>
        <path d="M32.5 34.5 H41.5 M32.5 39.5 H41.5" stroke="#e9d6b4" stroke-width="2.2" stroke-linecap="round"/>`,
      blur: `
        <rect x="14" y="26" width="46" height="31" rx="7" fill="${cr}" opacity=".55"/>
        <rect x="18" y="22" width="46" height="31" rx="7" fill="${cr}"/>
        <circle cx="41" cy="37.5" r="9.5" fill="#8f7bff"/>
        <circle cx="41" cy="37.5" r="5" fill="${cr}"/>
        <rect x="25" y="17.5" width="12" height="6" rx="2.5" fill="${cr}"/>`,
      dark: `
        <path d="M44 14 A24 24 0 1 0 60 46 A19 19 0 0 1 44 14 Z" fill="${cr}"/>
        <path d="M54 17 L55.6 21 L59.6 22.6 L55.6 24.2 L54 28.2 L52.4 24.2 L48.4 22.6 L52.4 21 Z" fill="#ffd166"/>`,
      hand: `
        <rect x="21" y="16" width="7" height="24" rx="3.5" fill="${cr}"/>
        <rect x="30" y="12" width="7" height="28" rx="3.5" fill="${cr}"/>
        <rect x="39" y="14" width="7" height="26" rx="3.5" fill="${cr}"/>
        <rect x="48" y="20" width="7" height="22" rx="3.5" fill="${cr}"/>
        <path d="M21 36 H55 V44 Q55 58 40 58 Q24 58 21 46 Z" fill="${cr}"/>`,
      camera: `
        <rect x="14" y="24" width="46" height="31" rx="7" fill="${cr}"/>
        <rect x="26" y="17.5" width="14" height="7.5" rx="3" fill="${cr}"/>
        <circle cx="37" cy="39.5" r="11" fill="#ffc14d"/>
        <circle cx="37" cy="39.5" r="6.4" fill="${cr}"/>
        <circle cx="53" cy="30.5" r="2.4" fill="#ffc14d"/>`
    }[kind];
    return `<svg viewBox="0 0 74 74" aria-hidden="true" focusable="false"><defs>
      <mask id="${uid}"><circle cx="37" cy="37" r="37" fill="#fff"/><circle cx="27" cy="29" r="37" fill="#000"/></mask></defs>
      <circle cx="37" cy="37" r="37" fill="${disc}"/>
      <rect width="74" height="74" fill="rgba(0,0,0,.18)" mask="url(#${uid})"/>${glyph}</svg>`;
  }

  function fbPaintOrbs() {
    document.querySelectorAll("[data-art]").forEach((el) => {
      if (el.firstChild) return;
      el.innerHTML = fbOrbSvg(el.getAttribute("data-art"), el.getAttribute("data-star") === "1");
    });
  }

  function fbSetCat(cat) {
    fbCat = cat;
    if (cat) fbCatsExpanded = false; /* picking a tile folds the choices back into the slim pill */
    document.querySelectorAll("#fbCats .fb-cat").forEach((b) => {
      b.setAttribute("aria-checked", b.getAttribute("data-cat") === cat ? "true" : "false");
    });
    fbHint("");
    fbSyncCats();
  }

  /* Feedback v2/v3: while typing with the keyboard open (.fb-kbd, any orientation, set by fbFitViewport),
     the three category tiles fold into one slim pill that shows the picked category.
     Tapping the pill brings the tiles back. */
  const FB_CAT_NAME = {
    bug: "Something’s broken",
    idea: "I have an idea",
    love: "I love this!",
  };

  function fbSyncCats() {
    const modal = document.querySelector("#fbOverlay .fb-modal");
    const row = $("fbCatRow");
    if (!modal || !row) return;
    const collapse = modal.classList.contains("fb-kbd") && !!fbCat && !fbCatsExpanded && !$("fbFormView").hidden;
    modal.classList.toggle("fb-cats-collapsed", collapse);
    row.hidden = !collapse;
    const chip = $("fbCatChip");
    if (chip) {
      const orb = chip.querySelector(".fb-chip-orb");
      if (fbCat && orb.getAttribute("data-art") !== fbCat) {
        orb.setAttribute("data-art", fbCat);
        orb.innerHTML = fbOrbSvg(fbCat, false);
      }
      $("fbChipName").textContent = FB_CAT_NAME[fbCat] || "";
      chip.setAttribute("aria-expanded", fbCatsExpanded ? "true" : "false");
      chip.setAttribute("aria-label", `${FB_CAT_NAME[fbCat] || "Category"} picked. Tap to change.`);
    }
  }

  function fbHint(text, ok) {
    const h = $("fbHint");
    if (!h) return;
    h.textContent = text || "";
    h.classList.toggle("ok", Boolean(ok));
  }

  /* Keep the whole popup above the iPad keyboard (v4).
     iPadOS does not always shrink the visual viewport the way desktop tests do, and on newer iPadOS the page can be
     panned (visualViewport.offsetTop > 0) while position:fixed boxes stay glued to the visible area. Adding offsetTop to a
     fixed box then pushed the popup DOWN behind the keyboard (only the header showed). So:
       1. the popup never relies on a pan: when the text box gets focus we shrink it to the area above the keyboard
          straight away (real keyboard height if known, else the height we saw last time, else a safe guess), before
          iPadOS has to scroll anything to reveal the text box;
       2. if the page is panned anyway, the popup is placed as position:absolute at visualViewport.pageTop, which is
          the visible area in document coordinates and does not depend on how fixed boxes are anchored;
       3. when the keyboard goes away everything inline is cleared and the plain CSS (fixed, full screen) is back. */
  let fbKbEst = false;       /* text box focused: assume a keyboard even if the viewport has not shrunk (yet) */
  let fbKbSeenReal = false;  /* the viewport really shrank during this focus */
  let fbFocusAt = 0;
  let fbFitRaf = 0;
  let fbFitKey = "";
  const FB_KB_KEY = "ragnar-quest-kbd-v1";

  function fbKbGuess(full, wide) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(FB_KB_KEY) || "null"); } catch (err) { saved = null; }
    const r = saved && saved[wide ? "l" : "p"];
    if (typeof r === "number" && r > 0.2 && r < 0.7) return Math.round(r * full) + 8;
    return Math.round(full * (wide ? 0.56 : 0.36));
  }

  function fbKbRemember(kb, full, wide) {
    try {
      const saved = JSON.parse(localStorage.getItem(FB_KB_KEY) || "{}") || {};
      saved[wide ? "l" : "p"] = +(kb / full).toFixed(3);
      localStorage.setItem(FB_KB_KEY, JSON.stringify(saved));
    } catch (err) { /* private mode: fine */ }
  }

  function fbFitViewport() {
    const ov = $("fbOverlay");
    const vv = window.visualViewport;
    if (!ov || ov.hidden) return;
    const full = window.innerHeight || document.documentElement.clientHeight;
    const wide = (window.innerWidth || 0) > full;
    const ta = $("fbText");
    const typing = document.activeElement === ta && !$("fbFormView").hidden;
    const shrink = vv ? full - vv.height : 0;
    let kb = 0;
    if (shrink > 120) {
      kb = shrink;
      if (typing) { fbKbSeenReal = true; fbKbRemember(shrink, full, wide); }
    } else if (typing && fbKbEst) {
      const settled = Date.now() - fbFocusAt > 900;
      if (fbKbSeenReal && shrink < 50) { fbKbEst = false; fbKbSeenReal = false; }   /* keyboard dismissed while focused */
      else if (settled && shrink > 20) kb = shrink;                                   /* only a small bar (hardware keyboard) */
      else kb = fbKbGuess(full, wide);                                                /* keyboard coming up / not reported */
    }
    const visH = Math.max(160, full - kb);
    const panned = !!vv && vv.offsetTop > 0.5 && (kb > 0 || vv.height < full - 2);
    const fit = kb > 0 || (!!vv && vv.height < full - 2);
    const appliedH = Math.round(kb > 0 ? visH : (vv && vv.height < full - 2 ? vv.height : full));
    const key = [fit ? 1 : 0, appliedH, panned ? Math.round(vv.pageTop) : "f"].join("|");
    if (key !== fbFitKey) {
      fbFitKey = key;
      if (fit) {
        /* keyboard up: fit to the visible area; a pan is followed in document coordinates */
        ov.style.position = panned ? "absolute" : "";
        ov.style.top = (panned ? Math.round(vv.pageTop) : 0) + "px";
        ov.style.bottom = "auto";
        ov.style.height = appliedH + "px";
      } else {
        ov.style.position = ""; ov.style.top = ""; ov.style.bottom = ""; ov.style.height = "";
      }
      document.documentElement.style.setProperty("--app-h", appliedH + "px");
    }
    const modal = ov.querySelector(".fb-modal");
    const kbdOpen = kb > 120;
    const compact = kbdOpen && visH < 600;
    if (modal) {
      modal.classList.toggle("fb-kb", compact);
      modal.classList.toggle("fb-kbd", kbdOpen);
      modal.classList.toggle("fb-kbt", kbdOpen && visH < 420);
    }
    if (!kbdOpen) fbCatsExpanded = false;
    fbSyncCats();
    if (kbdOpen && typing) fbRevealText();
  }

  function fbFitSoon() {
    if (fbFitRaf) return;
    fbFitRaf = requestAnimationFrame(() => { fbFitRaf = 0; fbFitViewport(); });
  }

  /* Scroll the message box into the visible part of the form (above the Close/Send footer). */
  function fbRevealText() {
    const ta = $("fbText");
    const form = $("fbFormView");
    if (!ta || !form || form.hidden) return;
    const fr = form.getBoundingClientRect();
    const tr = ta.getBoundingClientRect();
    const label = form.querySelector(".fb-label");
    const top = label ? Math.min(tr.top, label.getBoundingClientRect().top) : tr.top;
    if (tr.bottom > fr.bottom - 4) form.scrollTop += tr.bottom - (fr.bottom - 4);
    else if (top < fr.top + 4) form.scrollTop -= (fr.top + 4) - top;
  }

  function fbUnfitViewport() {
    const ov = $("fbOverlay");
    if (ov) {
      ov.style.position = ""; ov.style.top = ""; ov.style.bottom = ""; ov.style.height = "";
      const modal = ov.querySelector(".fb-modal");
      if (modal) { modal.classList.remove("fb-kb"); modal.classList.remove("fb-kbd"); modal.classList.remove("fb-kbt"); modal.classList.remove("fb-cats-collapsed"); }
    }
    fbKbEst = false; fbKbSeenReal = false; fbFitKey = "";
    fbCatsExpanded = false;
    fbSyncCats();
    syncAppHeight();
  }

  function openFeedback() {
    const ov = $("fbOverlay");
    if (!ov) return;
    fbPaintOrbs();
    fbCat = "";
    fbSetCat("");
    $("fbText").value = "";
    fbHint("");
    $("fbFormView").hidden = false;
    $("fbDoneView").hidden = true;
    $("fbSend").hidden = false;
    $("fbSend").disabled = false;
    $("fbSend").textContent = "🚀 Send";
    $("fbClose").textContent = "Close";
    syncAppHeight();
    ov.hidden = false;
    document.body.classList.add("fb-open");
    fbFitViewport();
    const first = document.querySelector("#fbCats .fb-cat");
    if (first) { try { first.focus({ preventScroll: true }); } catch (err) { first.focus(); } }
    const body = ov.querySelector(".fb-modal");
    if (body) body.scrollTop = 0;
  }

  function closeFeedback(force) {
    const ov = $("fbOverlay");
    if (!ov || ov.hidden) return;
    if (fbBusy && !force) return;
    ov.hidden = true;
    document.body.classList.remove("fb-open");
    fbUnfitViewport();
    const btn = $("mcBtn");
    if (btn) { try { btn.focus({ preventScroll: true }); } catch (err) { /* ignore */ } }
  }

  async function sendFeedback() {
    if (fbBusy) return;
    const text = $("fbText").value.replace(/\s+/g, " ").trim();
    if (!fbCat) {
      fbHint("Tap a picture first: bug, idea, or love it!");
      const c = $("fbCats");
      c.classList.remove("nudge"); void c.offsetWidth; c.classList.add("nudge");
      return;
    }
    if (!text) {
      fbHint("Type a few words so we know what you mean.");
      $("fbText").focus();
      return;
    }
    fbBusy = true;
    const send = $("fbSend");
    send.disabled = true;
    send.textContent = "Sending…";
    const item = {
      id: fbId(), message: text.slice(0, FB_MAX_CHARS), category: fbCat, screen: fbScreen(),
      sentAt: new Date().toISOString(), appVersion: APP_VERSION, queuedAt: Date.now(), tries: 0,
    };
    fbSave(fbLoad().concat(item));
    let delivered = false;
    if (navigator.onLine !== false) {
      const timeout = new Promise((resolve) => setTimeout(resolve, 12000));
      await Promise.race([fbFlush(), timeout]);
      delivered = !fbLoad().some((i) => i.id === item.id);
    }
    fbBusy = false;
    showFeedbackDone(item.category, delivered);
  }

  function showFeedbackDone(cat, delivered) {
    fbPaintOrbs();
    $("fbFormView").hidden = true;
    const done = $("fbDoneView");
    done.hidden = false;
    done.classList.toggle("saved", !delivered);
    $("fbDoneTitle").textContent = delivered ? "Message sent to Mission Control!" : "Message saved!";
    $("fbDoneText").textContent = delivered
      ? `Thanks, Ragnar! Your ${FB_LABEL[cat] || "message"} is zooming through space.`
      : "It will zoom off to Mission Control as soon as the internet is back.";
    $("fbSend").hidden = true;
    $("fbClose").textContent = "Awesome!";
    $("fbClose").classList.add("primary");
    $("fbClose").classList.remove("ghost");
    const modal = document.querySelector(".fb-modal");
    if (modal) modal.scrollTop = 0;
  }

  function initFeedback() {
    fbPaintOrbs();
    fbRenderQueued();
    $("mcBtn").addEventListener("click", () => {
      $("fbClose").classList.add("ghost");
      $("fbClose").classList.remove("primary");
      openFeedback();
    });
    $("fbClose").addEventListener("click", () => closeFeedback());
    $("fbSend").addEventListener("click", sendFeedback);
    $("fbCats").addEventListener("click", (ev) => {
      const b = ev.target && ev.target.closest && ev.target.closest(".fb-cat");
      if (b) fbSetCat(b.getAttribute("data-cat"));
    });
    /* Keep the keyboard up (and the text box focused) when the pill or a tile is tapped. */
    ["fbCatChip", "fbCats"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener("pointerdown", (ev) => { if (document.activeElement === $("fbText")) ev.preventDefault(); });
      el.addEventListener("mousedown", (ev) => { if (document.activeElement === $("fbText")) ev.preventDefault(); });
    });
    const chip = $("fbCatChip");
    if (chip) chip.addEventListener("click", () => {
      fbCatsExpanded = !fbCatsExpanded;
      fbSyncCats();
      const first = document.querySelector(`#fbCats [data-cat="${fbCat}"]`) || document.querySelector("#fbCats .fb-cat");
      if (fbCatsExpanded && first && document.activeElement !== $("fbText")) { try { first.focus({ preventScroll: true }); } catch (err) { /* ignore */ } }
    });
    $("fbText").addEventListener("input", () => fbHint(""));
    $("fbText").addEventListener("focus", () => {
      /* Fit to the area above the keyboard NOW, before iPadOS slides the keyboard up and tries to pan the page. */
      fbKbEst = true; fbKbSeenReal = false; fbFocusAt = Date.now();
      fbFitViewport();
      fbRevealText();
      [120, 400, 950, 1600].forEach((ms) => setTimeout(() => { if (document.activeElement === $("fbText")) { fbFitViewport(); fbRevealText(); } }, ms));
    });
    $("fbText").addEventListener("blur", () => {
      setTimeout(() => {
        if (document.activeElement === $("fbText")) return;
        fbKbEst = false; fbKbSeenReal = false;
        fbFitViewport();
        setTimeout(fbFitViewport, 450); /* after the keyboard has slid away */
      }, 120);
    });
    const ov = $("fbOverlay");
    /* v4: tapping the text box re-fits the popup straight away (see fbFitViewport), so the popup can move a little between the
       finger going down and the click arriving. For a moment after the text box gets focus, a click is only honoured on the
       thing the finger actually went down on; otherwise a tap on the text box could land on the dim backdrop (closing the form)
       or on Send/Close. */
    let fbDownTarget = null;
    ov.addEventListener("pointerdown", (ev) => { fbDownTarget = ev.target; }, true);
    ov.addEventListener("click", (ev) => {
      if (fbDownTarget && Date.now() - fbFocusAt < 900) {
        const norm = (n) => (n && n.closest && n.closest("button, textarea, input, a")) || n;
        if (norm(fbDownTarget) !== norm(ev.target)) { ev.stopImmediatePropagation(); ev.preventDefault(); }
      }
    }, true);
    ov.addEventListener("click", (ev) => {
      if (ev.target !== ov) return;
      const typing = !$("fbFormView").hidden && $("fbText").value.trim();
      if (!typing) closeFeedback();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && !$("fbOverlay").hidden) closeFeedback();
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", fbFitViewport);
      window.visualViewport.addEventListener("scroll", fbFitSoon);
    }
    window.addEventListener("scroll", () => { if (!$("fbOverlay").hidden) fbFitSoon(); }, { passive: true });
    window.addEventListener("online", () => { fbFails = 0; fbFlush(); });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && fbLoad().length) fbFlush(); });
    if (fbLoad().length) fbFlush();
  }

  function bind() {
    $("pagePhoto").addEventListener("change", (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      if (file) onPhotoChosen(file);
    });
    $("retakeBtn").addEventListener("click", () => {
      hidePreview();
      $("pagePhoto").click();
    });
    $("confirmBtn").addEventListener("click", confirmPhoto);
    $("qcRetake").addEventListener("click", qcRetake);
    $("qcSkip").addEventListener("click", qcSendAnyway);
    $("rsBtn").addEventListener("click", startResnap);
    $("celeDone").addEventListener("click", () => { $("celeOverlay").hidden = true; });
    $("grownupsBtn").addEventListener("click", openPinFlow);
    $("pinCancel").addEventListener("click", () => { $("pinOverlay").hidden = true; });
    const pinUndo = $("pinUndo");
    if (pinUndo) pinUndo.addEventListener("click", handleUndoDone);
    $("pinOk").addEventListener("click", handlePin);
    $("pinInput").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") handlePin();
    });
    const alertsBtn = $("alertsBtn");
    if (alertsBtn) alertsBtn.addEventListener("click", enableAlerts);
    const planetMap = $("planetMap");
    if (planetMap) {
      planetMap.addEventListener("click", (ev) => {
        const btn = ev.target && ev.target.closest && ev.target.closest(".planet-btn");
        if (!btn) return;
        ev.preventDefault();
        openScoreCard(btn.getAttribute("data-date"));
      });
    }
    const scoreClose = $("scoreClose");
    if (scoreClose) scoreClose.addEventListener("click", closeScoreCard);
    const scoreOverlay = $("scoreOverlay");
    if (scoreOverlay) {
      scoreOverlay.addEventListener("click", (ev) => {
        if (ev.target === scoreOverlay) closeScoreCard();
      });
    }
    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      if ($("scoreOverlay") && !$("scoreOverlay").hidden) {
        closeScoreCard();
        return;
      }
      if ($("profileView") && !$("profileView").hidden) showHome();
    });
    const profileBtn = $("profileBtn");
    if (profileBtn) {
      profileBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        showProfile();
      });
    }
    const profileBack = $("profileBackBtn");
    if (profileBack) profileBack.addEventListener("click", () => showHome());
    initFeedback();
    window.addEventListener("popstate", () => {
      if (currentViewParam() === "profile") showProfile({ push: false });
      else showHome({ push: false });
    });
  }

  async function loadData() {
    const res = await fetch("./data.json", { cache: "no-store" });
    if (!res.ok) throw new Error("data");
    return res.json();
  }

  function applyDemoStateTweaks() {
    if (demoMode === "complete") {
      const today = effectiveToday();
      if (!isCompleted(today) && approvedQuestFor(today)) {
        state.completed[today] = { stars: STARS_PER_PAGE, xp: XP_PER_PAGE, source: "photo" };
        state.xp = (state.xp || 0) + XP_PER_PAGE;
        state.stars = (state.stars || 0) + STARS_PER_PAGE;
        maybeAwardBadges(today);
      }
    }
  }

  async function start() {
    data = await loadData().catch(() => ({
      childName: "Ragnar",
      timezone: TZ,
      strengths: [],
      badges: [],
      planets: [],
      quests: [],
      progress: emptyProgress(),
      levels: [{ level: 1, name: "Space Cadet", xp: 0 }],
    }));
    const local = loadLocalState();
    const demo = Boolean(demoMode);
    state = mergeProgress(data.progress, local, demo);
    if (!demo) {
      /* Production: ignore any leftover demo completions if they were never saved locally. */
    }
    applyDemoStateTweaks();
    lastDataSnapshot = snapshotData(data);
    bind();
    bindRefreshListeners();
    watchPermissionChanges();
    await runMigrations();
    renderAll();
    if (demoMode === "complete") {
      playCelebration(effectiveToday());
    }
    if (demoMode === "snap") {
      setupDemoSnap();
    }
    if ("serviceWorker" in navigator && !params.get("shot")) {
      navigator.serviceWorker.register("./sw.js").then((reg) => {
        try { reg.update(); } catch (err) { /* ignore */ }
        if (!demoMode) ensureSubscription();
        else renderAlerts();
      }).catch(() => { renderAlerts(); });
    }
    startDataPoll();
    if (params.get("test") === "1") {
      window.__spaceQuestTest = {
        badgeCount: () => badgeCountForToday(),
        openQuestPending: () => openQuestPending(),
        isStandalone: () => isStandalone(),
        alertsVisible: () => Boolean($("alertsCard") && !$("alertsCard").hidden),
        alertsButtonVisible: () => {
          const btn = $("alertsBtn");
          if (!btn) return false;
          const style = window.getComputedStyle(btn);
          return style.display !== "none" && style.visibility !== "hidden" && !btn.hidden;
        },
        alertsOnVisible: () => {
          const el = $("alertsOn");
          if (!el || el.hidden) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        },
        alertsButtonDisplay: () => $("alertsBtn") ? window.getComputedStyle($("alertsBtn")).display : "missing",
        setMockSubscription: (sub) => { testMockSubscription = sub; },
        undoCompletion,
        runMigrations,
        isCompleted: (date) => isCompleted(date || effectiveToday()),
        analyzeFile: async (file) => analyzePhoto(await compressImage(file)),
        qcThresholds: () => ({ ...QC }),
        resnapStatus: async () => { const r = resnapRequest(); return r ? resnapStatus(r) : null; },
        stars: () => state.stars || 0,
        xp: () => state.xp || 0,
        streak: () => state.streak || 0,
        completedDates: () => Object.keys((state && state.completed) || {}),
        pinOverlayVisible: () => Boolean($("pinOverlay") && !$("pinOverlay").hidden),
        pinTitle: () => $("pinTitle") ? $("pinTitle").textContent : "",
        pinHelp: () => $("pinHelp") ? $("pinHelp").textContent : "",
        pinError: () => ($("pinError") && !$("pinError").hidden) ? $("pinError").textContent : "",
        pinInputHidden: () => Boolean($("pinInput") && $("pinInput").hidden),
        hasPin: () => Boolean(state.pin),
        today: () => effectiveToday(),
        hasVapid: () => Boolean(notificationConfig().vapidPublicKey),
        hasSetAppBadge: "setAppBadge" in navigator,
        hasPushManager: Boolean(window.PushManager),
        setAlertsOnState,
        renderAlerts,
        refreshFromServer,
        onAppVisible,
        onPermissionMaybeChanged,
        notificationPermission,
        queryNotificationPermission,
        questTitle: () => ($("questCard") && $("questCard").querySelector(".quest-title") || {}).textContent || "",
        questText: () => $("questCard") ? $("questCard").innerText : "",
        openScoreCard,
        closeScoreCard,
        showProfile,
        showHome,
        scoreOverlayVisible: () => Boolean($("scoreOverlay") && !$("scoreOverlay").hidden),
        hudText: () => $("hud") ? $("hud").innerText : "",
        snapshot: () => lastDataSnapshot,
      };
      document.body.dataset.test = JSON.stringify({
        badgeCount: window.__spaceQuestTest.badgeCount(),
        openQuestPending: window.__spaceQuestTest.openQuestPending(),
        isStandalone: window.__spaceQuestTest.isStandalone(),
        alertsVisible: window.__spaceQuestTest.alertsVisible(),
        alertsButtonVisible: window.__spaceQuestTest.alertsButtonVisible(),
        alertsOnVisible: window.__spaceQuestTest.alertsOnVisible(),
        today: window.__spaceQuestTest.today(),
        hasVapid: window.__spaceQuestTest.hasVapid(),
        hasSetAppBadge: window.__spaceQuestTest.hasSetAppBadge,
        hasPushManager: window.__spaceQuestTest.hasPushManager,
      });
    }
    flushQueue();
  }

  async function setupDemoSnap() {
    const today = effectiveToday();
    if (!approvedQuestFor(today)) return;
    try {
      const res = await fetch("./icons/sample-page.jpg");
      if (!res.ok) return;
      pendingBlob = await res.blob();
      showPreview(URL.createObjectURL(pendingBlob));
    } catch {
      /* no sample image */
    }
  }


  /* ===== Voyage 1 — Homeport Grand Reward (Ragnar's World) =====
     Shown only when data.json -> voyageReward.visible === true, or when the URL has
     ?previewReward=1 (local preview). Otherwise nothing is added to the page, so
     Space Quest renders exactly as before. The banner and modal are created by JS
     only when the reward is active. */
  const REWARD_SEEN_KEY = "ragnar-quest-voyage-reward-seen-v1";
  const rewardPreview = params.get("previewReward") === "1";
  let rewardAutoShown = false;
  let rewardReturnFocus = null;

  function rewardConfig() {
    const r = data && data.voyageReward;
    if (!r || typeof r !== "object") return null;
    if (!(r.visible === true || rewardPreview)) return null;
    return r;
  }

  function rewardSeen(cfg) {
    try { return localStorage.getItem(REWARD_SEEN_KEY) === String(cfg.id || "voyage1"); } catch (err) { return false; }
  }

  function rewardMarkSeen(cfg) {
    if (rewardPreview) return; // previews never change what Ragnar will see later
    try { localStorage.setItem(REWARD_SEEN_KEY, String(cfg.id || "voyage1")); } catch (err) { /* best effort */ }
  }

  function rewardPlanetArt(tag) {
    const home = ((data && data.planets) || []).find((p) => p.name === "Homeport");
    if (!home) return "";
    try {
      // Unique ids so the art's clip paths/masks never clash with the voyage map's copy.
      return artSvg(home, false).replace(/pa(\d+)_/g, "rw" + (tag || "") + "$1_");
    } catch (err) { return ""; }
  }

  function rewardSafeUrl(url, fallback) {
    const u = String(url || "");
    return /^(roblox:\/\/|https:\/\/)/i.test(u) ? u : fallback;
  }

  function ensureRewardDom() {
    let banner = $("rewardBanner");
    if (!banner) {
      banner = document.createElement("section");
      banner.className = "reward-banner-wrap";
      banner.id = "rewardBanner";
      banner.hidden = true;
      banner.innerHTML = `
        <button type="button" class="reward-banner" id="rewardBannerBtn" aria-haspopup="dialog">
          <span class="reward-banner-orb" id="rewardBannerOrb" aria-hidden="true"></span>
          <span class="reward-banner-text">
            <span class="reward-banner-title" id="rewardBannerTitle"></span>
            <span class="reward-banner-sub" id="rewardBannerSub"></span>
          </span>
          <span class="reward-banner-go" aria-hidden="true">Open!</span>
        </button>`;
      const questArea = $("questArea");
      questArea.parentNode.insertBefore(banner, questArea.nextSibling);
      $("rewardBannerBtn").addEventListener("click", () => {
        rewardReturnFocus = $("rewardBannerBtn");
        openRewardModal();
      });
    }
    let overlay = $("rewardOverlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "overlay reward-overlay";
      overlay.id = "rewardOverlay";
      overlay.hidden = true;
      overlay.innerHTML = `
        <div class="burst" id="rewardBurst" aria-hidden="true"></div>
        <div class="reward-card" role="dialog" aria-modal="true" aria-labelledby="rewardTitle" aria-describedby="rewardMsg">
          <div class="reward-hero">
            <div class="reward-art" aria-hidden="true">
              <span class="reward-planet" id="rewardPlanet"></span>
              <span class="reward-rocket">🚀</span>
            </div>
            <p class="reward-eyebrow" id="rewardEyebrow"></p>
            <h2 class="reward-title" id="rewardTitle"></h2>
          </div>
          <div class="reward-info">
            <p class="reward-msg" id="rewardMsg"></p>
            <div class="reward-stats" id="rewardStats"></div>
            <div class="reward-actions">
              <a class="btn primary reward-launch" id="rewardLaunch" href="#"><span aria-hidden="true">🚀</span><span id="rewardLaunchLabel"></span></a>
              <a class="reward-fallback" id="rewardFallback" href="#" target="_blank" rel="noopener noreferrer"></a>
              <button type="button" class="btn ghost reward-close" id="rewardClose"></button>
            </div>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      $("rewardClose").addEventListener("click", closeRewardModal);
      overlay.addEventListener("click", (ev) => { if (ev.target === overlay) closeRewardModal(); });
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && overlay && !overlay.hidden) closeRewardModal();
      });
    }
    return { banner, overlay };
  }

  function rewardBurst() {
    const burst = $("rewardBurst");
    if (!burst) return;
    burst.innerHTML = "";
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const colors = ["#ffd166", "#ff7a59", "#7dffc4", "#7ec8ff", "#c4b5fd", "#fff"];
    for (let i = 0; i < 40; i += 1) {
      const spark = document.createElement("span");
      spark.className = "spark";
      const angle = (Math.PI * 2 * i) / 40;
      const dist = 160 + (i % 5) * 44;
      spark.style.left = "50%";
      spark.style.top = "38%";
      spark.style.background = colors[i % colors.length];
      spark.style.setProperty("--x", `${Math.cos(angle) * dist}px`);
      spark.style.setProperty("--y", `${Math.sin(angle) * dist}px`);
      spark.style.animationDelay = `${(i % 8) * 0.04}s`;
      burst.appendChild(spark);
    }
  }

  function openRewardModal() {
    const cfg = rewardConfig();
    if (!cfg) return;
    ensureRewardDom();
    $("rewardOverlay").hidden = false;
    rewardBurst();
    const launch = $("rewardLaunch");
    try { launch.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
  }

  function closeRewardModal() {
    const cfg = rewardConfig();
    const overlay = $("rewardOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    if (cfg) rewardMarkSeen(cfg);
    let back = rewardReturnFocus && document.contains(rewardReturnFocus) ? rewardReturnFocus : $("rewardBannerBtn");
    if (back && back.closest && back.closest("[hidden]")) back = $("holidayLaunch") || back;
    rewardReturnFocus = null;
    if (back) { try { back.focus({ preventScroll: true }); } catch (err) { /* ignore */ } }
  }

  function renderVoyageReward() {
    const cfg = rewardConfig();
    if (!cfg) {
      const b = $("rewardBanner");
      const o = $("rewardOverlay");
      if (b) b.remove();
      if (o) o.remove();
      return;
    }
    const { banner } = ensureRewardDom();
    // During the holiday break the break card has its own big Launch button,
    // so hide the smaller reward banner to avoid two stacked Roblox buttons.
    banner.hidden = holidayBreakActive();
    $("rewardBannerOrb").innerHTML = rewardPlanetArt("b");
    $("rewardBannerTitle").textContent = cfg.bannerTitle || "Homeport Reward Unlocked: Ragnar's World";
    $("rewardBannerSub").textContent = cfg.bannerSub || "";
    $("rewardBannerSub").hidden = !cfg.bannerSub;
    $("rewardPlanet").innerHTML = rewardPlanetArt("m");
    $("rewardEyebrow").textContent = cfg.eyebrow || "VOYAGE 1 COMPLETE · HOMEPORT";
    $("rewardTitle").textContent = cfg.title || "Ragnar's World";
    $("rewardMsg").textContent = cfg.message || "";
    const lv = currentLevel();
    const streak = computeStreak(state.completed, effectiveToday());
    $("rewardStats").innerHTML = `
      <span class="award-pill">🏆 ${(data.cycle && data.cycle.days) || 28} days</span>
      <span class="award-pill">🔥 ${streak} day streak</span>
      <span class="award-pill">⭐ ${(state.stars || 0) + bonusStarTotal()} stars</span>
      <span class="award-pill">Lv ${lv.level} ${escapeHtml(lv.name)}</span>`;
    const launch = $("rewardLaunch");
    launch.href = rewardSafeUrl(cfg.launchUrl, "roblox://experiences/start?placeId=125711690034443");
    $("rewardLaunchLabel").textContent = cfg.launchLabel || "Launch Ragnar's World";
    const fb = $("rewardFallback");
    fb.href = rewardSafeUrl(cfg.fallbackUrl, "https://www.roblox.com/games/125711690034443");
    fb.textContent = cfg.fallbackLabel || "Open on Roblox.com";
    $("rewardClose").textContent = cfg.closeLabel || "Keep exploring";
    // Auto-open once on first open; ?previewReward=1 always opens it (once per page load).
    if (!rewardAutoShown && (rewardPreview || !rewardSeen(cfg))) {
      rewardAutoShown = true;
      rewardReturnFocus = null;
      openRewardModal();
    }
  }

  start();
})();
