(() => {
  const AUTO_REFRESH_MS = 5 * 60 * 1000;

  const state = {
    range: '7d',
    window: '1d',
    mode: 'estimated', // 'estimated' | 'occupancy' | 'raw'
    showChurn: false,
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
    kpiPeakOcc: document.getElementById('kpi-peak-occ'),
    kpiPeakOccMeta: document.getElementById('kpi-peak-occ-meta'),
    kpiPersonHours: document.getElementById('kpi-person-hours'),
    kpiPersonHoursMeta: document.getElementById('kpi-person-hours-meta'),
    rangeButtons: Array.from(document.querySelectorAll('.range-btn')),
    modeButtons: Array.from(document.querySelectorAll('.mode-btn')),
    windowToggle: document.getElementById('window-toggle'),
    windowButtons: Array.from(document.querySelectorAll('.toggle-chip')),
    churnToggleWrap: document.getElementById('churn-toggle-wrap'),
    showChurn: document.getElementById('show-churn'),
    exportBtn: document.getElementById('export-csv-btn'),
    rangeSummary: document.getElementById('range-summary'),
    chartLegend: document.getElementById('chart-legend'),
    decompTotal: document.getElementById('decomp-total'),
    decompBar: document.getElementById('decomp-bar'),
    decompStats: document.getElementById('decomp-stats'),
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

  function formatHours(h) {
    if (typeof h !== 'number' || !Number.isFinite(h)) return '—';
    return `${h.toFixed(1)} h`;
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
      els.tableHint.textContent = `Estimated visits, raw crossings & occupancy (${data.timezone})`;
    }

    updateSensorStatus(data.latest);

    els.kpiToday.textContent = formatNumber(data.today.estVisits);
    if (data.today.in > 0) {
      els.kpiTodayMeta.textContent = `${formatNumber(data.today.in)} raw crossings · ${formatNumber(data.today.openEstVisits)} in public hrs`;
    } else if (data.yesterday.estVisits > 0) {
      els.kpiTodayMeta.textContent = `0 crossings so far · ${formatNumber(data.yesterday.estVisits)} est. yesterday`;
    } else {
      els.kpiTodayMeta.textContent = 'No crossings recorded yet today';
    }

    els.kpi7d.textContent = formatNumber(data.last7Days.estVisits);
    els.kpi7dMeta.textContent = `from ${formatNumber(data.last7Days.in)} raw crossings · ${formatNumber(data.last7Days.openEstVisits)} public hrs`;
  }

  function renderLegend(data) {
    const shadeLabel = data.window === '1d' ? 'Weekend' : 'Open hours (10:00–16:00)';
    const items = [];

    if (state.mode === 'estimated') {
      items.push('<span class="legend-item"><span class="swatch swatch--public"></span>Public-hr visits</span>');
      items.push('<span class="legend-item"><span class="swatch swatch--outhours"></span>Out-of-hrs visits</span>');
      if (state.showChurn) {
        items.push('<span class="legend-item"><span class="swatch swatch--reentry"></span>Short re-entries</span>');
        items.push('<span class="legend-item"><span class="swatch swatch--popin"></span>Brief pop-ins</span>');
      }
    } else if (state.mode === 'occupancy') {
      items.push('<span class="legend-item"><span class="swatch swatch--occ"></span>Peak occupancy</span>');
    } else {
      items.push('<span class="legend-item"><span class="swatch swatch--public"></span>Raw entries (In)</span>');
      items.push('<span class="legend-item"><span class="swatch swatch--out"></span>Raw exits (Out)</span>');
    }

    items.push(`<span class="legend-item"><span class="swatch swatch--shade"></span>${shadeLabel}</span>`);
    els.chartLegend.innerHTML = items.join('');
  }

  function renderDecomposition(data) {
    const t = data.totals;
    const totalRaw = t.in || 0;

    if (totalRaw === 0) {
      els.decompTotal.textContent = '0 raw crossings in this range';
      els.decompBar.innerHTML = '';
      els.decompStats.innerHTML = '<span class="decomp-stat">No doorway activity recorded in the selected period.</span>';
      return;
    }

    const pct = (val) => ((val / totalRaw) * 100).toFixed(1);
    const pctRound = (val) => Math.round((val / totalRaw) * 100);

    els.decompTotal.textContent = `${formatNumber(totalRaw)} raw entries → ${formatNumber(t.estVisits)} est. visits (${pctRound(t.estVisits)}%)`;

    els.decompBar.innerHTML = `
      <div class="decomp-seg decomp-seg--public" style="width:${pct(t.openEstVisits)}%" title="Public-hour visits: ${t.openEstVisits}"></div>
      <div class="decomp-seg decomp-seg--outhours" style="width:${pct(t.outOfHoursEstVisits)}%" title="Out-of-hours visits: ${t.outOfHoursEstVisits}"></div>
      <div class="decomp-seg decomp-seg--reentry" style="width:${pct(t.reEntries)}%" title="Short re-entries: ${t.reEntries}"></div>
      <div class="decomp-seg decomp-seg--popin" style="width:${pct(t.briefPopIns)}%" title="Brief pop-ins: ${t.briefPopIns}"></div>
    `;

    els.decompStats.innerHTML = `
      <span class="decomp-stat"><span class="swatch swatch--public"></span>Public-hr visits: <strong>${formatNumber(t.openEstVisits)}</strong> (${pctRound(t.openEstVisits)}%)</span>
      <span class="decomp-stat"><span class="swatch swatch--outhours"></span>Out-of-hrs visits: <strong>${formatNumber(t.outOfHoursEstVisits)}</strong> (${pctRound(t.outOfHoursEstVisits)}%)</span>
      <span class="decomp-stat"><span class="swatch swatch--reentry"></span>Short re-entries (&le;10m): <strong>${formatNumber(t.reEntries)}</strong> (${pctRound(t.reEntries)}%)</span>
      <span class="decomp-stat"><span class="swatch swatch--popin"></span>Brief pop-ins (&le;60s / solo &le;2m): <strong>${formatNumber(t.briefPopIns)}</strong> (${pctRound(t.briefPopIns)}%)</span>
    `;
  }

  function renderChartAndTable(data) {
    state.lastCounts = data;

    // Update view-scoped KPI cards (Peak Occupancy & Visitor-Hours)
    els.kpiPeakOcc.textContent = formatNumber(data.totals.peakOcc);
    if (data.totals.peakOcc > 0 && data.peak) {
      const peakWhen =
        data.window === '1h'
          ? formatHourRange(data.peak.time)
          : formatBucketLabel(data.peak.time, '1d', data.range, false);
      els.kpiPeakOccMeta.textContent = `max simultaneous · busiest ${peakWhen}`;
    } else {
      els.kpiPeakOccMeta.textContent = 'No occupancy recorded in view';
    }

    els.kpiPersonHours.textContent = formatHours(data.totals.personHours);
    els.kpiPersonHoursMeta.textContent =
      data.totals.avgDwellMin > 0
        ? `~${formatNumber(data.totals.avgDwellMin)} min avg per est. visit`
        : 'Total time spent inside the space';

    const rangeLabels = {
      today: 'today',
      '24h': 'the last 24 hours',
      '7d': 'the last 7 days',
      '30d': 'the last 30 days',
      '90d': 'the last 90 days'
    };
    const label = rangeLabels[data.range] || data.range;
    els.rangeSummary.innerHTML =
      `<strong>${formatNumber(data.totals.estVisits)}</strong> estimated visits ` +
      `(<strong>${formatNumber(data.totals.openEstVisits)}</strong> public hours, ` +
      `<strong>${formatNumber(data.totals.in)}</strong> raw entries) across ${label}`;

    els.exportBtn.href = `/api/export.csv?range=${encodeURIComponent(data.range)}&window=${encodeURIComponent(data.window)}`;
    renderLegend(data);
    renderDecomposition(data);

    const labels = data.series.map((d) => formatBucketLabel(d.time, data.window, data.range, true));
    let chartType = 'bar';
    let datasets = [];
    let stacked = false;
    let yTitle = 'People';

    if (state.mode === 'estimated') {
      stacked = true;
      datasets = [
        {
          label: 'Public-hr visits (10:00–16:00)',
          data: data.series.map((d) => d.openEstVisits),
          backgroundColor: '#361a54',
          hoverBackgroundColor: '#26113d',
          borderRadius: 2,
          maxBarThickness: 38
        },
        {
          label: 'Out-of-hrs visits',
          data: data.series.map((d) => d.outOfHoursEstVisits),
          backgroundColor: '#7b4ca8',
          hoverBackgroundColor: '#592b8a',
          borderRadius: 2,
          maxBarThickness: 38
        }
      ];
      if (state.showChurn) {
        datasets.push(
          {
            label: 'Short re-entries (≤10m)',
            data: data.series.map((d) => d.reEntries),
            backgroundColor: '#b7a2d1',
            hoverBackgroundColor: '#9f89bd',
            borderRadius: 2,
            maxBarThickness: 38
          },
          {
            label: 'Brief pop-ins',
            data: data.series.map((d) => d.briefPopIns),
            backgroundColor: '#dfd5ec',
            hoverBackgroundColor: '#cdc2dc',
            borderRadius: 2,
            maxBarThickness: 38
          }
        );
      }
      yTitle = state.showChurn ? 'Crossings' : 'Est. Visits';
    } else if (state.mode === 'occupancy') {
      datasets = [
        {
          label: 'Peak occupancy (people in room)',
          data: data.series.map((d) => d.peakOcc),
          backgroundColor: '#592b8a',
          hoverBackgroundColor: '#361a54',
          borderRadius: 2,
          maxBarThickness: 38
        }
      ];
      yTitle = 'Peak People in Room';
    } else {
      datasets = [
        {
          label: 'Raw entries (In)',
          data: data.series.map((d) => d.in),
          backgroundColor: '#361a54',
          hoverBackgroundColor: '#592b8a',
          borderRadius: 2,
          maxBarThickness: 32
        },
        {
          label: 'Raw exits (Out)',
          data: data.series.map((d) => d.out),
          backgroundColor: '#c4b5d8',
          hoverBackgroundColor: '#9f89bd',
          borderRadius: 2,
          maxBarThickness: 32
        }
      ];
      yTitle = 'Door Crossings';
    }

    if (state.chart) {
      state.chart.destroy();
    }

    state.chart = new Chart(els.canvas.getContext('2d'), {
      type: chartType,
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
              },
              afterBody(items) {
                if (!items.length) return '';
                const pt = data.series[items[0].dataIndex];
                const extra = [];
                if (state.mode === 'estimated') {
                  extra.push(`Peak occupancy: ${pt.peakOcc} · Visitor-hrs: ${pt.personHours.toFixed(1)} h`);
                  if (!state.showChurn && (pt.reEntries > 0 || pt.briefPopIns > 0)) {
                    extra.push(`Filtered: ${pt.reEntries} re-entries, ${pt.briefPopIns} pop-ins (${pt.in} raw in)`);
                  }
                } else if (state.mode === 'occupancy') {
                  extra.push(`Visitor-hours: ${pt.personHours.toFixed(1)} h · Est. visits: ${pt.estVisits}`);
                }
                return extra;
              }
            }
          }
        },
        scales: {
          x: {
            stacked,
            grid: { display: false },
            ticks: {
              color: '#5a5266',
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: data.window === '1h' ? 12 : 15
            }
          },
          y: {
            stacked,
            beginAtZero: true,
            border: { display: false },
            grid: { color: '#ece7f2' },
            ticks: {
              color: '#5a5266',
              precision: 0
            },
            title: {
              display: true,
              text: yTitle,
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
      els.breakdownBody.innerHTML = '<tr><td colspan="7" class="empty-cell">No data for this period.</td></tr>';
      return;
    }

    // Most recent periods first
    const rows = [...data.series].reverse();

    els.breakdownBody.innerHTML = rows
      .map((pt) => {
        const periodLabel =
          data.window === '1h'
            ? formatHourRange(pt.time)
            : formatBucketLabel(pt.time, '1d', data.range, false);
        const churnTotal = pt.reEntries + pt.briefPopIns;
        const churnDetail =
          churnTotal > 0
            ? `${formatNumber(churnTotal)} <span class="muted-sub">(${pt.reEntries}r / ${pt.briefPopIns}p)</span>`
            : '0';
        const splitDetail = `${formatNumber(pt.openEstVisits)} <span class="muted-sub">/ ${formatNumber(pt.outOfHoursEstVisits)}</span>`;

        return `
          <tr>
            <td>${periodLabel}</td>
            <td class="num"><strong>${formatNumber(pt.estVisits)}</strong></td>
            <td class="num">${splitDetail}</td>
            <td class="num">${formatNumber(pt.in)}</td>
            <td class="num">${churnDetail}</td>
            <td class="num">${formatNumber(pt.peakOcc)}</td>
            <td class="num">${formatHours(pt.personHours)}</td>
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

    els.modeButtons.forEach((btn) => {
      const active = btn.dataset.mode === state.mode;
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

    els.churnToggleWrap.style.display = state.mode === 'estimated' ? 'inline-flex' : 'none';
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

  els.modeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.mode;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      syncControls();
      if (state.lastCounts) {
        renderChartAndTable(state.lastCounts);
      }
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

  els.showChurn.addEventListener('change', () => {
    state.showChurn = els.showChurn.checked;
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
