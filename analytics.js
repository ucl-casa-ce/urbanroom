/**
 * Event-level visitor estimation & occupancy analytics for Milesight VS121
 * line-crossing streams (`line_in` / `line_out`).
 *
 * Each day (in the configured local timezone) starts at occupancy = 0 and
 * decomposes every raw `in` crossing into an exact accounting identity:
 *
 *   rawIn = estVisitsPublic + estVisitsOutOfHours + reEntries + briefPopIns
 *
 * Rules:
 *  1. Brief pop-ins / doorway bounces:
 *     - Simultaneous `in` and `out` within the same ~15s uplink, OR
 *     - An `out` within `bounceSec` (default 60s) of an arrival, OR
 *     - A solo `0 -> 1 -> 0` visit lasting <= `soloPopInMin` (default 2 min).
 *  2. Short re-entry loops (`out -> in` within `returnMin`, default 10 min):
 *     - Matched against unmatched recent departures (e.g. staff stepping out,
 *       or workshop attendees returning from a short break).
 *  3. Public exhibition hours:
 *     - Mon–Sat, 10:00–16:00 local time (excluding Sundays).
 *  4. Occupancy & Visitor-Hours:
 *     - Running occupancy O(t) = max(0, O(t-1) + in - out), reset overnight,
 *       integrated across intervals to yield person-hours in the space.
 */

const DEFAULT_OPTIONS = {
  bounceSec: 60,
  soloPopInMin: 2,
  returnMin: 10,
  timeZone: 'Europe/London',
  openHourStart: 10,
  openHourEnd: 16
};

function getLocalParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  return {
    weekday: map.weekday,
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour,
    minute: Number(map.minute),
    dayKey: `${map.year}-${map.month}-${map.day}`
  };
}

function isPublicExhibitionHour(parts, openHourStart, openHourEnd) {
  if (parts.weekday === 'Sun') return false;
  return parts.hour >= openHourStart && parts.hour < openHourEnd;
}

/**
 * Analyze one local calendar day's sorted event list: [{ t: Date, in: number, out: number }]
 * Returns day totals, classified individual entry events, and occupancy timeline points.
 */
