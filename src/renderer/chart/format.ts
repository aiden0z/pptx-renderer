import { SafeXmlNode } from '../../parser/XmlParser';

const MAX_CHART_CACHE_POINTS = 10_000;

function getCachePointLimit(cache: SafeXmlNode): number {
  const declared = cache.child('ptCount').numAttr('val');
  let maxPresentIndex = -1;

  for (const pt of cache.children('pt')) {
    const idx = pt.numAttr('idx');
    if (idx !== undefined && Number.isInteger(idx) && idx >= 0 && idx < MAX_CHART_CACHE_POINTS) {
      maxPresentIndex = Math.max(maxPresentIndex, idx);
    }
  }

  const presentCount = maxPresentIndex + 1;
  if (declared === undefined || !Number.isFinite(declared) || declared < 0) {
    return presentCount;
  }

  const declaredCount = Math.floor(declared);
  if (declaredCount > MAX_CHART_CACHE_POINTS) {
    return presentCount;
  }

  return Math.min(Math.max(declaredCount, presentCount), MAX_CHART_CACHE_POINTS);
}

function isCachePointInRange(idx: number | undefined, pointLimit: number): idx is number {
  return (
    idx !== undefined &&
    Number.isInteger(idx) &&
    idx >= 0 &&
    idx < pointLimit &&
    idx < MAX_CHART_CACHE_POINTS
  );
}

/** Reference caches win when populated; empty/missing caches may use inline data. */
function resolveDataCache(refNode: SafeXmlNode, kind: 'str' | 'num'): SafeXmlNode {
  const candidates = [
    refNode.child(`${kind}Ref`).child(`${kind}Cache`),
    refNode.child(`${kind}Lit`),
    refNode.child(`${kind}Cache`),
  ];
  return (
    candidates.find((cache) => cache.children('pt').length > 0) ??
    candidates.find((cache) => cache.exists()) ??
    candidates[0]
  );
}

export function extractStringValues(refNode: SafeXmlNode): string[] {
  const cache = resolveDataCache(refNode, 'str');

  if (cache.children('pt').length === 0) {
    const numCache = resolveDataCache(refNode, 'num');
    if (numCache.exists() && (!cache.exists() || numCache.children('pt').length > 0)) {
      return extractNumericValuesAsStrings(numCache);
    }
    if (!cache.exists()) return [];
  }

  const pointLimit = getCachePointLimit(cache);
  const values: string[] = new Array(pointLimit).fill('');

  for (const pt of cache.children('pt')) {
    const idx = pt.numAttr('idx');
    if (isCachePointInRange(idx, pointLimit)) {
      const v = pt.child('v').text();
      values[idx] = v;
    }
  }

  return values;
}

export function extractFormatCode(refNode: SafeXmlNode): string | undefined {
  const cache = resolveDataCache(refNode, 'num');

  if (!cache.exists()) return undefined;

  const fc = cache.child('formatCode');
  if (!fc.exists()) return undefined;

  const text = fc.text();
  return text || undefined;
}

function splitFormatSections(formatCode: string): string[] {
  const sections: string[] = [];
  let current = '';
  let inQuote = false;

  for (let i = 0; i < formatCode.length; i++) {
    const ch = formatCode[i];
    if (ch === '"') {
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuote) {
      sections.push(current);
      current = '';
      continue;
    }
    current += ch;
  }

  sections.push(current);
  return sections;
}

