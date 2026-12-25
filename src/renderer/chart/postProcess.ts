import type * as echarts from 'echarts';
import { SafeXmlNode } from '../../parser/XmlParser';
import { parseOoxmlBoolElement } from './ooxml';
import {
  DEFAULT_CHART_FOREGROUND_COLOR,
  hasExplicitFontSize,
  type MutableAxisOption,
} from './types';

type RadarTextContainer = {
  name?: {
    textStyle?: Record<string, unknown>;
  };
  indicator?: {
    axisLabel?: Record<string, unknown>;
  }[];
};

export interface ChartPixelSize {
  w: number;
  h: number;
}

const BOTTOM_LEGEND_GAP_PX = 4;
// ECharts 6 TitleModel default layout: top = tokens.size.m (15), padding = 5.
const TITLE_DEFAULT_TOP_PX = 15;
const TITLE_DEFAULT_PADDING_PX = 5;
const TITLE_DEFAULT_FONT_SIZE_PX = 18;
const TITLE_LINE_HEIGHT_FACTOR = 1.2;
const TOP_LEGEND_TITLE_GAP_PX = 6;
const TOP_LEGEND_GRID_GAP_PX = 8;
const TITLE_GRID_GAP_PX = 8;

function getRadarNameTextStyles(option: echarts.EChartsOption): Record<string, unknown>[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  const radars = (Array.isArray(opt.radar) ? opt.radar : opt.radar ? [opt.radar] : []) as unknown[];
  return radars
    .filter((radar): radar is RadarTextContainer => typeof radar === 'object' && radar !== null)
    .map((radar) => {
      const name = radar.name ?? (radar.name = {});
      return name.textStyle ?? (name.textStyle = {});
    });
}

function getRadarAxisLabelStyles(option: echarts.EChartsOption): Record<string, unknown>[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  const radars = (Array.isArray(opt.radar) ? opt.radar : opt.radar ? [opt.radar] : []) as unknown[];
  return radars
    .filter((radar): radar is RadarTextContainer => typeof radar === 'object' && radar !== null)
    .flatMap((radar) => radar.indicator ?? [])
    .map((indicator) => indicator.axisLabel)
    .filter((axisLabel): axisLabel is Record<string, unknown> => !!axisLabel);
}

export function applyDefaultFontSizes(option: echarts.EChartsOption, defaultFs: number): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;

  if (opt.title?.textStyle?.fontSize) {
    const cur = opt.title.textStyle.fontSize;
    if (cur <= 14) {
      opt.title.textStyle.fontSize = defaultFs;
    }
  }

  for (const textStyle of getRadarNameTextStyles(option)) {
    const current = textStyle.fontSize;
    if (typeof current !== 'number' || current <= 10) {
      textStyle.fontSize = defaultFs;
    }
  }
  for (const axisLabel of getRadarAxisLabelStyles(option)) {
    const current = axisLabel.fontSize;
    if (typeof current !== 'number' || current <= 10) {
      axisLabel.fontSize = defaultFs;
    }
  }

  const seriesArr = Array.isArray(opt.series) ? opt.series : opt.series ? [opt.series] : [];
  for (const s of seriesArr) {
    if (s?.label?.fontSize && (s.label.fontSize as number) <= 10 && !hasExplicitFontSize(s.label)) {
      s.label.fontSize = defaultFs;
    }
  }

  const applyAxisDefaultFontSize = (axis: MutableAxisOption | undefined) => {
    if (!axis?.axisLabel) return;
    const current = axis.axisLabel.fontSize;
    if (current === undefined || current <= 10) {
      axis.axisLabel.fontSize = defaultFs;
    }
  };

  const xAxes = Array.isArray(opt.xAxis) ? opt.xAxis : opt.xAxis ? [opt.xAxis] : [];
  const yAxes = Array.isArray(opt.yAxis) ? opt.yAxis : opt.yAxis ? [opt.yAxis] : [];
  for (const axis of [...xAxes, ...yAxes]) applyAxisDefaultFontSize(axis);

  if (opt.legend?.textStyle) {
    const current = opt.legend.textStyle.fontSize;
    if ((current === undefined || current <= 10) && !hasExplicitFontSize(opt.legend.textStyle)) {
      opt.legend.textStyle.fontSize = defaultFs;
    }
  }
}