function analyzeDayEvents(events, opts = {}) {
  const cfg = { ...DEFAULT_OPTIONS, ...opts };
  let occ = 0;
  let peakOcc = 0;
  let peakTime = null;
  let personMinutes = 0;
  let rawIn = 0;
  let rawOut = 0;
  let openRawIn = 0;

  // LIFO stack of currently active arrivals so brief pop-ins can be retroactively reclassified
  const activeArrivals = [];
  // Recent non-bounce departures eligible for re-entry matching within returnMin
  const recentOuts = [];
  // Classified entries for hourly/bucket aggregation: { t: Date, type, isOpen }
  const classifiedEntries = [];
  // Occupancy step timeline: { time: ISO, occ: number }
  const occupancyPoints = [];

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (i > 0 && occ > 0) {
      const dtMin = (e.t - events[i - 1].t) / 60000;
      if (dtMin > 0 && dtMin < 360) {
        personMinutes += occ * dtMin;
      }
    }

    while (recentOuts.length && (e.t - recentOuts[0].t) / 60000 > cfg.returnMin) {
      recentOuts.shift();
    }

    const parts = getLocalParts(e.t, cfg.timeZone);
    const isOpen = isPublicExhibitionHour(parts, cfg.openHourStart, cfg.openHourEnd);

    let ins = e.in;
    let outs = e.out;
    rawIn += ins;
    rawOut += outs;
    if (isOpen) openRawIn += ins;

    // 1. Simultaneous in & out in the exact same ~15s uplink -> bounce/pass-through
    const samePacket = Math.min(ins, outs);
    for (let k = 0; k < samePacket; k++) {
      classifiedEntries.push({ t: e.t, type: 'popIn', isOpen });
    }
    ins -= samePacket;
    outs -= samePacket;

    // 2. Process entries
    for (let k = 0; k < ins; k++) {
      const enteredEmpty = occ === 0;
      let type = 'visit';
      if (recentOuts.length > 0) {
        recentOuts.pop();
        type = 'reEntry';
      }
      const record = { t: e.t, type, isOpen, enteredEmpty };
      classifiedEntries.push(record);
      activeArrivals.push(record);
      occ++;
      if (occ > peakOcc) {
        peakOcc = occ;
        peakTime = e.t.toISOString();
      }
    }

    // 3. Process exits
    for (let k = 0; k < outs; k++) {
      let matchedPopIn = false;
      if (activeArrivals.length > 0) {
        const top = activeArrivals[activeArrivals.length - 1];
        const dwellSec = (e.t - top.t) / 1000;
        const isSoloQuick = occ === 1 && top.enteredEmpty && dwellSec <= cfg.soloPopInMin * 60;
        const isShortBounce = dwellSec <= cfg.bounceSec;

        if (isShortBounce || isSoloQuick) {
          activeArrivals.pop();
          top.type = 'popIn';
          matchedPopIn = true;
        } else {
          activeArrivals.pop();
        }
      }
      if (!matchedPopIn) {
        recentOuts.push({ t: e.t });
      }
      occ = Math.max(0, occ - 1);
    }

    occupancyPoints.push({ time: e.t.toISOString(), occ });
  }

  // If today is still active and someone is currently inside, gently include time since last event (capped at 60m)
  if (cfg.isToday && events.length > 0 && occ > 0) {
    const now = new Date();
    const tailMin = (now - events[events.length - 1].t) / 60000;
    if (tailMin > 0 && tailMin <= 60) {
      personMinutes += occ * tailMin;
    }
  }

  let estVisits = 0;
  let openEstVisits = 0;
  let outOfHoursEstVisits = 0;
  let reEntries = 0;
  let briefPopIns = 0;

  for (const rec of classifiedEntries) {
    if (rec.type === 'visit') {
      estVisits++;
      if (rec.isOpen) openEstVisits++;
      else outOfHoursEstVisits++;
    } else if (rec.type === 'reEntry') {
      reEntries++;
    } else {
      briefPopIns++;
    }
  }

  return {
    rawIn,
    rawOut,
    openRawIn,
    estVisits,
    openEstVisits,
    outOfHoursEstVisits,
    reEntries,
    briefPopIns,
    peakOcc,
    peakTime,
    endOcc: occ,
    personMinutes,
    personHours: Number((personMinutes / 60).toFixed(1)),
    avgDwellMin: estVisits > 0 ? Math.round(personMinutes / estVisits) : 0,
    classifiedEntries,
    occupancyPoints
  };
}

/**
 * Analyze a multi-day event stream, returning per-day metrics, overall totals,
 * per-hour bucket metrics (keyed by UTC start-of-hour ISO), and occupancy timeline.
 */