const FORMAT_COLOR = /^(black|blue|cyan|green|magenta|red|white|yellow|color\d{1,2})$/i;
const DIGIT_PLACEHOLDER = /[0#?]/;

function countZeros(placeholders: string): number {
  return placeholders.replace(/[^0]/g, '').length;
}

/**
 * Formats a number with an Office number format: digit placeholders (`0 # ?`), the decimal
 * point, grouping and scaling commas, percent, the negative and zero sections, and the
 * literal text around the digits (`"…"`, `\x`, `$` and other symbols, `[$€-407]` currency).
 * Returns undefined for formats it does not cover (dates and times, scientific notation,
 * fractions, text, conditions), so the caller keeps its older handling for those.
 */
function formatOfficeNumber(value: number, formatCode: string): string | undefined {
  const sections = splitFormatSections(formatCode);
  let section = sections[0];
  let sign = '';
  if (value < 0 && sections.length > 1) section = sections[1];
  else if (value === 0 && sections.length > 2) section = sections[2];
  else if (value < 0) sign = '-';

  let before = '';
  let after = '';
  let placeholders: string | undefined;
  let percent = 0;

  for (let i = 0; i < section.length; i++) {
    const ch = section[i];
    let literal: string;

    if (ch === '"') {
      const end = section.indexOf('"', i + 1);
      const stop = end < 0 ? section.length : end;
      literal = section.slice(i + 1, stop);
      i = stop;
    } else if (ch === '\\') {
      literal = section[++i] ?? '';
    } else if (ch === '_') {
      // A space as wide as the next character (alignment padding).
      i++;
      literal = ' ';
    } else if (ch === '*') {
      // Repeat the next character to fill the cell: nothing to fill in a chart.
      i++;
      continue;
    } else if (ch === '[') {
      const end = section.indexOf(']', i);
      if (end < 0) return undefined;
      const directive = section.slice(i + 1, end);
      i = end;
      if (FORMAT_COLOR.test(directive)) continue;
      if (!directive.startsWith('$')) return undefined; // conditions, elapsed time
      literal = directive.slice(1).split('-')[0];
    } else if (
      DIGIT_PLACEHOLDER.test(ch) ||
      (ch === '.' && DIGIT_PLACEHOLDER.test(section[i + 1] ?? ''))
    ) {
      // One run of digits only: a second one is a fraction or an exponent.
      if (placeholders !== undefined) return undefined;
      let end = i;
      while (end < section.length && /[0#?.,]/.test(section[end])) end++;
      placeholders = section.slice(i, end);
      i = end - 1;
      continue;
    } else if (ch === '@' || /[A-Za-z]/.test(ch)) {
      return undefined; // text, dates and times, scientific notation, General
    } else {
      if (ch === '%') percent++;
      literal = ch;
    }

    if (placeholders === undefined) before += literal;
    else after += literal;
  }

  if (placeholders === undefined) return `${sign}${before}${after}`.trim();

  // Commas at the end of the digits, or just before the decimal point, divide by 1000 each.
  let thousands = 0;
  const digits = placeholders.replace(/,+(?=\.|$)/, (commas) => {
    thousands = commas.length;
    return '';
  });
  const point = digits.indexOf('.');
  const integerPart = point < 0 ? digits : digits.slice(0, point);
  const fractionPart = point < 0 ? '' : digits.slice(point + 1).replace(/,/g, '');
  const maxFraction = Math.min(fractionPart.length, 20);

  let number = ((Math.abs(value) * 100 ** percent) / 1000 ** thousands).toLocaleString('en-US', {
    useGrouping: integerPart.includes(','),
    minimumIntegerDigits: Math.min(Math.max(countZeros(integerPart), 1), 21),
    minimumFractionDigits: Math.min(countZeros(fractionPart), maxFraction),
    maximumFractionDigits: maxFraction,
  });
  // Without a 0 before the point, a lone leading zero is not shown (".5", or nothing for 0).
  if (countZeros(integerPart) === 0 && number.startsWith('0')) number = number.slice(1);
  if (point >= 0 && fractionPart === '') number += '.';

  return `${sign}${before}${number}${after}`.trim();
}

export function formatValue(value: number, formatCode: string | undefined): string {
  if (!formatCode || formatCode === 'General') {
    if (Number.isInteger(value)) return String(value);
    return parseFloat(value.toFixed(2)).toString();
  }

  const officeNumber = formatOfficeNumber(value, formatCode);
  if (officeNumber !== undefined) return officeNumber;

  // Only an unquoted, unescaped % is the percent operator.
  if (formatCode.replace(/"[^"]*"|\\./g, '').includes('%')) {
    const match = formatCode.match(/0\.(0+)%/);
    const decimals = match ? match[1].length : 0;
    const pctValue = value * 100;
    return `${pctValue.toFixed(decimals)}%`;
  }

  const decMatch = formatCode.match(/\.(0+|#+)/);
  if (decMatch) {
    const decimals = decMatch[1].length;
    return parseFloat(value.toFixed(decimals)).toString();
  }

  if (/^[#0,]+$/.test(formatCode.replace(/[[\]"\\]/g, ''))) {
    return Math.round(value).toString();
  }

  if (Number.isInteger(value)) return String(value);
  return parseFloat(value.toFixed(2)).toString();
}

export function extractNumericValues(refNode: SafeXmlNode): number[] {
  return extractNumericValuesWithBlanks(refNode).values;
}

interface NumericValuesWithBlanks {
  values: number[];
  blankIndices: Set<number>;
}

export function extractNumericValuesWithBlanks(refNode: SafeXmlNode): NumericValuesWithBlanks {
  const cache = resolveDataCache(refNode, 'num');

  if (!cache.exists()) return { values: [], blankIndices: new Set() };

  const pointLimit = getCachePointLimit(cache);
  const values: number[] = new Array(pointLimit).fill(0);
  const blankIndices = new Set<number>();
  for (let i = 0; i < pointLimit; i++) blankIndices.add(i);

  for (const pt of cache.children('pt')) {
    const idx = pt.numAttr('idx');
    if (isCachePointInRange(idx, pointLimit)) {
      const raw = pt.child('v').text().trim();
      const v = parseFloat(raw);
      if (raw !== '' && !isNaN(v)) {
        values[idx] = v;
        blankIndices.delete(idx);
      }
    }
  }

  return { values, blankIndices };
}

function extractNumericValuesAsStrings(cache: SafeXmlNode): string[] {
  const pointLimit = getCachePointLimit(cache);
  const values: string[] = new Array(pointLimit).fill('');

  const fc = cache.child('formatCode').text();
  const isDateFmt = fc && /[yYmMdD]/.test(fc) && !/[#0]/.test(fc);

  for (const pt of cache.children('pt')) {
    const idx = pt.numAttr('idx');
    if (isCachePointInRange(idx, pointLimit)) {
      const raw = pt.child('v').text();
      if (isDateFmt && raw) {
        values[idx] = excelSerialToDateString(parseFloat(raw));
      } else {
        values[idx] = raw;
      }
    }
  }

  return values;
}

export function excelSerialToDateString(serial: number): string {
  if (!Number.isFinite(serial) || serial < 1) return String(serial);
  const adjusted = serial > 59 ? serial - 1 : serial;
  const epochUtc = Date.UTC(1899, 11, 31);
  const date = new Date(epochUtc + adjusted * 86400000);
  return `${date.getUTCFullYear()}/${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
}