export function applyDefaultFontFamily(option: echarts.EChartsOption, fontFamily: string): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;

  if (opt.title?.textStyle && !opt.title.textStyle.fontFamily) {
    opt.title.textStyle.fontFamily = fontFamily;
  }
  if (opt.title?.textStyle && !opt.title.textStyle.fontWeight) {
    opt.title.textStyle.fontWeight = 'bold';
  }

  const applyAxisFontFamily = (axis: MutableAxisOption | undefined) => {
    if (!axis) return;
    const axisLabel = axis.axisLabel ?? (axis.axisLabel = {});
    if (!axisLabel.fontFamily) {
      axisLabel.fontFamily = fontFamily;
    }
  };

  const xAxes = Array.isArray(opt.xAxis) ? opt.xAxis : opt.xAxis ? [opt.xAxis] : [];
  const yAxes = Array.isArray(opt.yAxis) ? opt.yAxis : opt.yAxis ? [opt.yAxis] : [];
  for (const axis of [...xAxes, ...yAxes]) applyAxisFontFamily(axis);

  if (opt.legend?.textStyle && !opt.legend.textStyle.fontFamily) {
    opt.legend.textStyle.fontFamily = fontFamily;
  }

  for (const textStyle of getRadarNameTextStyles(option)) {
    if (!textStyle.fontFamily) {
      textStyle.fontFamily = fontFamily;
    }
  }
  for (const axisLabel of getRadarAxisLabelStyles(option)) {
    if (!axisLabel.fontFamily) {
      axisLabel.fontFamily = fontFamily;
    }
  }
}

export function applyDefaultTextColors(option: echarts.EChartsOption): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  if (opt.title?.textStyle && opt.title.textStyle.color === undefined) {
    opt.title.textStyle.color = DEFAULT_CHART_FOREGROUND_COLOR;
  }

  const legends = Array.isArray(opt.legend) ? opt.legend : opt.legend ? [opt.legend] : [];
  for (const legend of legends) {
    if (!legend || legend.show === false) continue;
    const textStyle = legend.textStyle ?? (legend.textStyle = {});
    if (textStyle.color === undefined) {
      textStyle.color = DEFAULT_CHART_FOREGROUND_COLOR;
    }
  }

  const xAxes = Array.isArray(opt.xAxis) ? opt.xAxis : opt.xAxis ? [opt.xAxis] : [];
  const yAxes = Array.isArray(opt.yAxis) ? opt.yAxis : opt.yAxis ? [opt.yAxis] : [];
  for (const axis of [...xAxes, ...yAxes]) {
    if (!axis?.name) continue;
    const nameTextStyle = axis.nameTextStyle ?? (axis.nameTextStyle = {});
    if (nameTextStyle.color === undefined) {
      nameTextStyle.color = DEFAULT_CHART_FOREGROUND_COLOR;
    }
  }

  for (const textStyle of getRadarNameTextStyles(option)) {
    if (textStyle.color === undefined) {
      textStyle.color = DEFAULT_CHART_FOREGROUND_COLOR;
    }
  }
  for (const axisLabel of getRadarAxisLabelStyles(option)) {
    if (axisLabel.color === undefined) {
      axisLabel.color = DEFAULT_CHART_FOREGROUND_COLOR;
    }
  }
}

function parseTitlePaddingTop(padding: unknown): number {
  if (typeof padding === 'number' && Number.isFinite(padding)) return padding;
  if (Array.isArray(padding) && typeof padding[0] === 'number' && Number.isFinite(padding[0])) {
    return padding[0];
  }
  return TITLE_DEFAULT_PADDING_PX;
}

function unescapeRichText(text: string): string {
  return text.replace(/\\(.)/g, '$1');
}

