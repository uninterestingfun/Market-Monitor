/* 市场监测前端：轮询快照、增量更新卡片、ECharts 蜡烛图 */
(() => {
  "use strict";

  const UP = "#ff5468";
  const DOWN = "#19c48a";
  const $ = (sel) => document.querySelector(sel);

  const state = {
    data: null,
    selected: "sh000001",
    range: "1Y",
    mode: "kline",
    intervalMs: 4000,
    timer: null,
    chart: null,
    chartKey: "",
    intradayAt: 0,
    cardRefs: new Map(),
    heroRefs: new Map(),
    tickerItems: [],
    tickerBuilt: false,
    building: false,
    downloadTimer: null,
    lastError: 0,
    sources: null,
  };

  /* ─────────────────────────── 格式化 ─────────────────────────── */
  const num = (v, d = 2) =>
    v == null || Number.isNaN(v)
      ? "—"
      : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

  const signed = (v, d = 2) =>
    v == null ? "—" : (Math.abs(v) < 0.5 * Math.pow(10, -d) ? "" : v > 0 ? "+" : "") + num(v, d);

  const pctText = (p) =>
    p == null ? "—" : Math.abs(p) < 0.005 ? "0.00%" : (p > 0 ? "+" : "") + p.toFixed(2) + "%";

  const tone = (v) => (v == null || Math.abs(v) < 1e-9 ? "flat" : v > 0 ? "up" : "down");

  const colorOf = (v) => (v == null || Math.abs(v) < 1e-9 ? "#8b95a9" : v > 0 ? UP : DOWN);

  /** 方向判断值：利差用绝对变动（bp），其余用涨跌幅 */
  const dirOf = (a) => (a && a.kind === "spread" ? a.change : a && a.pct);

  function deltaText(a) {
    if (!a) return "—";
    if (a.kind === "spread") return a.change == null ? "—" : (a.change * 100).toFixed(1) + " bp";
    return pctText(a.pct);
  }

  function fmtVol(v) {
    if (v == null) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (v >= 1e4) return (v / 1e4).toFixed(2) + " 万";
    return v.toFixed(0);
  }

  function sparkSVG(values, color, w, h, cls) {
    if (!values || values.length < 2) {
      // 无历史数据时画一条淡淡的基准线，避免卡片下方出现空洞
      return `<svg class="${cls}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <path d="M0 ${h / 2} H${w}" fill="none" stroke="${color}" stroke-opacity="0.18"
              stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/>
      </svg>`;
    }
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const stepX = w / (values.length - 1);
    const pts = values.map((v, i) => [
      i * stepX,
      h - 2 - ((v - min) / span) * (h - 4),
    ]);
    const line = pts
      .map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1))
      .join(" ");
    const area = `${line} L ${w} ${h} L 0 ${h} Z`;
    return `<svg class="${cls}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <path d="${area}" fill="${color}" fill-opacity="0.10"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="1.4"
            stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  /* ─────────────────────────── 提示条 ─────────────────────────── */
  let toastTimer = null;
  function toast(msg, isErr = false) {
    const box = $("#toast");
    box.textContent = msg;
    box.classList.toggle("err", isErr);
    box.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("show"), 2600);
  }

  /* ─────────────────────────── 时钟 ───────────────────────────── */
  function tickClock() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    $("#clock-time").textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const week = "日一二三四五六"[now.getDay()];
    $("#clock-date").textContent = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} 周${week}`;
  }

  /* ─────────────────────────── 市场状态 ───────────────────────── */
  function renderSessions(sessions) {
    const box = $("#sessions");
    const keys = Object.keys(sessions || {});
    if (box.children.length !== keys.length) {
      box.innerHTML = keys
        .map((k) => `<span class="session" data-key="${k}" data-state="closed"><i class="dot"></i><b>${k}</b><span class="lbl">—</span></span>`)
        .join("");
    }
    keys.forEach((k) => {
      const el = box.querySelector(`[data-key="${CSS.escape(k)}"]`);
      if (!el) return;
      el.dataset.state = sessions[k].state;
      el.querySelector(".lbl").textContent = sessions[k].label;
    });
  }

  /* ─────────────────────────── 跑马灯 ─────────────────────────── */
  function buildTicker(data) {
    const picks = [];
    data.groups.forEach((g) => {
      g.assets.forEach((a) => {
        if (picks.length < 18 && a.price != null) picks.push(a);
      });
    });
    const track = $("#ticker-track");
    const items = picks.map((a, i) => ({ a, i }));
    const html = items
      .map(
        ({ a }, i) => `<span class="tick" data-id="${a.id}" data-i="${i}">
          <b>${a.name}</b><span class="p">—</span><em class="c">—</em></span>`
      )
      .join("");
    track.innerHTML = html + html;
    state.tickerItems = track.querySelectorAll(".tick");
    state.tickerBuilt = true;
  }

  function updateTicker(assetsById) {
    state.tickerItems.forEach((el) => {
      const a = assetsById.get(el.dataset.id);
      if (!a) return;
      el.querySelector(".p").textContent = num(a.price, a.decimals);
      const c = el.querySelector(".c");
      c.textContent = pctText(a.pct);
      c.style.color = colorOf(a.pct);
    });
  }

  /* ─────────────────────────── 顶部大卡 ───────────────────────── */
  function buildHero(data) {
    const box = $("#hero");
    const map = new Map();
    data.groups.forEach((g) => g.assets.forEach((a) => map.set(a.id, a)));
    const ids = data.hero || [];
    box.innerHTML = ids
      .map((id) => {
        const a = map.get(id);
        if (!a) return "";
        return `<article class="hero-card" data-id="${id}" tabindex="0">
          <div class="hc-name">${a.name}<span class="hc-tag">${a.tag || ""}</span></div>
          <div class="hc-price"><span data-role="price">—</span><i class="unit" data-role="unit"></i></div>
          <div class="hc-delta"><span data-role="pct">—</span><small data-role="chg">—</small>
            <small class="hc-vol" data-role="vol"></small></div>
          <div class="hc-spark" data-role="spark"></div>
        </article>`;
      })
      .join("");
    state.heroRefs.clear();
    box.querySelectorAll(".hero-card").forEach((root) => {
      const ref = {
        root,
        price: root.querySelector('[data-role="price"]'),
        unit: root.querySelector('[data-role="unit"]'),
        pct: root.querySelector('[data-role="pct"]'),
        chg: root.querySelector('[data-role="chg"]'),
        vol: root.querySelector('[data-role="vol"]'),
        spark: root.querySelector('[data-role="spark"]'),
        lastSpark: "",
        lastPrice: null,
      };
      state.heroRefs.set(root.dataset.id, ref);
      root.addEventListener("click", () => selectAsset(root.dataset.id));
      root.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") selectAsset(root.dataset.id);
      });
    });
  }

  function updateHero(a) {
    const ref = state.heroRefs.get(a.id);
    if (!ref) return;
    ref.price.textContent = num(a.price, a.decimals);
    ref.unit.textContent = unitOf(a);
    ref.pct.textContent = deltaText(a);
    ref.pct.className = tone(dirOf(a));
    ref.chg.textContent = signed(a.change, a.decimals);
    ref.chg.style.color = colorOf(dirOf(a));
    ref.vol.textContent = a.volume ? `量 ${fmtVol(a.volume)}` : "";
    const key = a.spark.length + ":" + (a.spark[a.spark.length - 1] ?? "");
    if (key !== ref.lastSpark) {
      ref.lastSpark = key;
      ref.spark.innerHTML = sparkSVG(a.spark, colorOf(dirOf(a)), 200, 46, "spark");
    }
    ref.root.classList.toggle("active", a.id === state.selected);
  }

  /* ─────────────────────────── 分组卡片 ───────────────────────── */
  function buildGroups(data) {
    const box = $("#groups");
    box.innerHTML = data.groups
      .map(
        (g) => `<section class="group" data-group="${g.name}">
        <div class="group-head">
          <h2><span class="gicon">${g.icon || ""}</span>${g.name}</h2>
          <span class="count">${g.assets.length}</span>
          <span class="rule"></span>
        </div>
        <div class="grid">
          ${g.assets
            .map(
              (a) => `<article class="card" data-id="${a.id}" tabindex="0">
              <div class="card-top">
                <span class="card-name" title="${a.name}">${a.name}</span>
                <span class="card-tag">${a.tag || ""}</span>
              </div>
              <div class="card-mid">
                <span class="price-wrap"><span class="card-price" data-role="price">—</span><i class="unit" data-role="unit"></i></span>
                <span class="card-pct" data-role="pct">—</span>
              </div>
              <div class="card-spark" data-role="spark"></div>
              <div class="card-vol" data-role="vol"></div>
            </article>`
            )
            .join("")}
        </div>
      </section>`
      )
      .join("");

    state.cardRefs.clear();
    box.querySelectorAll(".card").forEach((root) => {
      const ref = {
        root,
        price: root.querySelector('[data-role="price"]'),
        unit: root.querySelector('[data-role="unit"]'),
        pct: root.querySelector('[data-role="pct"]'),
        spark: root.querySelector('[data-role="spark"]'),
        vol: root.querySelector('[data-role="vol"]'),
        lastPrice: null,
        lastSpark: "",
      };
      state.cardRefs.set(root.dataset.id, ref);
      root.addEventListener("click", () => selectAsset(root.dataset.id));
      root.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") selectAsset(root.dataset.id);
      });
    });
  }

  function updateCard(a) {
    const ref = state.cardRefs.get(a.id);
    if (!ref) return;
    const priceTxt = a.price == null ? "—" : num(a.price, a.decimals);
    if (ref.price.textContent !== priceTxt) {
      ref.price.textContent = priceTxt;
      if (ref.lastPrice != null && a.price != null && Math.abs(a.price - ref.lastPrice) > 1e-12) {
        ref.root.classList.remove("flash-up", "flash-down");
        void ref.root.offsetWidth;
        ref.root.classList.add(a.price > ref.lastPrice ? "flash-up" : "flash-down");
      }
    }
    if (a.price != null) ref.lastPrice = a.price;
    ref.unit.textContent = unitOf(a);

    ref.pct.textContent = deltaText(a);
    ref.pct.className = "card-pct " + tone(dirOf(a));
    ref.root.classList.toggle("active", a.id === state.selected);
    ref.root.classList.toggle("card-missing", a.price == null);

    const key = a.spark.length ? a.spark.length + ":" + a.spark[a.spark.length - 1] : "";
    if (key !== ref.lastSpark) {
      ref.lastSpark = key;
      ref.spark.innerHTML = sparkSVG(a.spark, colorOf(dirOf(a)), 180, 30, "spark");
    }
    ref.vol.textContent = a.volume ? `量 ${fmtVol(a.volume)}` : "";
  }

  /* ─────────────────────────── 详情面板 ───────────────────────── */
  function renderStats(a) {
    const rows = [
      ["最新价", withUnit(num(a.price, a.decimals), a)],
      ["涨跌额", withUnit(signed(a.change, a.decimals), a)],
      [a.kind === "spread" ? "变动" : "涨跌幅", deltaText(a)],
    ];
    if (a.open != null) rows.push(["今开", withUnit(num(a.open, a.decimals), a)]);
    if (a.high != null) rows.push(["最高", withUnit(num(a.high, a.decimals), a)]);
    if (a.low != null) rows.push(["最低", withUnit(num(a.low, a.decimals), a)]);
    if (a.prev_close != null) rows.push(["昨收", withUnit(num(a.prev_close, a.decimals), a)]);
    if (a.volume != null) rows.push(["成交量", fmtVol(a.volume)]);
    if (a.amount != null) rows.push(["成交额", fmtVol(a.amount)]);
    rows.push(["更新时间", a.ts || "—"]);
    rows.push(["数据源", a.source ? srcLink(a.source) : "—"]);

    const stats = $("#stats");
    stats.innerHTML = rows
      .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
      .join("");
    const dd = stats.querySelectorAll("dd");
    if (dd[1]) dd[1].style.color = colorOf(dirOf(a));
    if (dd[2]) dd[2].style.color = colorOf(dirOf(a));
    $("#stats-tag").textContent = a.tag || "";

    $("#chart-name").textContent = a.name;
    $("#chart-sub").textContent = a.id;
    const priceBox = $("#chart-price");
    priceBox.querySelector("strong").textContent = num(a.price, a.decimals);
    $("#chart-unit").textContent = unitOf(a);
    const delta = priceBox.querySelector(".delta");
    delta.textContent = `${signed(a.change, a.decimals)}  ${deltaText(a)}`;
    delta.style.color = colorOf(dirOf(a));
  }

  /* 区间表现：由服务端按完整日线计算，不受图表窗口影响 */
  function renderPerf(payload) {
    const box = $("#perf");
    const rows = (payload && payload.perf) || [];
    if (!rows.length) {
      box.innerHTML = "";
      return;
    }
    const isYield = payload.kind === "bond" || payload.kind === "spread";
    box.innerHTML = rows
      .map(({ label, value }) => {
        if (value == null) {
          return `<div class="perf-row"><span>${label}</span><b class="flat">—</b></div>`;
        }
        const text = isYield
          ? `${value > 0 ? "+" : ""}${value.toFixed(0)} bp`
          : `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
        return `<div class="perf-row"><span>${label}</span><b class="${tone(value)}">${text}</b></div>`;
      })
      .join("");
  }

  /* ─────────────────────────── 图表 ───────────────────────────── */
  function initChart() {
    if (typeof echarts === "undefined") {
      $("#chart").innerHTML =
        '<div style="padding:40px;color:#8b95a9;font-size:13px">图表库未加载：请确认 static/vendor/echarts.min.js 存在，或联网后刷新。</div>';
      return;
    }
    state.chart = echarts.init($("#chart"), null, { renderer: "canvas" });
    window.addEventListener("resize", () => {
      state.chart && state.chart.resize();
      mf.chart && mf.chart.resize();
      syncSecListHeight();
    });
    // 容器尺寸变化（窗口缩放、侧栏折叠）时保持图表自适应
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => state.chart && state.chart.resize()).observe($("#chart"));
    }
  }

  const AXIS_LABEL = { color: "#5d6679", fontSize: 10.5, fontFamily: "JetBrains Mono, Consolas, monospace" };
  const SPLIT_LINE = { lineStyle: { color: "rgba(255,255,255,0.05)", type: "dashed" } };

  function movingAverage(closes, n) {
    const out = [];
    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= n) sum -= closes[i - n];
      out.push(i >= n - 1 ? +(sum / n).toFixed(4) : null);
    }
    return out;
  }

  function renderChart(payload) {
    if (!state.chart) return;
    const bars = payload.bars || [];
    const d = payload.decimals ?? 2;
    const isLine = ["bond", "fx", "spread"].includes(payload.kind);

    if (!bars.length) {
      state.chart.clear();
      $("#chart-status").textContent = "暂无历史数据";
      $("#chart-source").textContent = payload.source ? `来源 ${payload.source}` : "";
      renderPerf(payload);
      $("#chart-hint").textContent =
        payload.source === "snapshot"
          ? "该指标暂无公开历史接口，面板每日记录收盘值，随运行逐步积累成曲线。"
          : "";
      return;
    }

    const dates = bars.map((b) => b[0]);
    const closes = bars.map((b) => b[4]);
    const candles = bars.map((b) => [b[1], b[4], b[3], b[2]]);
    const volumes = bars.map((b, i) => ({
      value: b[5],
      itemStyle: { color: b[4] >= b[1] ? "rgba(255,84,104,.55)" : "rgba(25,196,138,.5)" },
    }));

    const compact = state.range === "3Y" || state.range === "ALL";
    const fmtDate = (v) => (compact ? v.slice(0, 7) : v.slice(5));

    const series = [];
    if (isLine) {
      series.push({
        name: payload.name,
        type: "line",
        data: closes,
        showSymbol: false,
        lineStyle: { width: 1.8, color: "#7dd3fc" },
        itemStyle: { color: "#7dd3fc" },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: "rgba(125,211,252,.28)" },
            { offset: 1, color: "rgba(125,211,252,0)" },
          ]),
        },
      });
    } else {
      series.push({
        name: payload.name,
        type: "candlestick",
        data: candles,
        itemStyle: {
          color: UP,
          color0: DOWN,
          borderColor: UP,
          borderColor0: DOWN,
        },
      });
      const ma5 = movingAverage(closes, 5);
      const ma20 = movingAverage(closes, 20);
      const ma60 = movingAverage(closes, 60);
      const maSeries = [
        ["MA5", ma5, "#f6c76b"],
        ["MA20", ma20, "#7dd3fc"],
        ["MA60", ma60, "#b499ff"],
      ];
      maSeries.forEach(([name, data, color]) => {
        series.push({
          name,
          type: "line",
          data,
          smooth: true,
          showSymbol: false,
          lineStyle: { width: 1, color, opacity: 0.85 },
          itemStyle: { color },
          emphasis: { disabled: true },
        });
      });
    }

    const hasVolume = bars.some((b) => b[5] != null && b[5] > 0);
    if (hasVolume) {
      series.push({
        name: "成交量",
        type: "bar",
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: volumes,
        barWidth: "60%",
      });
    }

    const option = {
      animation: false,
      backgroundColor: "transparent",
      title: hasVolume
        ? [{
            text: "成交量",
            left: 10,
            top: "70%",
            textStyle: { color: "#5d6679", fontSize: 10, fontWeight: "normal" },
          }]
        : [],
      grid: hasVolume
        ? [
            { left: 12, right: 58, top: 16, height: "62%" },
            { left: 12, right: 58, top: "74%", height: "13%" },
          ]
        : [{ left: 12, right: 58, top: 16, bottom: 44 }],
      axisPointer: {
        link: [{ xAxisIndex: "all" }],
        label: { backgroundColor: "#1b2333", color: "#dfe6f3", fontSize: 10 },
      },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross", crossStyle: { color: "rgba(255,255,255,.2)" } },
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        borderWidth: 1,
        padding: [8, 11],
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        formatter: (params) => {
          const p = params.find((x) => x.seriesType === "candlestick" || x.seriesType === "line");
          if (!p) return "";
          const i = p.dataIndex;
          const b = bars[i];
          if (p.seriesType === "candlestick") {
            const chg = ((b[4] - b[1]) / (b[1] || 1)) * 100;
            const vol = b[5] == null ? "" : `<br/>量 ${fmtVol(b[5])}`;
            return `<div style="color:#8b95a9;margin-bottom:4px">${b[0]}</div>
              开 ${num(b[1], d)}　收 ${num(b[4], d)}<br/>
              高 ${num(b[2], d)}　低 ${num(b[3], d)}<br/>
              <span style="color:${chg >= 0 ? UP : DOWN}">涨跌 ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%</span>${vol}`;
          }
          return `<div style="color:#8b95a9;margin-bottom:4px">${b[0]}</div>${num(b[4], d)}${payload.unit || ""}`;
        },
      },
      xAxis: [
        {
          type: "category",
          data: dates,
          boundaryGap: !isLine,
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: fmtDate, hideOverlap: true },
          splitLine: { show: false },
        },
      ],
      yAxis: [
        {
          scale: true,
          position: "right",
          splitNumber: 5,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            ...AXIS_LABEL,
            formatter: (v) => Number(v).toFixed(d),
          },
          splitLine: SPLIT_LINE,
        },
      ],
      dataZoom: [
        { type: "inside", xAxisIndex: hasVolume ? [0, 1] : [0], start: 0, end: 100 },
        {
          type: "slider",
          xAxisIndex: hasVolume ? [0, 1] : [0],
          height: 14,
          bottom: 4,
          borderColor: "transparent",
          backgroundColor: "rgba(255,255,255,.03)",
          fillerColor: "rgba(94,234,212,.10)",
          handleStyle: { color: "rgba(94,234,212,.5)" },
          moveHandleStyle: { color: "rgba(94,234,212,.35)" },
          textStyle: { color: "#5d6679", fontSize: 9 },
          dataBackground: {
            lineStyle: { color: "rgba(255,255,255,.12)" },
            areaStyle: { color: "rgba(255,255,255,.05)" },
          },
          selectedDataBackground: {
            lineStyle: { color: "rgba(94,234,212,.4)" },
            areaStyle: { color: "rgba(94,234,212,.08)" },
          },
        },
      ],
      series,
    };

    if (hasVolume) {
      option.xAxis.push({
        type: "category",
        gridIndex: 1,
        data: dates,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "rgba(255,255,255,.08)" } },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
      });
      option.yAxis.push({
        gridIndex: 1,
        scale: true,
        position: "right",
        splitNumber: 2,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { ...AXIS_LABEL, formatter: (v) => (v >= 1e8 ? (v / 1e8).toFixed(1) + "亿" : v >= 1e4 ? (v / 1e4).toFixed(0) + "万" : v) },
        splitLine: { show: false },
      });
    }

    state.chart.setOption(option, true);
    renderPerf(payload);
    const hint = $("#chart-hint");
    if (payload.source === "snapshot") {
      hint.textContent = "该指标暂无公开历史接口，面板每日记录收盘值，随运行逐步积累成曲线。";
    } else if (payload.kind === "spread") {
      hint.textContent = "利差 = 美债 10Y − 美债 2Y；正值表示长端利率高于短端。";
    } else {
      hint.textContent = "";
    }
    $("#chart-status").textContent = `${bars.length} 根 · ${bars[0][0]} → ${bars[bars.length - 1][0]}`;
    $("#chart-source").textContent = payload.source ? `来源 ${payload.source}` : "";
  }

  async function loadChart(force = false) {
    if (!state.selected) return;
    const key = `${state.selected}|${state.mode}|${state.range}`;
    if (!force && key === state.chartKey) return;
    state.chartKey = key;
    $("#chart-status").textContent = "加载中…";
    try {
      if (state.mode === "intraday") {
        const res = await fetch(`/api/intraday?id=${encodeURIComponent(state.selected)}`);
        if (!res.ok) throw new Error("HTTP " + res.status);
        const payload = await res.json();
        state.intradayAt = Date.now();
        renderIntraday(payload);
      } else if (state.mode === "flow") {
        const res = await fetch(`/api/flow?id=${encodeURIComponent(state.selected)}&limit=120`);
        if (!res.ok) throw new Error("HTTP " + res.status);
        renderFlow(await res.json());
      } else {
        const res = await fetch(`/api/history?id=${encodeURIComponent(state.selected)}&range=${state.range}`);
        if (!res.ok) throw new Error("HTTP " + res.status);
        renderChart(await res.json());
      }
    } catch (err) {
      $("#chart-status").textContent = "数据加载失败：" + err.message;
    }
  }

  /* 资金流：流入 / 流出 / 净流入占比（%） */
  const pctPoint = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);

  function renderFlow(payload) {
    if (!state.chart) return;
    const rows = payload.rows || [];
    if (!rows.length) {
      state.chart.clear();
      $("#chart-status").textContent = `${payload.name || ""} 暂无资金流数据（该标的没有成交量）`;
      $("#chart-source").textContent = "";
      return;
    }
    const dates = rows.map((r) => r[0]);
    const inflow = rows.map((r) => r[1]);
    const net = rows.map((r) => r[3]);
    let acc = 0;
    const cum = net.map((v) => (acc += v));
    const ma = net.map((_, i) => {
      const part = net.slice(Math.max(0, i - 4), i + 1);
      return part.reduce((a, b) => a + b, 0) / part.length;
    });
    const s = payload.summary || {};

    state.chart.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 46, right: 58, top: 30, bottom: 34 },
        legend: {
          top: 0, left: 0, itemWidth: 14, itemHeight: 8, itemGap: 14,
          textStyle: { color: "#8b95a9", fontSize: 10.5 }, inactiveColor: "#3c4557",
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "cross", crossStyle: { color: "rgba(255,255,255,.2)" } },
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          borderWidth: 1,
          padding: [8, 11],
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
          formatter: (params) => {
            if (!params.length) return "";
            const i = params[0].dataIndex;
            return `<div style="color:#8b95a9;margin-bottom:4px">${dates[i]}</div>
              流入 ${inflow[i].toFixed(1)}%　流出 ${(100 - inflow[i]).toFixed(1)}%<br/>
              <span style="color:${net[i] >= 0 ? UP : DOWN}">净流入 ${pctPoint(net[i])}</span><br/>
              累计 ${pctPoint(cum[i])}　5日均 ${pctPoint(ma[i])}`;
          },
        },
        xAxis: {
          type: "category", data: dates, boundaryGap: true,
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: (v) => v.slice(5), hideOverlap: true },
          splitLine: { show: false },
        },
        yAxis: [
          {
            type: "value", min: -100, max: 100, interval: 50, position: "right",
            axisLine: { show: false }, axisTick: { show: false },
            axisLabel: { ...AXIS_LABEL, formatter: (v) => v + "%" },
            splitLine: SPLIT_LINE,
          },
          {
            type: "value", position: "left", scale: true,
            axisLine: { show: false }, axisTick: { show: false },
            axisLabel: { ...AXIS_LABEL, formatter: (v) => v.toFixed(0) },
            splitLine: { show: false },
            name: "累计", nameTextStyle: { color: "#5d6679", fontSize: 9, padding: [0, 0, 0, 6] },
          },
        ],
        series: [
          {
            name: "每日净流入（%）",
            type: "bar",
            data: net.map((v) => ({ value: v, itemStyle: { color: v >= 0 ? "rgba(255,84,104,.75)" : "rgba(25,196,138,.75)" } })),
            barMaxWidth: 9,
            z: 2,
          },
          {
            name: "5日均净流入（%）",
            type: "line", data: ma, showSymbol: false, z: 4,
            lineStyle: { width: 1.6, color: "#e8edf7" }, itemStyle: { color: "#e8edf7" },
          },
          {
            name: "累计净流入（%）",
            type: "line", data: cum, yAxisIndex: 1, showSymbol: false, z: 5,
            lineStyle: { width: 2.0, color: "#5eead4" }, itemStyle: { color: "#5eead4" },
          },
        ],
      },
      true
    );

    $("#chart-status").textContent =
      `${payload.name} · 最近净流入 ${pctPoint(s.latest)} · 区间累计 ${pctPoint(s.cumulative)}`;
    $("#chart-source").textContent = "资金流（按成交额位置估算）";
  }

  /* 市场资金流：各市场净流入占比曲线 */
  const mf = { chart: null, data: null, at: 0 };
  const MF_COLORS = {
    "A股": "#ff5468", "港股": "#f6c76b", "美股": "#7dd3fc",
    "ETF(A股)": "#a78bfa", "ETF(美股)": "#c4b5fd", "ETF(港股)": "#fbbf24",
    "期货": "#5eead4", "债券": "#f9a8d4", "利率": "#94a3b8",
  };

  async function fetchMarketFlow() {
    try {
      const res = await fetch("/api/flow/markets", { cache: "no-store" });
      const data = await res.json();
      mf.data = data;
      mf.at = Date.now();
      renderMarketFlow(data);
    } catch (err) {
      $("#mf-status").textContent = "市场资金流加载失败";
    }
  }

  function renderMarketFlow(data) {
    const groups = (data.groups || []).filter((g) => g.rows && g.rows.length);
    if (!groups.length) {
      $("#mf-status").textContent = "暂无数据";
      return;
    }
    if (!mf.chart) mf.chart = echarts.init($("#mf-chart"));
    const dates = [...new Set(groups.flatMap((g) => g.rows.map((r) => r[0])))].sort();
    const series = groups.map((g) => {
      const map = new Map(g.rows.map((r) => [r[0], r[1]]));
      const color = MF_COLORS[g.group] || "#8b95a9";
      let acc = 0;
      const data = dates.map((d) => {
        if (!map.has(d)) return null;
        acc += map.get(d);
        return Math.round(acc * 100) / 100;
      });
      return {
        name: g.group,
        type: "line",
        data,
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 1.7, color },
        itemStyle: { color },
      };
    });

    mf.chart.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 46, right: 56, top: 28, bottom: 26 },
        legend: {
          top: 0, left: 0, itemWidth: 14, itemHeight: 3, itemGap: 14,
          textStyle: { color: "#8b95a9", fontSize: 10.5 }, inactiveColor: "#3c4557",
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "cross", crossStyle: { color: "rgba(255,255,255,.2)" } },
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          borderWidth: 1,
          padding: [8, 11],
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        },
        xAxis: {
          type: "category", data: dates, boundaryGap: false,
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: (v) => v.slice(5), hideOverlap: true },
          splitLine: { show: false },
        },
        yAxis: {
          type: "value", scale: true, position: "right",
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: (v) => v.toFixed(0) },
          splitLine: SPLIT_LINE,
          name: "累计占比", nameTextStyle: { color: "#5d6679", fontSize: 9 },
        },
        dataZoom: [{ type: "inside", start: 0, end: 100 }],
        series,
      },
      true
    );
    $("#mf-status").textContent = `截至 ${data.date || "—"} · 累计净流入占比`;
  }

  /* 当日分时：价格折线 + 昨收基准线 + 分钟成交量 */
  function renderIntraday(payload) {
    if (!state.chart) return;
    const pts = payload.points || [];
    if (!pts.length) {
      state.chart.clear();
      $("#chart-status").textContent = `${payload.name || ""} 暂无分时数据（债券等标的没有盘中行情）`;
      $("#chart-source").textContent = "";
      return;
    }
    const times = pts.map((p) => p[0]);
    const prices = pts.map((p) => p[1]);
    const vols = pts.map((p) => (p[2] == null ? null : p[2]));
    const d = payload.decimals ?? 2;
    const prev = payload.prev_close;
    const last = prices[prices.length - 1];
    const up = prev == null ? true : last >= prev;
    const color = up ? UP : DOWN;
    const hasVol = vols.some((v) => v != null && v > 0);
    const lo = Math.min(...prices, ...(prev != null ? [prev] : []));
    const hi = Math.max(...prices, ...(prev != null ? [prev] : []));
    const pad = (hi - lo) * 0.08 || Math.abs(hi * 0.002) || 1;

    const series = [
      {
        name: payload.name,
        type: "line",
        data: prices,
        showSymbol: false,
        lineStyle: { width: 1.8, color },
        itemStyle: { color },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: up ? "rgba(255,84,104,.28)" : "rgba(25,196,138,.28)" },
            { offset: 1, color: "rgba(0,0,0,0)" },
          ]),
        },
        markLine: prev == null ? undefined : {
          silent: true,
          symbol: "none",
          label: {
            show: true,
            position: "insideEndTop",
            formatter: `昨收 ${num(prev, d)}`,
            color: "#5d6679",
            fontSize: 10,
          },
          lineStyle: { color: "rgba(255,255,255,.22)", type: "dashed" },
          data: [{ yAxis: prev }],
        },
      },
    ];
    if (hasVol) {
      series.push({
        name: "成交量",
        type: "bar",
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: vols,
        barWidth: "55%",
        itemStyle: { color: up ? "rgba(255,84,104,.45)" : "rgba(25,196,138,.45)" },
      });
    }

    const option = {
      animation: false,
      backgroundColor: "transparent",
      title: hasVol
        ? [{
            text: "成交量",
            left: 10,
            top: "72%",
            textStyle: { color: "#5d6679", fontSize: 10, fontWeight: "normal" },
          }]
        : [],
      grid: hasVol
        ? [{ left: 12, right: 58, top: 20, height: "62%" }, { left: 12, right: 58, top: "76%", height: "13%" }]
        : [{ left: 12, right: 58, top: 20, bottom: 36 }],
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross", crossStyle: { color: "rgba(255,255,255,.2)" } },
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        borderWidth: 1,
        padding: [8, 11],
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        formatter: (params) => {
          const p = params[0];
          if (!p) return "";
          const i = p.dataIndex;
          const price = prices[i];
          const pct = prev ? (price / prev - 1) * 100 : null;
          const tone = pct == null ? "" : `<span style="color:${pct >= 0 ? UP : DOWN}"> ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
          const v = vols[i];
          const volLine = v == null ? "" : `<br/>量 ${fmtVol(v)}`;
          return `<div style="color:#8b95a9;margin-bottom:4px">${times[i]}</div>${num(price, d)}${tone}${volLine}`;
        },
      },
      xAxis: [
        {
          type: "category",
          data: times,
          boundaryGap: false,
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, interval: Math.max(1, Math.floor(times.length / 8)), hideOverlap: true },
          splitLine: { show: false },
        },
      ],
      yAxis: [
        {
          type: "value",
          position: "right",
          min: +(lo - pad).toFixed(4),
          max: +(hi + pad).toFixed(4),
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: (v) => Number(v).toFixed(d) },
          splitLine: SPLIT_LINE,
        },
      ],
      dataZoom: [{ type: "inside", start: 0, end: 100 }],
      series,
    };

    if (hasVol) {
      option.xAxis.push({
        type: "category",
        gridIndex: 1,
        data: times,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "rgba(255,255,255,.08)" } },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
      });
      option.yAxis.push({
        gridIndex: 1,
        scale: true,
        position: "right",
        splitNumber: 2,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          ...AXIS_LABEL,
          formatter: (v) => (v >= 1e8 ? (v / 1e8).toFixed(1) + "亿" : v >= 1e4 ? (v / 1e4).toFixed(0) + "万" : v),
        },
        splitLine: { show: false },
      });
    }

    state.chart.setOption(option, true);

    const tzNote = (payload.id || "").startsWith("us.") ? "（美东时间）" : "";
    $("#chart-status").textContent =
      `${payload.date || ""} · ${times[0]}–${times[times.length - 1]} · ${pts.length} 个点${tzNote}`;
    $("#chart-source").textContent = "分时";
  }

  /* ─────────────────────────── 数据获取 ───────────────────────── */
  function assetsById(data) {
    const map = new Map();
    data.groups.forEach((g) => g.assets.forEach((a) => map.set(a.id, a)));
    return map;
  }

  function renderAll(data) {
    const map = assetsById(data);

    if (!state.heroRefs.size) buildHero(data);
    if (!state.cardRefs.size) buildGroups(data);
    if (!state.tickerBuilt) buildTicker(data);

    renderSessions(data.sessions);
    map.forEach((a) => {
      updateHero(a);
      updateCard(a);
    });
    updateTicker(map);

    const sel = map.get(state.selected);
    if (sel) renderStats(sel);

    // 分时/资金流视图的说明文字由各自渲染函数维护，轮询只更新「最新快照时间」
    $("#chart-status").textContent =
      state.mode !== "kline"
        ? $("#chart-status").textContent
        : data.updated_at
          ? `快照更新 ${data.updated_at.replace("T", " ")}`
          : "等待数据…";
    if (!$("#view-analysis").hidden) initAnalysis();
    if (data.errors && data.errors.length && Date.now() - state.lastError > 30000) {
      state.lastError = Date.now();
      const e = data.errors[data.errors.length - 1];
      toast(`数据源告警：${e.scope} - ${e.error}`, true);
    }
  }


  /* 数据来源兜底表：/api/overview 尚未返回时也能生成链接 */
  const SOURCE_FALLBACK = {
    sina: ["新浪财经", "https://finance.sina.com.cn"],
    tencent: ["腾讯行情", "https://gu.qq.com"],
    cnbc: ["CNBC", "https://www.cnbc.com/quotes/"],
    eastmoney: ["东方财富", "https://quote.eastmoney.com"],
    derived: ["本地计算", ""],
    treasury: ["美国财政部 FiscalData", "https://fiscaldata.treasury.gov"],
    worldbank: ["世界银行", "https://data.worldbank.org"],
    nasdaq: ["纳斯达克", "https://www.nasdaq.com/market-activity/stocks"],
    sge: ["上海黄金交易所", "https://www.sge.com.cn"],
    lbma: ["LBMA（伦敦金）", "https://www.lbma.org.uk/prices-and-data"],
    cme: ["CME / COMEX", "https://www.cmegroup.com/markets/metals/precious/gold.html"],
    bcb: ["巴西央行", "https://www.bcb.gov.br"],
    cboe: ["CBOE", "https://www.cboe.com"],
    frankfurter: ["欧洲央行汇率", "https://www.frankfurter.app"],
  };
  const SOURCE_ORDER = ["sina", "tencent", "cnbc", "eastmoney", "treasury", "worldbank",
    "nasdaq", "sge", "lbma", "cme", "bcb", "cboe", "frankfurter"];

  /* 数据来源链接：key -> <a> */
  function srcLink(key) {
    const k = String(key || "").toLowerCase();
    const map = (state.sources && state.sources.map) || {};
    const item = map[k] || (SOURCE_FALLBACK[k] ? { name: SOURCE_FALLBACK[k][0], url: SOURCE_FALLBACK[k][1] } : null);
    if (!item) return key || "—";
    if (!item.url) return item.name;
    return `<a class="src-link" href="${item.url}" target="_blank" rel="noopener noreferrer">${item.name}</a>`;
  }

  function renderFooterSources() {
    const el = $("#footer-sources");
    if (!el) return;
    const order = (state.sources && state.sources.order) || SOURCE_ORDER;
    el.innerHTML = "数据来源：" + order.map((k) => srcLink(k)).join(" · ");
  }

  async function fetchOverview() {
    if (state.building) return;
    state.building = true;
    try {
      const res = await fetch("/api/overview", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      state.data = data;
      if (data.sources) state.sources = data.sources;
      renderAll(data);
      renderFooterSources();
    fetch("/api/version").then((r) => r.json()).then((d) => {
      const el = $("#footer-version");
      if (el) el.textContent = `v${d.version}${d.stamp && d.stamp.includes("+") ? " · " + d.stamp.split("+")[1] : ""}`;
    }).catch(() => {});
      // 分时视图每 30 秒刷新一次
      if (state.mode === "intraday" && !document.hidden && Date.now() - state.intradayAt > 30000) {
        state.chartKey = "";
        loadChart(true);
      }
      // 市场资金流每 5 分钟刷新一次
      if (Date.now() - mf.at > 300000) fetchMarketFlow();
    } catch (err) {
      toast("无法连接本地服务：" + err.message, true);
    } finally {
      state.building = false;
      schedule();
    }
  }

  function schedule() {
    clearTimeout(state.timer);
    if (!state.intervalMs) return;
    state.timer = setTimeout(() => {
      if (!document.hidden) fetchOverview();
      else schedule();
    }, state.intervalMs);
  }

  /* ─────────────────────────── 交互 ───────────────────────────── */
  function selectAsset(id, opts = {}) {
    if (!id) return;
    state.selected = id;
    state.chartKey = "";
    if (location.hash.slice(1) !== id) history.replaceState(null, "", "#" + encodeURIComponent(id));
    state.cardRefs.forEach((ref) => ref.root.classList.toggle("active", ref.root.dataset.id === id));
    state.heroRefs.forEach((ref) => ref.root.classList.toggle("active", ref.root.dataset.id === id));
    if (state.data) {
      const a = assetsById(state.data).get(id);
      if (a) renderStats(a);
    }
    loadChart(true);
    if (opts.scroll !== false) {
      $(".workbench").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function applySearch(q) {
    const term = q.trim().toLowerCase();
    const test = (root, id, name) =>
      !term || id.toLowerCase().includes(term) || name.toLowerCase().includes(term);
    state.cardRefs.forEach((ref, id) => {
      const name = ref.root.querySelector(".card-name").textContent;
      ref.root.classList.toggle("dimmed", !test(ref.root, id, name));
    });
    state.heroRefs.forEach((ref, id) => {
      const name = ref.root.querySelector(".hc-name").textContent;
      ref.root.classList.toggle("dimmed", !test(ref.root, id, name));
    });
  }

  async function manualRefresh() {
    const btn = $("#btn-refresh");
    btn.classList.add("busy");
    try {
      await fetch("/api/refresh", { method: "POST" });
      state.chartKey = "";
      await fetchOverview();
      await loadChart(true);
      toast("已刷新");
    } catch (err) {
      toast("刷新失败：" + err.message, true);
    } finally {
      btn.classList.remove("busy");
    }
  }

  async function startDownload() {
    const label = $("#download-label");
    try {
      const res = await fetch("/api/download", { method: "POST" });
      const data = await res.json();
      if (!data.started) {
        toast("下载任务已在进行中");
        return;
      }
      toast("开始下载历史数据…");
      clearInterval(state.downloadTimer);
      state.downloadTimer = setInterval(async () => {
        try {
          const s = await (await fetch("/api/download/status")).json();
          label.textContent = `${s.done}/${s.total}`;
          if (!s.running) {
            clearInterval(state.downloadTimer);
            label.textContent = "下载历史";
            const bad = (s.errors || []).length;
            toast(bad ? `下载完成，${bad} 个标的失败` : "历史数据下载完成", !!bad);
            state.chartKey = "";
            await loadChart(true);
          }
        } catch (_) {
          clearInterval(state.downloadTimer);
          label.textContent = "下载历史";
        }
      }, 900);
    } catch (err) {
      toast("启动下载失败：" + err.message, true);
    }
  }

  /* ─────────────────────────── 关联分析 ───────────────────────── */
  const AN_COLORS = {
    composite: "#e8edf7",
    pearson: "#7dd3fc",
    spearman: "#a78bfa",
    kendall: "#f6c76b",
    downside: "#ff8a94",
    volatility: "#5eead4",
    leadlag: "#9aa7bd",
  };

  const AN_METRIC_META = [
    { key: "pearson", short: "Pearson", color: "#7dd3fc" },
    { key: "spearman", short: "Spearman", color: "#a78bfa" },
    { key: "kendall", short: "Kendall", color: "#f6c76b" },
    { key: "downside", short: "下行", color: "#ff8a94" },
    { key: "volatility", short: "波动", color: "#5eead4" },
    { key: "leadlag", short: "滞后", color: "#9aa7bd" },
  ];

  const AN_DEFAULT_WEIGHTS = {
    pearson: 0.3, spearman: 0.2, kendall: 0.15,
    downside: 0.15, volatility: 0.1, leadlag: 0.1,
  };
  const AN_WEIGHT_KEY = "mm.analysis.weights";

  function loadAnWeights() {
    try {
      const raw = JSON.parse(localStorage.getItem(AN_WEIGHT_KEY) || "null");
      if (raw && AN_METRIC_META.every((m) => typeof raw[m.key] === "number")) {
        const out = {};
        AN_METRIC_META.forEach((m) => {
          out[m.key] = Math.max(0, Math.min(1, raw[m.key]));
        });
        if (Object.values(out).some((v) => v > 0)) return out;
      }
    } catch (_) {
      /* 忽略本地缓存异常 */
    }
    return { ...AN_DEFAULT_WEIGHTS };
  }

  const an = {
    ids: [],
    window: 60,
    range: "2Y",
    weights: loadAnWeights(),
    data: null,
    chart: null,
    scatter: null,
    observer: null,
    ready: false,
    timer: null,
  };

  function anWeightTotal() {
    return AN_METRIC_META.reduce((sum, m) => sum + (an.weights[m.key] || 0), 0);
  }

  function anWeightPct(key) {
    const total = anWeightTotal();
    return total > 0 ? Math.round(((an.weights[key] || 0) / total) * 100) : 0;
  }

  function updateWeightHint() {
    const hint = $("#weight-hint");
    if (!hint) return;
    hint.textContent =
      anWeightTotal() <= 0
        ? "权重全为 0，将按等权计算"
        : AN_METRIC_META.map((m) => `${m.short} ${anWeightPct(m.key)}%`).join(" · ");
    document.querySelectorAll(".wp-row").forEach((row) => {
      const badge = row.querySelector("b");
      if (badge) badge.textContent = anWeightPct(row.dataset.key) + "%";
    });
  }

  function buildWeightPanel() {
    const box = $("#weight-panel");
    if (!box) return;
    box.innerHTML = AN_METRIC_META.map(
      (m) => `<label class="wp-row" data-key="${m.key}">
        <span style="color:${m.color}">${m.short}</span>
        <input type="range" min="0" max="100" step="5" value="${Math.round((an.weights[m.key] || 0) * 100)}">
        <b>0%</b>
      </label>`
    ).join("");
    updateWeightHint();
  }

  function saveAnWeights() {
    try {
      localStorage.setItem(AN_WEIGHT_KEY, JSON.stringify(an.weights));
    } catch (_) {
      /* 忽略 */
    }
  }

  function anName(id) {
    if (!state.data) return id;
    for (const g of state.data.groups) {
      const hit = g.assets.find((a) => a.id === id);
      if (hit) return hit.name;
    }
    return id;
  }

  function anQual(v) {
    if (v == null) return "无数据";
    const a = Math.abs(v);
    const dir = v > 0 ? "正" : "负";
    if (a >= 0.8) return `强${dir}相关`;
    if (a >= 0.5) return `中等${dir}相关`;
    if (a >= 0.3) return `弱${dir}相关`;
    return "基本不相关";
  }

  const anVal = (v) => (v == null ? "—" : v.toFixed(3));

  /* 计价单位：利率用 %，其余按标的货币显示 RMB / 美元 / 港元 */
  function unitOf(a) {
    if (!a) return "";
    if (a.unit) return a.unit;
    if (a.currency === "CNY") return "RMB";
    if (a.currency === "USD") return "美元";
    if (a.currency === "HKD") return "港元";
    return "";
  }

  function withUnit(text, a) {
    const u = unitOf(a);
    return u ? `${text}<i class="u">${u}</i>` : text;
  }

  function buildPickList(filter = "") {
    const box = $("#asset-list");
    if (!state.data) return;
    const term = filter.trim().toLowerCase();
    let html = "";
    state.data.groups.forEach((g) => {
      const items = g.assets.filter(
        (a) => !term || a.name.toLowerCase().includes(term) || a.id.toLowerCase().includes(term)
      );
      if (!items.length) return;
      html += `<div class="pick-group">${g.icon || ""} ${g.name}</div>`;
      html += items
        .map(
          (a) => `<label class="pick-row ${an.ids.includes(a.id) ? "on" : ""}" data-id="${a.id}">
            <input type="checkbox" ${an.ids.includes(a.id) ? "checked" : ""}>
            <span class="pr-name">${a.name}</span><span class="pr-tag">${a.tag || ""}</span>
          </label>`
        )
        .join("");
    });
    box.innerHTML = html || `<div class="pick-group">没有匹配的标的</div>`;
  }

  function syncPicks() {
    $("#picked-count").textContent = `已选 ${an.ids.length}`;
    $("#picked-chips").innerHTML = an.ids
      .map(
        (id) => `<span class="pchip">${anName(id)}<button data-remove="${id}" title="移除">×</button></span>`
      )
      .join("");
    document.querySelectorAll(".pick-row").forEach((row) => {
      const on = an.ids.includes(row.dataset.id);
      row.classList.toggle("on", on);
      const box = row.querySelector("input");
      if (box) box.checked = on;
    });
    if (typeof updateMlTarget === "function") updateMlTarget();
  }

  function toggleAsset(id) {
    const idx = an.ids.indexOf(id);
    if (idx >= 0) {
      an.ids.splice(idx, 1);
    } else {
      if (an.ids.length >= 8) {
        toast("最多同时分析 8 个标的");
        return;
      }
      an.ids.push(id);
    }
    syncPicks();
    scheduleAnalysis();
  }

  function scheduleAnalysis() {
    clearTimeout(an.timer);
    if (an.ids.length < 2) {
      runAnalysis();
      return;
    }
    an.timer = setTimeout(runAnalysis, 260);
  }

  function initAnalysis() {
    if (an.ready || !state.data) return;
    an.ready = true;
    try {
      const qIds = new URLSearchParams(location.search).get("ids");
      if (qIds) {
        const valid = new Set();
        state.data.groups.forEach((g) => g.assets.forEach((a) => valid.add(a.id)));
        an.ids = qIds.split(",").map((s) => s.trim()).filter((id) => valid.has(id)).slice(0, 8);
      }
    } catch (_) {
      /* 忽略 */
    }
    if (an.ids.length < 2) {
      an.ids = ["sh000001", "us.INX"].filter((id) => state.data.groups.some((g) => g.assets.some((a) => a.id === id)));
      if (an.ids.length < 2) an.ids = ["sh000001", "sz399001"];
    }
    buildPickList("");
    syncPicks();
    buildWeightPanel();
    try {
      if (new URLSearchParams(location.search).get("wp") === "1") {
        $("#weight-panel").hidden = false;
        $("#btn-weights").setAttribute("aria-expanded", "true");
        $("#btn-weights").classList.add("active");
      }
    } catch (_) {
      /* 忽略 */
    }
    if (!$("#view-analysis").hidden) scheduleAnalysis();
  }

  let anSeq = 0;

  async function runAnalysis() {
    const chart = $("#an-chart");
    if (an.ids.length < 2) {
      $("#an-status").textContent = "至少选择两个标的";
      $("#an-sub").textContent = "未选择";
      $("#an-summary").innerHTML = "";
      $("#an-pairs-wrap").hidden = true;
      $("#an-scatter-wrap").hidden = true;
      if (an.chart) an.chart.clear();
      return;
    }
    $("#an-status").textContent = "计算中…";
    const seq = ++anSeq;
    try {
      const w = AN_METRIC_META.map((m) => (an.weights[m.key] ?? 0).toFixed(2)).join(",");
      const url = `/api/analysis?ids=${encodeURIComponent(an.ids.join(","))}&window=${an.window}&range=${an.range}&weights=${w}`;
      const res = await fetch(url, { cache: "no-store" });
      const data = await res.json();
      if (seq !== anSeq) return; // 丢弃过期响应（拖动权重时）
      if (data.error) {
        $("#an-status").textContent = data.error;
        $("#an-summary").innerHTML = "";
        if (an.chart) an.chart.clear();
        return;
      }
      an.data = data;
      renderAnalysis(data);
    } catch (err) {
      $("#an-status").textContent = "计算失败：" + err.message;
    }
  }

  function renderAnalysis(d) {
    $("#an-title").textContent = "关联分析";
    const names = d.ids.map((id) => d.names[id] || id);
    $("#an-sub").textContent = names.length > 3 ? `${names.slice(0, 3).join(" · ")} 等 ${names.length} 个` : names.join(" × ");
    $("#an-status").textContent = `${d.window} 日滚动窗口 · 共同交易日 ${d.n_common}`;
    $("#an-period").textContent = `${d.period[0]} → ${d.period[1]}`;
    renderAnalysisChart(d);
    renderSummary(d);
    renderHelp(d.metrics);
    renderPairs(d);
    renderScatter(d);
  }

  function renderHelp(metrics) {
    $("#an-help-list").innerHTML = (metrics || [])
      .map((m) => {
        const color = AN_COLORS[m.key] || "#8b95a9";
        return `<li><span class="dot" style="background:${color}"></span><b>${m.label}</b>${m.desc}</li>`;
      })
      .join("");
  }

  function renderAnalysisChart(d) {
    if (!an.chart) an.chart = echarts.init($("#an-chart"));
    const fmtDate = (v) => v.slice(5);
    const series = d.metrics.map((m, i) => {
      const color = AN_COLORS[m.key] || "#8b95a9";
      const composite = !!m.composite;
      const s = {
        name: m.label,
        type: "line",
        data: m.values,
        showSymbol: false,
        connectNulls: false,
        z: composite ? 10 : 2,
        lineStyle: { width: composite ? 2.6 : 1.7, color },
        itemStyle: { color },
        emphasis: { focus: "series" },
      };
      if (i === 0) {
        s.markLine = {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { color: "rgba(255,255,255,.18)", type: "dashed" },
          data: [{ yAxis: 0 }],
        };
      }
      return s;
    });

    an.chart.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 40, right: 18, top: 36, bottom: 44 },
        legend: {
          top: 0,
          left: 0,
          itemWidth: 14,
          itemHeight: 3,
          itemGap: 12,
          textStyle: { color: "#8b95a9", fontSize: 10.5 },
          inactiveColor: "#3c4557",
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "cross", crossStyle: { color: "rgba(255,255,255,.2)" } },
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          borderWidth: 1,
          padding: [8, 11],
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
          formatter: (params) => {
            if (!params.length) return "";
            const rows = [...params]
              .filter((p) => p.value != null)
              .sort((a, b) => b.value - a.value)
              .map((p) => `<div style="display:flex;justify-content:space-between;gap:14px">
                <span style="color:${p.color}">${p.seriesName}</span><b>${p.value.toFixed(3)}</b></div>`)
              .join("");
            return `<div style="color:#8b95a9;margin-bottom:5px">${params[0].axisValue}</div>${rows || "—"}`;
          },
        },
        xAxis: {
          type: "category",
          data: d.dates,
          boundaryGap: false,
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: fmtDate, hideOverlap: true },
          splitLine: { show: false },
        },
        yAxis: {
          type: "value",
          min: -1,
          max: 1,
          interval: 0.5,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: (v) => Number(v).toFixed(1) },
          splitLine: SPLIT_LINE,
        },
        dataZoom: [
          { type: "inside", start: 0, end: 100 },
          {
            type: "slider",
            height: 12,
            bottom: 4,
            borderColor: "transparent",
            backgroundColor: "rgba(255,255,255,.03)",
            fillerColor: "rgba(94,234,212,.10)",
            handleStyle: { color: "rgba(94,234,212,.5)" },
            moveHandleStyle: { color: "rgba(94,234,212,.35)" },
            textStyle: { color: "#5d6679", fontSize: 9 },
            dataBackground: { lineStyle: { color: "rgba(255,255,255,.12)" }, areaStyle: { color: "rgba(255,255,255,.05)" } },
          },
        ],
        series,
      },
      true
    );
  }

  function renderSummary(d) {
    $("#an-summary").innerHTML = d.summary
      .map((s) => {
        const v = s.latest;
        const color = v == null ? "#8b95a9" : v > 0 ? "var(--up)" : "var(--down)";
        const pos = v == null ? 50 : ((v + 1) / 2) * 100;
        return `<div class="an-card ${s.composite ? "primary" : ""}">
          <span class="ac-name">${s.label}</span>
          <b class="ac-val" style="color:${color}">${anVal(v)}</b>
          <div class="ac-track"><i style="left:${pos}%;background:${color}"></i></div>
          <div class="ac-meta">${anQual(v)} · 均值 ${anVal(s.mean)}</div>
        </div>`;
      })
      .join("");
  }

  function renderPairs(d) {
    const wrap = $("#an-pairs-wrap");
    if (!d.pairs || d.pairs.length < 2) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    $("#an-pairs-sub").textContent =
      d.pairs.length > 12 ? `${d.pairs.length} 对 · 显示 |ρ| 前 12` : `${d.pairs.length} 对`;
    const rows = [...d.pairs]
      .sort((x, y) => Math.abs(y.pearson ?? 0) - Math.abs(x.pearson ?? 0))
      .slice(0, 12)
      .map((p) => {
        const cell = (v) =>
          `<td style="color:${v == null ? "#5d6679" : v > 0 ? "#ff5468" : "#19c48a"}">${anVal(v)}</td>`;
        return `<tr><td>${p.a_name} × ${p.b_name}</td>${cell(p.pearson)}${cell(p.spearman)}${cell(p.kendall)}</tr>`;
      })
      .join("");
    $("#an-pairs").innerHTML = `<table class="an-table">
      <thead><tr><th>配对</th><th>Pearson</th><th>Spearman</th><th>Kendall</th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  }

  function renderScatter(d) {
    const wrap = $("#an-scatter-wrap");
    if (!d.scatter) {
      wrap.hidden = true;
      updateLowerLayout();
      return;
    }
    wrap.hidden = false;
    $("#an-scatter-sub").textContent = `${d.scatter.a_name} × ${d.scatter.b_name} · ${d.scatter.points.length} 日`;
    if (!an.scatter) an.scatter = echarts.init($("#an-scatter"));
    const pts = d.scatter.points;
    if (!pts.length) return;
    const n = pts.length;
    const mx = pts.reduce((s, p) => s + p[0], 0) / n;
    const my = pts.reduce((s, p) => s + p[1], 0) / n;
    let sxy = 0;
    let sxx = 0;
    pts.forEach((p) => {
      sxy += (p[0] - mx) * (p[1] - my);
      sxx += (p[0] - mx) ** 2;
    });
    const slope = sxx ? sxy / sxx : 0;
    const intercept = my - slope * mx;
    const xs = pts.map((p) => p[0]);
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs);
    const pctFmt = (v) => (v * 100).toFixed(1) + "%";

    an.scatter.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 48, right: 16, top: 14, bottom: 34 },
        tooltip: {
          trigger: "item",
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
          formatter: (p) =>
            p.seriesType === "scatter"
              ? `${d.scatter.b_name} ${pctFmt(p.value[0])}<br/>${d.scatter.a_name} ${pctFmt(p.value[1])}`
              : "",
        },
        xAxis: {
          type: "value",
          name: d.scatter.b_name,
          nameLocation: "middle",
          nameGap: 22,
          nameTextStyle: { color: "#5d6679", fontSize: 10 },
          axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
          axisLabel: { ...AXIS_LABEL, formatter: pctFmt },
          splitLine: SPLIT_LINE,
        },
        yAxis: {
          type: "value",
          name: d.scatter.a_name,
          nameLocation: "middle",
          nameGap: 38,
          nameTextStyle: { color: "#5d6679", fontSize: 10 },
          axisLine: { show: false },
          axisLabel: { ...AXIS_LABEL, formatter: pctFmt },
          splitLine: SPLIT_LINE,
        },
        series: [
          {
            type: "scatter",
            data: pts,
            symbolSize: 5,
            itemStyle: { color: "rgba(125,211,252,.55)", borderColor: "rgba(125,211,252,.8)", borderWidth: 0.5 },
          },
          {
            type: "line",
            data: [
              [x0, slope * x0 + intercept],
              [x1, slope * x1 + intercept],
            ],
            showSymbol: false,
            silent: true,
            lineStyle: { color: "rgba(255,84,104,.75)", width: 1.4, type: "dashed" },
          },
        ],
      },
      true
    );
    updateLowerLayout();
  }

  function updateLowerLayout() {
    const wrap = document.querySelector(".analysis-lower");
    if (!wrap) return;
    const visible = [...wrap.children].filter((el) => !el.hidden).length;
    wrap.classList.toggle("single", visible <= 1);
  }


  /* ───────────────────────── 每日报告 ───────────────────────── */
  const rp = { data: null, bound: false, loading: false };

  function initReport() {
    if (rp.bound) return;
    rp.bound = true;
    $("#rp-reload").addEventListener("click", () => loadReport(true));
    $("#rp-copy").addEventListener("click", async () => {
      if (!rp.data) return;
      try {
        await navigator.clipboard.writeText(rp.data.text);
        toast("已复制到剪贴板");
      } catch (_) {
        toast("复制失败，请手动选择文本");
      }
    });
    $("#rp-save").addEventListener("click", () => {
      if (!rp.data) return;
      const blob = new Blob([rp.data.text], { type: "text/markdown;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `资本市场日报-${rp.data.date}.md`;
      a.click();
      URL.revokeObjectURL(a.href);
    });
  }

  async function loadReport(force) {
    if (rp.loading) return;
    if (rp.data && !force) {
      renderReport(rp.data);
      return;
    }
    rp.loading = true;
    $("#rp-body").textContent = "正在汇总今日行情…";
    $("#rp-sub").textContent = "生成中…";
    try {
      const d = await (await fetch("/api/report", { cache: "no-store" })).json();
      if (!d.ok) {
        $("#rp-body").textContent = d.error || "报告生成失败";
        $("#rp-sub").textContent = "生成失败";
        return;
      }
      rp.data = d;
      renderReport(d);
    } catch (err) {
      $("#rp-body").textContent = "报告生成失败：" + err.message;
    } finally {
      rp.loading = false;
    }
  }

  function renderReport(d) {
    $("#rp-title").textContent = d.title;
    $("#rp-sub").textContent = `${d.date} · ${d.generated_at} 生成`;
    const body = (d.sections || []).map((sec) => {
      const paras = (sec.p || []).map((x) => `<p>${x}</p>`).join("");
      return `<h3>${sec.h}</h3>${paras}`;
    }).join("");
    $("#rp-body").innerHTML = `<p class="rp-lead">${d.lead}</p>` + body;
    const c = d.coverage || {};
    $("#rp-foot").textContent =
      `覆盖：A股 ${c.cn || 0} 项 · 港股 ${c.hk || 0} 项 · 美股 ${c.us || 0} 项 · 债券 ${c.bonds || 0} 项 · 商品 ${c.commodity || 0} 项 · 汇率 ${c.fx || 0} 项 · 仅供参考`;
  }


  /* ───────────────────────── 官方机构：中央汇金 ───────────────────────── */
  const hj = { data: null, bound: false, loading: false };

  function initHuijin() {
    if (hj.bound) return;
    hj.bound = true;
    $("#hj-reload").addEventListener("click", () => { loadHuijin(true); loadHuijinEtf(); });
  }

  function fmtShares(v) {
    if (v === null || v === undefined) return "—";
    const n = Number(v);
    if (!isFinite(n)) return "—";
    if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)} 亿股`;
    if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(1)} 万股`;
    return `${n.toLocaleString()} 股`;
  }

  async function loadHuijin(force) {
    if (hj.loading) return;
    if (hj.data && !force) {
      renderHuijin(hj.data);
      return;
    }
    hj.loading = true;
    $("#hj-sub").textContent = "加载中…";
    $("#hj-ops").innerHTML = "";
    $("#hj-holdings").innerHTML = "";
    $("#hj-cards").innerHTML = `<div class="hj-card"><span class="hj-k">数据</span><b>加载中…</b></div>`;
    try {
      const d = await (await fetch("/api/huijin?quarters=8", { cache: "no-store" })).json();
      if (!d.ok) {
        $("#hj-sub").textContent = "获取失败";
        $("#hj-cards").innerHTML = `<div class="hj-card"><span class="hj-k">错误</span><b>${d.error || "未知错误"}</b></div>`;
        return;
      }
      hj.data = d;
      renderHuijin(d);
    } catch (err) {
      $("#hj-sub").textContent = "获取失败";
      $("#hj-cards").innerHTML = `<div class="hj-card"><span class="hj-k">错误</span><b>${err.message}</b></div>`;
    } finally {
      hj.loading = false;
    }
  }


  async function loadHuijinEtf() {
    const table = $("#hj-etf");
    if (!table) return;
    try {
      const d = await (await fetch("/api/huijin/etf", { cache: "no-store" })).json();
      if (!d.ok) {
        table.innerHTML = `<tr><td class="hj-empty">${d.error || "暂无 ETF 份额数据"}</td></tr>`;
        $("#hj-etf-sub").textContent = "获取失败";
        return;
      }
      $("#hj-etf-sub").textContent = `${d.date} · 沪市 ${d.total_etf} 只 ETF 中的宽基`;
      const head = `<thead><tr><th>ETF</th><th>最新份额</th><th>日变化</th><th>估算净申购</th><th>上季申购 / 赎回</th></tr></thead>`;
      const fmt = (v) => {
        if (v === null || v === undefined || !isFinite(v)) return "—";
        const n = Number(v) / 1e8;
        return `${n.toFixed(2)} 亿份`;
      };
      const rows = (d.rows || []).map((r) => {
        const delta = r.delta === null || r.delta === undefined ? "—" : fmt(r.delta);
        const dcls = r.delta > 0 ? "up" : r.delta < 0 ? "down" : "";
        const amt = r.amount === null || r.amount === undefined
          ? "—" : `${r.amount > 0 ? "+" : ""}${(r.amount / 1e8).toFixed(2)} 亿元`;
        const acls = r.amount > 0 ? "up" : r.amount < 0 ? "down" : "";
        const q = (r.quarterly || [])[0];
        const quarter = q
          ? `${q.subscribe === null ? "—" : q.subscribe} / ${q.redeem === null ? "—" : q.redeem} 亿份 <span class="muted">${q.date}</span>`
          : "—";
        return `<tr><td>${r.name} <span class="muted">${r.code}</span></td>
          <td>${fmt(r.shares)}</td>
          <td class="${dcls}">${delta === "—" ? "—" : (r.delta > 0 ? "+" : "") + delta}</td>
          <td class="${acls}">${amt}</td><td>${quarter}</td></tr>`;
      }).join("");
      table.innerHTML = head + `<tbody>${rows}</tbody>`;
      const tip = $("#hj-etf-tip");
      if (tip) {
        tip.textContent = d.history_days >= 2
          ? `成交量口径：份额来自上交所每日披露；已累计 ${d.history_days} 个交易日的快照，日变化为相邻两日差额。估算净申购 = 份额变化 × 最新价。`
          : "日变化需要至少两个交易日的快照，当前只采集到 1 天（每日 16:30 的日报任务会自动存档），明天起即可显示；季度申购来自基金季报。";
      }
    } catch (err) {
      table.innerHTML = `<tr><td class="hj-empty">加载失败：${err.message}</td></tr>`;
    }
  }

  function renderHuijin(d) {
    const s = d.summary || {};
    const inv = s["汇金投资"] || {};
    const ast = s["汇金资管"] || {};
    const ops = d.operations || [];
    $("#hj-sub").textContent = `最新披露期 ${s.latest || "—"}`;

    const card = (k, v, sub) => `<div class="hj-card"><span class="hj-k">${k}</span><b>${v}</b>${sub ? `<em>${sub}</em>` : ""}</div>`;
    $("#hj-cards").innerHTML = [
      card("披露期", s.latest || "—", s.prev ? `上一期 ${s.prev}` : ""),
      card("汇金投资持仓", `${inv.count || 0} 只`, fmtShares(inv.shares)),
      card("汇金资管持仓", `${ast.count || 0} 只`, fmtShares(ast.shares)),
      card("变动记录", `${ops.length} 笔`, ops.length ? "近 8 个季度" : "期间无披露变动"),
    ].join("") +
      (d.valuation && d.valuation.ok
        ? [
            kpi("PE(TTM)", d.valuation.pe ?? "—"),
            kpi("PB", d.valuation.pb ?? "—"),
            kpi("PS", d.valuation.ps ?? "—"),
            kpi("ROE", d.valuation.roe === null ? "—" : d.valuation.roe + "%"),
            kpi("净利增速", d.valuation.growth === null ? "—" : d.valuation.growth + "%",
                d.valuation.growth >= 0 ? "up" : "down"),
          ].join("")
        : "");

    if (!ops.length) {
      $("#hj-ops").innerHTML = `<tr><td class="hj-empty">近 8 个季度未披露持仓变动（汇金对权重股以长期持有为主）</td></tr>`;
      $("#hj-op-sub").textContent = "近 8 个季度";
    } else {
      const head = `<thead><tr><th>披露期</th><th>股票</th><th>主体</th><th>方向</th><th>变动股数</th><th>变动比例</th></tr></thead>`;
      const rows = ops.slice(0, 80).map((o) => {
        const cls = o.action === "增持" || o.action === "新进" ? "up" : "down";
        const pct = o.change_pct === null || o.change_pct === undefined ? "—" : `${o.change_pct > 0 ? "+" : ""}${o.change_pct}%`;
        return `<tr><td>${o.date}</td><td>${o.name} <span class="muted">${o.code}</span></td>
          <td>${o.holder}</td><td class="${cls}">${o.action}</td>
          <td class="${cls}">${o.delta > 0 ? "+" : ""}${fmtShares(o.delta)}</td><td>${pct}</td></tr>`;
      }).join("");
      $("#hj-ops").innerHTML = head + `<tbody>${rows}</tbody>`;
      $("#hj-op-sub").textContent = `近 8 个季度 · ${ops.length} 笔`;
    }

    const hold = d.holdings || [];
    $("#hj-hold-sub").textContent = s.latest ? `${s.latest} 前十大流通股东口径` : "";
    if (!hold.length) {
      $("#hj-holdings").innerHTML = `<tr><td class="hj-empty">暂无持仓数据</td></tr>`;
    } else {
      const head = `<thead><tr><th>股票</th><th>主体</th><th>持股数</th><th>占流通股</th><th>股东排名</th></tr></thead>`;
      const rows = hold.map((h) => `<tr><td>${h.name} <span class="muted">${h.code}</span></td><td>${h.holder}</td>
        <td>${fmtShares(h.shares)}</td><td>${h.ratio ? h.ratio.toFixed(2) + "%" : "—"}</td>
        <td>${h.rank ? "第 " + Math.round(h.rank) + " 位" : "—"}</td></tr>`).join("");
      $("#hj-holdings").innerHTML = head + `<tbody>${rows}</tbody>`;
    }
  }


  /* ───────────────────────── 自选板块 ───────────────────────── */
  const wt = { data: null, chart: null, bound: false, loading: false, code: "" };

  function initWatch() {
    if (wt.bound) return;
    wt.bound = true;
    $("#wt-add").addEventListener("click", () => addWatch());
    $("#wt-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") addWatch();
    });
    $("#wt-table").addEventListener("click", (e) => {
      const del = e.target.closest("[data-remove]");
      if (del) {
        e.stopPropagation();
        removeWatch(del.dataset.remove);
        return;
      }
      const row = e.target.closest("tr[data-code]");
      if (row) loadWatchDetail(row.dataset.code);
    });
  }

  async function addWatch() {
    const raw = ($("#wt-input").value || "").trim();
    if (!raw) return;
    try {
      const d = await (await fetch(`/api/watchlist/add?code=${encodeURIComponent(raw)}`)).json();
      if (!d.ok) {
        toast(d.error || "添加失败");
        return;
      }
      $("#wt-input").value = "";
      toast(`已添加 ${d.item.name || d.item.code}`);
      await loadWatch(true);
    } catch (err) {
      toast("添加失败：" + err.message);
    }
  }

  async function removeWatch(code) {
    try {
      await fetch(`/api/watchlist/remove?code=${encodeURIComponent(code)}`);
      if (wt.code === code) {
        wt.code = "";
        $("#wt-detail-wrap").hidden = true;
      }
      await loadWatch(true);
    } catch (_) {
      /* 忽略 */
    }
  }

  async function loadWatch(force) {
    if (wt.loading) return;
    if (wt.data && !force) {
      renderWatch(wt.data);
      return;
    }
    wt.loading = true;
    $("#wt-sub").textContent = "加载中…";
    try {
      const d = await (await fetch("/api/watchlist", { cache: "no-store" })).json();
      if (!d.ok) {
        $("#wt-sub").textContent = d.error || "加载失败";
        return;
      }
      wt.data = d;
      renderWatch(d);
    } catch (err) {
      $("#wt-sub").textContent = "加载失败：" + err.message;
    } finally {
      wt.loading = false;
    }
  }

  function fmtMoney(v) {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    const n = Number(v);
    if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
    if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
    return n.toFixed(0);
  }

  function renderWatch(d) {
    $("#wt-sub").textContent = `更新于 ${d.updated_at}`;
    $("#wt-count").textContent = `${d.count} 个标的`;
    const rows = d.items || [];
    if (!rows.length) {
      $("#wt-table").innerHTML = `<tr><td class="wt-empty">还没有自选标的，在上方输入代码添加</td></tr>`;
      return;
    }
    const head = `<thead><tr><th>名称</th><th>类型</th><th>最新价</th><th>涨跌幅</th><th>成交量</th><th>成交额</th><th>20日均净流入</th><th></th></tr></thead>`;
    const typeName = { stock: "股票", etf: "ETF", bond: "转债", option: "期权", index: "指数" };
    const body = rows.map((r) => {
      const pct = r.pct === null || r.pct === undefined ? "—" : `${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%`;
      const cls = r.pct > 0 ? "up" : r.pct < 0 ? "down" : "";
      const flowCls = r.flow_net > 0 ? "up" : r.flow_net < 0 ? "down" : "";
      const flow = r.flow_net === null || r.flow_net === undefined ? "—" : `${r.flow_net > 0 ? "+" : ""}${r.flow_net.toFixed(1)}%`;
      return `<tr data-code="${r.code}">
        <td>${r.name} <span class="muted">${r.code}</span></td>
        <td>${typeName[r.type] || r.type}</td>
        <td>${r.price === null ? "—" : r.price}</td>
        <td class="${cls}">${pct}</td>
        <td>${r.volume === null ? "—" : fmtMoney(r.volume * 100)}股</td>
        <td>${fmtMoney(r.amount)}</td>
        <td class="${flowCls}">${flow}</td>
        <td><button class="wt-del" data-remove="${r.code}" title="移除">×</button></td>
      </tr>`;
    }).join("");
    $("#wt-table").innerHTML = head + `<tbody>${body}</tbody>`;
  }

  async function loadWatchDetail(code) {
    wt.code = code;
    $("#wt-detail-wrap").hidden = false;
    $("#wt-detail-title").textContent = "分时与资金流";
    $("#wt-kpi").innerHTML = "";
    try {
      const d = await (await fetch(`/api/watchlist/detail?code=${encodeURIComponent(code)}`)).json();
      if (!d.ok) {
        $("#wt-detail-title").textContent = d.error || "无法获取该标的";
        $("#wt-chart").innerHTML = "";
        return;
      }
      renderWatchDetail(d);
    } catch (err) {
      $("#wt-detail-title").textContent = "加载失败：" + err.message;
    }
  }

  function renderWatchDetail(d) {
    $("#wt-detail-title").textContent = `${d.name}（${d.code}）分时与资金流`;
    $("#wt-detail-sub").textContent = d.updated_at || "";
    const f = d.flow_intraday || {};
    const fd = d.flow_daily || {};
    const kpi = (k, v, cls) => `<div class="wt-card"><span>${k}</span><b class="${cls || ""}">${v}</b></div>`;
    $("#wt-kpi").innerHTML = [
      kpi("最新价", d.quote.price, d.quote.pct >= 0 ? "up" : "down"),
      kpi("涨跌幅", `${d.quote.pct > 0 ? "+" : ""}${d.quote.pct}%`, d.quote.pct >= 0 ? "up" : "down"),
      kpi("今日流入", fmtMoney(f.inflow), "up"),
      kpi("今日流出", fmtMoney(f.outflow), "down"),
      kpi("净流入占比", `${(f.net_ratio || 0).toFixed(2)}%`, f.net_ratio >= 0 ? "up" : "down"),
      kpi("量比(5日)", d.volume_ratio === null ? "—" : d.volume_ratio),
      kpi("20日资金流", `${(fd.net_sum || 0).toFixed(1)}%`, fd.net_sum >= 0 ? "up" : "down"),
    ].join("");

    const el = $("#wt-chart");
    if (!el || !window.echarts) return;
    if (!wt.chart) wt.chart = echarts.init(el, null, { renderer: "canvas" });
    const pts = d.intraday || [];
    const times = pts.map((p) => p[0]);
    const prices = pts.map((p) => p[1]);
    const flowSeries = (f.series || []).map((x) => x[1]);
    const flowMap = new Map((f.series || []).map((x) => [x[0], x[1]]));
    const flow = times.map((t) => (flowMap.has(t) ? flowMap.get(t) : null));
    wt.chart.setOption({
      backgroundColor: "transparent",
      grid: { left: 58, right: 62, top: 24, bottom: 36 },
      tooltip: { trigger: "axis" },
      xAxis: {
        type: "category", data: times, boundaryGap: false,
        axisLabel: { color: "#8b95a5", fontSize: 10, interval: Math.max(0, Math.floor(times.length / 8)) },
        axisLine: { lineStyle: { color: "rgba(255,255,255,.12)" } },
      },
      yAxis: [
        { type: "value", scale: true, axisLabel: { color: "#8b95a5", fontSize: 10 }, splitLine: { lineStyle: { color: "rgba(255,255,255,.05)" } } },
        { type: "value", name: "累计资金流(亿)", nameTextStyle: { color: "#6b7280", fontSize: 10 }, axisLabel: { color: "#8b95a5", fontSize: 10 }, splitLine: { show: false } },
      ],
      series: [
        { name: "价格", type: "line", data: prices, showSymbol: false, lineStyle: { width: 1.4, color: "#5eead4" }, areaStyle: { opacity: 0.06, color: "#5eead4" } },
        { name: "累计资金流", type: "line", yAxisIndex: 1, data: flow, showSymbol: false, connectNulls: true, lineStyle: { width: 1.2, color: "#f6465d" } },
      ],
    }, true);
    wt.chart.resize();
  }


  /* ───────────────────────── 估值与相对价值 ───────────────────────── */
  const va = { data: null, erpChart: null, gsChart: null, bound: false, loading: false };

  function initValuation() {
    if (va.bound) return;
    va.bound = true;
    $("#va-reload").addEventListener("click", () => loadValuation(true));
  }

  async function loadValuation(force) {
    if (va.loading) return;
    if (va.data && !force) {
      renderValuation(va.data);
      return;
    }
    va.loading = true;
    $("#va-sub").textContent = "计算中…";
    try {
      const d = await (await fetch("/api/valuation", { cache: "no-store" })).json();
      if (!d.ok) {
        $("#va-sub").textContent = d.error || "计算失败";
        return;
      }
      va.data = d;
      renderValuation(d);
      loadIndexBands();
    } catch (err) {
      $("#va-sub").textContent = "计算失败：" + err.message;
    } finally {
      va.loading = false;
    }
  }


  async function loadIndexBands() {
    const box = $("#va-indices");
    if (!box) return;
    box.innerHTML = `<div class="va-idx-empty">计算中…</div>`;
    try {
      const d = await (await fetch("/api/valuation/indices", { cache: "no-store" })).json();
      if (!d.ok) {
        box.innerHTML = `<div class="va-idx-empty">${d.error || "暂无数据"}</div>`;
        return;
      }
      const zoneCls = { 低估: "low", 合理: "fair", 高估: "high" };
      box.innerHTML = (d.rows || []).map((r) => {
        const b = r.bands || {};
        const low = b.low || 0;
        const fair = b.fair || 0;
        const high = b.high || 0;
        const pe = r.pe;
        const span = Math.max(high - low, 0.01);
        const pos = pe ? Math.min(100, Math.max(0, ((pe - low) / span) * 100)) : 50;
        const fairPos = Math.min(100, Math.max(0, ((fair - low) / span) * 100));
        const cls = zoneCls[r.zone] || "fair";
        return `<div class="va-idx-row">
          <div class="va-idx-name">${r.name}<em>${r.samples} 只成分</em></div>
          <div class="va-idx-bar">
            <span class="seg low"></span>
            <span class="seg fair"></span>
            <span class="seg high"></span>
            <i class="fair-line" style="left:${fairPos}%"></i>
            <b class="dot ${cls}" style="left:${pos}%"></b>
          </div>
          <div class="va-idx-val">
            <b class="${cls}">${pe === null ? "—" : pe}</b>
            <span>低估 ${low} · 合理 ${fair} · 高估 ${high}</span>
          </div>
          <div class="va-idx-zone ${cls}">${r.zone || "—"}</div>
        </div>`;
      }).join("");
      $("#va-idx-sub").textContent = `更新于 ${d.updated_at}`;
    } catch (err) {
      box.innerHTML = `<div class="va-idx-empty">加载失败：${err.message}</div>`;
    }
  }

  function renderValuation(d) {
    $("#va-sub").textContent = `更新于 ${d.updated_at}`;
    const series = d.ey_history || [];
    const card = (k, v, sub, cls) =>
      `<div class="va-card"><span>${k}</span><b class="${cls || ""}">${v}</b>${sub ? `<em>${sub}</em>` : ""}</div>`;
    const pctText = d.pe_percentile === null || d.pe_percentile === undefined
      ? "积累中" : `${d.pe_percentile.toFixed(1)}% 分位`;
    const gsPct = d.gs_percentile === null || d.gs_percentile === undefined
      ? "—" : `${d.gs_percentile.toFixed(1)}% 分位`;
    $("#va-cards").innerHTML = [
      card("市场 PE（代理）", d.pe, `样本 ${d.samples} 只权重股`),
      card("PE 历史分位", d.pe_percentile === null ? "积累中" : `${d.pe_percentile}%`, pctText),
      card("盈利收益率", `${d.earnings_yield}%`, "1/PE"),
      card("中国 10Y", `${d.cn10y}%`, "国债收益率"),
      card("股债性价比", `${d.erp_cn}`, `= 盈利收益率 − 10Y`, d.erp_cn >= 0 ? "up" : "down"),
      card("金银比", d.gs_current, gsPct),
    ].join("");

    // 盈利收益率曲线
    const el1 = $("#va-erp");
    if (el1 && window.echarts) {
      if (!va.erpChart) va.erpChart = echarts.init(el1, null, { renderer: "canvas" });
      va.erpChart.setOption({
        backgroundColor: "transparent",
        grid: { left: 52, right: 18, top: 24, bottom: 34 },
        tooltip: { trigger: "axis", valueFormatter: (v) => v + "%" },
        xAxis: { type: "category", data: series.map((x) => x[0]), axisLabel: { color: "#8b95a5", fontSize: 10 }, axisLine: { lineStyle: { color: "rgba(255,255,255,.12)" } } },
        yAxis: { type: "value", name: "盈利收益率 %", nameTextStyle: { color: "#6b7280", fontSize: 10 }, axisLabel: { color: "#8b95a5", fontSize: 10 }, splitLine: { lineStyle: { color: "rgba(255,255,255,.05)" } } },
        series: [{ type: "line", data: series.map((x) => x[1]), showSymbol: false, lineStyle: { color: "#5eead4", width: 1.6 }, areaStyle: { opacity: 0.08, color: "#5eead4" } }],
      }, true);
      va.erpChart.resize();
    }
    $("#va-erp-sub").textContent = d.erp_cn === null ? "需要 10Y 收益率" : `当前 ${d.erp_cn}%`;
    $("#va-erp-tip").textContent = series.length >= 20
      ? "曲线为每日存档的盈利收益率（1/PE），与 10Y 国债收益率的差值即股债性价比。"
      : `盈利收益率序列正在积累（已 ${(d.ey_history || []).length} 个交易日），满 20 日后可看趋势。`;

    // 金银比
    const el2 = $("#va-gs");
    if (el2 && window.echarts) {
      if (!va.gsChart) va.gsChart = echarts.init(el2, null, { renderer: "canvas" });
      const gs = d.gold_silver || [];
      va.gsChart.setOption({
        backgroundColor: "transparent",
        grid: { left: 52, right: 18, top: 24, bottom: 34 },
        tooltip: { trigger: "axis" },
        xAxis: { type: "category", data: gs.map((x) => x[0]), axisLabel: { color: "#8b95a5", fontSize: 10, interval: Math.max(0, Math.floor(gs.length / 8)) }, axisLine: { lineStyle: { color: "rgba(255,255,255,.12)" } } },
        yAxis: { type: "value", scale: true, axisLabel: { color: "#8b95a5", fontSize: 10 }, splitLine: { lineStyle: { color: "rgba(255,255,255,.05)" } } },
        series: [{ type: "line", data: gs.map((x) => x[1]), showSymbol: false, lineStyle: { color: "#facc15", width: 1.6 } }],
      }, true);
      va.gsChart.resize();
    }
    $("#va-gs-sub").textContent = d.gs_current ? `当前 ${d.gs_current}` : "";
  }


  /* ───────────────────────── 资金榜（同花顺） ───────────────────────── */
  const fr = { order: "desc", bound: false, loading: false };

  function initFlowRank() {
    if (fr.bound) return;
    fr.bound = true;
    $("#fr-reload").addEventListener("click", () => loadFlowRank(true));
    $("#fr-order").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-order]");
      if (!b || b.dataset.order === fr.order) return;
      fr.order = b.dataset.order;
      $("#fr-order").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
      loadFlowRank(true);
    });
  }

  function fmtYi(v, unit = "亿") {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    const n = Number(v);
    const abs = Math.abs(n);
    let text;
    if (unit === "亿") text = (n / 1e8).toFixed(2);
    else text = n.toFixed(2);
    return `${n > 0 ? "+" : ""}${text} 亿`;
  }

  function fmtAmt(v) {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    const n = Number(v);
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(0) + " 万";
    return String(n);
  }

  async function loadFlowRank(force) {
    if (fr.loading) return;
    if (force === false) return;
    fr.loading = true;
    $("#fr-sub").textContent = "抓取中…";
    try {
      const [stock, ind] = await Promise.all([
        fetch(`/api/ths/flow?type=stock&order=${fr.order}`, { cache: "no-store" }).then((r) => r.json()),
        fetch(`/api/ths/flow?type=industry&order=${fr.order}`, { cache: "no-store" }).then((r) => r.json()),
      ]);
      renderThsStock(stock);
      renderThsInd(ind);
      $("#fr-sub").textContent = `更新于 ${stock.updated_at || ind.updated_at || "—"} · ${fr.order === "desc" ? "净流入榜首" : "净流出榜首"}`;
    } catch (err) {
      $("#fr-sub").textContent = "抓取失败：" + err.message;
    } finally {
      fr.loading = false;
    }
  }

  function renderThsStock(d) {
    const rows = d.rows || [];
    $("#fr-stock-sub").textContent = `${rows.length} 只`;
    if (!rows.length) {
      $("#fr-stock").innerHTML = `<tr><td class="fr-empty">${d.error || "暂无数据"}</td></tr>`;
      return;
    }
    const head = `<thead><tr><th>#</th><th>股票</th><th>最新价</th><th>涨跌幅</th><th>换手率</th><th>流入</th><th>流出</th><th>净额</th></tr></thead>`;
    const body = rows.map((r) => {
      const cls = r.net > 0 ? "up" : r.net < 0 ? "down" : "";
      const pcls = r.pct > 0 ? "up" : r.pct < 0 ? "down" : "";
      return `<tr data-code="${r.code}">
        <td>${r.rank}</td>
        <td>${r.name} <span class="muted">${r.code}</span></td>
        <td>${r.price === null ? "—" : r.price}</td>
        <td class="${pcls}">${r.pct === null ? "—" : (r.pct > 0 ? "+" : "") + r.pct.toFixed(2) + "%"}</td>
        <td>${r.turnover === null ? "—" : r.turnover.toFixed(2) + "%"}</td>
        <td>${fmtAmt(r.inflow)}</td>
        <td>${fmtAmt(r.outflow)}</td>
        <td class="${cls}"><b>${fmtAmt(r.net)}</b></td>
      </tr>`;
    }).join("");
    $("#fr-stock").innerHTML = head + `<tbody>${body}</tbody>`;
  }

  function renderThsInd(d) {
    const rows = (d.rows || []).slice(0, 30);
    $("#fr-ind-sub").textContent = `${(d.rows || []).length} 个行业`;
    if (!rows.length) {
      $("#fr-ind").innerHTML = `<tr><td class="fr-empty">${d.error || "暂无数据"}</td></tr>`;
      return;
    }
    const head = `<thead><tr><th>#</th><th>行业</th><th>涨跌幅</th><th>流入(亿)</th><th>流出(亿)</th><th>净额(亿)</th><th>家数</th><th>领涨股</th></tr></thead>`;
    const body = rows.map((r) => {
      const cls = r.net > 0 ? "up" : r.net < 0 ? "down" : "";
      const pcls = r.pct > 0 ? "up" : r.pct < 0 ? "down" : "";
      return `<tr>
        <td>${r.rank}</td>
        <td>${r.name}</td>
        <td class="${pcls}">${r.pct === null ? "—" : (r.pct > 0 ? "+" : "") + r.pct.toFixed(2) + "%"}</td>
        <td>${r.inflow === null ? "—" : r.inflow.toFixed(2)}</td>
        <td>${r.outflow === null ? "—" : r.outflow.toFixed(2)}</td>
        <td class="${cls}"><b>${r.net === null ? "—" : (r.net > 0 ? "+" : "") + r.net.toFixed(2)}</b></td>
        <td>${r.companies || "—"}</td>
        <td>${r.leader || "—"} <span class="muted">${r.leader_pct ? (r.leader_pct > 0 ? "+" : "") + r.leader_pct.toFixed(2) + "%" : ""}</span></td>
      </tr>`;
    }).join("");
    $("#fr-ind").innerHTML = head + `<tbody>${body}</tbody>`;
  }

  function switchView(name) {
    document.querySelectorAll("#view-tabs button").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === name);
    });
    $("#view-market").hidden = name !== "market";
    $("#view-sectors").hidden = name !== "sectors";
    $("#view-macro").hidden = name !== "macro";
    $("#view-bonds").hidden = name !== "bonds";
    $("#view-gold").hidden = name !== "gold";
    $("#view-analysis").hidden = name !== "analysis";
    try {
      const url = new URL(location.href);
      if (name !== "market") url.searchParams.set("view", name);
      else url.searchParams.delete("view");
      history.replaceState(null, "", url);
    } catch (_) {
      /* 忽略 */
    }
    if (name === "sectors") {
      initSectors();
      setTimeout(() => sec.chart && sec.chart.resize(), 60);
    } else if (name === "macro") {
      initMacro();
    } else if (name === "gold") {
      initGold();
      setTimeout(() => au.chart && au.chart.resize(), 80);
    } else if (name === "bonds") {
      initBonds();
      setTimeout(() => Object.values(bd.charts).forEach((c) => c.resize()), 80);
    } else if (name === "analysis") {
      initAnalysis();
      if (!an.chart) an.chart = echarts.init($("#an-chart"));
      if (typeof ResizeObserver !== "undefined" && !an.observer) {
        an.observer = new ResizeObserver(() => an.chart && an.chart.resize());
        an.observer.observe($("#an-chart"));
      }
      if (!an.data && an.ids.length >= 2) runAnalysis();
      setTimeout(() => {
        an.chart && an.chart.resize();
        an.scatter && an.scatter.resize();
      }, 60);
    } else if (state.chart) {
      state.chart.resize();
    }
    $("#view-report").hidden = name !== "report";
    $("#view-huijin").hidden = name !== "huijin";
    $("#view-watch").hidden = name !== "watch";
    $("#view-valuation").hidden = name !== "valuation";
    $("#view-flowrank").hidden = name !== "flowrank";
    if (name === "report") { initReport(); loadReport(); }
    else if (name === "huijin") { initHuijin(); loadHuijin(); loadHuijinEtf(); }
    else if (name === "watch") { initWatch(); loadWatch(); }
    else if (name === "valuation") { initValuation(); loadValuation(); }
    else if (name === "flowrank") { initFlowRank(); loadFlowRank(); }
  }

  /* ─────────────────────────── 行业热力图 ─────────────────────────── */
  const sec = { list: [], tree: [], node: "", keyword: "", sortAsc: false, chart: null, bound: false, board: null, market: "cn", expanded: new Set(), expanded2: new Set(), scheme: "sina" };

  function secColor(pct) {
    const p = Math.max(-6, Math.min(6, pct || 0));
    const t = Math.abs(p) / 6;
    const base = p >= 0 ? [229, 72, 93] : [26, 156, 110];
    const alpha = 0.35 + 0.5 * t;
    return `rgba(${base[0]},${base[1]},${base[2]},${alpha.toFixed(2)})`;
  }

  function initSectors() {
    try {
      sec.scheme = localStorage.getItem("mm.sectors.scheme") || "sina";
      if (sec.scheme === "gbt") sec.scheme = "sina";
    } catch (_) {
      sec.scheme = "sina";
    }
    const sbtns = document.querySelectorAll("#sec-scheme button");
    sbtns.forEach((b) => b.classList.toggle("active", b.dataset.scheme === sec.scheme));
    const dbtn = $("#sec-detail");
    if (dbtn) {
      dbtn.classList.toggle("active", sec.detail);
      dbtn.setAttribute("aria-pressed", sec.detail ? "true" : "false");
    }
    if (!sec.chart) {
      const el = $("#sec-chart");
      if (el && el.clientHeight > 10) sec.chart = echarts.init(el);
    }
    if (!sec.bound) {
      sec.bound = true;
      $("#sec-scheme").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-scheme]");
        if (!btn || btn.dataset.scheme === sec.scheme) return;
        sec.scheme = btn.dataset.scheme;
        try {
          localStorage.setItem("mm.sectors.scheme", sec.scheme);
        } catch (_) {
          /* 忽略 */
        }
        $("#sec-scheme").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
        sec.list = [];
        sec.tree = [];
        sec.node = "";
        sec.expanded = new Set();
        sec.expanded2 = new Set();
        closeStock();
        loadSectors();
      });
      $("#sec-market").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-market]");
        if (!btn || btn.dataset.market === sec.market) return;
        sec.market = btn.dataset.market;
        $("#sec-market").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
        sec.list = [];
        sec.tree = [];
        sec.expanded = new Set();
        sec.node = "";
        closeStock();
        loadSectors();
      });
      $("#sec-list").addEventListener("click", (e) => {
        const group = e.target.closest(".sec-group");
        if (group && group.dataset.group) {
          const key = group.dataset.group;
          if (e.target.closest(".sec-arrow[data-toggle]")) {
            if (sec.expanded.has(key)) sec.expanded.delete(key);
            else sec.expanded.add(key);
            renderSecList();
            return;
          }
          // 点门类名称：展开并显示该门类的热力图
          sec.expanded.add(key);
          if (key !== sec.node) selectIndustry(key);
          else renderSecList();
          return;
        }
        const sub = e.target.closest(".sec-arrow[data-sub]");
        if (sub) {
          const key = sub.dataset.sub;
          if (sec.expanded2.has(key)) sec.expanded2.delete(key);
          else sec.expanded2.add(key);
          renderSecList();
          return;
        }
        const item = e.target.closest(".sec-item");
        if (item && item.dataset.node && item.dataset.node !== sec.node) {
          selectIndustry(item.dataset.node);
        }
      });
      $("#sec-search").addEventListener("input", (e) => {
        sec.keyword = e.target.value.trim();
        renderSecList();
      });
      $("#sec-sort").addEventListener("click", () => {
        sec.sortAsc = !sec.sortAsc;
        $("#sec-sort").textContent = sec.sortAsc ? "按涨幅 ↑" : "按涨幅 ↓";
        renderSecList();
      });
    }
    if (!sec.list.length) loadSectors();
  }

  async function loadSectors() {
    $("#sec-list").innerHTML = `<div class="sec-empty">行业数据加载中…</div>`;
    try {
      const qs = new URLSearchParams({ market: sec.market });
      if (sec.market === "cn") {
        qs.set("scheme", sec.scheme);
      }
      const res = await fetch(`/api/sectors?${qs.toString()}`, { cache: "no-store" });
      const data = await res.json();
      if (data.error === "missing" || data.error === "empty" || data.error === "unfilled") {
        const path = data.path || "data/industry_map.csv";
        const cat = data.catalog_rows || 0;
        if (data.error === "unfilled" && cat) {
          $("#sec-list").innerHTML = `<div class="sec-empty">
            已读取官方行业目录（<b>${cat}</b> 个行业），但还没有股票归属<br/>
            <span class="muted">${path}</span><br/><br/>
            打开该文件，在每行 <code>code</code> 列填股票代码（一只一行，可复制），<br/>
            保存后刷新页面即可看到官方行业热力图。
          </div>`;
          $("#sec-sub").textContent = `官方分类：目录 ${cat} 个行业，待填写股票`;
        } else {
          $("#sec-list").innerHTML = `<div class="sec-empty">
            未找到自定义行业映射<br/>
            <span class="muted">${path}</span><br/><br/>
            ${cat ? `已检测到中证分类目录（${cat} 个行业）` : ""}<br/>
            运行 <code>python run.py csi-template</code> 生成待填模板。
          </div>`;
          $("#sec-sub").textContent = "自定义分类未配置";
        }
        if (sec.chart) sec.chart.clear();
        return;
      }
      sec.list = data.industries || [];
      sec.tree = data.tree || [];
      if (!sec.list.length && !sec.tree.length) {
        $("#sec-list").innerHTML = `<div class="sec-empty">暂无行业数据</div>`;
        return;
      }
      renderSecList();
      if (!sec.node) {
        const firstGroup = sec.tree[0];
        const preferred = firstGroup
          ? firstGroup.children[0]
          : sec.list.slice().sort((a, b) => b.count - a.count)[0];
        if (firstGroup) sec.expanded.add(firstGroup.node);
        if (preferred) selectIndustry(preferred.node);
      }
    } catch (err) {
      $("#sec-list").innerHTML = `<div class="sec-empty">加载失败：${err.message}</div>`;
    }
  }

  function secRow(item, cls, dataAttr) {
    const pct = item.pct >= 0 ? `+${item.pct.toFixed(2)}%` : `${item.pct.toFixed(2)}%`;
    return `<button class="${cls} ${item.node === sec.node ? "active" : ""}" ${dataAttr}="${item.node}">
      <span class="sec-name">${item.name}</span>
      <span class="sec-count">${item.count}</span>
      <span class="sec-pct ${item.pct >= 0 ? "up" : "down"}">${pct}</span>
    </button>`;
  }

  function renderSecList() {
    const kw = sec.keyword;

    // 美股或未取到树：平铺
    if (!sec.tree.length) {
      const rows = sec.list.filter((i) => !kw || i.name.includes(kw));
      rows.sort((a, b) => (sec.sortAsc ? a.pct - b.pct : b.pct - a.pct));
      $("#sec-list").innerHTML = rows.map((i) => secRow(i, "sec-item", "data-node")).join("");
      return;
    }

    let html = "";
    for (const g of sec.tree) {
      const kids = g.children.filter((c) => !kw || c.name.includes(kw) || g.name.includes(kw));
      if (!kids.length) continue;
      const open = kw ? true : sec.expanded.has(g.node);
      html += `<button class="sec-group ${open ? "open" : ""} ${g.node === sec.node ? "active" : ""}" data-group="${g.node}">
        <span class="sec-arrow" data-toggle="1">${open ? "▾" : "▸"}</span>
        <span class="sec-gname">${g.name}</span>
        <span class="sec-count">${g.count}</span>
        <span class="sec-pct ${g.pct >= 0 ? "up" : "down"}">${g.pct >= 0 ? "+" : ""}${g.pct.toFixed(2)}%</span>
      </button>`;
      if (open) {
        for (const c of kids) {
          const subs = c.children || [];
          const cOpen = sec.expanded2.has(c.node);
          const arrow = subs.length
            ? `<span class="sec-arrow" data-sub="${c.node}">${cOpen ? "▾" : "▸"}</span>`
            : `<span class="sec-arrow"></span>`;
          html += `<button class="sec-item sec-child ${c.node === sec.node ? "active" : ""}" data-node="${c.node}">
            ${arrow}
            <span class="sec-name">${c.name}</span>
            <span class="sec-count">${c.count}</span>
            <span class="sec-pct ${c.pct >= 0 ? "up" : "down"}">${c.pct >= 0 ? "+" : ""}${c.pct.toFixed(2)}%</span>
          </button>`;
          if (cOpen) {
            html += subs
              .map((x) => `<button class="sec-item sec-grandchild ${x.node === sec.node ? "active" : ""}" data-node="${x.node}">
                <span class="sec-arrow"></span>
                <span class="sec-name">${x.name}</span>
                <span class="sec-count">${x.count}</span>
                <span class="sec-pct ${x.pct >= 0 ? "up" : "down"}">${x.pct >= 0 ? "+" : ""}${x.pct.toFixed(2)}%</span>
              </button>`)
              .join("");
          }
        }
      }
    }
    $("#sec-list").innerHTML = html || `<div class="sec-empty">没有匹配的行业</div>`;
  }

  async function selectIndustry(node) {
    closeStock();
    sec.node = node;
    renderSecList();
    const info = sec.list.find((i) => i.node === node)
      || (sec.tree || []).find((g) => g.node === node);
    $("#sec-sub").textContent = `${info ? info.name : node} · 成分股加载中…`;
    try {
      const res = await fetch(`/api/sectors/board?node=${encodeURIComponent(node)}&limit=50&market=${sec.market}&scheme=${sec.scheme}`);
      sec.board = await res.json();
      renderTreemap(sec.board);
    } catch (err) {
      $("#sec-sub").textContent = "成分股加载失败：" + err.message;
    }
  }

  function renderTreemap(data) {
    const members = data.members || [];
    if (!sec.chart) sec.chart = echarts.init($("#sec-chart"));
    if (!members.length) {
      sec.chart.clear();
      $("#sec-sub").textContent = `${data.name || ""} 暂无成分股数据`;
      $("#sec-badges").innerHTML = "";
      return;
    }
    const total = members.reduce((a, m) => a + (m.mktcap || 0), 0);
    $("#sec-sub").textContent = secSubText(data);
    $("#sec-badges").innerHTML = [
      `<span class="chip">行业涨跌 <b class="${data.pct >= 0 ? "up" : "down"}">${data.pct >= 0 ? "+" : ""}${data.pct}%</b></span>`,
      sec.market === "us"
        ? `<span class="chip muted">美股 · 按 sector 分类</span>`
        : data.etf
          ? `<span class="chip">行业ETF ${data.etf.name} <b class="${data.etf.pct >= 0 ? "up" : "down"}">${data.etf.pct >= 0 ? "+" : ""}${data.etf.pct}%</b></span>`
          : `<span class="chip muted">未匹配到行业 ETF</span>`,
      `<span class="chip muted">点击方块可跳转行情</span>`,
    ].join("");

    sec.chart.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        tooltip: {
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          borderWidth: 1,
          padding: [8, 11],
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
          formatter: (p) => {
            const d = p.data || {};
            if (d.code == null) return "";
            const pct = d.pct == null ? "—" : `${d.pct >= 0 ? "+" : ""}${d.pct.toFixed(2)}%`;
            return `<div style="color:#8b95a9">${d.code}</div><b>${d.name}</b><br/>
              市值 ${secCapText(d.value)}<br/>
              <span style="color:${(d.pct || 0) >= 0 ? UP : DOWN}">${pct}</span>`;
          },
        },
        series: [
          {
            type: "treemap",
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: "100%",
            height: "100%",
            itemStyle: { borderColor: "#080c14", borderWidth: 1, gapWidth: 1 },
            label: {
              show: true,
              color: "#f2f6ff",
              fontSize: 11,
              lineHeight: 14,
              formatter: (p) =>
                p.data && p.data.pct != null
                  ? `${p.data.name}\n${p.data.pct >= 0 ? "+" : ""}${p.data.pct.toFixed(1)}%`
                  : p.name,
            },
            data: members.map((m) => ({
              name: m.name,
              value: Math.max(m.mktcap || 0, 1),
              pct: m.pct,
              code: m.code,
              itemStyle: { color: secColor(m.pct) },
            })),
          },
        ],
      },
      true
    );
    sec.chart.off("click");
    sec.chart.on("click", (params) => {
      const d = params.data || {};
      if (!d.code) return;
      openStock(String(d.code).toLowerCase(), d.name);
    });
  }

  /* ─────────────────────────── 个股详情弹窗 ─────────────────────────── */
  const stk = { charts: {}, bound: false };

  function stkChart(id) {
    if (!stk.charts[id]) {
      const el = $("#" + id);
      if (el) stk.charts[id] = echarts.init(el);
    }
    return stk.charts[id];
  }

  function secCapText(v) {
    if (sec.market === "us") return `$${(v / 1e12).toFixed(2)} 万亿`;
    return `${(v / 1e8).toFixed(0)} 亿`;
  }

  function secSubText(data) {
    if (!data) return "选择左侧行业";
    const rows = data.members || [];
    const total = rows.reduce((a, m) => a + (m.mktcap || 0), 0);
    return `${data.name} · 共 ${data.count} 只 · 前 ${rows.length} 只合计 ${secCapText(total)}`;
  }


  /* 左侧行业列表高度与右侧内容（热力图 / 个股面板）对齐 */
  function syncSecListHeight() {
    const list = $("#sec-list");
    if (!list) return;
    const panel = $("#stk-panel");
    const treemap = $("#sec-chart");
    const open = panel && !panel.hidden;
    const target = open ? panel.offsetHeight : (treemap && treemap.offsetHeight) || 620;
    list.style.maxHeight = Math.max(320, target) + "px";
  }

  function closeStock() {
    const panel = $("#stk-panel");
    const treemap = $("#sec-chart");
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    treemap.hidden = false;
    $("#sec-badges").hidden = false;
    $("#sec-sub").textContent = secSubText(sec.board);
    syncSecListHeight();
    if (sec.chart) setTimeout(() => sec.chart.resize(), 30);
  }

  async function openStock(code, name) {
    const panel = $("#stk-panel");
    const treemap = $("#sec-chart");
    if (!panel) return;
    treemap.hidden = true;
    $("#sec-badges").hidden = true;
    panel.hidden = false;
    if (!stk.bound) {
      stk.bound = true;
      $("#stk-back").addEventListener("click", closeStock);
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !panel.hidden) closeStock();
      });
    }
    $("#st-name").textContent = name || code;
    $("#st-code").textContent = code;
    $("#st-price").textContent = "…";
    $("#st-pct").textContent = "";
    $("#st-meta").textContent = "加载中…";
    $("#sec-sub").textContent = `${name || code} · ${code} · 点「返回板块」回到热力图`;
    Object.values(stk.charts).forEach((c) => c.resize());
    try {
      const res = await fetch(`/api/stock?code=${encodeURIComponent(code)}`, { cache: "no-store" });
      renderStock(await res.json(), name);
      requestAnimationFrame(() => {
        Object.values(stk.charts).forEach((c) => c.resize());
        syncSecListHeight();
      });
    } catch (err) {
      $("#st-meta").textContent = "加载失败：" + err.message;
    }
  }

  const STK_AXIS = {
    axisLine: { lineStyle: { color: "rgba(255,255,255,.10)" } },
    axisTick: { show: false },
    axisLabel: { color: "#5d6679", fontSize: 9.5, fontFamily: "JetBrains Mono, Consolas, monospace", hideOverlap: true },
    splitLine: { show: false },
  };

  function renderStock(data, fallbackName) {
    const q = data.quote || {};
    const price = q.price;
    const prev = q.prev_close;
    const pct = q.pct != null ? q.pct : price != null && prev ? (price / prev - 1) * 100 : null;
    $("#st-name").textContent = data.name && data.name !== data.code ? data.name : fallbackName || data.code;
    $("#st-code").textContent = data.code;
    $("#st-price").textContent = num(price, 2);
    const pctEl = $("#st-pct");
    pctEl.textContent = pct == null ? "—" : `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
    pctEl.style.color = pct == null ? "" : pct >= 0 ? UP : DOWN;
    $("#st-meta").textContent =
      `开 ${num(q.open, 2)} · 高 ${num(q.high, 2)} · 低 ${num(q.low, 2)} · 昨收 ${num(prev, 2)}` +
      (q.volume ? ` · 量 ${fmtVol(q.volume)}` : "") +
      (q.amount ? ` · 额 ${fmtVol(q.amount)}` : "");

    renderStockIntraday(data, prev);
    renderStockKline(data);
    renderStockFlow(data);
    linkStockZoom();
  }

  let stockZoomSync = false;

  /* 日线图与资金流图双向同步缩放（两者 x 轴都是同一段 250 个交易日） */
  function linkStockZoom() {
    const kline = stk.charts["st-kline"];
    const flow = stk.charts["st-flow"];
    if (!kline || !flow) return;
    const bind = (src, dst) => {
      src.off("datazoom");
      src.on("datazoom", () => {
        if (stockZoomSync) return;
        const opt = src.getOption();
        const dz = (opt.dataZoom && opt.dataZoom[0]) || {};
        if (dz.start == null || dz.end == null) return;
        stockZoomSync = true;
        dst.dispatchAction({ type: "dataZoom", start: dz.start, end: dz.end });
        stockZoomSync = false;
      });
    };
    bind(kline, flow);
    bind(flow, kline);
  }

  function renderStockIntraday(data, prev) {
    const chart = stkChart("st-intraday");
    if (!chart) return;
    const pts = (data.intraday && data.intraday.points) || [];
    if (!pts.length) {
      chart.clear();
      chart.setOption({
        title: { text: "暂无分时数据", left: "center", top: "middle", textStyle: { color: "#5d6679", fontSize: 12, fontWeight: "normal" } },
      }, true);
      return;
    }
    const times = pts.map((p) => p[0]);
    const prices = pts.map((p) => p[1]);
    const vols = pts.map((p) => p[2]);
    const up = prices[prices.length - 1] >= (prev || prices[0]);
    const color = up ? UP : DOWN;
    chart.setOption({
      animation: false,
      backgroundColor: "transparent",
      grid: [{ left: 8, right: 54, top: 12, height: "62%" }, { left: 8, right: 54, top: "76%", height: "16%" }],
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
      },
      xAxis: [
        { type: "category", data: times, boundaryGap: false, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, interval: Math.max(1, Math.floor(times.length / 6)) } },
        { type: "category", gridIndex: 1, data: times, boundaryGap: true, ...STK_AXIS, axisLabel: { show: false } },
      ],
      yAxis: [
        { type: "value", position: "right", scale: true, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => Number(v).toFixed(2) } },
        { type: "value", gridIndex: 1, scale: true, position: "right", splitNumber: 2, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => fmtVol(v) } },
      ],
      series: [
        {
          type: "line", data: prices, showSymbol: false,
          lineStyle: { width: 1.6, color }, itemStyle: { color },
          areaStyle: { color: up ? "rgba(255,84,104,.18)" : "rgba(25,196,138,.18)" },
          markLine: prev == null ? undefined : {
            silent: true, symbol: "none", label: { show: false },
            lineStyle: { color: "rgba(255,255,255,.2)", type: "dashed" },
            data: [{ yAxis: prev }],
          },
        },
        { type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: vols, itemStyle: { color: up ? "rgba(255,84,104,.45)" : "rgba(25,196,138,.45)" } },
      ],
    }, true);
  }

  function renderStockKline(data) {
    const chart = stkChart("st-kline");
    if (!chart) return;
    const bars = data.hist || [];
    if (!bars.length) {
      chart.clear();
      return;
    }
    const dates = bars.map((b) => b[0]);
    const ohlc = bars.map((b) => [b[1], b[4], b[3], b[2]]); // open, close, low, high
    const vols = bars.map((b) => b[5]);
    const ma20 = bars.map((_, i) => {
      const part = bars.slice(Math.max(0, i - 19), i + 1);
      return part.reduce((a, b) => a + b[4], 0) / part.length;
    });
    chart.setOption({
      animation: false,
      backgroundColor: "transparent",
      grid: [{ left: 8, right: 54, top: 12, height: "64%" }, { left: 8, right: 54, top: "78%", height: "14%" }],
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        formatter: (ps) => {
          const p = ps.find((x) => x.seriesType === "candlestick") || ps[0];
          if (!p) return "";
          const b = bars[p.dataIndex];
          return `<div style="color:#8b95a9;margin-bottom:3px">${b[0]}</div>
            开 ${num(b[1], 2)}　收 ${num(b[4], 2)}<br/>高 ${num(b[2], 2)}　低 ${num(b[3], 2)}<br/>量 ${fmtVol(b[5])}`;
        },
      },
      xAxis: [
        { type: "category", data: dates, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v.slice(2, 7), interval: Math.max(1, Math.floor(dates.length / 8)) } },
        { type: "category", gridIndex: 1, data: dates, ...STK_AXIS, axisLabel: { show: false } },
      ],
      yAxis: [
        { scale: true, position: "right", ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => Number(v).toFixed(2) } },
        { gridIndex: 1, scale: true, position: "right", splitNumber: 2, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => fmtVol(v) } },
      ],
      dataZoom: [{ type: "inside", start: 0, end: 100 }],
      series: [
        {
          type: "candlestick", data: ohlc,
          itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN },
        },
        { type: "line", data: ma20, showSymbol: false, lineStyle: { width: 1, color: "#7dd3fc" }, itemStyle: { color: "#7dd3fc" } },
        { type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: vols, itemStyle: { color: "rgba(140,160,190,.45)" } },
      ],
    }, true);
  }

  function renderStockFlow(data) {
    const chart = stkChart("st-flow");
    if (!chart) return;
    const rows = data.flow || [];
    if (!rows.length) {
      chart.clear();
      return;
    }
    const dates = rows.map((r) => r[0]);
    const net = rows.map((r) => r[3]);
    let acc = 0;
    const cum = net.map((v) => (acc += v));
    chart.setOption({
      animation: false,
      backgroundColor: "transparent",
      grid: { left: 8, right: 54, top: 12, bottom: 26 },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
      },
      dataZoom: [{ type: "inside", start: 0, end: 100 }],
      xAxis: [{ type: "category", data: dates, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v.slice(2, 7), interval: Math.max(1, Math.floor(dates.length / 8)) } }],
      yAxis: [
        { type: "value", min: -100, max: 100, position: "right", ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v + "%" } },
        { type: "value", position: "left", scale: true, ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v.toFixed(0) } },
      ],
      series: [
        {
          type: "bar",
          data: net.map((v) => ({ value: v, itemStyle: { color: v >= 0 ? "rgba(255,84,104,.7)" : "rgba(25,196,138,.7)" } })),
          barMaxWidth: 6,
        },
        { type: "line", data: cum, yAxisIndex: 1, showSymbol: false, lineStyle: { width: 1.5, color: "#5eead4" }, itemStyle: { color: "#5eead4" } },
      ],
    }, true);
  }


  /* ─────────────────────────── 全球宏观 ─────────────────────────── */
  const mac = { data: null, sortKey: "gdp", sortAsc: false, loading: false, bound: false };

  const fmtTrl = (v) => (v == null ? "—" : (v / 1e12).toFixed(2) + " 万亿");
  const fmtPct1 = (v) => (v == null ? "—" : v.toFixed(1) + "%");
  const fmtUsd = (v) => (v == null ? "—" : "$" + Math.round(v).toLocaleString("en-US"));
  const fmtPop = (v) => (v == null ? "—" : (v / 1e8).toFixed(2) + " 亿");

  function initMacro() {
    if (!mac.bound) {
      mac.bound = true;
      $("#macro-refresh").addEventListener("click", () => loadMacro(true));
      $("#macro-table").addEventListener("click", (e) => {
        const th = e.target.closest("th[data-key]");
        if (!th) return;
        const key = th.dataset.key;
        mac.sortAsc = mac.sortKey === key ? !mac.sortAsc : false;
        mac.sortKey = key;
        renderMacro();
      });
    }
    if (!mac.data) loadMacro();
  }

  async function loadMacro(force) {
    if (mac.loading) return;
    mac.loading = true;
    $("#macro-sub").textContent = "宏观数据加载中（世界银行年度数据，首次约 3~8 秒）…";
    try {
      const res = await fetch("/api/macro" + (force ? "?refresh=1" : ""), { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      mac.data = await res.json();
      renderMacro();
    } catch (err) {
      $("#macro-sub").textContent = "加载失败：" + err.message;
    } finally {
      mac.loading = false;
    }
  }

  function renderMacro() {
    const d = mac.data;
    if (!d || !d.rows) return;
    const rows = [...d.rows];
    const key = mac.sortKey;
    rows.sort((a, b) => {
      const av = a[key], bv = b[key];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return mac.sortAsc ? av - bv : bv - av;
    });
    const arrow = (k) => (mac.sortKey === k ? (mac.sortAsc ? " ↑" : " ↓") : "");
    const cols = [
      ["gdp", "GDP", "万亿"],
      ["gdp_yoy", "GDP 同比", "%"],
      ["gni", "GNI", "万亿"],
      ["gdp_pc", "人均 GDP", "美元"],
      ["unemployment", "失业率", "%"],
      ["debt", "政府债务/GDP", "%"],
      ["m2", "广义货币/GDP", "%"],
      ["cpi", "CPI 同比", "%"],
      ["rate", "政策利率", "%"],
    ];
    const head = `<thead><tr><th>#</th><th>经济体</th>${cols
      .map(([k, label]) => `<th data-key="${k}">${label}${arrow(k)}</th>`)
      .join("")}<th>数据年</th></tr></thead>`;
    const body = rows
      .map((r, i) => {
        const yoyClass = (r.gdp_yoy || 0) >= 0 ? "up" : "down";
        return `<tr>
          <td class="idx">${i + 1}</td>
          <td class="name">${r.name}</td>
          <td>${fmtTrl(r.gdp)}</td>
          <td class="${yoyClass}">${fmtPct1(r.gdp_yoy)}</td>
          <td>${fmtTrl(r.gni)}</td>
          <td>${fmtUsd(r.gdp_pc)}</td>
          <td>${fmtPct1(r.unemployment)}</td>
          <td title="${r.debt_source || ""}${r.debt_as_of ? " · " + r.debt_as_of : ""}">${fmtPct1(r.debt)}${r.debt_source && r.debt_source !== "世界银行" ? `<i class="src">${r.debt_source.indexOf("本地") === 0 ? "本" : "官"}</i>` : ""}</td>
          <td>${fmtPct1(r.m2)}</td>
          <td class="${(r.cpi || 0) >= 0 ? "up" : "down"}">${fmtPct1(r.cpi)}</td>
          <td>${r.rate == null ? "—" : r.rate.toFixed(2) + "%"}</td>
          <td class="idx">${(r.years && r.years.gdp) || "—"}</td>
        </tr>`;
      })
      .join("");
    $("#macro-table").innerHTML = head + `<tbody>${body}</tbody>`;
    $("#macro-sub").innerHTML =
      `更新于 ${d.updated_at} · 政策利率为手动维护参考值（${d.policy_as_of}）· 带「官」的债务数据来自该国官方统计源 · 来源：${srcLink("worldbank")}`;
  }


  /* ─────────────────────────── 债券市场 ─────────────────────────── */
  const bd = { data: null, charts: {}, bound: false, loading: false };

  function initBonds() {
    if (!bd.bound) {
      bd.bound = true;
      $("#bonds-refresh").addEventListener("click", () => loadBonds(true));
    }
    if (!bd.data) loadBonds();
  }

  async function loadBonds(force) {
    if (bd.loading) return;
    bd.loading = true;
    $("#bonds-sub").textContent = "加载中…";
    try {
      const res = await fetch("/api/bonds" + (force ? "?refresh=1" : ""), { cache: "no-store" });
      bd.data = await res.json();
      renderBonds();
    } catch (err) {
      $("#bonds-sub").textContent = "加载失败：" + err.message;
    } finally {
      bd.loading = false;
    }
  }

  function bondChart(id) {
    if (!bd.charts[id]) {
      const el = $("#" + id);
      if (el) bd.charts[id] = echarts.init(el);
    }
    return bd.charts[id];
  }

  function renderBonds() {
    const d = bd.data || {};
    const curves = d.curves || {};
    const terms = ["2Y", "5Y", "10Y", "30Y"];
    const curve = bondChart("bond-curve");
    if (curve) {
      const pick = (m) => {
        const rows = curves[m] || [];
        const map = new Map(rows.map((r) => [r.term, r.value]));
        return terms.map((t) => (map.has(t) ? map.get(t) : null));
      };
      curve.setOption({
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 44, right: 30, top: 34, bottom: 28 },
        legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 3, textStyle: { color: "#8b95a9", fontSize: 10.5 } },
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
          valueFormatter: (v) => (v == null ? "—" : v.toFixed(3) + "%"),
        },
        xAxis: { type: "category", data: terms, ...STK_AXIS },
        yAxis: {
          type: "value", scale: true, position: "right", ...STK_AXIS,
          axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v.toFixed(1) + "%" },
        },
        series: [
          { name: "中国国债", type: "line", data: pick("CN"), connectNulls: true, symbolSize: 7, lineStyle: { width: 2, color: "#ff5468" }, itemStyle: { color: "#ff5468" } },
          { name: "美国国债", type: "line", data: pick("US"), connectNulls: true, symbolSize: 7, lineStyle: { width: 2, color: "#7dd3fc" }, itemStyle: { color: "#7dd3fc" } },
        ],
      }, true);
    }

    const iss = d.issuance || {};
    const issue = bondChart("bond-issue");
    if (issue) {
      const colors = { Bill: "#f6c76b", Note: "#7dd3fc", Bond: "#a78bfa", TIPS: "#5eead4", FRN: "#f9a8d4" };
      issue.setOption({
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 44, right: 30, top: 34, bottom: 28 },
        legend: { top: 0, left: 0, itemWidth: 12, itemHeight: 8, textStyle: { color: "#8b95a9", fontSize: 10.5 } },
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(12,17,27,.96)",
          borderColor: "rgba(255,255,255,.09)",
          textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        },
        xAxis: { type: "category", data: iss.months || [], ...STK_AXIS },
        yAxis: { type: "value", position: "right", ...STK_AXIS, axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v.toFixed(0) } },
        series: (iss.types || []).map((t) => ({
          name: t,
          type: "bar",
          stack: "amt",
          data: (iss.series || {})[t] || [],
          itemStyle: { color: colors[t] || "#8b95a9" },
          barMaxWidth: 26,
        })),
      }, true);
    }

    const parts = [];
    const src = d.sources || {};
    if (curves.CN && curves.CN.length) {
      const c = curves.CN.find((p) => p.term === "10Y");
      if (c) parts.push(`中债 10Y ${c.value.toFixed(3)}%`);
    } else {
      parts.push("中债收益率暂缺");
    }
    if (curves.US && curves.US.length) {
      const c = curves.US.find((p) => p.term === "10Y");
      if (c) parts.push(`美债 10Y ${c.value.toFixed(3)}%`);
    } else {
      parts.push("⚠ 美债收益率暂缺（实时源不可用且无本地数据）");
    }
    parts.push(`数据: 中债 ${src.CN || "—"} / 美债 ${src.US || "—"}`);
    parts.push(`更新于 ${d.updated_at || "—"}`);
    parts.push("中债发行量暂无稳定免费源");
    parts.push(`来源：${srcLink("treasury")} 发行量 · ${srcLink("eastmoney")} / ${srcLink("cnbc")} 收益率`);
    $("#bonds-sub").innerHTML = parts.join(" · ");
  }


  /* ─────────────────────────── 央行黄金储备 ─────────────────────────── */
  const au = { data: null, chart: null, bound: false, loading: false };

  function initGold() {
    if (!au.bound) {
      au.bound = true;
      $("#gold-refresh").addEventListener("click", () => loadGold(true));
    }
    if (!au.data) loadGold();
    loadSpot();
    if (!au.timer) au.timer = setInterval(() => {
      if (!$("#view-gold").hidden && !document.hidden) loadSpot();
    }, 15000);
  }

  async function loadGold(force) {
    if (au.loading) return;
    au.loading = true;
    $("#gold-sub").textContent = "加载中（世界银行 + 金价换算，首次约 3~6 秒）…";
    try {
      const res = await fetch("/api/gold" + (force ? "?refresh=1" : ""), { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      au.data = await res.json();
      renderGold();
    } catch (err) {
      $("#gold-sub").textContent = "加载失败：" + err.message;
    } finally {
      au.loading = false;
    }
  }


  async function loadSpot() {
    try {
      const res = await fetch("/api/gold/spot", { cache: "no-store" });
      const d = await res.json();
      renderSpot(d);
    } catch (_) {
      /* 静默失败，保留上一次数据 */
    }
  }

  function renderSpot(d) {
    const items = d.items || [];
    if (!items.length) return;
    const premium = d.premium_pct;
    const premCls = premium == null ? "" : premium >= 0 ? "up" : "down";
    const cards = items
      .map((it) => {
        const cls = (it.pct || 0) >= 0 ? "up" : "down";
        const digits = it.digits || 2;
        return `<div class="spot-card">
          <div class="spot-name">${it.name}<span class="spot-mkt">${it.market}</span></div>
          <div class="spot-price">${it.price.toFixed(digits)}<span class="spot-unit">${it.unit}</span></div>
          <div class="spot-meta"><span class="${cls}">${it.pct == null ? "—" : (it.pct > 0 ? "+" : "") + it.pct.toFixed(2) + "%"}</span>
            <span class="spot-time">${it.time || ""}</span></div>
        </div>`;
      })
      .join("");
    const extra = `<div class="spot-card spot-premium">
        <div class="spot-name">内外价差<span class="spot-mkt">上海 vs 伦敦折人民币</span></div>
        <div class="spot-price ${premCls}">${premium == null ? "—" : (premium > 0 ? "+" : "") + premium.toFixed(2) + "%"}</div>
        <div class="spot-meta"><span class="spot-time">伦敦折 ${d.london_cny_per_gram || "—"} 元/克 · USDCNY ${d.usdcny || "—"}</span></div>
      </div>`;
    $("#spot-row").innerHTML = cards + extra;
  }

  function renderGold() {
    const d = au.data;
    if (!d || !d.rows) return;
    const rows = d.rows;

    $("#gold-chips").innerHTML = [
      `<span class="chip">统计年份 <b>${d.year || "—"}</b></span>`,
      `<span class="chip">合计 <b>${(d.total_tonnes || 0).toLocaleString("en-US")} 吨</b></span>`,
      `<span class="chip">增持 <b class="up">${d.buying} 国</b></span>`,
      `<span class="chip">减持 <b class="down">${d.selling} 国</b></span>`,
      `<span class="chip">净变化 <b class="${(d.net_change || 0) >= 0 ? "up" : "down"}">${(d.net_change > 0 ? "+" : "") + (d.net_change || 0)} 吨</b></span>`,
    ].join("");

    const head = `<thead><tr>
      <th>#</th><th>经济体</th><th>黄金储备</th><th>同比变化</th><th>变化率</th>
      <th>占外储</th><th>储备市值</th><th>行为</th><th>年份</th>
    </tr></thead>`;
    const body = rows
      .map((r, i) => {
        const chg = r.change;
        const cls = chg == null ? "" : chg > 0.5 ? "up" : chg < -0.5 ? "down" : "";
        const actionCls = r.action === "增持" ? "up" : r.action === "减持" ? "down" : "";
        return `<tr>
          <td class="idx">${i + 1}</td>
          <td class="name">${r.name}${r.local ? '<i class="src">本</i>' : ""}</td>
          <td title="${r.source || ""}${r.as_of ? " · " + r.as_of : ""}">${(r.tonnes || 0).toLocaleString("en-US")} 吨</td>
          <td class="${cls}">${chg == null ? "—" : (chg > 0 ? "+" : "") + chg.toFixed(1)}</td>
          <td class="${cls}">${r.change_pct == null ? "—" : (r.change_pct > 0 ? "+" : "") + r.change_pct.toFixed(2) + "%"}</td>
          <td>${r.share == null ? "—" : r.share.toFixed(1) + "%"}</td>
          <td>${r.usd == null ? "—" : (r.usd / 1e8).toFixed(1) + " 亿"}</td>
          <td class="${actionCls}">${r.action}</td>
          <td class="idx">${r.year}</td>
        </tr>`;
      })
      .join("");
    $("#gold-table").innerHTML = head + `<tbody>${body}</tbody>`;

    $("#gold-sub").innerHTML =
      `更新于 ${d.updated_at} · 带「本」为本地 CSV（${d.local_count || 0} 国）· 增持前列: ${(d.buyers || []).map((x) => `${x.name} +${x.change}t`).join("、") || "—"} · 来源：${srcLink("worldbank")} 储备 + ${srcLink("cme")} 金价`;

    if (!au.chart) {
      const el = $("#gold-chart");
      if (el) au.chart = echarts.init(el);
    }
    if (!au.chart) return;
    const movers = rows
      .filter((r) => r.change != null && Math.abs(r.change) > 0.5)
      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
      .slice(0, 12)
      .reverse();
    au.chart.setOption({
      animation: false,
      backgroundColor: "transparent",
      grid: { left: 70, right: 40, top: 16, bottom: 28 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: "rgba(12,17,27,.96)",
        borderColor: "rgba(255,255,255,.09)",
        textStyle: { color: "#dfe6f3", fontSize: 11, fontFamily: "JetBrains Mono, Consolas, monospace" },
        formatter: (ps) => `${ps[0].name}<br/>同比 ${ps[0].value > 0 ? "+" : ""}${ps[0].value} 吨`,
      },
      xAxis: {
        type: "value",
        ...STK_AXIS,
        axisLabel: { ...STK_AXIS.axisLabel, formatter: (v) => v + "t" },
        splitLine: SPLIT_LINE,
      },
      yAxis: { type: "category", data: movers.map((m) => m.name), ...STK_AXIS },
      series: [
        {
          type: "bar",
          data: movers.map((m) => ({
            value: m.change,
            itemStyle: { color: m.change >= 0 ? "rgba(255,84,104,.75)" : "rgba(25,196,138,.75)" },
          })),
          barMaxWidth: 16,
          label: {
            show: true,
            position: "right",
            color: "#8b95a9",
            fontSize: 10,
            formatter: (p) => (p.value > 0 ? "+" : "") + p.value + "t",
          },
        },
      ],
    }, true);
  }


  /* ─────────────────────────── 软件更新 ─────────────────────────── */
  const upd = { timer: null };

  function initUpdate() {
    const btn = $("#btn-update");
    if (!btn) return;
    btn.addEventListener("click", openUpdate);
    const manualBtn = $("#btn-manual");
    if (manualBtn) {
      manualBtn.addEventListener("click", () => window.open("/api/manual", "_blank"));
    }
    $("#up-close").addEventListener("click", () => { $("#update-modal").hidden = true; });
    $("#update-modal").addEventListener("click", (e) => {
      if (e.target.dataset.close) $("#update-modal").hidden = true;
    });
    $("#up-download").addEventListener("click", startUpdate);
    $("#up-reveal").addEventListener("click", async () => {
      try {
        const r = await (await fetch("/api/update/reveal")).json();
        $("#up-body").textContent = r.ok
          ? `已在资源管理器中选中安装包：${r.path}\n双击它即可手动安装（安装时程序会自动关闭）。`
          : `打开失败：${r.error || ""}`;
      } catch (err) {
        $("#up-body").textContent = "打开失败：" + err.message;
      }
    });
  }

  async function openUpdate() {
    $("#update-modal").hidden = false;
    $("#up-body").textContent = "正在检查远端版本…";
    $("#up-download").hidden = true;
    $("#up-progress").hidden = true;
    $("#up-bar").style.width = "0%";
    try {
      const res = await fetch("/api/update/check", { cache: "no-store" });
      renderUpdate(await res.json());
    } catch (err) {
      $("#up-body").textContent = "检查失败：" + err.message;
    }
  }

  function renderUpdate(d) {
    const local = d.local || {};
    const mode = local.mode === "exe" ? "安装版" : "源码版";
    $("#up-local").textContent =
      `当前 ${local.version || ""} · ${local.sha || "未知"}${local.built_at ? " · " + local.built_at : ""} · ${mode}`;
    if (!d.ok) {
      $("#up-body").textContent = "无法连接 GitHub：" + (d.error || "");
      return;
    }
    if (d.up_to_date) {
      $("#up-body").innerHTML =
        `已是最新版本 <b>${d.latest_sha}</b>` +
        `<br/><span class="muted">${d.latest_date || ""} ${d.latest_message || ""}</span>`;
      return;
    }
    $("#up-body").innerHTML =
      `发现新版本 <b>${d.latest_sha}</b>` +
      `<br/><span class="muted">${d.latest_date || ""} ${d.latest_message || ""}</span><br/>` +
      `当前 ${local.sha || "未知"} → 最新 ${d.latest_sha}` +
      (local.mode === "source" ? "<br/><span class=\"muted\">源码模式将执行 git pull</span>" : "");
    $("#up-download").hidden = false;
  }

  async function startUpdate() {
    $("#up-download").hidden = true;
    $("#up-progress").hidden = false;
    $("#up-body").textContent = "正在启动下载…";
    try {
      await fetch("/api/update/start", { cache: "no-store" });
    } catch (err) {
      $("#up-body").textContent = "启动下载失败：" + err.message;
      $("#up-download").hidden = false;
      return;
    }
    if (upd.timer) clearInterval(upd.timer);
    upd.timer = setInterval(async () => {
      let s;
      try {
        s = await (await fetch("/api/update/status", { cache: "no-store" })).json();
      } catch (_) {
        return;
      }
      const pct = s.total ? Math.min(100, Math.round((s.received / s.total) * 100)) : 0;
      $("#up-bar").style.width = pct + "%";
      if (s.error) {
        clearInterval(upd.timer);
        $("#up-body").textContent = "下载失败：" + s.error;
        $("#up-download").hidden = false;
        return;
      }
      if (s.done) {
        clearInterval(upd.timer);
        $("#up-body").textContent = "下载完成，正在启动安装程序…（若 10 秒后窗口未自动关闭，点「打开安装包」手动安装）";
        $("#up-reveal").hidden = false;
        applyUpdate();
        return;
      }
      const mb = (s.received / 1048576).toFixed(1);
      const via = s.mirror ? ` · ${s.mirror}` : "";
      $("#up-body").textContent = `下载中 ${pct}%（${mb} MB）${via}`;
    }, 700);
  }

  async function applyUpdate() {
    try {
      const r = await (await fetch("/api/update/apply", { cache: "no-store" })).json();
      if (r.ok) {
        $("#up-body").textContent = r.mode === "source"
          ? "已拉取最新代码，请重启程序生效。"
          : "安装程序已启动，本窗口稍后会自动关闭并重新打开。";
      } else {
        $("#up-body").textContent = "启动安装失败：" + (r.error || "") + "\n可点「打开安装包」手动运行。";
        $("#up-download").hidden = false;
        $("#up-reveal").hidden = false;
      }
    } catch (err) {
      $("#up-body").textContent = "启动安装失败：" + err.message;
    }
  }


  /* ───────────────────── LightGBM 概率预测 ───────────────────── */
  const ml = { chart: null, bound: false, loading: false };


  function mlWindowHint(days) {
    const weeks = days / 5;
    const months = days / 21;
    const fmt = (v) => String(Number(v.toFixed(v >= 10 ? 0 : 1)));
    const w = weeks >= 1 ? `≈ ${fmt(weeks)} 周` : "";
    const m = months >= 1.2 ? ` · ${fmt(months)} 个月` : "";
    return `${days} 个交易日 ${w}${m}`.trim();
  }

  function mlBucketSign(label) {
    const nums = (label.match(/-?\d+(\.\d+)?/g) || []).map(Number);
    if (!nums.length) return 0;
    if (nums.every((n) => n < 0)) return -1;
    if (nums.every((n) => n >= 0)) return 1;
    return 0;
  }

  function initMl() {
    const btn = $("#ml-run");
    if (!btn) return;
    if (!ml.bound) {
      ml.bound = true;
      btn.addEventListener("click", runMl);
      $("#ml-window").addEventListener("keydown", (e) => {
        if (e.key === "Enter") runMl();
      });
    }
    const win = $("#ml-window");
    if (win) {
      win.addEventListener("input", () => {
        const v = Math.max(5, Math.min(120, parseInt(win.value, 10) || 20));
        $("#ml-window-hint").textContent = mlWindowHint(v);
      });
      $("#ml-window-hint").textContent = mlWindowHint(parseInt(win.value, 10) || 20);
    }
    updateMlTarget();
  }

  function updateMlTarget() {
    const el = $("#ml-target");
    if (!el) return;
    const ids = (an.ids || []).filter(Boolean);
    if (!ids.length) {
      el.textContent = "未选择";
      el.title = "";
      return;
    }
    el.textContent = `${anName(ids[0])}（${ids[0]}）· 特征 ${Math.max(0, ids.length - 1)} 个`;
    el.title = ids.join(", ");
  }

  async function runMl() {
    if (ml.loading) return;
    const ids = (an.ids || []).filter(Boolean).slice(0, 8);
    if (ids.length < 2) {
      $("#ml-meta").textContent = "至少选 2 个指标：第一个作为预测目标，其余作为输入。";
      return;
    }
    const window = Math.max(5, Math.min(120, parseInt($("#ml-window").value, 10) || 20));
    const buckets = parseInt($("#ml-buckets").value, 10) || 6;
    ml.loading = true;
    $("#ml-meta").textContent = "正在训练模型…（首次约 1-3 秒）";
    try {
      const url = `/api/mlsignal?assets=${encodeURIComponent(ids.join(","))}&window=${window}&buckets=${buckets}`;
      const d = await (await fetch(url, { cache: "no-store" })).json();
      if (!d.ok) {
        $("#ml-meta").textContent = d.error || "预测失败";
        return;
      }
      renderMl(d);
    } catch (err) {
      $("#ml-meta").textContent = "预测失败：" + err.message;
    } finally {
      ml.loading = false;
    }
  }

  function renderMl(d) {
    const el = $("#ml-chart");
    if (!el || !window.echarts) return;
    if (!ml.chart) ml.chart = echarts.init(el, null, { renderer: "canvas" });
    const labels = d.labels || [];
    const probs = d.probs || [];
    const maxIdx = probs.indexOf(Math.max(...probs));
    const UP = "#f6465d";
    const DOWN = "#2ebd85";
    const MID = "#8b95a5";
    const data = probs.map((v, i) => {
      const sign = mlBucketSign(labels[i] || "");
      const base = sign > 0 ? UP : sign < 0 ? DOWN : MID;
      return {
        value: v,
        itemStyle: {
          color: i === maxIdx ? base : `${base}59`,
          borderColor: base,
          borderWidth: i === maxIdx ? 0 : 1,
          borderRadius: [4, 4, 0, 0],
        },
      };
    });
    ml.chart.setOption({
      backgroundColor: "transparent",
      grid: { left: 46, right: 18, top: 28, bottom: 34 },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: "rgba(255,255,255,.12)" } },
        axisTick: { show: false },
        axisLabel: {
          color: "#9aa4b2",
          fontSize: 11,
          interval: 0,
          rotate: labels.length > 6 ? 18 : 0,
          formatter: (v) => (mlBucketSign(v) > 0 ? `↑ ${v}` : mlBucketSign(v) < 0 ? `↓ ${v}` : v),
        },
      },
      yAxis: {
        type: "value",
        name: "概率（%）",
        nameTextStyle: { color: "#6b7280", fontSize: 10, padding: [0, 0, 0, -10] },
        max: Math.min(100, Math.ceil(Math.max(...probs, 10) / 10) * 10 + 5),
        splitLine: { lineStyle: { color: "rgba(255,255,255,.06)" } },
        axisLabel: { color: "#8b95a5", fontSize: 10, formatter: "{value}%" },
      },
      tooltip: {
        trigger: "axis",
        formatter: (items) => {
          const it = items[0];
          return `${it.name}<br/>概率 <b>${it.value}%</b>`;
        },
      },
      series: [{
        type: "bar",
        data,
        barWidth: "54%",
        label: { show: true, position: "top", color: "#c7d2e0", fontSize: 11, formatter: "{c}%" },
      }],
    }, true);
    ml.chart.resize();

    const isLgb = d.engine === "lightgbm";
    const engineChip = isLgb
      ? `<span class="chip ok">LightGBM ${d.engine_error ? "" : ""}</span>`
      : `<span class="chip warn" title="${d.engine_error || ""}">内置逻辑回归</span>`;
    const reason = !isLgb && d.engine_error
      ? `<br/><span class="muted">LightGBM 未加载：${d.engine_error}</span>` : "";
    const delta = (d.accuracy - d.baseline).toFixed(1);
    const deltaCls = d.accuracy >= d.baseline ? "up" : "down";
    const top = (d.importance || []).slice(0, 5).map((x) => `${x.name}（${x.gain}%）`).join("、");
    const months = (d.samples / 21).toFixed(0);

    $("#ml-meta").innerHTML =
      `${engineChip} ` +
      `<span class="muted">样本 <b>${d.samples}</b> 个交易日（约 ${months} 个月，${d.from} ~ ${d.to}）· ` +
      `训练 ${d.train} / 测试 ${d.test} · 特征 ${d.features} 个（${d.assets.length} 个指标 × 窗口 ${d.window}）</span>` +
      `<br/><span class="muted">测试集准确率 <b>${d.accuracy}%</b>，多数类基线 ${d.baseline}%，` +
      `高出 <b class="${deltaCls}">${delta} 个百分点</b>；概率已按训练集分布做 25% 收缩。</span>` +
      (top ? `<br/><span class="muted">贡献最大的特征：${top}</span>` : "") +
      reason;
    $("#ml-sub").textContent = `预测 ${anName(d.target)} 下一期涨跌区间`;
  }

  function bindAnalysis() {
    document.querySelectorAll("#view-tabs button").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    $("#asset-list").addEventListener("change", (e) => {
      const row = e.target.closest(".pick-row");
      if (row) toggleAsset(row.dataset.id);
    });
    $("#picked-chips").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-remove]");
      if (btn) toggleAsset(btn.dataset.remove);
    });
    $("#asset-search").addEventListener("input", (e) => buildPickList(e.target.value));
    $("#window-seg").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-window]");
      if (!btn) return;
      an.window = Number(btn.dataset.window);
      $("#window-seg").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
      scheduleAnalysis();
    });
    $("#analysis-range").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-range]");
      if (!btn) return;
      an.range = btn.dataset.range;
      $("#analysis-range").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
      scheduleAnalysis();
    });
    $("#btn-an-reload").addEventListener("click", () => {
      an.data = null;
      runAnalysis();
    });
    $("#btn-weights").addEventListener("click", () => {
      const panel = $("#weight-panel");
      panel.hidden = !panel.hidden;
      $("#btn-weights").setAttribute("aria-expanded", String(!panel.hidden));
      $("#btn-weights").classList.toggle("active", !panel.hidden);
      if (!panel.hidden && !panel.children.length) buildWeightPanel();
    });
    $("#btn-weights-reset").addEventListener("click", () => {
      an.weights = { ...AN_DEFAULT_WEIGHTS };
      buildWeightPanel();
      saveAnWeights();
      scheduleAnalysis();
    });
    $("#weight-panel").addEventListener("input", (e) => {
      const row = e.target.closest(".wp-row");
      if (!row) return;
      an.weights[row.dataset.key] = Number(e.target.value) / 100;
      updateWeightHint();
      saveAnWeights();
      scheduleAnalysis();
    });
    window.addEventListener("resize", () => {
      if ($("#view-analysis").hidden) return;
      an.chart && an.chart.resize();
      an.scatter && an.scatter.resize();
    });
  }

  /* ─────────────────────────── 启动 ───────────────────────────── */
  function bind() {
    $("#btn-refresh").addEventListener("click", manualRefresh);
    $("#btn-download").addEventListener("click", startDownload);
    $("#btn-download-one").addEventListener("click", startDownload);
    $("#btn-csv").addEventListener("click", () => {
      window.open(`/api/export?id=${encodeURIComponent(state.selected)}&interval=day`, "_blank");
    });
    $("#interval").addEventListener("change", (e) => {
      state.intervalMs = Number(e.target.value);
      schedule();
      toast(state.intervalMs ? `刷新频率 ${state.intervalMs / 1000}s` : "已暂停自动刷新");
    });
    $("#ranges").addEventListener("click", (e) => {
      const modeBtn = e.target.closest("button[data-mode]");
      const rangeBtn = e.target.closest("button[data-range]");
      if (!modeBtn && !rangeBtn) return;
      if (modeBtn) {
        state.mode = modeBtn.dataset.mode;
      } else {
        state.mode = "kline";
        state.range = rangeBtn.dataset.range;
      }
      const target = modeBtn || rangeBtn;
      $("#ranges").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === target));
      state.chartKey = "";
      loadChart(true);
    });
    $("#search").addEventListener("input", (e) => applySearch(e.target.value));

    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && document.activeElement !== $("#search")) {
        e.preventDefault();
        $("#search").focus();
      } else if (e.key === "r" && !e.ctrlKey && !e.metaKey && document.activeElement.tagName !== "INPUT") {
        manualRefresh();
      } else if (e.key === "Escape") {
        $("#search").value = "";
        applySearch("");
        $("#search").blur();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.intervalMs) {
        clearTimeout(state.timer);
        fetchOverview();
      }
    });
  }

  function boot() {
    bind();
    bindAnalysis();
    initUpdate();
    initMl();
    // 心跳：桌面版据此判断窗口是否还开着（浏览器启动进程会立刻退出，不能当窗口生命周期用）
    const ping = () => fetch("/api/ping", { cache: "no-store" }).catch(() => {});
    ping();
    setInterval(ping, 5000);
    // 关闭窗口时主动告知服务端，桌面版可立即退出（不必等心跳超时）
    window.addEventListener("beforeunload", () => {
      try {
        navigator.sendBeacon("/api/bye");
      } catch (_) {
        /* 忽略 */
      }
    });
    const hash = decodeURIComponent((location.hash || "").slice(1));
    if (hash) state.selected = hash;
    tickClock();
    setInterval(tickClock, 1000);
    initChart();
    renderFooterSources();
    fetchOverview().then(() => loadChart(true));
    fetchMarketFlow();
    window.addEventListener("hashchange", () => {
      const id = decodeURIComponent(location.hash.slice(1));
      if (id && id !== state.selected) selectAsset(id, { scroll: false });
    });
    try {
      const params = new URLSearchParams(location.search);
      if (params.get("view") === "analysis") switchView("analysis");
      if (params.get("view") === "sectors") switchView("sectors");
      if (params.get("view") === "macro") switchView("macro");
      if (params.get("view") === "bonds") switchView("bonds");
      if (params.get("view") === "gold") switchView("gold");
      const modeParam = params.get("mode");
      if (modeParam === "intraday" || modeParam === "flow") {
        state.mode = modeParam;
        const btn = document.querySelector(`#ranges button[data-mode="${modeParam}"]`);
        if (btn) {
          $("#ranges").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
        }
      }
    } catch (_) {
      /* 忽略 */
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
