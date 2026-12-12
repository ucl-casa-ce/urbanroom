// Load environment variables from .env file
require('dotenv').config();

const express = require('express');
const createError = require('http-errors');
const path = require('path');
const logger = require('morgan');
const { InfluxDB } = require('@influxdata/influxdb-client');
const { analyzeEventStream, getLocalParts } = require('./analytics');

const app = express();
const port = Number(process.env.PORT) || 3000;

// InfluxDB configuration (credentials from environment variables)
const influxUrl = process.env.INFLUX_URL;
const influxToken = process.env.INFLUX_TOKEN;
const influxOrg = process.env.INFLUX_ORG;
const influxBucket = process.env.INFLUX_BUCKET || 'ce_bucket';
const influxMeasurement = process.env.INFLUX_MEASUREMENT || 'mqtt_consumer';
const influxDeviceTag = process.env.INFLUX_DEVICE_TAG || 'milesight-occupancy-counter';
const influxDeviceValue =
  process.env.INFLUX_DEVICE_VALUE ||
  'v3/milesight-occupancy-counter@ttn/devices/urban-room/up';
const timeZone = process.env.TIMEZONE || 'Europe/London';

// Event-triggered (~15s) crossing fields used for visitor estimation & occupancy
const FIELD_LINE_IN = 'uplink_message_decoded_payload_line_in';
const FIELD_LINE_OUT = 'uplink_message_decoded_payload_line_out';
// Periodic (~10m) summary fields also checked for sensor heartbeat
const FIELD_IN = 'uplink_message_decoded_payload_in';
const FIELD_OUT = 'uplink_message_decoded_payload_out';
const FIELD_TOTAL_IN = 'uplink_message_decoded_payload_line_total_in';
const FIELD_TOTAL_OUT = 'uplink_message_decoded_payload_line_total_out';

if (!influxUrl || !influxToken || !influxOrg) {
  console.error(
    'Missing InfluxDB environment variables (INFLUX_URL, INFLUX_TOKEN, INFLUX_ORG). Please check your .env file.'
  );
  process.exit(1);
}

const influxQueryApi = new InfluxDB({ url: influxUrl, token: influxToken }).getQueryApi(influxOrg);

app.set('view engine', 'ejs');
app.engine('html', require('ejs').renderFile);
app.set('views', path.join(__dirname, 'views'));