function estimateTitleTextHeightPx(
  text: string,
  textStyle: Record<string, unknown> | undefined,
): number {
  const baseFontSize =
    typeof textStyle?.fontSize === 'number' && Number.isFinite(textStyle.fontSize)
      ? textStyle.fontSize
      : TITLE_DEFAULT_FONT_SIZE_PX;
  const baseLineHeight =
    typeof textStyle?.lineHeight === 'number' && Number.isFinite(textStyle.lineHeight)
      ? textStyle.lineHeight
      : undefined;
  const rich = textStyle?.rich as
    | Record<string, { fontSize?: number; lineHeight?: number } | undefined>
    | undefined;

  const lineHeights: number[] = [];
  let currentLineHeight = 0;
  let hasLineContent = false;

  const pushLine = () => {
    lineHeights.push(
      hasLineContent
        ? currentLineHeight
        : Math.max(baseLineHeight ?? 0, baseFontSize * TITLE_LINE_HEIGHT_FACTOR),
    );
    currentLineHeight = 0;
    hasLineContent = false;
  };

  const recordSegment = (segmentText: string, fontSize: number, lineHeight: number | undefined) => {
    const parts = segmentText.split('\n');
    const effectiveHeight = Math.max(lineHeight ?? 0, fontSize * TITLE_LINE_HEIGHT_FACTOR);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].length > 0) {
        currentLineHeight = Math.max(currentLineHeight, effectiveHeight);
        hasLineContent = true;
      }
      if (i < parts.length - 1) {
        pushLine();
      }
    }
  };

  if (rich) {
    // Match ECharts rich text tokens `{styleName|content}` where content may contain escaped chars.
    const richTokenRe = /\{([a-zA-Z0-9_]+)\|((?:\\.|[^}])*)\}/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = richTokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        recordSegment(text.slice(lastIndex, match.index), baseFontSize, baseLineHeight);
      }
      const style = rich[match[1]];
      const runFs =
        typeof style?.fontSize === 'number' && Number.isFinite(style.fontSize)
          ? style.fontSize
          : baseFontSize;
      const runLh =
        typeof style?.lineHeight === 'number' && Number.isFinite(style.lineHeight)
          ? style.lineHeight
          : baseLineHeight;
      recordSegment(unescapeRichText(match[2]), runFs, runLh);
      lastIndex = richTokenRe.lastIndex;
    }
    if (lastIndex < text.length) {
      recordSegment(text.slice(lastIndex), baseFontSize, baseLineHeight);
    }
  } else {
    recordSegment(text, baseFontSize, baseLineHeight);
  }

  pushLine();
  return lineHeights.reduce((sum, height) => sum + height, 0);
}

function estimateTopTitleBottomPx(
  option: echarts.EChartsOption,
  chartSize?: ChartPixelSize,
): number | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  const title = (Array.isArray(opt.title) ? opt.title[0] : opt.title) as
    | {
        show?: boolean;
        text?: unknown;
        top?: unknown;
        padding?: unknown;
        textStyle?: Record<string, unknown>;
      }
    | undefined;
  if (!title || title.show === false || typeof title.text !== 'string' || title.text.length === 0) {
    return undefined;
  }

  let titleTopPx: number;
  if (title.top === undefined) {
    titleTopPx = TITLE_DEFAULT_TOP_PX;
  } else if (typeof title.top === 'number' && Number.isFinite(title.top)) {
    titleTopPx = title.top;
  } else if (typeof title.top === 'string') {
    const trimmed = title.top.trim();
    if (trimmed === 'top') {
      titleTopPx = 0;
    } else if (trimmed === 'middle' || trimmed === 'center' || trimmed === 'bottom') {
      return undefined;
    } else if (trimmed.endsWith('%')) {
      const pct = parseFloat(trimmed);
      if (!Number.isFinite(pct) || pct > 40) return undefined;
      titleTopPx = chartSize ? (chartSize.h * pct) / 100 : 0;
    } else {
      const parsed = parseFloat(trimmed);
      if (!Number.isFinite(parsed)) return undefined;
      titleTopPx = parsed;
    }
  } else {
    return undefined;
  }

  const paddingTop = parseTitlePaddingTop(title.padding);
  const textHeight = estimateTitleTextHeightPx(title.text, title.textStyle);
  return Math.ceil(titleTopPx + paddingTop + textHeight);
}

