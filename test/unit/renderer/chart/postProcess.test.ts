import { describe, expect, it } from 'vitest';
import {
  applyLegendGridMargins,
  applyDefaultTextColors,
  applyNiceAxisRange,
} from '../../../../src/renderer/chart/postProcess';
import { parseXml, type SafeXmlNode } from '../../../../src/parser/XmlParser';

describe('chart option post-process helpers', () => {
  it('fills Office-like default text colors when chart text omits explicit color', () => {
    const option = {
      title: { textStyle: {} },
      legend: { textStyle: {} },
      xAxis: { name: 'Category', nameTextStyle: {} },
      radar: { indicator: [{ axisLabel: {} }] },
    };

    applyDefaultTextColors(option);

    expect(option.title.textStyle.color).toBe('#000000');
    expect(option.legend.textStyle.color).toBe('#000000');
    expect(option.xAxis.nameTextStyle.color).toBe('#000000');
    expect(option.radar.indicator[0].axisLabel.color).toBe('#000000');
  });

  it('adds nice value-axis headroom when no explicit max exists', () => {
    const option = {
      xAxis: { type: 'category' },
      yAxis: { type: 'value' },
      series: [{ type: 'bar', data: [1, 5] }],
    };

    applyNiceAxisRange(option);

    expect(option.yAxis.min).toBe(0);
    expect(option.yAxis.max).toBeGreaterThan(5);
    expect(option.yAxis.interval).toBeGreaterThan(0);
  });

  it('limits default value-axis tick density for compact bar charts', () => {
    const option = {
      grid: { top: 40, bottom: 24 },
      xAxis: { type: 'category' },
      yAxis: { type: 'value', axisLabel: { fontSize: 24 } },
      series: [{ type: 'bar', data: [2, 4, 3] }],
    };

    applyNiceAxisRange(option, { w: 278, h: 182 });

    expect(option.yAxis.min).toBe(0);
    expect(option.yAxis.max).toBe(5);
    expect(option.yAxis.interval).toBe(5);
  });

  it('keeps Office-like dense value-axis ticks for compact line charts', () => {
    const option = {
      grid: { top: 64, bottom: 24 },
      xAxis: { type: 'category' },
      yAxis: { type: 'value', axisLabel: { fontSize: 24 } },
      series: [{ type: 'line', data: [120, 135, 148] }],
    };

    applyNiceAxisRange(option, { w: 528, h: 576 });

    expect(option.yAxis.min).toBe(0);
    expect(option.yAxis.max).toBe(160);
    expect(option.yAxis.interval).toBe(20);
  });

  it('uses compact right legend margins for line charts', () => {
    const option = {
      grid: { left: 18, right: 10 },
      legend: {
        data: [{ name: 'Actual' }, { name: 'Target' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { data: ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8'] },
      series: [{ type: 'line' }, { type: 'line' }],
    };
    const chartNode = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:lineChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(option, chartNode, undefined);

    expect(option.grid.right).toBe(101);
    expect(option.legend.right).toBe('1%');
  });

  it('keeps the native plot span for area charts with a right legend', () => {
    const option = {
      grid: { left: 12, right: 15 },
      legend: {
        data: [{ name: 'Curve' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { type: 'category', data: ['A', 'B'] },
      yAxis: { type: 'value' },
      series: [{ type: 'line', areaStyle: {} }],
    };
    const chartNode = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:areaChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(option, chartNode, undefined);

    expect(option.grid.right).toBe(98);
    expect(option.legend.right).toBe('1%');
  });

  it('uses family-specific side legend margins for bars and bubbles', () => {
    const barOption = {
      grid: { left: 12, right: 15 },
      legend: {
        data: [{ name: 'Curve' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { type: 'category', data: ['A', 'B'] },
      yAxis: { type: 'value' },
      series: [{ type: 'bar' }],
    };
    const bubbleOption = {
      grid: { left: 15, right: 10 },
      legend: {
        data: [{ name: 'Curve' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { type: 'value' },
      yAxis: { type: 'value' },
      series: [{ type: 'scatter' }],
    };
    const barChart = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:barChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);
    const bubbleChart = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:bubbleChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(barOption, barChart, undefined);
    applyLegendGridMargins(bubbleOption, bubbleChart, undefined);

    expect(barOption.grid.right).toBe(105);
    expect(bubbleOption.grid.right).toBe(100);
    expect(barOption.legend.right).toBe('1%');
    expect(bubbleOption.legend.right).toBe('1%');
  });

  it('preserves side legend defaults for negative columns and horizontal bars', () => {
    const makeOption = (data: number[]) => ({
      grid: { left: 18, right: 10 },
      legend: {
        right: '2%',
        data: [{ name: 'Series 1' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { type: 'category', data: ['A', 'B'] },
      yAxis: { type: 'value' },
      series: [{ type: 'bar', data }],
    });
    const negativeOption = makeOption([15, -8]);
    const horizontalOption = makeOption([15, 8]);
    const negativeChart = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:barChart><c:barDir val="col"/></c:barChart></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);
    const horizontalChart = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:barChart><c:barDir val="bar"/></c:barChart></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(negativeOption, negativeChart, undefined);
    applyLegendGridMargins(horizontalOption, horizontalChart, undefined);

    expect(negativeOption.grid.right).toBe(137);
    expect(horizontalOption.grid.right).toBe(137);
    expect(negativeOption.legend.right).toBe('2%');
    expect(horizontalOption.legend.right).toBe('2%');
  });

  it('keeps extra right legend padding for scatter charts', () => {
    const option = {
      grid: { left: 18, right: 10 },
      legend: {
        data: [{ name: 'Curve' }],
        itemWidth: 18,
        textStyle: { fontSize: 18 },
      },
      xAxis: { type: 'value' },
      yAxis: { type: 'value' },
      series: [{ type: 'scatter' }],
    };
    const chartNode = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:scatterChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(option, chartNode, undefined);

    expect(option.grid.right).toBe(108);
    expect(option.legend.right).toBe('1%');
  });

  it('keeps the default side inset for non-Cartesian legends', () => {
    const option = {
      grid: { left: 20, right: 20 },
      legend: {
        right: '2%',
        data: [{ name: 'Sales' }],
        textStyle: { fontSize: 18 },
      },
      series: [{ type: 'pie' }],
    };
    const chartNode = parseXml(`
      <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:plotArea><c:doughnutChart/></c:plotArea>
        <c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>
      </c:chart>
    `);

    applyLegendGridMargins(option, chartNode, undefined);

    expect(option.legend.right).toBe('2%');
  });

  describe('bottom legend grid margin', () => {
    const bottomLegendChart = (legendXml = '<c:legendPos val="b"/><c:overlay val="0"/>') =>
      parseXml(`
        <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:plotArea><c:lineChart/></c:plotArea>
          <c:legend>${legendXml}</c:legend>
        </c:chart>
      `);
    const bottomLegendOption = (fontSize: number) => ({
      grid: { bottom: 35 },
      legend: {
        bottom: '5%',
        itemHeight: 22,
        data: [
          { name: 'Asia - North Europe', icon: 'path://M2 4.5 L22 4.5', marker: 'diamond' },
          { name: 'Asia - Mediterranean', icon: 'path://M2 4.5 L22 4.5', marker: 'rect' },
        ],
        textStyle: { fontSize },
      },
      series: [
        { type: 'line', name: 'Asia - North Europe', symbolSize: 12 },
        { type: 'line', name: 'Asia - Mediterranean', symbolSize: 12 },
      ],
    });

    it('reserves the legend inset and row below the category labels', () => {
      const option = bottomLegendOption(24);

      applyLegendGridMargins(option, bottomLegendChart(), undefined, { w: 1152, h: 624 });

      // 5% of 624 + 1.2 * 24 + 4 px gap
      expect(option.grid.bottom).toBe(64);
    });

    it('sizes the legend row from a marker larger than the text', () => {
      const option = bottomLegendOption(10);
      option.series[1].symbolSize = 30;

      applyLegendGridMargins(option, bottomLegendChart(), undefined, { w: 1152, h: 624 });

      expect(option.grid.bottom).toBe(66);
    });

    it('keeps a larger existing margin', () => {
      const option = bottomLegendOption(10);

      applyLegendGridMargins(option, bottomLegendChart(), undefined, { w: 400, h: 160 });

      expect(option.grid.bottom).toBe(35);
    });

    it('leaves the margin alone without a chart size, for overlay legends and manual layouts', () => {
      const size = { w: 1152, h: 624 };
      const cases: [ReturnType<typeof bottomLegendOption>, SafeXmlNode, typeof size | undefined][] =
        [
          [bottomLegendOption(24), bottomLegendChart(), undefined],
          [
            bottomLegendOption(24),
            bottomLegendChart('<c:legendPos val="b"/><c:overlay val="1"/>'),
            size,
          ],
          [
            bottomLegendOption(24),
            bottomLegendChart(
              '<c:legendPos val="b"/><c:layout><c:manualLayout><c:y val="0.9"/></c:manualLayout></c:layout><c:overlay val="0"/>',
            ),
            size,
          ],
        ];

      for (const [option, chartNode, chartSize] of cases) {
        applyLegendGridMargins(option, chartNode, undefined, chartSize);
        expect(option.grid.bottom).toBe(35);
      }
    });
  });

  describe('top legend and title clearance', () => {
    const topLegendChart = (
      legendXml = '<c:legendPos val="t"/><c:overlay val="0"/>',
      titleXml = '',
    ) =>
      parseXml(`
        <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          ${titleXml}
          <c:plotArea><c:barChart/></c:plotArea>
          <c:legend>${legendXml}</c:legend>
        </c:chart>
      `);

    it('pushes top legend and grid below an 18px title and scales with legend font size', () => {
      const option = {
        title: { text: 'Revenue', textStyle: { fontSize: 18 } },
        grid: { top: 41 },
        legend: {
          top: 26,
          itemHeight: 12,
          data: ['North', 'South'],
          textStyle: { fontSize: 12 },
        },
        series: [{ type: 'bar', name: 'North' }],
      };

      applyLegendGridMargins(option, topLegendChart(), undefined);

      // ECharts default top (15) + padding (5) + ceil(18 * 1.2) = 42, plus 6px gap -> 48
      expect(option.legend.top).toBe(48);
      // 48 + ceil(12 * 1.2) + 8px gap -> 71
      expect(option.grid.top).toBe(71);
    });

    it('parses escaped rich title runs and multi-line titles when computing clearance', () => {
      const option = {
        title: {
          text: '{r0|Revenue \\{USD\\}}\n{r1|FY26}',
          textStyle: {
            fontSize: 12,
            rich: {
              r0: { fontSize: 18 },
              r1: { fontSize: 14 },
            },
          },
        },
        grid: { top: 41 },
        legend: {
          top: 26,
          itemHeight: 10,
          data: ['North'],
          textStyle: { fontSize: 10 },
        },
        series: [{ type: 'bar', name: 'North' }],
      };

      applyLegendGridMargins(option, topLegendChart(), undefined);

      // 15 + 5 + (18 * 1.2 + 14 * 1.2) = 58.4 -> ceil 59, + 6 gap -> 65
      expect(option.legend.top).toBe(65);
      // 65 + 12 + 8 -> 85
      expect(option.grid.top).toBe(85);
    });

    it('ignores titles anchored near the bottom and skips overlay or manual-layout legends', () => {
      const bottomTitleOption = {
        title: { text: 'Footnote Title', top: '85%', textStyle: { fontSize: 18 } },
        grid: { top: 52 },
        legend: { top: 26, data: ['A'], textStyle: { fontSize: 10 } },
        series: [{ type: 'bar', name: 'A' }],
      };

      applyLegendGridMargins(bottomTitleOption, topLegendChart(), undefined, { w: 600, h: 400 });
      expect(bottomTitleOption.legend.top).toBe(26);
      expect(bottomTitleOption.grid.top).toBe(52);

      const overlayOption = {
        title: { text: 'Revenue', textStyle: { fontSize: 18 } },
        grid: { top: 68 },
        legend: { top: 26, data: ['A'], textStyle: { fontSize: 10 } },
        series: [{ type: 'bar', name: 'A' }],
      };
      applyLegendGridMargins(
        overlayOption,
        topLegendChart('<c:legendPos val="t"/><c:overlay val="1"/>'),
        undefined,
      );
      expect(overlayOption.legend.top).toBe(26);
      expect(overlayOption.grid.top).toBe(68);
    });

    it('still shifts top legend for non-Cartesian charts without a grid', () => {
      const pieOption = {
        title: { text: 'Share', textStyle: { fontSize: 18 } },
        legend: { top: 26, data: ['A', 'B'], textStyle: { fontSize: 10 } },
        series: [{ type: 'pie' }],
      };

      applyLegendGridMargins(pieOption, topLegendChart(), undefined);

      expect(pieOption.legend.top).toBe(48);
    });

    it('expands grid.top for tall multi-line titles even without a top legend unless title overlays', () => {
      const tallTitleNoLegend = parseXml(`
        <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:title><c:overlay val="0"/></c:title>
          <c:plotArea><c:barChart/></c:plotArea>
        </c:chart>
      `);
      const tallTitleOverlay = parseXml(`
        <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:title><c:overlay val="1"/></c:title>
          <c:plotArea><c:barChart/></c:plotArea>
        </c:chart>
      `);

      const normalOpt = {
        title: { text: 'Line 1\nLine 2\nLine 3', textStyle: { fontSize: 18 } },
        grid: { top: 57 },
        series: [{ type: 'bar' }],
      };
      const overlayOpt = {
        title: { text: 'Line 1\nLine 2\nLine 3', textStyle: { fontSize: 18 } },
        grid: { top: 57 },
        series: [{ type: 'bar' }],
      };

      applyLegendGridMargins(normalOpt, tallTitleNoLegend, undefined);
      applyLegendGridMargins(overlayOpt, tallTitleOverlay, undefined);

      expect(normalOpt.grid.top).toBeGreaterThan(80);
      expect(overlayOpt.grid.top).toBe(57);
    });
  });

  describe('automatic value-axis minimum', () => {
    const lineOption = (series: { data: number[]; stack?: string }[]) => ({
      xAxis: { type: 'category' },
      yAxis: { type: 'value' } as Record<string, unknown>,
      series: series.map((s) => ({ type: 'line', ...s })),
    });

    it('starts above zero when the minimum is at least 5/6 of the maximum', () => {
      const option = lineOption([{ data: [2310, 2205, 2140] }, { data: [2480, 2390, 2275] }]);

      applyNiceAxisRange(option);

      expect(option.yAxis).toMatchObject({ min: 1950, max: 2500, interval: 50 });
    });

    it('applies to the value axis of bar charts too', () => {
      const option = lineOption([{ data: [4120, 3480] }]);
      option.series[0].type = 'bar';

      applyNiceAxisRange(option);

      expect(option.yAxis).toMatchObject({ min: 3100, max: 4200, interval: 100 });
    });

    it('stays at zero below the 5/6 line (oracle-pypptx-chart-0008 data)', () => {
      const option = lineOption([
        { data: [82, 85, 79, 91, 88, 94, 87, 96] },
        { data: [85, 85, 85, 85, 90, 90, 90, 90] },
      ]);

      applyNiceAxisRange(option);

      expect(option.yAxis.min).toBe(0);
    });

    it('stays at zero for stacked series, an explicit max, and constant data', () => {
      const stacked = lineOption([
        { data: [2310, 2205], stack: 'total' },
        { data: [2480, 2390], stack: 'total' },
      ]);
      const explicitMax = lineOption([{ data: [2310, 2205, 2140] }]);
      explicitMax.yAxis.max = 3000;
      const constant = lineOption([{ data: [2140, 2140] }]);

      for (const option of [stacked, explicitMax, constant]) {
        applyNiceAxisRange(option);
        expect(option.yAxis.min).toBe(0);
      }
    });
  });
});
