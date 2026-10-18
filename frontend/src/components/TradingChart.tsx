"use client";

import { useEffect, useRef } from "react";
import {
  createChart,
  IChartApi,
  ISeriesApi,
  AreaSeries,
  AreaData,
  TickMarkType,
  Time,
} from "lightweight-charts";
import { formatUsd } from "@/lib/data";

/** The chart's two directions, matching `--buy` and `--sell` in the theme. */
const UP = "#35D07F";
const DOWN = "#FF5C5C";

/**
 * The widest a single bar may be drawn.
 *
 * `fitContent()` divides the canvas by the number of points, so a coin with two
 * or three buckets ended up with a few enormous cells and the line dragged
 * across the full width: the chart read as stretched rather than loaded. Fitting
 * the width is still right, it just needs a ceiling.
 */
const MAX_BAR_SPACING = 28;
/** The tightest a bar may be drawn, so a busy coin stays readable and scrolls. */
const MIN_BAR_SPACING = 4;

/** Line and fill for a direction, so an up chart reads green and a down red. */
function seriesColors(up: boolean) {
  return up
    ? { lineColor: UP, topColor: "rgba(53,208,127,0.26)", bottomColor: "rgba(53,208,127,0.02)" }
    : { lineColor: DOWN, topColor: "rgba(255,92,92,0.24)", bottomColor: "rgba(255,92,92,0.02)" };
}

/** The theme's colour roles, read at paint time so a theme switch lands on the
 *  next refresh instead of needing a reload. */
function themeColors() {
  const isDark =
    document.documentElement.getAttribute("data-theme") !== "light";
  return {
    textColor: isDark ? "#94a3b8" : "#475569",
    gridColor: isDark ? "#1e293b" : "#e2e8f0",
    border: isDark ? "#1e293b" : "#e2e8f0",
  };
}

/** Two digits, so every label is the same width and reads the same everywhere. */
function pad2(n: number) {
  return String(n).padStart(2, "0");
}

/** Month names spelled in English, never taken from the browser's locale. */
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/**
 * Time-axis labels, written here instead of left to the library's default.
 *
 * The default printed a bare day number at a day boundary ("16"), so an axis
 * reading 16:25, 16:29, 16, 03:43 held one label that looked like an hour and was
 * not, with nothing to tell it apart from the others; it also took the month name
 * from the viewer's locale, so one chart spelled a month differently per browser.
 *
 * These labels are UTC without exception, matching the buckets the series is
 * built from (unix seconds floored to the timeframe) and the UTC stamps the
 * indexer sends. A viewer's offset never reaches a label. Inside a day the label
 * is HH:MM, a day boundary is DD/MM, and month and year appear only when the
 * visible window is wide enough to need them.
 */