function estimateLegendRowHeightPx(
  option: echarts.EChartsOption,
  legendObj: Record<string, unknown>,
  fallbackFs: number,
): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  const textStyle = legendObj.textStyle as { fontSize?: number } | undefined;
  const fs =
    typeof textStyle?.fontSize === 'number' && Number.isFinite(textStyle.fontSize)
      ? textStyle.fontSize
      : fallbackFs;
  const seriesOptions = Array.isArray(opt.series) ? opt.series : opt.series ? [opt.series] : [];
  const legendData = (legendObj.data ?? []) as (string | { name: string; marker?: string })[];
  let iconPx = Number(legendObj.itemHeight) || fs;
  for (const item of legendData) {
    if (typeof item === 'string' || !item.marker || item.marker === 'none') continue;
    const series = seriesOptions.find((s: { name?: string }) => s?.name === item.name);
    if (typeof series?.symbolSize === 'number') {
      iconPx = Math.max(iconPx, Math.ceil(series.symbolSize));
    }
  }
  return Math.max(fs * 1.2, iconPx);
}

function hasManualPlotAreaTop(gridObj: Record<string, unknown>, chartNode: SafeXmlNode): boolean {
  if (chartNode.child('plotArea').child('layout').child('manualLayout').child('y').exists()) {
    return true;
  }
  return typeof gridObj.top === 'string' && gridObj.top.includes('%');
}

