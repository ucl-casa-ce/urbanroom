// Load environment variables from .env file
require('dotenv').config();

const express = require('express');
const createError = require('http-errors');
const path = require('path');
const logger = require('morgan');
const { InfluxDB } = require('@influxdata/influxdb-client');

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
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  return { year: map.year, month: map.month, day: map.day };
}

// Format a Date as YYYY-MM-DD in the configured timezone
function getLocalDateKey(date, tz) {
  const { year, month, day } = getLocalDateParts(date, tz);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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

// Allowed range presets and window options (strictly whitelisted)
const RANGE_PRESETS = {
  today: { defaultWindow: '1h', allowedWindows: ['1h'], getStart: () => startOfLocalDaysAgo(0, timeZone) },
  '24h': {
    defaultWindow: '1h',
    allowedWindows: ['1h'],
    getStart: () => {
      const now = new Date();
      now.setMinutes(0, 0, 0);
      return new Date(now.getTime() - 23 * 60 * 60 * 1000);
    }
  },
  '7d': { defaultWindow: '1d', allowedWindows: ['1h', '1d'], getStart: () => startOfLocalDaysAgo(6, timeZone) },
  '30d': { defaultWindow: '1d', allowedWindows: ['1d'], getStart: () => startOfLocalDaysAgo(29, timeZone) },
  '90d': { defaultWindow: '1d', allowedWindows: ['1d'], getStart: () => startOfLocalDaysAgo(89, timeZone) }
};

function resolveQueryParams(rawRange, rawWindow) {
  const range = Object.prototype.hasOwnProperty.call(RANGE_PRESETS, rawRange) ? rawRange : '7d';
  const preset = RANGE_PRESETS[range];
  const window =
    rawWindow && preset.allowedWindows.includes(rawWindow) ? rawWindow : preset.defaultWindow;
  return { range, window, start: preset.getStart() };
}

function buildBaseFilter() {
  return `
    |> filter(fn: (r) => r["_measurement"] == "${escapeFlux(influxMeasurement)}")
    |> filter(fn: (r) => r["${escapeFlux(influxDeviceTag)}"] == "${escapeFlux(influxDeviceValue)}")
  `;
}

// Query bucketed in/out interval sums from InfluxDB
async function fetchCountSeries(startDate, windowEvery) {
  const fluxQuery = `
    import "timezone"
    option location = timezone.location(name: "${escapeFlux(timeZone)}")

    from(bucket: "${escapeFlux(influxBucket)}")
      |> range(start: ${startDate.toISOString()})
      ${buildBaseFilter()}
      |> filter(fn: (r) => r["_field"] == "${FIELD_IN}" or r["_field"] == "${FIELD_OUT}")
      |> group(columns: ["_field"])
      |> aggregateWindow(every: ${windowEvery}, fn: sum, createEmpty: true, timeSrc: "_start")
      |> yield(name: "counts")
  `;

  const rows = await influxQueryApi.collectRows(fluxQuery);
  const byTime = new Map();

  for (const row of rows) {
    const time = row._time;
    if (!time) continue;
    if (!byTime.has(time)) {
      byTime.set(time, { time, in: 0, out: 0 });
    }
    const entry = byTime.get(time);
    const val = row._value === null || row._value === undefined ? 0 : Math.round(Number(row._value));
    if (row._field === FIELD_IN) entry.in = val;
    if (row._field === FIELD_OUT) entry.out = val;
  }

  return Array.from(byTime.values()).sort((a, b) => new Date(a.time) - new Date(b.time));
}

// Query the most recent reading across all four counter fields
async function fetchLatestReading() {
  const fluxQuery = `
    from(bucket: "${escapeFlux(influxBucket)}")
      |> range(start: -30d)
      ${buildBaseFilter()}
      |> filter(fn: (r) =>
        r["_field"] == "${FIELD_IN}" or
        r["_field"] == "${FIELD_OUT}" or
        r["_field"] == "${FIELD_TOTAL_IN}" or
        r["_field"] == "${FIELD_TOTAL_OUT}"
      )
      |> group(columns: ["_field"])
      |> last()
  `;

  const rows = await influxQueryApi.collectRows(fluxQuery);
  if (rows.length === 0) {
    return null;
  }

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

// Routes
app.get('/', (req, res) => {
  res.render('site/index.html');
});

app.get('/health', (req, res) => {
  res.send('1');
});

// Summary KPIs for the curator header cards
app.get('/api/summary', async (req, res) => {
  try {
    const start30d = startOfLocalDaysAgo(29, timeZone);
    const [daily30, latest] = await Promise.all([
      fetchCountSeries(start30d, '1d'),
      fetchLatestReading()
    ]);

    const todayKey = getLocalDateKey(new Date(), timeZone);
    const yesterdayKey = getLocalDateKey(startOfLocalDaysAgo(1, timeZone), timeZone);
    const sevenDayCutoff = startOfLocalDaysAgo(6, timeZone).getTime();

    const today = { in: 0, out: 0 };
    const yesterday = { in: 0, out: 0 };
    const last7Days = { in: 0, out: 0 };
    const last30Days = { in: 0, out: 0 };

    for (const bucket of daily30) {
      const bucketDate = new Date(bucket.time);
      const key = getLocalDateKey(bucketDate, timeZone);

      last30Days.in += bucket.in;
      last30Days.out += bucket.out;

      if (bucketDate.getTime() >= sevenDayCutoff) {
        last7Days.in += bucket.in;
        last7Days.out += bucket.out;
      }
      if (key === todayKey) {
        today.in += bucket.in;
        today.out += bucket.out;
      }
      if (key === yesterdayKey) {
        yesterday.in += bucket.in;
        yesterday.out += bucket.out;
      }
    }

    res.json({
      timezone: timeZone,
      generatedAt: new Date().toISOString(),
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

// Time-series visitor counts for the selected range and bucket size
app.get('/api/counts', async (req, res) => {
  const { range, window, start } = resolveQueryParams(req.query.range, req.query.window);
  try {
    const series = await fetchCountSeries(start, window);
    let totalIn = 0;
    let totalOut = 0;
    let peak = null;

    for (const point of series) {
      totalIn += point.in;
      totalOut += point.out;
      if (!peak || point.in > peak.in) {
        peak = { time: point.time, in: point.in, out: point.out };
      }
    }

    res.json({
      range,
      window,
      timezone: timeZone,
      generatedAt: new Date().toISOString(),
      totals: { in: totalIn, out: totalOut },
      peak: peak && peak.in > 0 ? peak : null,
      series
    });
  } catch (err) {
    console.error('InfluxDB counts error:', err);
    res.status(500).json({ error: 'Failed to load visitor counts from InfluxDB.' });
  }
});

// CSV export for curator reporting
app.get('/api/export.csv', async (req, res) => {
  const { range, window, start } = resolveQueryParams(req.query.range, req.query.window);
  try {
    const series = await fetchCountSeries(start, window);
    const localFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });

    const lines = ['timestamp_utc,local_time_london,entries_in,exits_out'];
    for (const row of series) {
      const localLabel = localFmt.format(new Date(row.time)).replace(',', '');
      lines.push(`${row.time},"${localLabel}",${row.in},${row.out}`);
    }

    const dateStamp = getLocalDateKey(new Date(), timeZone);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="urbanroom-footfall-${range}-${window}-${dateStamp}.csv"`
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