function analyzeEventStream(events, opts = {}) {
  const cfg = { ...DEFAULT_OPTIONS, ...opts };
  const todayKey = getLocalParts(new Date(), cfg.timeZone).dayKey;

  const byDay = new Map();
  for (const e of events) {
    if (!e || (e.in === 0 && e.out === 0)) continue;
    const dayKey = getLocalParts(e.t, cfg.timeZone).dayKey;
    if (!byDay.has(dayKey)) byDay.set(dayKey, []);
    byDay.get(dayKey).push(e);
  }

  const dailyMap = new Map();
  const hourlyMap = new Map(); // UTC hour-start ms -> bucket metrics
  const allOccupancy = [];

  const totals = {
    rawIn: 0,
    rawOut: 0,
    openRawIn: 0,
    estVisits: 0,
    openEstVisits: 0,
    outOfHoursEstVisits: 0,
    reEntries: 0,
    briefPopIns: 0,
    peakOcc: 0,
    peakTime: null,
    personMinutes: 0,
    personHours: 0,
    avgDwellMin: 0
  };

  function ensureHour(hourMs) {
    if (!hourlyMap.has(hourMs)) {
      hourlyMap.set(hourMs, {
        rawIn: 0,
        rawOut: 0,
        estVisits: 0,
        openEstVisits: 0,
        outOfHoursEstVisits: 0,
        reEntries: 0,
        briefPopIns: 0,
        peakOcc: 0,
        personMinutes: 0
      });
    }
    return hourlyMap.get(hourMs);
  }

  for (const [dayKey, dayEvents] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    dayEvents.sort((a, b) => a.t - b.t);
    const res = analyzeDayEvents(dayEvents, { ...cfg, isToday: dayKey === todayKey });
    dailyMap.set(dayKey, res);

    totals.rawIn += res.rawIn;
    totals.rawOut += res.rawOut;
    totals.openRawIn += res.openRawIn;
    totals.estVisits += res.estVisits;
    totals.openEstVisits += res.openEstVisits;
    totals.outOfHoursEstVisits += res.outOfHoursEstVisits;
    totals.reEntries += res.reEntries;
    totals.briefPopIns += res.briefPopIns;
    totals.personMinutes += res.personMinutes;
    if (res.peakOcc > totals.peakOcc) {
      totals.peakOcc = res.peakOcc;
      totals.peakTime = res.peakTime;
    }

    // Aggregate classified entries into hourly buckets
    for (const rec of res.classifiedEntries) {
      const hourMs = Math.floor(rec.t.getTime() / 3600000) * 3600000;
      const hb = ensureHour(hourMs);
      hb.rawIn++;
      if (rec.type === 'visit') {
        hb.estVisits++;
        if (rec.isOpen) hb.openEstVisits++;
        else hb.outOfHoursEstVisits++;
      } else if (rec.type === 'reEntry') {
        hb.reEntries++;
      } else {
        hb.briefPopIns++;
      }
    }

    // Aggregate raw outs into hourly buckets
    for (const ev of dayEvents) {
      if (ev.out > 0) {
        const hourMs = Math.floor(ev.t.getTime() / 3600000) * 3600000;
        ensureHour(hourMs).rawOut += ev.out;
      }
    }

    // Aggregate hourly peak occupancy & person-minutes across occupancy step intervals
    for (let i = 0; i < res.occupancyPoints.length; i++) {
      const pt = res.occupancyPoints[i];
      allOccupancy.push(pt);
      const tMs = new Date(pt.time).getTime();
      const hourMs = Math.floor(tMs / 3600000) * 3600000;
      const hb = ensureHour(hourMs);
      if (pt.occ > hb.peakOcc) hb.peakOcc = pt.occ;

      // Distribute person-minutes between pt and next point across spanned hours
      if (i + 1 < res.occupancyPoints.length && pt.occ > 0) {
        const nextMs = new Date(res.occupancyPoints[i + 1].time).getTime();
        if (nextMs > tMs && (nextMs - tMs) / 60000 < 360) {
          let cursor = tMs;
          while (cursor < nextMs) {
            const hStart = Math.floor(cursor / 3600000) * 3600000;
            const hEnd = hStart + 3600000;
            const segEnd = Math.min(nextMs, hEnd);
            const dtMin = (segEnd - cursor) / 60000;
            const segHb = ensureHour(hStart);
            segHb.personMinutes += pt.occ * dtMin;
            if (pt.occ > segHb.peakOcc) segHb.peakOcc = pt.occ;
            cursor = segEnd;
          }
        }
      }
    }
  }

  totals.personHours = Number((totals.personMinutes / 60).toFixed(1));
  totals.avgDwellMin = totals.estVisits > 0 ? Math.round(totals.personMinutes / totals.estVisits) : 0;

  return {
    dailyMap,
    hourlyMap,
    occupancyTimeline: allOccupancy,
    totals,
    parameters: {
      bounceSec: cfg.bounceSec,
      soloPopInMin: cfg.soloPopInMin,
      returnMin: cfg.returnMin,
      openHours: `Mon–Sat ${String(cfg.openHourStart).padStart(2, '0')}:00–${String(cfg.openHourEnd).padStart(2, '0')}:00`,
      timeZone: cfg.timeZone
    }
  };
}

module.exports = {
  DEFAULT_OPTIONS,
  analyzeDayEvents,
  analyzeEventStream,
  getLocalParts
};