export function applyLegendGridMargins(
  option: echarts.EChartsOption,
  chartNode: SafeXmlNode,
  defaultFs: number | undefined,
  chartSize?: ChartPixelSize,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;
  const gridObj = (Array.isArray(opt.grid) ? opt.grid[0] : opt.grid) as
    | Record<string, unknown>
    | undefined;
  const legendObj = (Array.isArray(opt.legend) ? opt.legend[0] : opt.legend) as
    | Record<string, unknown>
    | undefined;

  const titleBottomPx = estimateTopTitleBottomPx(option, chartSize);
  const titleOverlay = parseOoxmlBoolElement(chartNode.child('title').child('overlay'));
  if (
    titleBottomPx !== undefined &&
    !titleOverlay &&
    gridObj &&
    !hasManualPlotAreaTop(gridObj, chartNode)
  ) {
    const requiredTitleGridTop = titleBottomPx + TITLE_GRID_GAP_PX;
    if (requiredTitleGridTop > gridEdgePx(gridObj.top, chartSize?.h ?? 0, 0)) {
      gridObj.top = requiredTitleGridTop;
    }
  }

  if (!legendObj || legendObj.show === false) return;

  const legend = chartNode.child('legend');
  if (!legend.exists()) return;
  const overlay = parseOoxmlBoolElement(legend.child('overlay'));
  if (overlay) return;

  const posVal = legend.child('legendPos').attr('val') || 'r';

  if (posVal === 'r' || posVal === 'l') {
    if (!gridObj) return;
    const legendData = legendObj.data as (string | { name: string })[] | undefined;
    if (!legendData || legendData.length === 0) return;

    const names = legendData.map((d: string | { name: string }) =>
      typeof d === 'string' ? d : d.name,
    );
    const legendTextStyle = legendObj.textStyle as { fontSize?: number } | undefined;
    const fs = legendTextStyle?.fontSize ?? defaultFs ?? 12;
    const iconWidth = Number(legendObj.itemWidth) || fs;
    let maxTextPx = 0;
    for (const n of names) {
      let w = 0;
      for (const ch of n) {
        w += ch.charCodeAt(0) > 0x2e80 ? fs : fs * 0.55;
      }
      if (w > maxTextPx) maxTextPx = w;
    }
    const estimatedLegendPx = iconWidth + 8 + maxTextPx + 14;
    const plotArea = chartNode.child('plotArea');
    const isLineChart = plotArea.child('lineChart').exists();
    const isBarChart = plotArea.child('barChart').exists();
    const isAreaChart = plotArea.child('areaChart').exists();
    const isScatterChart = plotArea.child('scatterChart').exists();
    const isBubbleChart = plotArea.child('bubbleChart').exists();
    const isHorizontalBar =
      isBarChart && plotArea.child('barChart').child('barDir').attr('val') === 'bar';
    const seriesOptions = Array.isArray(opt.series) ? opt.series : opt.series ? [opt.series] : [];
    const hasNegativeBarValue =
      isBarChart &&
      seriesOptions.some(
        (series: { type?: string; data?: unknown[] }) =>
          series?.type === 'bar' &&
          Array.isArray(series.data) &&
          series.data.some((item) => {
            const value =
              typeof item === 'object' && item !== null && 'value' in item
                ? (item as { value?: unknown }).value
                : item;
            return typeof value === 'number' && value < 0;
          }),
      );
    const usesCompactBarLegend = isBarChart && !isHorizontalBar && !hasNegativeBarValue;
    const usesCompactSideInset =
      isLineChart || usesCompactBarLegend || isAreaChart || isScatterChart || isBubbleChart;
    const hasManualLegendLayout = legend.child('layout').child('manualLayout').exists();
    if (usesCompactSideInset && !hasManualLegendLayout) {
      if (posVal === 'r') legendObj.right = '1%';
      else legendObj.left = '1%';
    }
    const seriesCount = Array.isArray(opt.series) ? opt.series.length : opt.series ? 1 : 0;
    const xAxis = Array.isArray(opt.xAxis) ? opt.xAxis[0] : opt.xAxis;
    const categoryCount = Array.isArray(xAxis?.data) ? xAxis.data.length : 0;
    const isDenseSingleSeriesLineRightLegend =
      posVal === 'r' && isLineChart && seriesCount === 1 && categoryCount >= 20;
    const legendPaddingPx = isLineChart
      ? isDenseSingleSeriesLineRightLegend
        ? -10
        : 2
      : isAreaChart
        ? 8
        : isBubbleChart
          ? 10
          : usesCompactBarLegend
            ? 15
            : 18;
    const gridMarginPx = Math.max(84, Math.round(estimatedLegendPx + legendPaddingPx));

    if (typeof gridObj.left === 'string' && gridObj.left.includes('%')) return;
    if (typeof gridObj.right === 'string' && gridObj.right.includes('%')) return;

    if (posVal === 'r') {
      gridObj.right = gridMarginPx;
    } else {
      gridObj.left = gridMarginPx;
    }
  } else if (posVal === 'b' && gridObj && chartSize && legendObj.bottom !== undefined) {
    if (legend.child('layout').child('manualLayout').exists()) return;
    // The legend overlay sits at legend.bottom; keep the axis labels above its row.
    const legendRowPx = estimateLegendRowHeightPx(option, legendObj, 10);
    const reservedPx = Math.ceil(
      gridEdgePx(legendObj.bottom, chartSize.h, 0) + legendRowPx + BOTTOM_LEGEND_GAP_PX,
    );
    if (reservedPx > gridEdgePx(gridObj.bottom, chartSize.h, 0)) {
      gridObj.bottom = reservedPx;
    }
  } else if (posVal === 't' || posVal === 'tr') {
    if (legend.child('layout').child('manualLayout').exists()) return;
    const hasManualLegendTop = typeof legendObj.top === 'string' && legendObj.top.includes('%');
    if (titleBottomPx !== undefined && !hasManualLegendTop) {
      const requiredLegendTop = titleBottomPx + TOP_LEGEND_TITLE_GAP_PX;
      if (requiredLegendTop > gridEdgePx(legendObj.top, chartSize?.h ?? 0, 0)) {
        legendObj.top = requiredLegendTop;
      }
    }
    if (gridObj && !hasManualPlotAreaTop(gridObj, chartNode)) {
      const legendTopPx = gridEdgePx(legendObj.top, chartSize?.h ?? 0, 0);
      const legendRowPx = estimateLegendRowHeightPx(option, legendObj, defaultFs ?? 10);
      const requiredGridTop = Math.ceil(legendTopPx + legendRowPx + TOP_LEGEND_GRID_GAP_PX);
      if (requiredGridTop > gridEdgePx(gridObj.top, chartSize?.h ?? 0, 0)) {
        gridObj.top = requiredGridTop;
      }
    }
  }
}