function tickLabel(time: Time, type: TickMarkType): string | null {
  if (typeof time !== "number") return null; // the series never uses business days
  const d = new Date(time * 1000);
  switch (type) {
    case TickMarkType.TimeWithSeconds:
      return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
    case TickMarkType.Time:
      return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    case TickMarkType.DayOfMonth:
      return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}`;
    case TickMarkType.Month:
      return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    case TickMarkType.Year:
      return String(d.getUTCFullYear());
    default:
      return null;
  }
}

/**
 * The crosshair's time label, in the same UTC terms as the axis: a date and a
 * time on one line, so pointing at a candle answers "when" without arithmetic.
 */
function crosshairTime(time: Time): string {
  if (typeof time !== "number") return String(time);
  const d = new Date(time * 1000);
  return (
    `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`
  );
}

/** One point of the market-cap series: unix seconds → market-cap value. */
export interface MarketPointInput {
  /** Unix seconds, bucketed to the selected timeframe. */
  time: number;
  /** Market cap in whole quote units. */
  value: number;
}

interface ChartProps {
  data: MarketPointInput[];
  height?: number;
  /**
   * Identifies what the series is OF — the coin plus the timeframe. The view is
   * fitted to the data only when this changes, so a background refresh of the
   * same coin never throws away the zoom and pan the reader set by hand.
   */
  resetKey?: string;
}

/**
 * Market-cap line chart. Renders whatever series it is given — callers pass a
 * real series rebuilt from the coin's trades and show an empty state when there
 * are none. Kept deliberately presentational.
 *
 * The chart object itself lives for as long as the component does: new data is
 * pushed into the existing series. It used to be built inside an effect keyed
 * on the data, so every 30s background refresh tore the chart down, rebuilt it
 * and re-fitted the view — the reader's zoom was reset under them each time and
 * the canvas flickered.
 */
export default function TradingChart({ data, height = 300, resetKey }: ChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area"> | null>(null);
  /** The resetKey the current view was fitted for, or null before the first fit. */
  const fittedRef = useRef<string | null>(null);
  /**
   * True once the reader has panned or zoomed, and false again when the coin or
   * the timeframe changes.
   *
   * This is set by real input events on the canvas. It used to be inferred by
   * comparing the visible range with the range this component last wrote, and
   * the library's own shift when a longer series arrives read as a reader's
   * move: the view then stopped following the coin, and the newest points
   * landed outside it until somebody dragged the chart back.
   */
  const readerMovedRef = useRef(false);

  // Built once. Everything that changes is applied to this one instance below.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const c = themeColors();
    const chart = createChart(el, {
      layout: {
        background: { color: "transparent" },
        textColor: c.textColor,
        fontSize: 11,
      },
      grid: {
        vertLines: { color: c.gridColor },
        horzLines: { color: c.gridColor },
      },
      width: el.clientWidth || 300,
      height,
      // Times are UTC, and labelled by us: the locale is pinned to English so a
      // month name can never arrive in the viewer's language, and both the axis
      // and the crosshair read the same way.
      localization: {
        locale: "en-GB",
        timeFormatter: crosshairTime,
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: tickLabel,
      },
      rightPriceScale: { borderColor: c.border },
    });

    seriesRef.current = chart.addSeries(AreaSeries, {
      // Direction of the series decides the colour: up over the visible window
      // is the buy green, down is the sell red. Same two colours the trade
      // buttons and the trade rows use, so the chart agrees with the rest of
      // the page instead of always reading as a rise.
      ...seriesColors(true),
      lineWidth: 2,
      // Values arrive already in USD; format the axis and crosshair labels the
      // same way the stat cards do, so the number reads as dollars everywhere.
      priceFormat: {
        type: "custom",
        formatter: (price: number) => formatUsd(price),
        minMove: 0.01,
      },
    });
    chartRef.current = chart;

    const onResize = () => {
      if (containerRef.current) {
        chart.applyOptions({ width: containerRef.current.clientWidth });
      }
    };
    window.addEventListener("resize", onResize);

    // Pan and zoom, detected as the input they are.
    const markMoved = () => {
      readerMovedRef.current = true;
    };
    el.addEventListener("wheel", markMoved, { passive: true });
    el.addEventListener("pointerdown", markMoved);
    el.addEventListener("touchstart", markMoved, { passive: true });

    return () => {
      window.removeEventListener("resize", onResize);
      el.removeEventListener("wheel", markMoved);
      el.removeEventListener("pointerdown", markMoved);
      el.removeEventListener("touchstart", markMoved);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Height and theme changes are applied, never rebuilt. */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const c = themeColors();
    chart.applyOptions({
      height,
      layout: {
        background: { color: "transparent" },
        textColor: c.textColor,
        fontSize: 11,
      },
      grid: {
        vertLines: { color: c.gridColor },
        horzLines: { color: c.gridColor },
      },
      rightPriceScale: { borderColor: c.border },
    });
  }, [height]);

  /** New data paints into the series that is already on screen. */
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;

    // A chart built while the column had no width (a hidden tab, a slow layout)
    // would stay zero-width, so take the width again on every paint.
    if (containerRef.current && containerRef.current.clientWidth > 0) {
      chart.applyOptions({ width: containerRef.current.clientWidth });
    }

    // Up when the last point is at or above the first one in view.
    const up =
      data.length < 2 || data[data.length - 1].value >= data[0].value;
    series.applyOptions(seriesColors(up));
    series.setData(
      data.map(
        (p) => ({ time: p.time as Time, value: p.value }) as AreaData<Time>
      )
    );

    // Fit the view once per series, then keep following the coin until the
    // reader takes the view over by panning or zooming it.
    const key = resetKey ?? (data.length ? `t${data[0].time}` : "empty");
    const ts = chart.timeScale();
    const isNewSeries = fittedRef.current !== key;
    if (isNewSeries) readerMovedRef.current = false;

    if (isNewSeries || !readerMovedRef.current) {
      // Bar width: fit the data, but never let one cell balloon. `fitContent()`
      // alone divides the canvas by the number of points, so a coin with a handful
      // of buckets drew a few enormous cells with the line dragged across the whole
      // width — the "why is it spread out" reading on a fresh launch. Clamping the
      // spacing gives normal-width cells; a busy coin ends up tighter, which is
      // what zoom is for.
      const width = containerRef.current?.clientWidth ?? 600;
      const plot = Math.max(width - 72, 200); // leave the price axis its strip
      const perBar = Math.min(
        MAX_BAR_SPACING,
        Math.max(MIN_BAR_SPACING, plot / Math.max(data.length, 1))
      );
      ts.applyOptions({ barSpacing: perBar, rightOffset: 2 });

      // A series narrower than the plot sits in the middle of it instead of
      // against the price axis: pinned right, a young coin's line hugged the
      // right edge with the whole left half of the panel empty. 45% of the spare
      // room goes to its left and 55% to its right, so it reads as centred while
      // leaning gently towards the newest bar. Once the series fills the plot
      // there is no spare room and it follows the newest bar as before.
      const spare = data.length > 0 ? plot / perBar - data.length : 0;
      if (spare > 0) {
        ts.setVisibleLogicalRange({
          from: -spare * 0.45,
          to: data.length - 1 + spare * 0.55,
        });
      } else {
        ts.scrollToRealTime();
      }
    }
    fittedRef.current = key;
  }, [data, height, resetKey]);

  return <div ref={containerRef} className="w-full" />;
}
