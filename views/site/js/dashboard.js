(() => {
  const AUTO_REFRESH_MS = 5 * 60 * 1000;

  const state = {
    range: '7d',
    window: '1d',
    showExits: true,
    timezone: 'Europe/London',
    lastCounts: null,
    chart: null
  };

  const els = {
    statusDot: document.getElementById('status-dot'),
    statusText: document.getElementById('status-text'),
    refreshBtn: document.getElementById('refresh-btn'),
    errorBanner: document.getElementById('error-banner'),
    kpiToday: document.getElementById('kpi-today'),
    kpiTodayMeta: document.getElementById('kpi-today-meta'),
    kpi7d: document.getElementById('kpi-7d'),
    kpi7dMeta: document.getElementById('kpi-7d-meta'),
    kpi30d: document.getElementById('kpi-30d'),
    kpi30dMeta: document.getElementById('kpi-30d-meta'),
    kpiPeak: document.getElementById('kpi-peak'),
    kpiPeakMeta: document.getElementById('kpi-peak-meta'),
    rangeButtons: Array.from(document.querySelectorAll('.range-btn')),
    windowToggle: document.getElementById('window-toggle'),
    windowButtons: Array.from(document.querySelectorAll('.toggle-chip')),
    showExits: document.getElementById('show-exits'),
    legendOut: document.getElementById('legend-out'),
    legendShadeLabel: document.getElementById('legend-shade-label'),
    exportBtn: document.getElementById('export-csv-btn'),
    rangeSummary: document.getElementById('range-summary'),
    breakdownBody: document.getElementById('breakdown-body'),
    tableHint: document.getElementById('table-hint'),
    tzLabel: document.getElementById('tz-label'),
    lastUpdated: document.getElementById('last-updated'),
    canvas: document.getElementById('footfallChart')
  };

  const numFmt = new Intl.NumberFormat('en-GB');

  function formatNumber(n) {
    return typeof n === 'number' && Number.isFinite(n) ? numFmt.format(n) : '—';
  }

  function showError(msg) {
    if (!msg) {
      els.errorBanner.hidden = true;
      els.errorBanner.textContent = '';
      return;
    }
    els.errorBanner.textContent = msg;
    els.errorBanner.hidden = false;
  }

  function formatRelativeMinutes(isoTime) {
    const diffMs = Date.now() - new Date(isoTime).getTime();
    const mins = Math.max(0, Math.round(diffMs / 60000));
    if (mins < 1) return 'just now';
    if (mins === 1) return '1 min ago';
    if (mins < 60) return `${mins} mins ago`;
    const hours = Math.round(mins / 60);
    if (hours === 1) return '1 hr ago';
    if (hours < 48) return `${hours} hrs ago`;
    const days = Math.round(hours / 24);
    return `${days} days ago`;
  }

  function formatBucketLabel(isoTime, windowSize, range, short = false) {
    const d = new Date(isoTime);
    const tz = state.timezone;
    if (windowSize === '1d') {
      return d.toLocaleDateString('en-GB', {
        timeZone: tz,
        weekday: short && range === '90d' ? undefined : 'short',
        day: 'numeric',
        month: 'short'
      });
    }
    if (range === 'today') {
      return d.toLocaleTimeString('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
    }
    return d.toLocaleString('en-GB', {
      timeZone: tz,
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  }

  function formatHourRange(isoTime) {
    const start = new Date(isoTime);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const tz = state.timezone;
    const fmt = (dt) =>
      dt.toLocaleTimeString('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
    const dayStr = start.toLocaleDateString('en-GB', {
      timeZone: tz,
      weekday: 'short',
      day: 'numeric',
      month: 'short'
    });
    return `${dayStr}, ${fmt(start)}–${fmt(end)}`;
  }

  function isWeekend(isoTime) {
    const dayName = new Date(isoTime).toLocaleDateString('en-GB', {
      timeZone: state.timezone,
      weekday: 'short'
    });
    return dayName === 'Sat' || dayName === 'Sun';
  }

  function getLocalHour(isoTime) {
    const h = Number(
      new Date(isoTime).toLocaleTimeString('en-GB', {
        timeZone: state.timezone,
        hour: '2-digit',
        hour12: false
      })
    );
    return h === 24 ? 0 : h;
  }

  // Subtle shading plugin: weekends on daily charts, standard opening hours (10:00–16:00) on hourly charts
  const contextShadePlugin = {
    id: 'contextShade',
    beforeDatasetsDraw(chart) {
      if (!state.lastCounts) return;
      const { ctx, chartArea, scales } = chart;
      if (!chartArea || !scales.x) return;
      const series = state.lastCounts.series;
      if (!series || series.length === 0) return;

      const step =
        series.length > 1
          ? scales.x.getPixelForValue(1) - scales.x.getPixelForValue(0)
          : chartArea.right - chartArea.left;

      ctx.save();
      ctx.fillStyle =
        state.window === '1d'
          ? 'rgba(54, 26, 84, 0.055)'
          : 'rgba(153, 59, 255, 0.065)';

      series.forEach((pt, idx) => {
        const shouldShade =
          state.window === '1d'
            ? isWeekend(pt.time)
            : (() => {
                const hour = getLocalHour(pt.time);
                return hour >= 10 && hour < 16;
              })();

        if (shouldShade) {
          const center = scales.x.getPixelForValue(idx);
          const left = Math.max(chartArea.left, center - step / 2);
          const right = Math.min(chartArea.right, center + step / 2);
          ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);
        }
      });
      ctx.restore();
    }
  };

  function updateSensorStatus(latest) {
    els.statusDot.classList.remove('is-ok', 'is-warn', 'is-err');
    if (!latest || !latest.time) {
      els.statusDot.classList.add('is-err');
      els.statusText.textContent = 'No recent sensor readings';
      return;
    }

    const ageMin = (Date.now() - new Date(latest.time).getTime()) / 60000;
    const rel = formatRelativeMinutes(latest.time);
    if (ageMin <= 35) {
      els.statusDot.classList.add('is-ok');
      els.statusText.textContent = `Sensor online · ${rel}`;
    } else if (ageMin <= 180) {
      els.statusDot.classList.add('is-warn');
      els.statusText.textContent = `Delayed · last seen ${rel}`;
    } else {
      els.statusDot.classList.add('is-err');
      els.statusText.textContent = `Offline · last seen ${rel}`;
    }
  }

  function renderSummary(data) {
    if (data.timezone) {
      state.timezone = data.timezone;
      els.tzLabel.textContent = data.timezone;
      els.tableHint.textContent = `Exact counts per interval (${data.timezone})`;
    }

    updateSensorStatus(data.latest);

    els.kpiToday.textContent = formatNumber(data.today.in);
    const yest = data.yesterday.in;
    if (yest > 0) {
      const diff = data.today.in - yest;
      const sign = diff >= 0 ? '+' : '';
      els.kpiTodayMeta.textContent = `${sign}${formatNumber(diff)} vs yesterday (${formatNumber(yest)})`;
    } else {
      els.kpiTodayMeta.textContent = `${formatNumber(data.today.out)} exits today`;
    }

    els.kpi7d.textContent = formatNumber(data.last7Days.in);
    els.kpi7dMeta.textContent = `~${formatNumber(Math.round(data.last7Days.in / 7))} entries / day avg`;

    els.kpi30d.textContent = formatNumber(data.last30Days.in);
    els.kpi30dMeta.textContent = `~${formatNumber(Math.round(data.last30Days.in / 30))} entries / day avg`;
  }

  function renderChartAndTable(data) {
    state.lastCounts = data;

    // Update peak KPI card
    if (data.peak) {
      els.kpiPeak.textContent = formatNumber(data.peak.in);
      els.kpiPeakMeta.textContent =
        data.window === '1h'
          ? formatHourRange(data.peak.time)
          : formatBucketLabel(data.peak.time, '1d', data.range);
    } else {
      els.kpiPeak.textContent = '0';
      els.kpiPeakMeta.textContent = 'No entries in selected range';
    }

    // Update toolbar summary & export link
    const rangeLabels = {
      today: 'today',
      '24h': 'the last 24 hours',
      '7d': 'the last 7 days',
      '30d': 'the last 30 days',
      '90d': 'the last 90 days'
    };
    const label = rangeLabels[data.range] || data.range;
    els.rangeSummary.innerHTML =
      `<strong>${formatNumber(data.totals.in)}</strong> entries and ` +
      `<strong>${formatNumber(data.totals.out)}</strong> exits across ${label}`;
    els.exportBtn.href = `/api/export.csv?range=${encodeURIComponent(data.range)}&window=${encodeURIComponent(data.window)}`;
    els.legendOut.style.display = state.showExits ? 'inline-flex' : 'none';
    if (els.legendShadeLabel) {
      els.legendShadeLabel.textContent =
        data.window === '1d' ? 'Weekend' : 'Open hours (10:00–16:00)';
    }

    const labels = data.series.map((d) => formatBucketLabel(d.time, data.window, data.range, true));
    const inValues = data.series.map((d) => d.in);
    const outValues = data.series.map((d) => d.out);

    const datasets = [
      {
        label: 'Entries (In)',
        data: inValues,
        backgroundColor: '#361a54',
        hoverBackgroundColor: '#592b8a',
        borderRadius: 2,
        maxBarThickness: 36
      }
    ];

    if (state.showExits) {
      datasets.push({
        label: 'Exits (Out)',
        data: outValues,
        backgroundColor: '#c4b5d8',
        hoverBackgroundColor: '#9f89bd',
        borderRadius: 2,
        maxBarThickness: 36
      });
    }

    if (state.chart) {
      state.chart.destroy();
    }

    state.chart = new Chart(els.canvas.getContext('2d'), {
      type: 'bar',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#26113d',
            padding: 10,
            cornerRadius: 4,
            callbacks: {
              title(items) {
                if (!items.length) return '';
                const point = data.series[items[0].dataIndex];
                return data.window === '1h'
                  ? formatHourRange(point.time)
                  : formatBucketLabel(point.time, '1d', data.range, false);
              }
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              color: '#5a5266',
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: data.window === '1h' ? 12 : 15
            }
          },
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: '#ece7f2' },
            ticks: {
              color: '#5a5266',
              precision: 0
            },
            title: {
              display: true,
              text: 'People',
              color: '#5a5266',
              font: { size: 12, weight: '600' }
            }
          }
        }
      },
      plugins: [contextShadePlugin]
    });

    renderBreakdownTable(data);
  }

  function renderBreakdownTable(data) {
    if (!data.series || data.series.length === 0) {
      els.breakdownBody.innerHTML = '<tr><td colspan="4" class="empty-cell">No data for this period.</td></tr>';
      return;
    }

    const maxIn = Math.max(1, ...data.series.map((d) => d.in));
    // Show most recent periods first so curators immediately see today/latest hour
    const rows = [...data.series].reverse();

    els.breakdownBody.innerHTML = rows
      .map((pt) => {
        const periodLabel =
          data.window === '1h'
            ? formatHourRange(pt.time)
            : formatBucketLabel(pt.time, '1d', data.range, false);
        const pct = Math.round((pt.in / maxIn) * 100);
        return `
          <tr>
            <td>${periodLabel}</td>
            <td class="num"><strong>${formatNumber(pt.in)}</strong></td>
            <td class="num">${formatNumber(pt.out)}</td>
            <td class="bar-col">
              <div class="mini-bar-track" aria-hidden="true">
                <div class="mini-bar-fill" style="width: ${pct}%"></div>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function syncControls() {
    els.rangeButtons.forEach((btn) => {
      const active = btn.dataset.range === state.range;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const showWindowToggle = state.range === '7d';
    els.windowToggle.hidden = !showWindowToggle;
    if (showWindowToggle) {
      els.windowButtons.forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.window === state.window);
      });
    }
  }

  async function loadSummary() {
    const res = await fetch('/api/summary');
    if (!res.ok) throw new Error(`Summary request failed (${res.status})`);
    const data = await res.json();
    renderSummary(data);
  }

  async function loadCounts() {
    const params = new URLSearchParams({ range: state.range, window: state.window });
    const res = await fetch(`/api/counts?${params.toString()}`);
    if (!res.ok) throw new Error(`Counts request failed (${res.status})`);
    const data = await res.json();
    renderChartAndTable(data);
  }

  async function refreshAll() {
    els.refreshBtn.disabled = true;
    els.refreshBtn.textContent = 'Refreshing…';
    showError('');
    try {
      await Promise.all([loadSummary(), loadCounts()]);
      const nowStr = new Date().toLocaleTimeString('en-GB', {
        timeZone: state.timezone,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
      els.lastUpdated.textContent = `Updated ${nowStr}`;
    } catch (err) {
      console.error(err);
      showError('Unable to fetch latest data from InfluxDB. Check server logs or connection settings.');
    } finally {
      els.refreshBtn.disabled = false;
      els.refreshBtn.textContent = 'Refresh';
    }
  }

  // Event listeners
  els.rangeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextRange = btn.dataset.range;
      if (nextRange === state.range) return;
      state.range = nextRange;
      state.window = nextRange === 'today' || nextRange === '24h' ? '1h' : '1d';
      syncControls();
      loadCounts().catch((err) => {
        console.error(err);
        showError('Unable to load data for that time range.');
      });
    });
  });

  els.windowButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextWindow = btn.dataset.window;
      if (nextWindow === state.window) return;
      state.window = nextWindow;
      syncControls();
      loadCounts().catch((err) => {
        console.error(err);
        showError('Unable to switch chart granularity.');
      });
    });
  });

  els.showExits.addEventListener('change', () => {
    state.showExits = els.showExits.checked;
    if (state.lastCounts) {
      renderChartAndTable(state.lastCounts);
    }
  });

  els.refreshBtn.addEventListener('click', refreshAll);

  // Initial load
  syncControls();
  refreshAll();
  setInterval(refreshAll, AUTO_REFRESH_MS);
})();