function gridEdgePx(value: unknown, fullSize: number, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.endsWith('%')) return (fullSize * parseFloat(trimmed)) / 100;
    const parsed = parseFloat(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function gridPlotSpanPx(
  grid: unknown,
  chartSize: ChartPixelSize | undefined,
  axisDimension: 'x' | 'y',
): number | undefined {
  if (!chartSize) return undefined;
  const fullSize = axisDimension === 'x' ? chartSize.w : chartSize.h;
  const gridObj = (Array.isArray(grid) ? grid[0] : grid) as Record<string, unknown> | undefined;
  if (!gridObj) return fullSize;

  const startKey = axisDimension === 'x' ? 'left' : 'top';
  const endKey = axisDimension === 'x' ? 'right' : 'bottom';
  const start = gridEdgePx(gridObj[startKey], fullSize, 0);
  const end = gridEdgePx(gridObj[endKey], fullSize, 0);
  return Math.max(0, fullSize - start - end);
}

function densityLimitedDesiredTicks(
  axis: MutableAxisOption,
  desiredTicks: number,
  axisDimension: 'x' | 'y',
  chartSize: ChartPixelSize | undefined,
  grid: unknown,
  labelSpacingFactor = 2.6,
): number {
  const plotSpan = gridPlotSpanPx(grid, chartSize, axisDimension);
  if (plotSpan === undefined || plotSpan <= 0) return desiredTicks;

  const axisLabel = axis.axisLabel ?? {};
  const fontSize = typeof axisLabel.fontSize === 'number' ? axisLabel.fontSize : 12;
  const minLabelSpacing = Math.max(28, fontSize * labelSpacingFactor);
  const maxLabels = Math.max(2, Math.floor(plotSpan / minLabelSpacing) + 1);
  return Math.max(1, Math.min(desiredTicks, maxLabels - 1));
}

export function applyNiceAxisRange(
  option: echarts.EChartsOption,
  chartSize?: ChartPixelSize,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const opt = option as any;

  if (!opt.xAxis && !opt.yAxis) return;

  const allValues: number[] = [];
  const xValues: number[] = [];
  const yValues: number[] = [];
  const seriesArr = Array.isArray(opt.series) ? opt.series : opt.series ? [opt.series] : [];

  const stackGroups = new Map<string, { axisIndex: number; values: number[][] }>();
  const unstackedValues: number[] = [];
  const valuesByYAxis = new Map<number, number[]>();

  const appendYAxisValues = (axisIndex: number, values: number[]) => {
    if (!valuesByYAxis.has(axisIndex)) valuesByYAxis.set(axisIndex, []);
    valuesByYAxis.get(axisIndex)!.push(...values);
  };

  for (const s of seriesArr) {
    if (!s.data) continue;
    const vals: number[] = [];
    for (const d of s.data) {
      if (typeof d === 'number') {
        vals.push(d);
      } else if (d && typeof d === 'object' && 'value' in d && typeof d.value === 'number') {
        vals.push(d.value);
      } else if (Array.isArray(d)) {
        if (d.length >= 2 && typeof d[0] === 'number' && typeof d[1] === 'number') {
          xValues.push(d[0]);
          yValues.push(d[1]);
        }
        for (const v of d) {
          if (typeof v === 'number') vals.push(v);
        }
      } else {
        vals.push(0);
      }
    }
    const yAxisIndex =
      typeof s.yAxisIndex === 'number' && Number.isFinite(s.yAxisIndex) ? s.yAxisIndex : 0;
    if (s.stack) {
      const key = `${yAxisIndex}:${String(s.stack)}`;
      if (!stackGroups.has(key)) stackGroups.set(key, { axisIndex: yAxisIndex, values: [] });
      stackGroups.get(key)!.values.push(vals);
    } else {
      unstackedValues.push(...vals);
      appendYAxisValues(yAxisIndex, vals);
    }
  }

  for (const group of stackGroups.values()) {
    const sums: number[] = [];
    const maxLen = Math.max(...group.values.map((v) => v.length));
    for (let i = 0; i < maxLen; i++) {
      let sum = 0;
      for (const vals of group.values) {
        sum += vals[i] ?? 0;
      }
      sums.push(sum);
      allValues.push(sum);
    }
    appendYAxisValues(group.axisIndex, sums);
  }
  allValues.push(...unstackedValues);

  const hasBarSeries = seriesArr.some((s: { type?: string }) => s.type === 'bar');
  const hasNonBarSeries = seriesArr.some((s: { type?: string }) => s.type && s.type !== 'bar');
  const isPureBarChart = hasBarSeries && !hasNonBarSeries;
  const defaultDesiredTicks = isPureBarChart ? 10 : 8;
  const labelSpacingFactor = isPureBarChart ? 2.6 : 2.0;

  if (allValues.length === 0) return;

  const cartesianScatter =
    xValues.length > 0 &&
    yValues.length > 0 &&
    (Array.isArray(opt.xAxis) ? opt.xAxis[0] : opt.xAxis)?.type === 'value' &&
    (Array.isArray(opt.yAxis) ? opt.yAxis[0] : opt.yAxis)?.type === 'value';

  const applyAxisExtent = (
    axis: MutableAxisOption | undefined,
    values: number[],
    desiredTicks: number,
  ) => {
    if (!axis || axis.type !== 'value' || values.length === 0) return;
    if (axis.min !== undefined && axis.max !== undefined) return;
    const dataMin = Math.min(...values);
    const dataMax = Math.max(...values);
    const interval = niceAxisInterval(dataMax, dataMin, desiredTicks);
    if (axis.max === undefined) {
      let max = niceAxisMax(dataMax, dataMin, desiredTicks);
      if (max > dataMax && max - dataMax < interval * 0.25) {
        max += interval;
      }
      axis.max = max;
    }
    if (axis.min === undefined && dataMin >= 0) {
      axis.min = 0;
    }
    if (axis.interval === undefined) {
      axis.interval = interval;
    }
  };

  const scatterDesiredTicks = (values: number[]): number => {
    if (values.length === 0) return 8;
    const dataMin = Math.min(...values);
    const dataMax = Math.max(...values);
    const spanFromZero = dataMax - Math.min(0, dataMin);
    return spanFromZero <= 3 ? 3 : 8;
  };

  if (cartesianScatter) {
    const xAxes = (Array.isArray(opt.xAxis) ? opt.xAxis : [opt.xAxis]) as Record<string, unknown>[];
    const yAxes = (Array.isArray(opt.yAxis) ? opt.yAxis : [opt.yAxis]) as Record<string, unknown>[];
    xAxes.forEach((ax) => applyAxisExtent(ax, xValues, scatterDesiredTicks(xValues)));
    yAxes.forEach((ax) => applyAxisExtent(ax, yValues, scatterDesiredTicks(yValues)));
    return;
  }

  const processAxis = (
    axis: unknown,
    axisDimension: 'x' | 'y',
    valueByIndex?: Map<number, number[]>,
  ) => {
    if (!axis) return;
    const axes = Array.isArray(axis) ? axis : [axis];
    axes.forEach((ax, index) => {
      if (!ax || ax.type !== 'value') return;
      if (ax.min !== undefined && ax.max !== undefined) return;

      const axisValues = valueByIndex?.get(index) ?? allValues;
      if (axisValues.length === 0) return;
      const dataMin = Math.min(...axisValues);
      const dataMax = Math.max(...axisValues);

      const desiredTicks = densityLimitedDesiredTicks(
        ax,
        defaultDesiredTicks,
        axisDimension,
        chartSize,
        opt.grid,
        labelSpacingFactor,
      );
      const zoomed =
        stackGroups.size === 0 && ax.min === undefined && ax.max === undefined
          ? zoomedAxisExtent(dataMax, dataMin, desiredTicks)
          : undefined;
      if (zoomed) {
        ax.min = zoomed.min;
        ax.max = zoomed.max;
        if (ax.interval === undefined) ax.interval = zoomed.interval;
        return;
      }
      const interval = niceAxisInterval(dataMax, dataMin, desiredTicks);

      if (ax.max === undefined) {
        let max = niceAxisMax(dataMax, dataMin, desiredTicks);
        if (desiredTicks > 1 && max > dataMax && max - dataMax < interval * 0.25) {
          max += interval;
        }
        ax.max = max;
      }
      if (ax.min === undefined && dataMin >= 0) {
        ax.min = 0;
      } else if (ax.min === undefined && dataMin < 0) {
        ax.min = niceAxisMin(dataMax, dataMin, desiredTicks);
      }
      if (ax.interval === undefined) {
        ax.interval = interval;
      }
    });
  };

  processAxis(opt.xAxis, 'x');
  processAxis(opt.yAxis, 'y', valuesByYAxis);
}

export function niceAxisMax(dataMax: number, dataMin: number, desiredTicks = 5): number {
  const niceInterval = niceAxisInterval(dataMax, dataMin, desiredTicks);
  const niceMax = Math.ceil(dataMax / niceInterval) * niceInterval;
  return niceMax <= dataMax ? niceMax + niceInterval : niceMax;
}

function niceAxisMin(dataMax: number, dataMin: number, desiredTicks = 5): number {
  const niceInterval = niceAxisInterval(dataMax, dataMin, desiredTicks);
  const niceMin = Math.floor(dataMin / niceInterval) * niceInterval;
  return niceMin >= dataMin ? niceMin - niceInterval : niceMin;
}

export function niceAxisInterval(dataMax: number, dataMin: number, desiredTicks = 5): number {
  if (dataMax === 0 && dataMin === 0) return 1;
  const range = dataMax - Math.min(0, dataMin);
  if (range === 0) return dataMax > 0 ? dataMax * 1.2 : 1;
  return roundNiceInterval(range / desiredTicks);
}

function roundNiceInterval(rawInterval: number): number {
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawInterval)));
  const residual = rawInterval / magnitude;
  if (residual <= 1) return magnitude;
  if (residual <= 2) return 2 * magnitude;
  if (residual <= 5) return 5 * magnitude;
  return 10 * magnitude;
}