app.use(logger('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use('/css', express.static(path.join(__dirname, 'views/site/css')));
app.use('/img', express.static(path.join(__dirname, 'views/site/img')));
app.use('/js', express.static(path.join(__dirname, 'views/site/js')));

// Escape strings before embedding in Flux queries
function escapeFlux(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Return { year, month, day } for a Date in the configured timezone
function getLocalDateParts(date, tz) {
  const p = getLocalParts(date, tz);
  return { year: p.year, month: p.month, day: p.day, dayKey: p.dayKey };
}

// Convert local midnight (year, month, day 00:00:00 in tz) to a UTC Date
function localMidnightToUtc(year, month, day, tz) {
  const utcGuess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(utcGuess);
  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  const hour = map.hour === 24 ? 0 : map.hour;
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
  const offsetMs = asUtc - utcGuess.getTime();
  return new Date(utcGuess.getTime() - offsetMs);
}

// Get UTC Date for local midnight N days ago (0 = today, 1 = yesterday)
function startOfLocalDaysAgo(daysAgo, tz) {
  const { year, month, day } = getLocalDateParts(new Date(), tz);
  const target = new Date(Date.UTC(year, month - 1, day - daysAgo, 0, 0, 0));
  return localMidnightToUtc(
    target.getUTCFullYear(),
    target.getUTCMonth() + 1,
    target.getUTCDate(),
    tz
  );
}

// Generate contiguous local calendar days from startDaysAgo down to 0 (today)
function buildLocalDaySlots(daysBack, tz) {
  const slots = [];
  for (let d = daysBack; d >= 0; d--) {
    const startUtc = startOfLocalDaysAgo(d, tz);
    const { dayKey } = getLocalDateParts(startUtc, tz);
    slots.push({ time: startUtc.toISOString(), dayKey });
  }
  return slots;
}

// Generate contiguous UTC hour-aligned slots from startDate through current hour
function buildHourSlots(startDate) {
  const slots = [];
  const startMs = Math.floor(startDate.getTime() / 3600000) * 3600000;
  const endMs = Math.floor(Date.now() / 3600000) * 3600000;
  for (let ms = startMs; ms <= endMs; ms += 3600000) {
    slots.push({ time: new Date(ms).toISOString(), hourMs: ms });
  }
  return slots;
}

// Allowed range presets and window options (strictly whitelisted)
const RANGE_PRESETS = {
  today: {
    daysBack: 0,
    defaultWindow: '1h',
    allowedWindows: ['1h'],
    getStart: () => startOfLocalDaysAgo(0, timeZone),
    getFetchStart: () => startOfLocalDaysAgo(0, timeZone)
  },
  '24h': {
    daysBack: 1,
    defaultWindow: '1h',
    allowedWindows: ['1h'],
    getStart: () => {
      const now = new Date();
      now.setMinutes(0, 0, 0);
      return new Date(now.getTime() - 23 * 60 * 60 * 1000);
    },
    // Fetch from yesterday midnight so overnight occupancy reset is exact
    getFetchStart: () => startOfLocalDaysAgo(1, timeZone)
  },
  '7d': {
    daysBack: 6,
    defaultWindow: '1d',
    allowedWindows: ['1h', '1d'],
    getStart: () => startOfLocalDaysAgo(6, timeZone),
    getFetchStart: () => startOfLocalDaysAgo(6, timeZone)
  },
  '30d': {
    daysBack: 29,
    defaultWindow: '1d',
    allowedWindows: ['1d'],
    getStart: () => startOfLocalDaysAgo(29, timeZone),
    getFetchStart: () => startOfLocalDaysAgo(29, timeZone)
  },
  '90d': {
    daysBack: 89,
    defaultWindow: '1d',
    allowedWindows: ['1d'],
    getStart: () => startOfLocalDaysAgo(89, timeZone),
    getFetchStart: () => startOfLocalDaysAgo(89, timeZone)
  }
};

function resolveQueryParams(rawRange, rawWindow) {
  const range = Object.prototype.hasOwnProperty.call(RANGE_PRESETS, rawRange) ? rawRange : '7d';
  const preset = RANGE_PRESETS[range];
  const window =
    rawWindow && preset.allowedWindows.includes(rawWindow) ? rawWindow : preset.defaultWindow;
  return {
    range,
    window,
    daysBack: preset.daysBack,
    start: preset.getStart(),
    fetchStart: preset.getFetchStart()
  };
}

function buildBaseFilter() {
  return `
    |> filter(fn: (r) => r["_measurement"] == "${escapeFlux(influxMeasurement)}")
    |> filter(fn: (r) => r["${escapeFlux(influxDeviceTag)}"] == "${escapeFlux(influxDeviceValue)}")
  `;
}

// Fetch event-level (~15s) line_in / line_out crossings from InfluxDB
async function fetchLineEvents(startDate) {
  const fluxQuery = `
    from(bucket: "${escapeFlux(influxBucket)}")
      |> range(start: ${startDate.toISOString()})
      ${buildBaseFilter()}
      |> filter(fn: (r) => r["_field"] == "${FIELD_LINE_IN}" or r["_field"] == "${FIELD_LINE_OUT}")
      |> group(columns: ["_field"])
  `;

  const rows = await influxQueryApi.collectRows(fluxQuery);
  const byTime = new Map();

  for (const row of rows) {
    if (!row._time) continue;
    if (!byTime.has(row._time)) {
      byTime.set(row._time, { t: new Date(row._time), in: 0, out: 0 });
    }
    const ev = byTime.get(row._time);
    const val = row._value === null || row._value === undefined ? 0 : Math.round(Number(row._value));
    if (row._field === FIELD_LINE_IN) ev.in = val;
    if (row._field === FIELD_LINE_OUT) ev.out = val;
  }

  return Array.from(byTime.values())
    .filter((ev) => ev.in > 0 || ev.out > 0)
    .sort((a, b) => a.t - b.t);
}

// Query the most recent reading across counter fields for sensor health status
async function fetchLatestReading() {
  const fluxQuery = `
    from(bucket: "${escapeFlux(influxBucket)}")
      |> range(start: -30d)
      ${buildBaseFilter()}
      |> filter(fn: (r) =>
        r["_field"] == "${FIELD_IN}" or
        r["_field"] == "${FIELD_OUT}" or
        r["_field"] == "${FIELD_LINE_IN}" or
        r["_field"] == "${FIELD_LINE_OUT}" or
        r["_field"] == "${FIELD_TOTAL_IN}" or
        r["_field"] == "${FIELD_TOTAL_OUT}"
      )
      |> group(columns: ["_field"])
      |> last()
  `;

  const rows = await influxQueryApi.collectRows(fluxQuery);
  if (rows.length === 0) return null;

  const latest = {
    time: null,
    in: null,
    out: null,
    lineTotalIn: null,
    lineTotalOut: null
  };

  for (const row of rows) {
    if (row._time && (!latest.time || new Date(row._time) > new Date(latest.time))) {
      latest.time = row._time;
    }
    const val = row._value === null || row._value === undefined ? null : Math.round(Number(row._value));
    if (row._field === FIELD_IN) latest.in = val;
    if (row._field === FIELD_OUT) latest.out = val;
    if (row._field === FIELD_TOTAL_IN) latest.lineTotalIn = val;
    if (row._field === FIELD_TOTAL_OUT) latest.lineTotalOut = val;
  }

  return latest;
}

function emptyBucket(time) {
  return {
    time,
    in: 0,
    out: 0,
    estVisits: 0,
    openEstVisits: 0,
    outOfHoursEstVisits: 0,
    reEntries: 0,
    briefPopIns: 0,
    peakOcc: 0,
    personHours: 0
  };
}

// Build bucketed series + range totals from event-level analytics
async function buildCountsPayload(rawRange, rawWindow) {
  const { range, window, daysBack, start, fetchStart } = resolveQueryParams(rawRange, rawWindow);
  const events = await fetchLineEvents(fetchStart);
  const analyzed = analyzeEventStream(events, { timeZone });

  let series;
  if (window === '1d') {
    const slots = buildLocalDaySlots(daysBack, timeZone);
    series = slots.map(({ time, dayKey }) => {
      const d = analyzed.dailyMap.get(dayKey);
      if (!d) return emptyBucket(time);
      return {
        time,
        in: d.rawIn,
        out: d.rawOut,
        estVisits: d.estVisits,
        openEstVisits: d.openEstVisits,
        outOfHoursEstVisits: d.outOfHoursEstVisits,
        reEntries: d.reEntries,
        briefPopIns: d.briefPopIns,
        peakOcc: d.peakOcc,
        personHours: d.personHours
      };
    });
  } else {
    const slots = buildHourSlots(start);
    series = slots.map(({ time, hourMs }) => {
      const h = analyzed.hourlyMap.get(hourMs);
      if (!h) return emptyBucket(time);
      return {
        time,
        in: h.rawIn,
        out: h.rawOut,
        estVisits: h.estVisits,
        openEstVisits: h.openEstVisits,
        outOfHoursEstVisits: h.outOfHoursEstVisits,
        reEntries: h.reEntries,
        briefPopIns: h.briefPopIns,
        peakOcc: h.peakOcc,
        personHours: Number((h.personMinutes / 60).toFixed(2))
      };
    });
  }

  const totals = {
    in: 0,
    out: 0,
    estVisits: 0,
    openEstVisits: 0,
    outOfHoursEstVisits: 0,
    reEntries: 0,
    briefPopIns: 0,
    peakOcc: 0,
    personHours: 0
  };

  let peak = null;
  let totalPersonHoursRaw = 0;

  for (const pt of series) {
    totals.in += pt.in;
    totals.out += pt.out;
    totals.estVisits += pt.estVisits;
    totals.openEstVisits += pt.openEstVisits;
    totals.outOfHoursEstVisits += pt.outOfHoursEstVisits;
    totals.reEntries += pt.reEntries;
    totals.briefPopIns += pt.briefPopIns;
    if (pt.peakOcc > totals.peakOcc) totals.peakOcc = pt.peakOcc;
    totalPersonHoursRaw += pt.personHours;

    if (!peak || pt.estVisits > peak.estVisits || (pt.estVisits === peak.estVisits && pt.in > peak.in)) {
      peak = { time: pt.time, estVisits: pt.estVisits, in: pt.in, peakOcc: pt.peakOcc };
    }
  }

  totals.personHours = Number(totalPersonHoursRaw.toFixed(1));
  totals.avgDwellMin =
    totals.estVisits > 0 ? Math.round((totalPersonHoursRaw * 60) / totals.estVisits) : 0;

  return {
    range,
    window,
    timezone: timeZone,
    generatedAt: new Date().toISOString(),
    parameters: analyzed.parameters,
    totals,
    peak: peak && (peak.estVisits > 0 || peak.in > 0) ? peak : null,
    series
  };
}

// Routes
app.get('/', (req, res) => {
  res.render('site/index.html');
});

app.get('/health', (req, res) => {
  res.send('1');
});

// Summary KPIs for the curator header cards (30d event-level analysis + latest heartbeat)
app.get('/api/summary', async (req, res) => {
  try {
    const start30d = startOfLocalDaysAgo(29, timeZone);
    const [events30, latest] = await Promise.all([
      fetchLineEvents(start30d),
      fetchLatestReading()
    ]);

    const analyzed = analyzeEventStream(events30, { timeZone });
    const todayKey = getLocalDateParts(new Date(), timeZone).dayKey;
    const yesterdayKey = getLocalDateParts(startOfLocalDaysAgo(1, timeZone), timeZone).dayKey;
    const last7Keys = new Set(buildLocalDaySlots(6, timeZone).map((s) => s.dayKey));

    const emptySummary = () => ({
      in: 0,
      out: 0,
      estVisits: 0,
      openEstVisits: 0,
      outOfHoursEstVisits: 0,
      reEntries: 0,
      briefPopIns: 0,
      peakOcc: 0,
      personHours: 0,
      currentOcc: 0
    });

    const today = emptySummary();
    const yesterday = emptySummary();
    const last7Days = emptySummary();
    const last30Days = emptySummary();

    let ph7 = 0;
    let ph30 = 0;

    for (const [dayKey, d] of analyzed.dailyMap.entries()) {
      last30Days.in += d.rawIn;
      last30Days.out += d.rawOut;
      last30Days.estVisits += d.estVisits;
      last30Days.openEstVisits += d.openEstVisits;
      last30Days.outOfHoursEstVisits += d.outOfHoursEstVisits;
      last30Days.reEntries += d.reEntries;
      last30Days.briefPopIns += d.briefPopIns;
      if (d.peakOcc > last30Days.peakOcc) last30Days.peakOcc = d.peakOcc;
      ph30 += d.personMinutes;

      if (last7Keys.has(dayKey)) {
        last7Days.in += d.rawIn;
        last7Days.out += d.rawOut;
        last7Days.estVisits += d.estVisits;
        last7Days.openEstVisits += d.openEstVisits;
        last7Days.outOfHoursEstVisits += d.outOfHoursEstVisits;
        last7Days.reEntries += d.reEntries;
        last7Days.briefPopIns += d.briefPopIns;
        if (d.peakOcc > last7Days.peakOcc) last7Days.peakOcc = d.peakOcc;
        ph7 += d.personMinutes;
      }

      if (dayKey === todayKey) {
        Object.assign(today, {
          in: d.rawIn,
          out: d.rawOut,
          estVisits: d.estVisits,
          openEstVisits: d.openEstVisits,
          outOfHoursEstVisits: d.outOfHoursEstVisits,
          reEntries: d.reEntries,
          briefPopIns: d.briefPopIns,
          peakOcc: d.peakOcc,
          personHours: d.personHours,
          currentOcc: d.endOcc
        });
      }

      if (dayKey === yesterdayKey) {
        Object.assign(yesterday, {
          in: d.rawIn,
          out: d.rawOut,
          estVisits: d.estVisits,
          openEstVisits: d.openEstVisits,
          outOfHoursEstVisits: d.outOfHoursEstVisits,
          reEntries: d.reEntries,
          briefPopIns: d.briefPopIns,
          peakOcc: d.peakOcc,
          personHours: d.personHours
        });
      }
    }

    last7Days.personHours = Number((ph7 / 60).toFixed(1));
    last30Days.personHours = Number((ph30 / 60).toFixed(1));

    res.json({
      timezone: timeZone,
      generatedAt: new Date().toISOString(),
      parameters: analyzed.parameters,
      today,
      yesterday,
      last7Days,
      last30Days,
      latest
    });
  } catch (err) {
    console.error('InfluxDB summary error:', err);
    res.status(500).json({ error: 'Failed to load summary data from InfluxDB.' });
  }
});

// Time-series visitor estimates, raw counts & peak occupancy for the selected range
app.get('/api/counts', async (req, res) => {
  try {
    const payload = await buildCountsPayload(req.query.range, req.query.window);
    res.json(payload);
  } catch (err) {
    console.error('InfluxDB counts error:', err);
    res.status(500).json({ error: 'Failed to load visitor counts from InfluxDB.' });
  }
});

// CSV export for curator reporting (includes both estimated visits and raw counts)
app.get('/api/export.csv', async (req, res) => {
  try {
    const payload = await buildCountsPayload(req.query.range, req.query.window);
    const localFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });

    const lines = [
      'timestamp_utc,local_time_london,est_visits,est_visits_public_hours,est_visits_out_of_hours,short_reentries,brief_popins,raw_entries_in,raw_exits_out,peak_occupancy,person_hours'
    ];
    for (const row of payload.series) {
      const localLabel = localFmt.format(new Date(row.time)).replace(',', '');
      lines.push(
        [
          row.time,
          `"${localLabel}"`,
          row.estVisits,
          row.openEstVisits,
          row.outOfHoursEstVisits,
          row.reEntries,
          row.briefPopIns,
          row.in,
          row.out,
          row.peakOcc,
          row.personHours
        ].join(',')
      );
    }

    const dateStamp = getLocalDateParts(new Date(), timeZone).dayKey;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="urbanroom-footfall-${payload.range}-${payload.window}-${dateStamp}.csv"`
    );
    res.send(lines.join('\n') + '\n');
  } catch (err) {
    console.error('InfluxDB CSV export error:', err);
    res.status(500).send('Failed to export CSV data.');
  }
});

// Error handling
app.use((req, res, next) => {
  next(createError(404));
});

app.use((err, req, res, next) => {
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};
  res.status(err.status || 500);
  res.render('site/error.html');
});

app.listen(port, () => console.log(`Urban Room Dashboard running on port ${port}`));
module.exports = app;