/**
 * Office starts an automatic value axis above zero when all values are positive and the
 * minimum is at least 5/6 of the maximum (Microsoft KB214075). The minimum is the first major
 * unit at or below `dataMin - (dataMax - dataMin) / 2`, as in the KB and in PowerPoint 16.113;
 * the maximum gets the same tick of headroom as a zero-based axis.
 */
function zoomedAxisExtent(
  dataMax: number,
  dataMin: number,
  desiredTicks: number,
): { min: number; max: number; interval: number } | undefined {
  if (dataMin <= 0 || dataMin >= dataMax || dataMin < (dataMax * 5) / 6) return undefined;
  const span = dataMax - dataMin;
  const interval = roundNiceInterval((span * 1.1) / desiredTicks);
  let max = (Math.floor(dataMax / interval) + 1) * interval;
  if (max - dataMax < interval * 0.25) max += interval;
  return {
    min: Math.floor((dataMin - span / 2) / interval) * interval,
    max,
    interval,
  };
}

export function extractChartDefaultFontSize(chartSpaceNode: SafeXmlNode): number | undefined {
  const txPr = chartSpaceNode.child('txPr');
  if (!txPr.exists()) return undefined;
  for (const p of txPr.children('p')) {
    const pPr = p.child('pPr');
    if (!pPr.exists()) continue;
    const defRPr = pPr.child('defRPr');
    if (!defRPr.exists()) continue;
    const sz = defRPr.numAttr('sz');
    if (sz !== undefined && sz > 0) {
      return Math.round((sz / 100) * (96 / 72));
    }
  }
  return undefined;
}
