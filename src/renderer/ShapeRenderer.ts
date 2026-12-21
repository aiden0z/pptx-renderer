/**
 * Shape renderer — converts ShapeNodeData into positioned HTML/SVG elements.
 */

import { ShapeNodeData, LineEndInfo, TextBody } from '../model/nodes/ShapeNode';
import { RenderContext } from './RenderContext';
import { parseOoxmlBool } from '../parser/booleans';
import { isExternalTargetMode } from '../parser/RelParser';
import { applyReflectionEffect } from './ReflectionRenderer';

/** True if the text body has at least one non-empty run (avoids covering shapes with empty placeholder text). */
function hasVisibleText(textBody: TextBody): boolean {
  for (const p of textBody.paragraphs) {
    for (const r of p.runs) {
      if (r.text != null && r.text.trim().length > 0) return true;
    }
  }
  return false;
}

function isSingleLineTextBody(textBody: TextBody): boolean {
  let visibleParagraphCount = 0;
  for (const p of textBody.paragraphs) {
    const hasVisibleRun = p.runs.some((r) => r.text != null && r.text.length > 0);
    if (!hasVisibleRun) continue;
    visibleParagraphCount++;
    if (visibleParagraphCount > 1 || p.runs.some((r) => r.text === '\n')) return false;
  }
  return visibleParagraphCount === 1;
}

function hasExplicitCenteredParagraph(textBody: TextBody): boolean {
  const visibleParagraphs = textBody.paragraphs.filter((p) =>
    p.runs.some((r) => r.text != null && r.text.length > 0),
  );
  if (visibleParagraphs.length === 0) return false;
  return visibleParagraphs.every((p) => p.properties?.attr('algn') === 'ctr');
}

const IMPLICIT_SINGLE_LINE_LABEL_MAX_CHARS = 36;
// Native PowerPoint CJK probes use slightly tighter boxes when separate paragraphs create
// multiple browser line boxes. Explicit OOXML line spacing still overrides these defaults.
const OFFICE_SINGLE_PARAGRAPH_LINE_HEIGHT = '1.18';
const OFFICE_MULTI_PARAGRAPH_LINE_HEIGHT = '1.16';

function visibleTextLength(textBody: TextBody): number {
  const text = textBody.paragraphs
    .flatMap((p) => p.runs.map((r) => r.text ?? ''))
    .join('')
    .replace(/\s+/g, '');
  return Array.from(text).length;
}

function isShortImplicitSingleLineLabel(textBody: TextBody): boolean {
  const length = visibleTextLength(textBody);
  return length > 0 && length <= IMPLICIT_SINGLE_LINE_LABEL_MAX_CHARS;
}

function visibleParagraphCount(textBody: TextBody): number {
  return textBody.paragraphs.filter((paragraph) =>
    paragraph.runs.some((run) => run.text != null && run.text.length > 0),
  ).length;
}

function hasExplicitVisibleRunFontSize(textBody: TextBody): boolean {
  return textBody.paragraphs.some((paragraph) =>
    paragraph.runs.some(
      (run) =>
        run.text != null && run.text.length > 0 && run.properties?.numAttr('sz') !== undefined,
    ),
  );
}

function hasExplicitParagraphSpacing(textBody: TextBody): boolean {
  return textBody.paragraphs.some((paragraph) => {
    const pPr = paragraph.properties;
    return (
      pPr?.child('lnSpc').exists() || pPr?.child('spcBef').exists() || pPr?.child('spcAft').exists()
    );
  });
}

function paragraphHasBullet(
  textBody: TextBody,
  paragraph: TextBody['paragraphs'][number],
): boolean {
  const candidates = [
    paragraph.properties,
    textBody.listStyle?.child(`lvl${paragraph.level + 1}pPr`),
    textBody.listStyle?.child('defPPr'),
  ];

  for (const pPr of candidates) {
    if (!pPr?.exists()) continue;
    if (pPr.child('buNone').exists()) return false;
    if (
      pPr.child('buChar').exists() ||
      pPr.child('buAutoNum').exists() ||
      pPr.child('buBlip').exists()
    ) {
      return true;
    }
  }
  return false;
}

function hasBulletParagraph(textBody: TextBody): boolean {
  return textBody.paragraphs.some(
    (p) =>
      p.runs.some((r) => r.text != null && r.text.length > 0) && paragraphHasBullet(textBody, p),
  );
}

function isTitlePlaceholder(placeholder: ShapeNodeData['placeholder']): boolean {
  return placeholder?.type === 'title' || placeholder?.type === 'ctrTitle';
}
import {
  resolveFill,
  resolveLineStyle,
  resolveGradientStroke,
  resolveGradientFill,
  resolveColorToCss,
  resolveColor,
  resolveThemeFillReference,
  getFocusedGradientStops,
} from './StyleResolver';
import { applyShapeBackgroundFill } from './ShapeBackgroundFill';
import { renderTextBody, resolveTextFields, type DrawingMLVerticalTextMode } from './TextRenderer';
import { renderCustomGeometry } from '../shapes/customGeometry';
import {
  getPresetShapePath,
  getActionButtonIconPath,
  getMultiPathPreset,
  PresetSubPath,
} from '../shapes/presets';
import {
  getOoxmlPresetTextRectangle,
  ooxmlPresetRuntimeMultiPathShapeNames,
} from '../shapes/ooxmlGeometryRuntime';
import { emuToPx } from '../parser/units';
import { applyTint, hexToRgb, rgbToHex } from '../utils/color';
import { SafeXmlNode } from '../parser/XmlParser';
import { findMediaByTarget, findMediaByTargetAsync, getOrCreateBlobUrl } from '../utils/media';
import { isAllowedExternalMediaUrl, isAllowedExternalUrl } from '../utils/urlSafety';
import { getEffectiveBodyPrChild, parseTextPercentage } from './TextBodyProperties';
import { cssFontFamilyStack, resolveThemeFontStack } from './fontResolver';
import { resolveSlideNavigationIndex, slideJumpTitle } from './navigation';
import { scaleCssLengthForTransform } from './cssValues';
import {
  flipAbsoluteSvgPathData,
  parseMoveArcPathData,
  parseMoveCubicPathData,
  parseMoveLinePathData,
  parseSimpleMoveLinePathData,
} from './pathData';
import {
  appendStaticShape3DEffects,
  applyStaticShape3DTextPlane,
  buildStaticShape3DPlan,
  type StaticShape3DPlan,
} from './Shape3DRenderer';

const ooxmlRuntimeMultiPathShapeNameSet = new Set(
  ooxmlPresetRuntimeMultiPathShapeNames.map((name) => name.toLowerCase()),
);

function classifyShape3DCustomGeometry(
  customGeometry: SafeXmlNode | undefined,
): 'multi-contour-cubic' | undefined {
  if (!customGeometry?.exists()) return undefined;
  for (const listName of ['avLst', 'gdLst', 'ahLst', 'cxnLst']) {
    const list = customGeometry.child(listName);
    if (!list.exists() || list.allChildren().length > 0) return undefined;
  }
  const textRect = customGeometry.child('rect');
  if (
    !textRect.exists() ||
    textRect.element?.attributes.length !== 4 ||
    textRect.attr('l') !== 'l' ||
    textRect.attr('t') !== 't' ||
    textRect.attr('r') !== 'r' ||
    textRect.attr('b') !== 'b'
  ) {
    return undefined;
  }
  const paths = customGeometry.child('pathLst').children('path');
  if (paths.length !== 1) return undefined;
  const path = paths[0];
  const coordinateWidth = path.numAttr('w');
  const coordinateHeight = path.numAttr('h');
  if (
    coordinateWidth !== 1000 ||
    coordinateHeight !== 1000 ||
    path.element?.attributes.length !== 2 ||
    path.attr('fill') !== undefined ||
    path.attr('stroke') !== undefined
  ) {
    return undefined;
  }

  const commands = path.allChildren();
  const allowedCommands = new Set(['moveTo', 'lnTo', 'cubicBezTo', 'close']);
  let moveCount = 0;
  let closeCount = 0;
  let cubicCount = 0;
  let contourOpen = false;
  for (const command of commands) {
    if (!allowedCommands.has(command.localName)) return undefined;
    if (command.localName === 'close') {
      if (!contourOpen || command.allChildren().length > 0) return undefined;
      contourOpen = false;
      closeCount += 1;
      continue;
    }
    if (command.localName === 'moveTo') {
      if (contourOpen) return undefined;
      contourOpen = true;
    } else if (!contourOpen) {
      return undefined;
    }
    const points = command.children('pt');
    const expectedPoints = command.localName === 'cubicBezTo' ? 3 : 1;
    if (
      points.length !== expectedPoints ||
      command.allChildren().length !== expectedPoints ||
      points.some((point) => {
        const x = point.attr('x');
        const y = point.attr('y');
        const numericX = Number(x);
        const numericY = Number(y);
        return (
          x === undefined ||
          y === undefined ||
          !Number.isFinite(numericX) ||
          !Number.isFinite(numericY) ||
          numericX < 0 ||
          numericX > 1000 ||
          numericY < 0 ||
          numericY > 1000
        );
      })
    ) {
      return undefined;
    }
    if (command.localName === 'moveTo') moveCount += 1;
    if (command.localName === 'cubicBezTo') cubicCount += 1;
  }
  return !contourOpen && moveCount >= 2 && closeCount === moveCount && cubicCount >= 1
    ? 'multi-contour-cubic'
    : undefined;
}

function appendTransform(el: HTMLElement, transform: string): void {
  el.style.transform = `${el.style.transform || ''} ${transform}`.trim();
}

function appendCssFilter(el: HTMLElement, filter: string): void {
  const current = el.style.filter.trim();
  el.style.filter = current ? `${current} ${filter}` : filter;
}

function formatPathNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}

function resolveGlowFilter(glow: SafeXmlNode, ctx: RenderContext): string | undefined {
  const radiusPx = emuToPx(glow.numAttr('rad') ?? 0);
  if (!(radiusPx > 0)) return undefined;

  const { color, alpha } = resolveColor(glow, ctx);
  if (!color || alpha <= 0) return undefined;

  const hex = color.startsWith('#') ? color : `#${color}`;
  const { r, g, b } = hexToRgb(hex);
  return `drop-shadow(0px 0px ${radiusPx.toFixed(1)}px rgba(${r},${g},${b},${alpha.toFixed(3)}))`;
}

function applyGlowFilter(el: HTMLElement, glow: SafeXmlNode, ctx: RenderContext): void {
  const filter = resolveGlowFilter(glow, ctx);
  if (!filter) return;
  appendCssFilter(el, filter);
}

function expandCssLengthForScale(length: string, scale: number): string {
  return scaleCssLengthForTransform(length, scale);
}

function applyVerticalTextFlow(
  el: HTMLElement,
  anchor: string | null | undefined,
  textOrientation?: 'upright' | 'sideways',
  writingMode: 'vertical-rl' | 'vertical-lr' = 'vertical-rl',
): void {
  el.style.writingMode = writingMode;
  // In vertical writing the DrawingML anchor maps to the horizontal block axis.
  // The inline axis still begins at the physical top of the text frame.
  el.style.justifyContent =
    anchor === 'b' ? 'flex-end' : anchor === 'ctr' ? 'center' : 'flex-start';
  el.style.alignItems = 'flex-start';
  if (textOrientation) {
    el.style.textOrientation = textOrientation;
  }
  if (textOrientation === 'upright') {
    el.style.whiteSpace = 'normal';
  }
}

const WRAPPED_AUTOFIT_HEIGHT_TOLERANCE = 1.1;
// Single-paragraph CJK spAutoFit boxes are especially sensitive to browser font
// metric overhang; allow a larger margin without applying one-line shrink.
const SINGLE_PARAGRAPH_WRAPPED_AUTOFIT_HEIGHT_TOLERANCE = 1.25;
const WRAPPED_AUTOFIT_WIDTH_TOLERANCE_PX = 1;
const NO_AUTOFIT_TITLE_METRIC_SCALE_FLOOR = 0.9;
const SP_AUTOFIT_UNWRAPPED_WIDTH_SCALE_FLOOR = 0.9;
const NEAR_FIT_SINGLE_LINE_WRAP_SCALE_FLOOR = 0.98;

function getSupportedTextWarpPreset(textBody: TextBody): 'textArchDown' | 'textArchUp' | null {
  const prstTxWarp = textBody.bodyProperties?.child('prstTxWarp');
  const preset = prstTxWarp?.attr('prst');
  return preset === 'textArchDown' || preset === 'textArchUp' ? preset : null;
}

function getSingleLineWarpText(textBody: TextBody): string | null {
  let text = '';
  let visibleParagraphCount = 0;
  for (const paragraph of textBody.paragraphs) {
    const visibleRuns = paragraph.runs.filter((run) => run.text != null && run.text.length > 0);
    if (visibleRuns.length === 0) continue;
    visibleParagraphCount++;
    if (visibleParagraphCount > 1 || visibleRuns.some((run) => run.text === '\n')) return null;
    text += visibleRuns.map((run) => run.text).join('');
  }
  return text.length > 0 ? text : null;
}

function getFirstVisibleRunProperties(textBody: TextBody): SafeXmlNode | undefined {
  for (const paragraph of textBody.paragraphs) {
    for (const run of paragraph.runs) {
      if (run.text != null && run.text.length > 0) return run.properties;
    }
  }
  return undefined;
}

function buildTextArchPath(preset: 'textArchDown' | 'textArchUp', w: number, h: number): string {
  const padX = Math.min(Math.max(w * 0.04, 4), 18);
  const startX = padX;
  const endX = Math.max(startX, w - padX);
  if (preset === 'textArchDown') {
    const y = h * 0.36;
    return `M${startX},${y} Q${w / 2},${h * 0.9} ${endX},${y}`;
  }
  const y = h * 0.66;
  return `M${startX},${y} Q${w / 2},${h * 0.08} ${endX},${y}`;
}

function renderWarpedTextBody(node: ShapeNodeData, ctx: RenderContext): SVGSVGElement | null {
  if (!node.textBody) return null;
  const preset = getSupportedTextWarpPreset(node.textBody);
  if (!preset) return null;
  const text = getSingleLineWarpText(node.textBody);
  if (!text) return null;

  const rPr = getFirstVisibleRunProperties(node.textBody);
  const fontSize = rPr?.numAttr('sz') !== undefined ? rPr.numAttr('sz')! / 100 : 12;
  const fontStack = resolveThemeFontStack(
    [
      rPr?.child('latin').attr('typeface'),
      rPr?.child('ea').attr('typeface'),
      rPr?.child('cs').attr('typeface'),
    ],
    ctx,
    [rPr?.attr('lang'), rPr?.attr('altLang')],
  );
  const fontWeight = parseOoxmlBool(rPr?.attr('b')) ? 'bold' : undefined;
  const solidFill = rPr?.child('solidFill');
  const fill = solidFill?.exists() ? resolveColorToCss(solidFill, ctx) : '#000000';

  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${node.size.w} ${node.size.h}`);
  svg.setAttribute('width', String(node.size.w));
  svg.setAttribute('height', String(node.size.h));
  svg.style.position = 'absolute';
  svg.style.left = '0';
  svg.style.top = '0';
  svg.style.overflow = 'visible';

  const defs = document.createElementNS(svgNs, 'defs');
  const path = document.createElementNS(svgNs, 'path');
  const pathId = `text-warp-${++gradientIdCounter}`;
  path.setAttribute('id', pathId);
  path.setAttribute('d', buildTextArchPath(preset, node.size.w, node.size.h));
  path.setAttribute('fill', 'none');
  defs.appendChild(path);
  svg.appendChild(defs);

  const textEl = document.createElementNS(svgNs, 'text');
  textEl.setAttribute('font-size', `${fontSize}pt`);
  if (fontStack.length > 0) textEl.setAttribute('font-family', cssFontFamilyStack(fontStack));
  if (fontWeight) textEl.setAttribute('font-weight', fontWeight);
  textEl.setAttribute('fill', fill);
  textEl.setAttribute('dominant-baseline', 'middle');

  const textPath = document.createElementNS(svgNs, 'textPath');
  textPath.setAttribute('href', `#${pathId}`);
  textPath.setAttribute('startOffset', '50%');
  textPath.setAttribute('text-anchor', 'middle');
  textPath.setAttribute('xml:space', 'preserve');
  textPath.textContent = text;
  textEl.appendChild(textPath);
  svg.appendChild(textEl);

  return svg;
}

// ---------------------------------------------------------------------------
// Shape blipFill (image fill) — resolve to blob URL for reuse (e.g. SVG/PNG in process diagrams)
// ---------------------------------------------------------------------------

/** Resolve shape blipFill to a blob URL so we can render it (e.g. slide 23 process graphic). */
function resolveShapeBlipUrl(blipFill: SafeXmlNode, ctx: RenderContext): string | null {
  const blip = blipFill.child('blip');
  const embedId = blip.attr('embed') ?? blip.attr('r:embed');
  const linkId = blip.attr('link') ?? blip.attr('r:link');
  const relId = embedId ?? linkId;
  if (!relId) return null;
  const rel = ctx.slide.rels.get(relId);
  if (!rel) return null;
  if (isExternalTargetMode(rel.targetMode)) {
    return isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : null;
  }
  const resolved = findMediaByTarget(rel.target, ctx.presentation.media);
  if (!resolved) return null;
  const { mediaPath, data } = resolved;
  return getOrCreateBlobUrl(mediaPath, data, ctx.mediaUrlCache);
}

async function resolveShapeBlipUrlAsync(
  blipFill: SafeXmlNode,
  ctx: RenderContext,
): Promise<string | null> {
  const blip = blipFill.child('blip');
  const embedId = blip.attr('embed') ?? blip.attr('r:embed');
  const linkId = blip.attr('link') ?? blip.attr('r:link');
  const relId = embedId ?? linkId;
  if (!relId) return null;
  const rel = ctx.slide.rels.get(relId);
  if (!rel) return null;
  if (isExternalTargetMode(rel.targetMode)) {
    return isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : null;
  }
  const resolved = await findMediaByTargetAsync(
    rel.target,
    ctx.presentation.media,
    ctx.presentation.mediaResolver,
  );
  if (!resolved) return null;
  const { mediaPath, data } = resolved;
  return getOrCreateBlobUrl(mediaPath, data, ctx.mediaUrlCache);
}

function pctAttr(node: SafeXmlNode, name: string): number {
  return (node.numAttr(name) ?? 0) / 1000;
}

function getShapeBlipImagePlacement(
  blipFill: SafeXmlNode,
  bounds: { w: number; h: number },
): { x: number; y: number; w: number; h: number; preserveAspectRatio: string } {
  const stretch = blipFill.child('stretch');
  if (!stretch.exists()) {
    return { x: 0, y: 0, w: bounds.w, h: bounds.h, preserveAspectRatio: 'xMidYMid slice' };
  }

  const fillRect = stretch.child('fillRect');
  const left = fillRect.exists() ? pctAttr(fillRect, 'l') : 0;
  const top = fillRect.exists() ? pctAttr(fillRect, 't') : 0;
  const right = fillRect.exists() ? pctAttr(fillRect, 'r') : 0;
  const bottom = fillRect.exists() ? pctAttr(fillRect, 'b') : 0;

  return {
    x: bounds.w * (left / 100),
    y: bounds.h * (top / 100),
    w: bounds.w * ((100 - left - right) / 100),
    h: bounds.h * ((100 - top - bottom) / 100),
    preserveAspectRatio: 'none',
  };
}

function appendShapeBlipImage(
  svgNs: string,
  svg: SVGSVGElement,
  defs: SVGDefsElement,
  blipFill: SafeXmlNode,
  pathD: string,
  bounds: { w: number; h: number },
  blipUrl: string,
  beforeNode?: ChildNode | null,
): void {
  const clipId = `shape-clip-${++gradientIdCounter}`;
  const clipPath = document.createElementNS(svgNs, 'clipPath');
  clipPath.setAttribute('id', clipId);
  const clipPathPath = document.createElementNS(svgNs, 'path');
  clipPathPath.setAttribute('d', pathD);
  clipPath.appendChild(clipPathPath);
  defs.appendChild(clipPath);

  const image = document.createElementNS(svgNs, 'image');
  const placement = getShapeBlipImagePlacement(blipFill, bounds);
  image.setAttributeNS('http://www.w3.org/1999/xlink', 'href', blipUrl);
  image.setAttribute('x', String(placement.x));
  image.setAttribute('y', String(placement.y));
  image.setAttribute('width', String(placement.w));
  image.setAttribute('height', String(placement.h));
  image.setAttribute('clip-path', `url(#${clipId})`);
  image.setAttribute('preserveAspectRatio', placement.preserveAspectRatio);

  if (!defs.parentNode) {
    svg.appendChild(defs);
  }
  if (beforeNode?.parentNode === svg) {
    svg.insertBefore(image, beforeNode);
  } else {
    svg.appendChild(image);
  }
}

// ---------------------------------------------------------------------------
// Line End Marker (Arrowhead) Helpers
// ---------------------------------------------------------------------------

let markerIdCounter = 0;
let gradientIdCounter = 0;
const DEFAULT_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS = 1 / 2;
const BOUNDED_ZERO_DISTANCE_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS = 3 / 8;
const BOUNDED_SCALED_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS = 1 / 3;
const BOUNDED_OUTER_SHADOW_GROUP_SCALE = 1.25;
const BOUNDED_OUTER_SHADOW_BLUR_RADII = new Set([50800, 76200, 101600, 115455, 127000, 317500]);
const BOUNDED_OUTER_SHADOW_DISTANCES = new Set([0, 38100, 46182, 50800, 76200, 127000]);
const BOUNDED_OUTER_SHADOW_DIRECTIONS = new Set([0, 2700000, 5400000, 8100000]);
const BOUNDED_OUTER_SHADOW_SCALES = new Set([92000, 100000, 102000]);
const BOUNDED_OUTER_SHADOW_ALIGNMENTS = new Set<OuterShadowAlignment>(['b', 'ctr', 'tr']);

function applySvgDropShadowFilter(
  svgNs: string,
  defs: SVGDefsElement,
  target: SVGElement,
  bounds: { x?: number; y?: number; w: number; h: number },
  shadow: {
    dx: number;
    dy: number;
    blur: number;
    color: { r: number; g: number; b: number };
    opacity: number;
    colorInterpolation?: 'linearRGB' | 'sRGB';
    stdDeviationScale?: number;
  },
): void {
  const filterId = `shape-shadow-${++gradientIdCounter}`;
  const filter = document.createElementNS(svgNs, 'filter');
  const margin = Math.max(Math.abs(shadow.dx), Math.abs(shadow.dy)) + shadow.blur * 4 + 4;
  const boundsX = bounds.x ?? 0;
  const boundsY = bounds.y ?? 0;
  filter.setAttribute('id', filterId);
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  if (shadow.colorInterpolation) {
    filter.setAttribute('color-interpolation-filters', shadow.colorInterpolation);
  }
  filter.setAttribute('x', String(boundsX - margin));
  filter.setAttribute('y', String(boundsY - margin));
  filter.setAttribute('width', String(bounds.w + margin * 2));
  filter.setAttribute('height', String(bounds.h + margin * 2));

  const dropShadow = document.createElementNS(svgNs, 'feDropShadow');
  dropShadow.setAttribute('dx', shadow.dx.toFixed(1));
  dropShadow.setAttribute('dy', shadow.dy.toFixed(1));
  dropShadow.setAttribute(
    'stdDeviation',
    Math.max(
      0,
      shadow.blur * (shadow.stdDeviationScale ?? DEFAULT_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS),
    ).toFixed(2),
  );
  dropShadow.setAttribute(
    'flood-color',
    `rgb(${shadow.color.r},${shadow.color.g},${shadow.color.b})`,
  );
  dropShadow.setAttribute('flood-opacity', shadow.opacity.toFixed(4));
  filter.appendChild(dropShadow);
  defs.appendChild(filter);
  if (!defs.parentNode && target.ownerSVGElement) {
    target.ownerSVGElement.insertBefore(defs, target.ownerSVGElement.firstChild);
  }
  target.setAttribute('filter', `url(#${filterId})`);
}

type OuterShadowAlignment = 'tl' | 't' | 'tr' | 'l' | 'ctr' | 'r' | 'bl' | 'b' | 'br';

function normalizeOuterShadowAlignment(value: string | undefined): OuterShadowAlignment {
  const normalized = value?.toLowerCase();
  if (
    normalized === 'tl' ||
    normalized === 't' ||
    normalized === 'tr' ||
    normalized === 'l' ||
    normalized === 'ctr' ||
    normalized === 'r' ||
    normalized === 'bl' ||
    normalized === 'b' ||
    normalized === 'br'
  ) {
    return normalized;
  }
  return 'b';
}

function isBoundedOuterShadowAlignment(value: string | undefined): boolean {
  if (value == null) return true;
  const normalized = value.toLowerCase() as OuterShadowAlignment;
  return BOUNDED_OUTER_SHADOW_ALIGNMENTS.has(normalized);
}

function isOpaqueCssColor(value: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(value);
}

function getOuterShadowAlignmentAnchor(
  bounds: { x?: number; y?: number; w: number; h: number },
  alignment: OuterShadowAlignment,
): { x: number; y: number } {
  const left = bounds.x ?? 0;
  const top = bounds.y ?? 0;
  const centerX = left + bounds.w / 2;
  const centerY = top + bounds.h / 2;
  const right = left + bounds.w;
  const bottom = top + bounds.h;

  const x =
    alignment === 'tl' || alignment === 'l' || alignment === 'bl'
      ? left
      : alignment === 'tr' || alignment === 'r' || alignment === 'br'
        ? right
        : centerX;
  const y =
    alignment === 'tl' || alignment === 't' || alignment === 'tr'
      ? top
      : alignment === 'bl' || alignment === 'b' || alignment === 'br'
        ? bottom
        : centerY;
  return { x, y };
}

function appendScaledOuterShadowSilhouette(
  svgNs: string,
  svg: SVGSVGElement,
  defs: SVGDefsElement,
  sourcePath: SVGPathElement,
  bounds: { x?: number; y?: number; w: number; h: number },
  shadow: {
    dx: number;
    dy: number;
    blur: number;
    scaleX: number;
    scaleY: number;
    alignment: OuterShadowAlignment;
    color: { r: number; g: number; b: number };
    opacity: number;
  },
): void {
  const anchor = getOuterShadowAlignmentAnchor(bounds, shadow.alignment);
  const filterId = `shape-shadow-blur-${++gradientIdCounter}`;
  const filter = document.createElementNS(svgNs, 'filter');
  const boundsX = bounds.x ?? 0;
  const boundsY = bounds.y ?? 0;
  const scaledLeft = anchor.x + (boundsX - anchor.x) * shadow.scaleX + shadow.dx;
  const scaledTop = anchor.y + (boundsY - anchor.y) * shadow.scaleY + shadow.dy;
  const scaledRight = anchor.x + (boundsX + bounds.w - anchor.x) * shadow.scaleX + shadow.dx;
  const scaledBottom = anchor.y + (boundsY + bounds.h - anchor.y) * shadow.scaleY + shadow.dy;
  const margin = shadow.blur * 4 + 4;
  filter.setAttribute('id', filterId);
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  filter.setAttribute('x', String(Math.min(scaledLeft, scaledRight) - margin));
  filter.setAttribute('y', String(Math.min(scaledTop, scaledBottom) - margin));
  filter.setAttribute('width', String(Math.abs(scaledRight - scaledLeft) + margin * 2));
  filter.setAttribute('height', String(Math.abs(scaledBottom - scaledTop) + margin * 2));

  const gaussianBlur = document.createElementNS(svgNs, 'feGaussianBlur');
  gaussianBlur.setAttribute(
    'stdDeviation',
    Math.max(0, shadow.blur * BOUNDED_SCALED_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS).toFixed(2),
  );
  filter.appendChild(gaussianBlur);
  defs.appendChild(filter);
  if (!defs.parentNode) svg.insertBefore(defs, svg.firstChild);

  const group = document.createElementNS(svgNs, 'g');
  group.setAttribute('data-pptx-outer-shadow', 'scaled-silhouette');
  group.setAttribute('data-pptx-shadow-scale-x', String(shadow.scaleX));
  group.setAttribute('data-pptx-shadow-scale-y', String(shadow.scaleY));
  group.setAttribute('data-pptx-shadow-alignment', shadow.alignment);
  group.setAttribute('data-pptx-shadow-anchor-x', String(anchor.x));
  group.setAttribute('data-pptx-shadow-anchor-y', String(anchor.y));
  group.setAttribute('transform', `translate(${shadow.dx} ${shadow.dy})`);
  group.setAttribute('filter', `url(#${filterId})`);

  const silhouette = document.createElementNS(svgNs, 'path');
  silhouette.setAttribute('d', sourcePath.getAttribute('d') ?? '');
  silhouette.setAttribute(
    'transform',
    `translate(${anchor.x} ${anchor.y}) scale(${shadow.scaleX} ${shadow.scaleY}) translate(${-anchor.x} ${-anchor.y})`,
  );
  silhouette.setAttribute('fill', `rgb(${shadow.color.r},${shadow.color.g},${shadow.color.b})`);
  silhouette.setAttribute('fill-opacity', shadow.opacity.toFixed(4));
  silhouette.setAttribute('stroke', 'none');
  const fillRule = sourcePath.getAttribute('fill-rule');
  if (fillRule) silhouette.setAttribute('fill-rule', fillRule);
  group.appendChild(silhouette);
  svg.insertBefore(group, sourcePath);
}

function applySvgInnerShadowFilter(
  svgNs: string,
  defs: SVGDefsElement,
  target: SVGElement,
  bounds: { w: number; h: number },
  shadow: {
    dx: number;
    dy: number;
    blur: number;
    color: { r: number; g: number; b: number };
    opacity: number;
  },
): void {
  const filterId = `shape-inner-shadow-${++gradientIdCounter}`;
  const filter = document.createElementNS(svgNs, 'filter');
  const margin = Math.max(Math.abs(shadow.dx), Math.abs(shadow.dy)) + shadow.blur * 4 + 4;
  filter.setAttribute('id', filterId);
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  filter.setAttribute('x', String(-margin));
  filter.setAttribute('y', String(-margin));
  filter.setAttribute('width', String(bounds.w + margin * 2));
  filter.setAttribute('height', String(bounds.h + margin * 2));

  const offset = document.createElementNS(svgNs, 'feOffset');
  offset.setAttribute('in', 'SourceAlpha');
  offset.setAttribute('dx', shadow.dx.toFixed(1));
  offset.setAttribute('dy', shadow.dy.toFixed(1));
  offset.setAttribute('result', 'innerOffset');
  filter.appendChild(offset);

  const blur = document.createElementNS(svgNs, 'feGaussianBlur');
  blur.setAttribute('in', 'innerOffset');
  blur.setAttribute('stdDeviation', Math.max(0, shadow.blur / 2).toFixed(2));
  blur.setAttribute('result', 'innerBlur');
  filter.appendChild(blur);

  const mask = document.createElementNS(svgNs, 'feComposite');
  mask.setAttribute('in', 'innerBlur');
  mask.setAttribute('in2', 'SourceAlpha');
  mask.setAttribute('operator', 'in');
  mask.setAttribute('result', 'innerMask');
  filter.appendChild(mask);

  const flood = document.createElementNS(svgNs, 'feFlood');
  flood.setAttribute('flood-color', `rgb(${shadow.color.r},${shadow.color.g},${shadow.color.b})`);
  flood.setAttribute('flood-opacity', shadow.opacity.toFixed(4));
  flood.setAttribute('result', 'innerColor');
  filter.appendChild(flood);

  const coloredShadow = document.createElementNS(svgNs, 'feComposite');
  coloredShadow.setAttribute('in', 'innerColor');
  coloredShadow.setAttribute('in2', 'innerMask');
  coloredShadow.setAttribute('operator', 'in');
  coloredShadow.setAttribute('result', 'innerShadow');
  filter.appendChild(coloredShadow);

  const merge = document.createElementNS(svgNs, 'feMerge');
  const sourceNode = document.createElementNS(svgNs, 'feMergeNode');
  sourceNode.setAttribute('in', 'SourceGraphic');
  const shadowNode = document.createElementNS(svgNs, 'feMergeNode');
  shadowNode.setAttribute('in', 'innerShadow');
  merge.appendChild(sourceNode);
  merge.appendChild(shadowNode);
  filter.appendChild(merge);

  defs.appendChild(filter);
  if (!defs.parentNode && target.ownerSVGElement) {
    target.ownerSVGElement.insertBefore(defs, target.ownerSVGElement.firstChild);
  }
  target.setAttribute('filter', `url(#${filterId})`);
}

function applySvgSoftEdgeFilter(
  svgNs: string,
  defs: SVGDefsElement,
  target: SVGElement,
  bounds: { w: number; h: number },
  radius: number,
): void {
  const filterId = `shape-soft-edge-${++gradientIdCounter}`;
  const filter = document.createElementNS(svgNs, 'filter');
  const margin = Math.max(radius * 4 + 4, bounds.w, bounds.h);
  filter.setAttribute('id', filterId);
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  filter.setAttribute('x', String(-margin));
  filter.setAttribute('y', String(-margin));
  filter.setAttribute('width', String(bounds.w + margin * 2));
  filter.setAttribute('height', String(bounds.h + margin * 2));

  const blur = document.createElementNS(svgNs, 'feGaussianBlur');
  blur.setAttribute('in', 'SourceGraphic');
  blur.setAttribute('stdDeviation', Math.max(0, radius / 2).toFixed(2));
  filter.appendChild(blur);

  defs.appendChild(filter);
  if (!defs.parentNode && target.ownerSVGElement) {
    target.ownerSVGElement.insertBefore(defs, target.ownerSVGElement.firstChild);
  }

  const parent = target.parentNode;
  if (!parent) return;
  const group = document.createElementNS(svgNs, 'g');
  group.setAttribute('filter', `url(#${filterId})`);
  parent.insertBefore(group, target);
  group.appendChild(target);
}

function svgDashArrayForKind(dashKind: string, strokeWidth: number): string | null {
  const w = Math.max(strokeWidth, 1);
  switch (dashKind) {
    case 'dot':
    case 'sysDot':
      return `${w},${w * 2}`;
    case 'dash':
    case 'sysDash':
      return `${w * 4},${w * 2}`;
    case 'lgDash':
      return `${w * 8},${w * 3}`;
    case 'dashDot':
    case 'sysDashDot':
      return `${w * 4},${w * 2},${w},${w * 2}`;
    case 'lgDashDot':
      return `${w * 8},${w * 3},${w},${w * 3}`;
    case 'lgDashDotDot':
    case 'sysDashDotDot':
      return `${w * 8},${w * 3},${w},${w * 2},${w},${w * 2}`;
    default:
      return null;
  }
}

function appendSvgPatternFill(
  svgNs: string,
  defs: SVGDefsElement,
  pattFill: SafeXmlNode,
  ctx: RenderContext,
): string | null {
  if (!pattFill.exists()) return null;

  const preset = pattFill.attr('prst') ?? 'solid';
  if (preset === 'solid' || preset === 'solidDmnd') return null;

  const tile = 8;
  const strokeWidth = 1;
  const fgClr = pattFill.child('fgClr');
  const bgClr = pattFill.child('bgClr');
  const fg = fgClr.exists() ? resolveColorToCss(fgClr, ctx) : '#000000';
  const bg = bgClr.exists() ? resolveColorToCss(bgClr, ctx) : '#ffffff';

  const patternId = `shape-pattern-${++gradientIdCounter}`;
  const pattern = document.createElementNS(svgNs, 'pattern');
  pattern.setAttribute('id', patternId);
  pattern.setAttribute('patternUnits', 'userSpaceOnUse');
  pattern.setAttribute('width', String(tile));
  pattern.setAttribute('height', String(tile));

  const rect = document.createElementNS(svgNs, 'rect');
  rect.setAttribute('width', String(tile));
  rect.setAttribute('height', String(tile));
  rect.setAttribute('fill', bg);
  pattern.appendChild(rect);

  let hasForeground = false;
  const addLine = (x1: number, y1: number, x2: number, y2: number, dashArray?: string) => {
    const line = document.createElementNS(svgNs, 'line');
    line.setAttribute('x1', String(x1));
    line.setAttribute('y1', String(y1));
    line.setAttribute('x2', String(x2));
    line.setAttribute('y2', String(y2));
    line.setAttribute('stroke', fg);
    line.setAttribute('stroke-width', String(strokeWidth));
    if (dashArray) line.setAttribute('stroke-dasharray', dashArray);
    pattern.appendChild(line);
    hasForeground = true;
  };
  const addDot = (cx: number, cy: number, radius: number) => {
    const dot = document.createElementNS(svgNs, 'circle');
    dot.setAttribute('cx', String(cx));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', String(radius));
    dot.setAttribute('fill', fg);
    pattern.appendChild(dot);
    hasForeground = true;
  };

  const lineOffset = strokeWidth / 2;
  const dotRadius = strokeWidth;
  const dashArray = `${strokeWidth * 3},${strokeWidth * 2}`;
  let patternYOffset = 0;

  switch (preset) {
    case 'pct5':
    case 'pct10':
    case 'pct20':
    case 'pct25':
      addDot(tile / 2, tile / 2, dotRadius * 0.75);
      break;
    case 'pct30':
    case 'pct40':
    case 'pct50':
    case 'dotGrid':
    case 'dotDmnd':
      addDot(tile / 2, tile / 2, dotRadius);
      break;
    case 'pct60':
    case 'pct70':
    case 'pct75':
    case 'pct80':
    case 'pct90':
    case 'sphere':
    case 'shingle':
    case 'plaid':
    case 'divot':
    case 'zigZag':
      addDot(tile / 2, tile / 2, dotRadius * 1.5);
      break;
    case 'horz':
    case 'ltHorz':
    case 'narHorz':
    case 'dkHorz':
      addLine(0, lineOffset, tile, lineOffset);
      break;
    case 'vert':
    case 'ltVert':
    case 'narVert':
    case 'dkVert':
      addLine(lineOffset, 0, lineOffset, tile);
      break;
    case 'dnDiag':
    case 'ltDnDiag':
    case 'narDnDiag':
    case 'dkDnDiag':
    case 'wdDnDiag':
      addLine(0, tile, tile, 0);
      break;
    case 'upDiag':
    case 'ltUpDiag':
    case 'narUpDiag':
    case 'dkUpDiag':
    case 'wdUpDiag':
      addLine(0, 0, tile, tile);
      break;
    case 'smGrid':
    case 'lgGrid':
    case 'cross':
      patternYOffset = -3;
      addLine(0, lineOffset, tile, lineOffset);
      addLine(lineOffset, 0, lineOffset, tile);
      break;
    case 'smCheck':
    case 'lgCheck':
    case 'diagCross':
    case 'openDmnd':
    case 'trellis':
    case 'weave':
      addLine(0, tile, tile, 0);
      addLine(0, 0, tile, tile);
      break;
    case 'dashHorz':
      addLine(0, lineOffset, tile, lineOffset, dashArray);
      break;
    case 'dashVert':
      addLine(lineOffset, 0, lineOffset, tile, dashArray);
      break;
    case 'dashDnDiag':
      addLine(0, tile, tile, 0, dashArray);
      break;
    case 'dashUpDiag':
      addLine(0, 0, tile, tile, dashArray);
      break;
    default:
      return null;
  }

  if (!hasForeground) return null;
  if (patternYOffset !== 0) pattern.setAttribute('y', String(patternYOffset));
  defs.appendChild(pattern);
  return patternId;
}

function parseCssColorToRgb(color: string): { r: number; g: number; b: number } | null {
  if (!color) return null;
  const hex = color.trim();
  if (hex.startsWith('#')) {
    return hexToRgb(hex);
  }
  const m = hex.match(/rgba?\(([^)]+)\)/i);
  if (!m) return null;
  const parts = m[1].split(',').map((s) => Number.parseFloat(s.trim()));
  if (parts.length < 3 || parts.some((v) => Number.isNaN(v))) return null;
  return {
    r: Math.max(0, Math.min(255, parts[0])),
    g: Math.max(0, Math.min(255, parts[1])),
    b: Math.max(0, Math.min(255, parts[2])),
  };
}

function mixRgb(
  base: { r: number; g: number; b: number },
  target: { r: number; g: number; b: number },
  t: number,
): string {
  const k = Math.max(0, Math.min(1, t));
  return rgbToHex(
    base.r + (target.r - base.r) * k,
    base.g + (target.g - base.g) * k,
    base.b + (target.b - base.b) * k,
  );
}

/**
 * Convert an OOXML gradient angle (in degrees, where 0 = right-to-left in OOXML coords)
 * to SVG linearGradient x1/y1/x2/y2 coordinates (as percentages).
 */
function angleToSvgGradientCoords(angleDeg: number): {
  x1: string;
  y1: string;
  x2: string;
  y2: string;
} {
  // OOXML: 0° = left-to-right, 90° = top-to-bottom (clockwise)
  // Convert to radians for trig
  const rad = (angleDeg * Math.PI) / 180;
  // Calculate direction vector
  const x2 = Math.round(50 + 50 * Math.cos(rad));
  const y2 = Math.round(50 + 50 * Math.sin(rad));
  const x1 = Math.round(50 - 50 * Math.cos(rad));
  const y1 = Math.round(50 - 50 * Math.sin(rad));
  return {
    x1: `${x1}%`,
    y1: `${y1}%`,
    x2: `${x2}%`,
    y2: `${y2}%`,
  };
}

function appendGradientStrokePaint(
  svgNs: string,
  defs: SVGDefsElement,
  gradientStroke: NonNullable<ReturnType<typeof resolveGradientStroke>>,
  bounds: { w: number; h: number },
  isLineLike: boolean,
): { paint: string; width: number } {
  const gradId = `grad-stroke-${++gradientIdCounter}`;
  const linearGrad = document.createElementNS(svgNs, 'linearGradient');
  linearGrad.setAttribute('id', gradId);
  linearGrad.setAttribute('color-interpolation', gradientStroke.colorInterpolation ?? 'linearRGB');
  linearGrad.setAttribute('gradientUnits', 'userSpaceOnUse');

  if (isLineLike || bounds.w <= 1 || bounds.h <= 1) {
    const rad = (gradientStroke.angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const cx = bounds.w / 2;
    const cy = bounds.h / 2;
    const halfLen = Math.max(bounds.w, bounds.h) / 2;
    linearGrad.setAttribute('x1', String(cx - halfLen * cos));
    linearGrad.setAttribute('y1', String(cy - halfLen * sin));
    linearGrad.setAttribute('x2', String(cx + halfLen * cos));
    linearGrad.setAttribute('y2', String(cy + halfLen * sin));
  } else {
    const coords = angleToSvgGradientCoords(gradientStroke.angle);
    linearGrad.setAttribute('x1', String((parseFloat(coords.x1) / 100) * bounds.w));
    linearGrad.setAttribute('y1', String((parseFloat(coords.y1) / 100) * bounds.h));
    linearGrad.setAttribute('x2', String((parseFloat(coords.x2) / 100) * bounds.w));
    linearGrad.setAttribute('y2', String((parseFloat(coords.y2) / 100) * bounds.h));
  }

  for (const stop of gradientStroke.stops) {
    const svgStop = document.createElementNS(svgNs, 'stop');
    svgStop.setAttribute('offset', `${stop.position}%`);
    svgStop.setAttribute('stop-color', stop.color);
    linearGrad.appendChild(svgStop);
  }
  defs.appendChild(linearGrad);

  return {
    paint: `url(#${gradId})`,
    width:
      isLineLike || bounds.w <= 1 || bounds.h <= 1
        ? Math.max(gradientStroke.width, 1)
        : gradientStroke.width,
  };
}

function applySvgStrokePresentation(
  path: SVGPathElement,
  paint: string,
  width: number,
  dashKind: string,
  legacyDash: string,
  linecap: string,
  linejoin: string,
): void {
  path.setAttribute('stroke', paint);
  path.setAttribute('stroke-width', String(width));
  if (linecap) path.setAttribute('stroke-linecap', linecap);
  if (linejoin) path.setAttribute('stroke-linejoin', linejoin);
  const svgDashArray = svgDashArrayForKind(dashKind, width);
  if (svgDashArray) {
    path.setAttribute('stroke-dasharray', svgDashArray);
  } else if (legacyDash === 'dashed') {
    path.setAttribute('stroke-dasharray', `${width * 4},${width * 2}`);
  } else if (legacyDash === 'dotted') {
    path.setAttribute('stroke-dasharray', `${width},${width * 2}`);
  }
}

/**
 * Get the marker size multiplier based on OOXML size string.
 */
function getMarkerSize(size: string | undefined): number {
  switch (size) {
    case 'sm':
      return 0.5;
    case 'lg':
      return 1.5;
    default:
      return 1.0; // 'med' or undefined
  }
}

function getMarkerDimensions(
  info: LineEndInfo,
  strokeWidth: number,
): { markerW: number; markerH: number } {
  const wMul = getMarkerSize(info.w);
  const lenMul = getMarkerSize(info.len);
  // Arrow size proportional to stroke width with an Office-like floor for
  // very thin connectors; otherwise default triangle markers look too skinny.
  const baseLen = Math.max(strokeWidth * 3, 10);
  const baseW = Math.max(strokeWidth * 2.5, 7.5);
  return {
    markerW: baseLen * lenMul,
    markerH: baseW * wMul,
  };
}

function getHeadEndStartInset(info: LineEndInfo, strokeWidth: number): number {
  if (info.type !== 'triangle' && info.type !== 'arrow' && info.type !== 'stealth') return 0;
  return getMarkerDimensions(info, strokeWidth).markerW;
}

function getTailEndEndInset(info: LineEndInfo, strokeWidth: number): number {
  if (info.type !== 'triangle' && info.type !== 'arrow' && info.type !== 'stealth') return 0;
  return getMarkerDimensions(info, strokeWidth).markerW;
}

function isFullyTransparentCssColor(color: string | undefined): boolean {
  if (!color) return true;
  const normalized = color.trim().toLowerCase();
  if (normalized === 'transparent') return true;
  const rgbaMatch = normalized.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)$/);
  return rgbaMatch ? Number(rgbaMatch[1]) <= 0.001 : false;
}

function getGradientMarkerColor(
  stops: Array<{ color: string }>,
  end: 'start' | 'end',
  fallback: string,
): string {
  if (stops.length === 0) return fallback;

  const firstIndex = end === 'start' ? 0 : stops.length - 1;
  const step = end === 'start' ? 1 : -1;
  const preferred = stops[firstIndex]?.color;
  if (preferred && !isFullyTransparentCssColor(preferred)) return preferred;

  for (let i = firstIndex; i >= 0 && i < stops.length; i += step) {
    const color = stops[i]?.color;
    if (color && !isFullyTransparentCssColor(color)) return color;
  }

  return preferred || fallback;
}

type Point = { x: number; y: number };
type CubicSegment = { c1: Point; c2: Point; end: Point };
type ArcSegment = {
  rx: number;
  ry: number;
  xAxisRotation: number;
  largeArc: 0 | 1;
  sweep: 0 | 1;
  end: Point;
};
type ArcDescription = {
  center: Point;
  rx: number;
  ry: number;
  startAngle: number;
  deltaAngle: number;
  xAxisRotation: number;
  sweep: 0 | 1;
};

function lerpPoint(a: Point, b: Point, t: number): Point {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function cubicPoint(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const a = lerpPoint(p0, p1, t);
  const b = lerpPoint(p1, p2, t);
  const c = lerpPoint(p2, p3, t);
  const d = lerpPoint(a, b, t);
  const e = lerpPoint(b, c, t);
  return lerpPoint(d, e, t);
}

function approximateCubicLength(p0: Point, p1: Point, p2: Point, p3: Point, tEnd: number): number {
  const steps = 24;
  let length = 0;
  let prev = p0;
  for (let i = 1; i <= steps; i++) {
    const point = cubicPoint(p0, p1, p2, p3, (tEnd * i) / steps);
    length += Math.hypot(point.x - prev.x, point.y - prev.y);
    prev = point;
  }
  return length;
}

function parseMoveCubicPath(pathD: string): { start: Point; segments: CubicSegment[] } | null {
  return parseMoveCubicPathData(pathD);
}

function formatMoveCubicPath(start: Point, segments: CubicSegment[]): string {
  const out = [`M${formatPathNumber(start.x)},${formatPathNumber(start.y)}`];
  for (const segment of segments) {
    out.push(
      [
        `C${formatPathNumber(segment.c1.x)},${formatPathNumber(segment.c1.y)}`,
        `${formatPathNumber(segment.c2.x)},${formatPathNumber(segment.c2.y)}`,
        `${formatPathNumber(segment.end.x)},${formatPathNumber(segment.end.y)}`,
      ].join(' '),
    );
  }
  return out.join(' ');
}

function parseMoveArcPath(pathD: string): { start: Point; arc: ArcSegment } | null {
  return parseMoveArcPathData(pathD);
}

function vectorAngle(ux: number, uy: number, vx: number, vy: number): number {
  const dot = ux * vx + uy * vy;
  const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
  const angle = Math.acos(Math.min(1, Math.max(-1, len > 0 ? dot / len : 1)));
  return ux * vy - uy * vx < 0 ? -angle : angle;
}

function describeArc(start: Point, arc: ArcSegment): ArcDescription | null {
  if (arc.xAxisRotation !== 0) return null;
  let rx = Math.abs(arc.rx);
  let ry = Math.abs(arc.ry);
  if (!(rx > 0) || !(ry > 0)) return null;

  const dx = (start.x - arc.end.x) / 2;
  const dy = (start.y - arc.end.y) / 2;
  const lambda = (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const dx2 = dx * dx;
  const dy2 = dy * dy;
  const denom = rx2 * dy2 + ry2 * dx2;
  if (!(denom > 0)) return null;

  const sign = arc.largeArc === arc.sweep ? -1 : 1;
  const coef = sign * Math.sqrt(Math.max(0, (rx2 * ry2 - rx2 * dy2 - ry2 * dx2) / denom));
  const cxp = (coef * rx * dy) / ry;
  const cyp = (-coef * ry * dx) / rx;
  const center = {
    x: (start.x + arc.end.x) / 2 + cxp,
    y: (start.y + arc.end.y) / 2 + cyp,
  };
  const ux = (dx - cxp) / rx;
  const uy = (dy - cyp) / ry;
  const vx = (-dx - cxp) / rx;
  const vy = (-dy - cyp) / ry;
  const startAngle = Math.atan2(uy, ux);
  let deltaAngle = vectorAngle(ux, uy, vx, vy);
  if (arc.sweep === 0 && deltaAngle > 0) deltaAngle -= Math.PI * 2;
  if (arc.sweep === 1 && deltaAngle < 0) deltaAngle += Math.PI * 2;

  return {
    center,
    rx,
    ry,
    startAngle,
    deltaAngle,
    xAxisRotation: arc.xAxisRotation,
    sweep: arc.sweep,
  };
}

function arcPoint(desc: ArcDescription, t: number): Point {
  const angle = desc.startAngle + desc.deltaAngle * t;
  return {
    x: desc.center.x + desc.rx * Math.cos(angle),
    y: desc.center.y + desc.ry * Math.sin(angle),
  };
}

function approximateArcLength(desc: ArcDescription, tEnd: number): number {
  const steps = 24;
  let length = 0;
  let prev = arcPoint(desc, 0);
  for (let i = 1; i <= steps; i++) {
    const point = arcPoint(desc, (tEnd * i) / steps);
    length += Math.hypot(point.x - prev.x, point.y - prev.y);
    prev = point;
  }
  return length;
}

function formatMoveArcPath(
  start: Point,
  desc: ArcDescription,
  sweepFraction: number,
  end: Point,
): string {
  const largeArc = Math.abs(desc.deltaAngle * sweepFraction) > Math.PI ? 1 : 0;
  return [
    `M${formatPathNumber(start.x)},${formatPathNumber(start.y)}`,
    `A${formatPathNumber(desc.rx)},${formatPathNumber(desc.ry)}`,
    formatPathNumber(desc.xAxisRotation),
    `${largeArc},${desc.sweep}`,
    `${formatPathNumber(end.x)},${formatPathNumber(end.y)}`,
  ].join(' ');
}

function insetCubicPathStart(pathD: string, inset: number): string {
  const parsed = parseMoveCubicPath(pathD);
  if (!parsed) return pathD;

  const p0 = parsed.start;
  const first = parsed.segments[0];
  const p1 = first.c1;
  const p2 = first.c2;
  const p3 = first.end;
  const totalLength = approximateCubicLength(p0, p1, p2, p3, 1);
  if (!(totalLength > 0)) return pathD;

  const target = Math.min(inset, totalLength * 0.95);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (approximateCubicLength(p0, p1, p2, p3, mid) < target) lo = mid;
    else hi = mid;
  }

  const t = hi;
  const a = lerpPoint(p0, p1, t);
  const b = lerpPoint(p1, p2, t);
  const c = lerpPoint(p2, p3, t);
  const d = lerpPoint(a, b, t);
  const e = lerpPoint(b, c, t);
  const start = lerpPoint(d, e, t);
  const nextSegments = parsed.segments.slice();
  nextSegments[0] = { c1: e, c2: c, end: p3 };
  return formatMoveCubicPath(start, nextSegments);
}

function insetArcPathStart(pathD: string, inset: number): string | null {
  const parsed = parseMoveArcPath(pathD);
  if (!parsed) return null;
  const desc = describeArc(parsed.start, parsed.arc);
  if (!desc) return null;
  const totalLength = approximateArcLength(desc, 1);
  if (!(totalLength > 0)) return null;

  const target = Math.min(inset, totalLength * 0.95);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (approximateArcLength(desc, mid) < target) lo = mid;
    else hi = mid;
  }

  const t = hi;
  return formatMoveArcPath(arcPoint(desc, t), desc, 1 - t, parsed.arc.end);
}

function insetCubicPathEnd(pathD: string, inset: number): string | null {
  const parsed = parseMoveCubicPath(pathD);
  if (!parsed) return null;

  const lastIndex = parsed.segments.length - 1;
  const lastStart = lastIndex === 0 ? parsed.start : parsed.segments[lastIndex - 1].end;
  const last = parsed.segments[lastIndex];
  const totalLength = approximateCubicLength(lastStart, last.c1, last.c2, last.end, 1);
  if (!(totalLength > 0)) return null;

  const target = totalLength - Math.min(inset, totalLength * 0.95);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (approximateCubicLength(lastStart, last.c1, last.c2, last.end, mid) < target) lo = mid;
    else hi = mid;
  }

  const t = hi;
  const a = lerpPoint(lastStart, last.c1, t);
  const b = lerpPoint(last.c1, last.c2, t);
  const c = lerpPoint(last.c2, last.end, t);
  const d = lerpPoint(a, b, t);
  const trimmedEnd = lerpPoint(d, lerpPoint(b, c, t), t);
  const nextSegments = parsed.segments.slice();
  nextSegments[lastIndex] = { c1: a, c2: d, end: trimmedEnd };

  return formatMoveCubicPath(parsed.start, nextSegments);
}

function insetArcPathEnd(pathD: string, inset: number): string | null {
  const parsed = parseMoveArcPath(pathD);
  if (!parsed) return null;
  const desc = describeArc(parsed.start, parsed.arc);
  if (!desc) return null;
  const totalLength = approximateArcLength(desc, 1);
  if (!(totalLength > 0)) return null;

  const target = totalLength - Math.min(inset, totalLength * 0.95);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (approximateArcLength(desc, mid) < target) lo = mid;
    else hi = mid;
  }

  const t = hi;
  return formatMoveArcPath(parsed.start, desc, t, arcPoint(desc, t));
}

function insetPathStart(pathD: string, inset: number): string {
  if (!(inset > 0)) return pathD;

  const simpleLine = parseSimpleMoveLinePathData(pathD);
  if (!simpleLine) {
    return (
      insetMoveLinePathStart(pathD, inset) ??
      insetArcPathStart(pathD, inset) ??
      insetCubicPathStart(pathD, inset)
    );
  }

  const x1 = simpleLine.start.x;
  const y1 = simpleLine.start.y;
  const x2 = simpleLine.end.x;
  const y2 = simpleLine.end.y;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return pathD;

  const clampedInset = Math.min(inset, length * 0.95);
  const nextX = x1 + (dx / length) * clampedInset;
  const nextY = y1 + (dy / length) * clampedInset;
  return `M${nextX},${nextY} L${x2},${y2}`;
}

function insetPathEnd(pathD: string, inset: number): string {
  if (!(inset > 0)) return pathD;

  const simpleLine = parseSimpleMoveLinePathData(pathD);
  if (!simpleLine) {
    return (
      insetMoveLinePathEnd(pathD, inset) ??
      insetCubicPathEnd(pathD, inset) ??
      insetArcPathEnd(pathD, inset) ??
      pathD
    );
  }

  const x1 = simpleLine.start.x;
  const y1 = simpleLine.start.y;
  const x2 = simpleLine.end.x;
  const y2 = simpleLine.end.y;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return pathD;

  const clampedInset = Math.min(inset, length * 0.95);
  const nextX = x2 - (dx / length) * clampedInset;
  const nextY = y2 - (dy / length) * clampedInset;
  return `M${x1},${y1} L${nextX},${nextY}`;
}

function parseMoveLinePath(pathD: string): Point[] | null {
  return parseMoveLinePathData(pathD);
}

function formatMoveLinePath(points: Point[]): string {
  return points
    .map((point, index) => {
      const command = index === 0 ? 'M' : 'L';
      return `${command}${formatPathNumber(point.x)},${formatPathNumber(point.y)}`;
    })
    .join(' ');
}

function pointDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function insetMoveLinePathStart(pathD: string, inset: number): string | null {
  const points = parseMoveLinePath(pathD);
  if (!points || points.length < 3) return null;

  const first = points[0];
  const next = points[1];
  const dx = next.x - first.x;
  const dy = next.y - first.y;
  const length = Math.hypot(dx, dy);
  if (!(length > inset)) return null;

  const nextStart = {
    x: first.x + (dx / length) * inset,
    y: first.y + (dy / length) * inset,
  };
  return formatMoveLinePath([nextStart, ...points.slice(1)]);
}

function insetMoveLinePathEnd(pathD: string, inset: number): string | null {
  const points = parseMoveLinePath(pathD);
  if (!points || points.length < 3) return null;

  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  const dx = last.x - prev.x;
  const dy = last.y - prev.y;
  const length = Math.hypot(dx, dy);
  if (!(length > inset)) return null;

  const nextEnd = {
    x: last.x - (dx / length) * inset,
    y: last.y - (dy / length) * inset,
  };
  return formatMoveLinePath([...points.slice(0, -1), nextEnd]);
}

const MIN_TINY_MARKER_SEGMENT_PX = 2;
const MAX_TINY_MARKER_SEGMENT_PX = 4;

function collapseTinyMarkerEndSegments(
  pathD: string,
  strokeWidth: number,
  hasHeadEnd: boolean,
  hasTailEnd: boolean,
): string {
  if (!hasHeadEnd && !hasTailEnd) return pathD;
  const points = parseMoveLinePath(pathD);
  if (!points || points.length < 3) return pathD;

  // PowerPoint ignores sub-pixel connector residual legs for marker orientation,
  // but intentional short elbows should still remain part of the visible path.
  const threshold = Math.min(
    Math.max(MIN_TINY_MARKER_SEGMENT_PX, strokeWidth * 1.5),
    MAX_TINY_MARKER_SEGMENT_PX,
  );
  let nextPoints = points.slice();

  if (hasHeadEnd && nextPoints.length >= 3) {
    const firstLen = pointDistance(nextPoints[0], nextPoints[1]);
    const nextLen = pointDistance(nextPoints[1], nextPoints[2]);
    if (firstLen <= threshold && nextLen > threshold) {
      nextPoints = nextPoints.slice(1);
    }
  }

  if (hasTailEnd && nextPoints.length >= 3) {
    const last = nextPoints.length - 1;
    const lastLen = pointDistance(nextPoints[last - 1], nextPoints[last]);
    const prevLen = pointDistance(nextPoints[last - 2], nextPoints[last - 1]);
    if (lastLen <= threshold && prevLen > threshold) {
      nextPoints = nextPoints.slice(0, -1);
    }
  }

  return nextPoints.length === points.length ? pathD : formatMoveLinePath(nextPoints);
}

/**
 * Create an SVG marker element for a line end (arrowhead).
 */
function createArrowMarker(
  svgNs: string,
  info: LineEndInfo,
  strokeColor: string,
  strokeWidth: number,
  isHead: boolean,
): SVGMarkerElement | null {
  const marker = document.createElementNS(svgNs, 'marker') as SVGMarkerElement;
  const id = `arrow-marker-${++markerIdCounter}`;
  marker.setAttribute('id', id);
  // Use userSpaceOnUse so markerWidth/Height are in SVG pixels directly.
  // This avoids the quadratic blow-up from markerUnits="strokeWidth" combined
  // with a base size that already factors in stroke width.
  marker.setAttribute('markerUnits', 'userSpaceOnUse');
  marker.setAttribute('orient', 'auto');

  const { markerW, markerH } = getMarkerDimensions(info, strokeWidth);

  switch (info.type) {
    case 'triangle':
    case 'arrow': {
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', isHead ? '10' : '0');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', String(markerW));
      marker.setAttribute('markerHeight', String(markerH));

      const polygon = document.createElementNS(svgNs, 'polygon');
      if (isHead) {
        // headEnd at marker-start: arrow points backward (-x / left)
        polygon.setAttribute('points', '0,5 10,0 10,10');
      } else {
        // tailEnd at marker-end: arrow points forward (+x / right)
        polygon.setAttribute('points', '10,5 0,0 0,10');
      }
      polygon.setAttribute('fill', strokeColor);
      marker.appendChild(polygon);
      break;
    }
    case 'stealth': {
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', isHead ? '10' : '0');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', String(markerW));
      marker.setAttribute('markerHeight', String(markerH));

      const path = document.createElementNS(svgNs, 'path');
      if (isHead) {
        // headEnd at marker-start: arrow points backward (-x / left)
        path.setAttribute('d', 'M0,5 L10,0 L7,5 L10,10 Z');
      } else {
        // tailEnd at marker-end: arrow points forward (+x / right)
        path.setAttribute('d', 'M10,5 L0,0 L3,5 L0,10 Z');
      }
      path.setAttribute('fill', strokeColor);
      marker.appendChild(path);
      break;
    }
    case 'diamond': {
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '5');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', String(markerW));
      marker.setAttribute('markerHeight', String(markerH));

      const diamond = document.createElementNS(svgNs, 'polygon');
      diamond.setAttribute('points', '5,0 10,5 5,10 0,5');
      diamond.setAttribute('fill', strokeColor);
      marker.appendChild(diamond);
      break;
    }
    case 'oval': {
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '5');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', String(markerW));
      marker.setAttribute('markerHeight', String(markerH));

      const circle = document.createElementNS(svgNs, 'circle');
      circle.setAttribute('cx', '5');
      circle.setAttribute('cy', '5');
      circle.setAttribute('r', '4');
      circle.setAttribute('fill', strokeColor);
      marker.appendChild(circle);
      break;
    }
    default:
      return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (marker as any)._markerId = id;
  return marker;
}

/** Read headEnd/tailEnd from an OOXML a:ln node (e.g. theme line style). */
function getLineEndsFromLn(ln: SafeXmlNode): { headEnd?: LineEndInfo; tailEnd?: LineEndInfo } {
  const out: { headEnd?: LineEndInfo; tailEnd?: LineEndInfo } = {};
  const he = ln.child('headEnd');
  if (he.exists()) {
    const t = he.attr('type');
    if (t && t !== 'none') out.headEnd = { type: t, w: he.attr('w'), len: he.attr('len') };
  }
  const te = ln.child('tailEnd');
  if (te.exists()) {
    const t = te.attr('type');
    if (t && t !== 'none') out.tailEnd = { type: t, w: te.attr('w'), len: te.attr('len') };
  }
  return out;
}

interface PresetGeometryCacheEntry {
  effectivePreset: string;
  w: number;
  h: number;
  adjustmentKey: string;
  pathD: string;
  multiPaths: PresetSubPath[] | null;
}

const presetGeometryCache = new WeakMap<ShapeNodeData, PresetGeometryCacheEntry>();

function buildAdjustmentKey(adjustments?: Map<string, number>): string {
  if (!adjustments || adjustments.size === 0) return '';

  return Array.from(adjustments.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}:${value}`)
    .join('|');
}

function resolvePresetGeometry(
  node: ShapeNodeData,
  effectivePreset: string,
  w: number,
  h: number,
): { pathD: string; multiPaths: PresetSubPath[] | null } {
  const adjustmentKey = buildAdjustmentKey(node.adjustments);
  const cached = presetGeometryCache.get(node);
  if (
    cached &&
    cached.effectivePreset === effectivePreset &&
    cached.w === w &&
    cached.h === h &&
    cached.adjustmentKey === adjustmentKey
  ) {
    return {
      pathD: cached.pathD,
      multiPaths: cached.multiPaths,
    };
  }

  const multiPaths = getMultiPathPreset(effectivePreset, w, h, node.adjustments);
  const pathD = multiPaths
    ? (multiPaths[0]?.d ?? '')
    : getPresetShapePath(effectivePreset, w, h, node.adjustments);
  presetGeometryCache.set(node, {
    effectivePreset,
    w,
    h,
    adjustmentKey,
    pathD,
    multiPaths,
  });
  return { pathD, multiPaths };
}

// ---------------------------------------------------------------------------
// Shape Rendering
// ---------------------------------------------------------------------------

/**
 * Render a shape node into an absolutely-positioned HTML element with SVG geometry.
 */
/**
 * Lay a text body out on `bodyPr@numCol` columns separated by `bodyPr@spcCol`.
 *
 * Columns fill one after the other like PowerPoint. When the text needs more
 * columns than declared, the columns are balanced and the text grows downward
 * instead of overflowing sideways.
 */
function applyTextColumns(
  textBody: TextBody,
  textContainer: HTMLElement,
  wrapper: HTMLElement,
  ctx: RenderContext,
): void {
  const columns =
    textBody.bodyProperties?.numAttr('numCol') ?? textBody.layoutBodyProperties?.numAttr('numCol');
  if (!columns || columns < 2) return;
  const spacing =
    textBody.bodyProperties?.numAttr('spcCol') ??
    textBody.layoutBodyProperties?.numAttr('spcCol') ??
    0;

  // Block layout collapses adjacent vertical margins, which the flex column
  // layout does not: fold each gap into a single margin to keep the spacing.
  const paragraphs = [...textContainer.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
  paragraphs.forEach((paragraph, index) => {
    const previous = paragraphs[index - 1];
    if (!previous?.style.marginBottom) return;
    paragraph.style.marginTop = `calc(${previous.style.marginBottom} + ${paragraph.style.marginTop || '0px'})`;
    previous.style.marginBottom = '0px';
  });

  Object.assign(textContainer.style, {
    display: 'block',
    columnCount: String(Math.round(columns)),
    columnGap: `${emuToPx(spacing)}px`,
    columnFill: 'auto',
  });

  const wasConnected = wrapper.isConnected;
  const measurementRoot = ctx.measurementRoot?.isConnected ? ctx.measurementRoot : document.body;
  const savedVisibility = wrapper.style.visibility;
  if (!wasConnected) {
    wrapper.style.visibility = 'hidden';
    measurementRoot.appendChild(wrapper);
  }
  const overflowsSideways = textContainer.scrollWidth > textContainer.clientWidth;
  if (!wasConnected) {
    measurementRoot.removeChild(wrapper);
    wrapper.style.visibility = savedVisibility;
  }
  if (overflowsSideways) {
    Object.assign(textContainer.style, { columnFill: 'balance', height: 'auto' });
  }
}

export function renderShape(node: ShapeNodeData, ctx: RenderContext): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.style.position = 'absolute';
  wrapper.style.left = `${node.position.x}px`;
  wrapper.style.top = `${node.position.y}px`;
  wrapper.style.width = `${node.size.w}px`;
  // Line-like: preset line/connector, or cxnSp (connection shape), or flat extent (one dimension 0)
  const presetKey = node.presetGeometry?.toLowerCase() ?? '';
  const outlineOnlyPresets = new Set(['arc']);
  const presetIsLine =
    !!presetKey &&
    (presetKey === 'line' ||
      presetKey === 'lineinv' ||
      presetKey.startsWith('straightconnector') ||
      presetKey.startsWith('bentconnector') ||
      presetKey.startsWith('curvedconnector') ||
      outlineOnlyPresets.has(presetKey));
  const isConnectorShape = node.source.localName === 'cxnSp';
  const flatExtent = (node.size.w > 0 && node.size.h < 1) || (node.size.w < 1 && node.size.h > 0);
  const isLineLike = presetIsLine || isConnectorShape || flatExtent;
  const minH = isLineLike && node.size.h < 1 ? 1 : node.size.h;
  const minW = isLineLike && node.size.w < 1 ? 1 : node.size.w;
  wrapper.style.height = `${minH}px`;
  if (node.size.w === 0) wrapper.style.width = `${minW}px`;
  wrapper.style.overflow = 'visible';
  // Apply transforms (rotation + flip)
  const transforms: string[] = [];
  if (node.rotation !== 0) {
    transforms.push(`rotate(${node.rotation}deg)`);
  }
  if (node.flipH && !isLineLike) {
    transforms.push('scaleX(-1)');
  }
  if (node.flipV && !isLineLike) {
    transforms.push('scaleY(-1)');
  }
  if (transforms.length > 0) {
    wrapper.style.transform = transforms.join(' ');
  }

  const w = node.size.w;
  const h = node.size.h;
  // For path generation, pass original w/h so preset functions can detect zero-extent
  // directions (e.g. line preset draws vertical when w=0, horizontal when h=0).
  // For SVG viewport, use minW/minH to guarantee a visible container.
  const pathW = w;
  const pathH = h;

  // Style references (needed for path fallback and line resolution)
  const styleNode = node.source.child('style');
  const lnRef = styleNode.exists() ? styleNode.child('lnRef') : undefined;
  const fillRef = styleNode.exists() ? styleNode.child('fillRef') : undefined;

  // ---- Generate SVG path ----
  let pathD = '';
  let multiPaths: PresetSubPath[] | null = null;
  if (node.presetGeometry) {
    // For connector shapes (cxnSp), the 'line' preset should draw from start to end
    // point (0,0)→(w,h), not a horizontal midline. Use 'straightConnector1' instead,
    // which correctly handles diagonal/near-vertical connectors (e.g. cx≈0 but non-zero).
    let effectivePreset = node.presetGeometry;
    if (isConnectorShape && effectivePreset === 'line') {
      effectivePreset = 'straightConnector1';
    }
    const geometry = resolvePresetGeometry(node, effectivePreset, pathW, pathH);
    pathD = geometry.pathD;
    multiPaths = geometry.multiPaths;
  } else if (node.customGeometry) {
    const extNode = node.source.child('spPr').child('xfrm').child('ext');
    const sourceExtentEmu = {
      w: extNode.numAttr('cx') ?? 0,
      h: extNode.numAttr('cy') ?? 0,
    };
    pathD = renderCustomGeometry(node.customGeometry, pathW, pathH, sourceExtentEmu);
  }
  const usesOoxmlRuntimeMultiPath =
    !!multiPaths &&
    !!node.presetGeometry &&
    ooxmlRuntimeMultiPathShapeNameSet.has(node.presetGeometry.toLowerCase());
  // Connectors (cxnSp) or flat-extent shapes with line style but no geometry: draw as line
  if (
    !pathD &&
    isLineLike &&
    (node.line?.exists() ||
      (lnRef?.exists() &&
        (lnRef.numAttr('idx') ?? 0) > 0 &&
        (ctx.theme.lineStyles?.length ?? 0) >= (lnRef.numAttr('idx') ?? 0)))
  ) {
    pathD = getPresetShapePath(
      isConnectorShape ? 'straightConnector1' : 'line',
      pathW,
      pathH,
      undefined,
    );
  }
  if (pathD && isLineLike && (node.flipH || node.flipV)) {
    pathD = flipAbsoluteSvgPathData(pathD, pathW, pathH, node.flipH, node.flipV);
  }

  // ---- Resolve fill and line styles ----
  const spPr = node.source.child('spPr');
  // Explicit local fill wins, matching native PowerPoint. The background flag is the
  // fallback paint source, ahead of the style reference.
  const useBackgroundFill = node.useBackgroundFill === true && !node.fill?.exists() && !isLineLike;
  let fillCss = '';
  // Resolve structured gradient fill data (for SVG gradient elements)
  let gradientFillData = node.fill ? resolveGradientFill(spPr, ctx) : null;
  if (node.fill && node.fill.exists()) {
    if (node.fill.localName === 'solidFill') {
      const colorChild = node.fill.child('srgbClr').exists()
        ? node.fill.child('srgbClr')
        : node.fill.child('schemeClr').exists()
          ? node.fill.child('schemeClr')
          : node.fill.child('scrgbClr').exists()
            ? node.fill.child('scrgbClr')
            : node.fill.child('sysClr').exists()
              ? node.fill.child('sysClr')
              : undefined;
      if (colorChild?.exists()) fillCss = resolveColorToCss(colorChild, ctx);
    }
    if (!fillCss) fillCss = resolveFill(spPr, ctx);
  }
  // Diagram/SmartArt: read fill directly from source when still missing (spPr > solidFill > color)
  if (!fillCss) {
    const solidFill = spPr.child('solidFill');
    if (solidFill.exists()) {
      const colorChild = solidFill.child('srgbClr').exists()
        ? solidFill.child('srgbClr')
        : solidFill.child('schemeClr').exists()
          ? solidFill.child('schemeClr')
          : solidFill.child('scrgbClr').exists()
            ? solidFill.child('scrgbClr')
            : solidFill.child('sysClr').exists()
              ? solidFill.child('sysClr')
              : undefined;
      if (colorChild?.exists()) fillCss = resolveColorToCss(colorChild, ctx);
    }
  }
  // fillRef fallback: when no explicit fill but fillRef idx > 0, use fillRef color
  if (!fillCss && fillRef && fillRef.exists() && (fillRef.numAttr('idx') ?? 0) > 0) {
    const resolvedThemeFill = resolveThemeFillReference(fillRef, ctx);
    fillCss = resolvedThemeFill.fillCss;
    if (!gradientFillData) gradientFillData = resolvedThemeFill.gradientFillData;
  }
  if (useBackgroundFill) {
    // A temporary opaque silhouette lets the shared geometry path select filled contours.
    // applyShapeBackgroundFill replaces it with slide-space paint below.
    fillCss = '#FFFFFF';
    gradientFillData = null;
  }
  // Connectors and other line-like presets are stroke-only in OOXML. They may still
  // carry style fillRefs, but those must not become filled ribbons in SVG.
  if (isLineLike) {
    fillCss = '';
    gradientFillData = null;
  }

  let strokeColor = 'none';
  let strokeWidth = 0;
  let strokeDash = '';
  let strokeDashKind = 'solid';
  let strokeLinecap = '';
  let strokeLinejoin = '';
  let gradientStroke: ReturnType<typeof resolveGradientStroke> = null;

  // Resolve effective line: explicit <a:ln> on shape, or use theme line from lnRef.
  // When line is explicitly <a:noFill/>, do not use lnRef — diagram arrows (e.g. circularArrow) must have no stroke.
  const lineIsNoFill = node.line && node.line.child('noFill').exists();
  const hasExplicitLine = node.line && !lineIsNoFill;
  const themeLineFromLnRef =
    !hasExplicitLine &&
    !lineIsNoFill &&
    lnRef?.exists() &&
    (lnRef.numAttr('idx') ?? 0) > 0 &&
    (ctx.theme.lineStyles?.length ?? 0) >= (lnRef.numAttr('idx') ?? 0)
      ? ctx.theme.lineStyles![(lnRef.numAttr('idx') ?? 1) - 1]
      : undefined;
  let effectiveLine = hasExplicitLine ? node.line! : themeLineFromLnRef;
  if (lineIsNoFill) effectiveLine = undefined;

  if (effectiveLine?.exists()) {
    const lineStyle = resolveLineStyle(effectiveLine, ctx, lnRef);
    strokeDash = lineStyle.dash;
    strokeDashKind = lineStyle.dashKind;
    gradientStroke = resolveGradientStroke(effectiveLine, ctx);
    if (!gradientStroke) {
      strokeColor = lineStyle.color;
      strokeWidth = lineStyle.width;
    }

    // Line cap: a:ln@cap → SVG stroke-linecap
    const capAttr = effectiveLine.attr('cap');
    if (capAttr === 'rnd') strokeLinecap = 'round';
    else if (capAttr === 'sq') strokeLinecap = 'square';
    else if (capAttr === 'flat') strokeLinecap = 'butt';

    // Line join: from child elements
    if (effectiveLine.child('round').exists()) strokeLinejoin = 'round';
    else if (effectiveLine.child('bevel').exists()) strokeLinejoin = 'bevel';
    else if (effectiveLine.child('miter').exists()) strokeLinejoin = 'miter';
  }
  if (lineIsNoFill) {
    strokeColor = 'none';
    strokeWidth = 0;
    gradientStroke = null;
  }
  // SmartArt circularArrow must be fill-only (no stroke); preset-based override so diagram XML is not relied on.
  const isCircularArrow = node.presetGeometry?.toLowerCase() === 'circulararrow';
  if (isCircularArrow) {
    strokeColor = 'none';
    strokeWidth = 0;
    gradientStroke = null;
    if (!fillCss) {
      const solid = spPr.child('solidFill');
      if (solid.exists()) {
        const color = solid.child('srgbClr').exists()
          ? solid.child('srgbClr')
          : solid.child('schemeClr').exists()
            ? solid.child('schemeClr')
            : solid.child('scrgbClr').exists()
              ? solid.child('scrgbClr')
              : solid.child('sysClr').exists()
                ? solid.child('sysClr')
                : undefined;
        if (color?.exists()) fillCss = resolveColorToCss(color, ctx);
      }
    }
  }

  // ---- Create SVG element ----
  let mainSvgNs: string | null = null;
  let mainDefs: SVGDefsElement | null = null;
  let mainPath: SVGPathElement | null = null;
  let mainSvg: SVGSVGElement | null = null;
  let mainSvgBounds: { w: number; h: number } | null = null;
  let shape3dPlan: StaticShape3DPlan | undefined;
  if (pathD) {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    const svgW = isLineLike ? minW : w;
    const svgH = isLineLike ? minH : h;
    svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
    svg.setAttribute('width', String(svgW));
    svg.setAttribute('height', String(svgH));
    svg.style.position = 'absolute';
    svg.style.left = '0';
    svg.style.top = '0';
    svg.style.overflow = 'visible';
    mainSvg = svg;

    const blipFill = spPr.child('blipFill');
    const blipUrl = blipFill.exists() ? resolveShapeBlipUrl(blipFill, ctx) : null;

    // When shape has image fill (blipFill), render image clipped to path so complex graphics (e.g. slide 23 process) show
    if (blipUrl) {
      const defs = document.createElementNS(svgNs, 'defs');
      appendShapeBlipImage(svgNs, svg, defs, blipFill, pathD, { w: svgW, h: svgH }, blipUrl);

      if (multiPaths && multiPaths.length > 1 && usesOoxmlRuntimeMultiPath) {
        const detailGradientStroke =
          gradientStroke && gradientStroke.stops.length > 0
            ? appendGradientStrokePaint(
                svgNs,
                defs,
                gradientStroke,
                { w: svgW, h: svgH },
                isLineLike,
              )
            : null;
        for (const detail of multiPaths.slice(1)) {
          const detailPath = document.createElementNS(svgNs, 'path');
          detailPath.setAttribute('d', detail.d);
          detailPath.setAttribute('fill', 'none');
          const scale =
            detail.strokeWidthScale &&
            Number.isFinite(detail.strokeWidthScale) &&
            detail.strokeWidthScale > 0
              ? detail.strokeWidthScale
              : 1;
          if (detail.stroke && !lineIsNoFill && detailGradientStroke) {
            applySvgStrokePresentation(
              detailPath,
              detailGradientStroke.paint,
              detailGradientStroke.width * scale,
              strokeDashKind,
              strokeDash,
              strokeLinecap,
              strokeLinejoin,
            );
          } else if (
            detail.stroke &&
            !lineIsNoFill &&
            strokeWidth > 0 &&
            strokeColor !== 'none' &&
            strokeColor !== 'transparent'
          ) {
            applySvgStrokePresentation(
              detailPath,
              strokeColor,
              strokeWidth * scale,
              strokeDashKind,
              strokeDash,
              strokeLinecap,
              strokeLinejoin,
            );
          } else {
            detailPath.setAttribute('stroke', 'none');
          }
          svg.appendChild(detailPath);
        }
      }

      const mainPathStrokeSuppressed = multiPaths && multiPaths[0]?.stroke === false;
      if (
        !isCircularArrow &&
        !mainPathStrokeSuppressed &&
        !gradientStroke &&
        strokeWidth > 0 &&
        strokeColor !== 'none' &&
        strokeColor !== 'transparent'
      ) {
        const outlinePath = document.createElementNS(svgNs, 'path');
        outlinePath.setAttribute('d', pathD);
        outlinePath.setAttribute('fill', 'none');
        outlinePath.setAttribute('stroke', strokeColor);
        outlinePath.setAttribute('stroke-width', String(strokeWidth));
        if (strokeLinecap) outlinePath.setAttribute('stroke-linecap', strokeLinecap);
        if (strokeLinejoin) outlinePath.setAttribute('stroke-linejoin', strokeLinejoin);
        const svgDashArray = svgDashArrayForKind(strokeDashKind, strokeWidth);
        if (svgDashArray) {
          outlinePath.setAttribute('stroke-dasharray', svgDashArray);
        } else if (strokeDash === 'dashed') {
          outlinePath.setAttribute('stroke-dasharray', `${strokeWidth * 4},${strokeWidth * 2}`);
        } else if (strokeDash === 'dotted') {
          outlinePath.setAttribute('stroke-dasharray', `${strokeWidth},${strokeWidth * 2}`);
        }
        svg.appendChild(outlinePath);
      }

      wrapper.appendChild(svg);
    } else {
      // Create <defs> for gradients and markers
      const defs = document.createElementNS(svgNs, 'defs');

      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', pathD);
      mainSvgNs = svgNs;
      mainDefs = defs;
      mainPath = path;
      mainSvgBounds = { w: svgW, h: svgH };
      const presetLower = node.presetGeometry?.toLowerCase();
      if (presetLower === 'curveduparrow' || presetLower === 'curveddownarrow') {
        // Curved arrows can contain overlapping sub-contours near arrowhead roots.
        // evenodd avoids tiny anti-alias seams that appear with nonzero winding.
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('stroke-linejoin', 'round');
      } else if (presetLower === 'funnel') {
        // Funnel has an inset ellipse sub-path that creates a "hole" (even-odd fill).
        path.setAttribute('fill-rule', 'evenodd');
      }

      // Fill
      if (fillCss) {
        const pattFill = spPr.child('pattFill');
        const patternFillId = pattFill.exists()
          ? appendSvgPatternFill(svgNs, defs, pattFill, ctx)
          : null;

        if (patternFillId) {
          path.setAttribute('fill', `url(#${patternFillId})`);
        } else if (gradientFillData && gradientFillData.stops.length > 0) {
          // Create SVG gradient definition for proper shape-clipped gradient fills
          const fillGradId = `grad-fill-${++gradientIdCounter}`;

          if (gradientFillData.type === 'radial' && gradientFillData.pathType === 'rect') {
            // OOXML path="rect" gradient: Chebyshev distance (L∞ norm) creates
            // rectangular contour lines (the characteristic cross/X pattern).
            // SVG/CSS radial-gradient only supports elliptical contours.
            // Approximation: two linear gradients (H + V) blended with "lighten"
            // (per-channel max). max(dx, dy) = L∞ norm = rectangular contours.
            const gcx = gradientFillData.cx ?? 0.5;
            const gcy = gradientFillData.cy ?? 0.5;

            // Mirror stops for center-out: original stop at N% → two stops at
            // (center - N%*distToEdge) and (center + N%*distToEdge) in gradient coords.
            const mirrorStops = (centerFrac: number, axis: 'x' | 'y') => {
              const focusedStops = getFocusedGradientStops(gradientFillData, { axis });
              const mirrored: Array<{ offset: number; color: string }> = [];
              for (const s of focusedStops) {
                const t = s.position / 100; // 0..1 from center to edge
                const below = centerFrac - t * centerFrac;
                const above = centerFrac + t * (1 - centerFrac);
                mirrored.push({ offset: below, color: s.color });
                mirrored.push({ offset: above, color: s.color });
              }
              mirrored.sort((a, b) => a.offset - b.offset);
              return mirrored;
            };

            // Horizontal linear gradient (left → right, center at gcx)
            const hGradId = `${fillGradId}-h`;
            const hGrad = document.createElementNS(svgNs, 'linearGradient');
            hGrad.setAttribute('id', hGradId);
            hGrad.setAttribute(
              'color-interpolation',
              gradientFillData.colorInterpolation ?? 'linearRGB',
            );
            hGrad.setAttribute('x1', '0%');
            hGrad.setAttribute('y1', '0%');
            hGrad.setAttribute('x2', '100%');
            hGrad.setAttribute('y2', '0%');
            for (const ms of mirrorStops(gcx, 'x')) {
              const svgStop = document.createElementNS(svgNs, 'stop');
              svgStop.setAttribute('offset', `${(ms.offset * 100).toFixed(2)}%`);
              svgStop.setAttribute('stop-color', ms.color);
              hGrad.appendChild(svgStop);
            }
            defs.appendChild(hGrad);

            // Vertical linear gradient (top → bottom, center at gcy)
            const vGradId = `${fillGradId}-v`;
            const vGrad = document.createElementNS(svgNs, 'linearGradient');
            vGrad.setAttribute('id', vGradId);
            vGrad.setAttribute(
              'color-interpolation',
              gradientFillData.colorInterpolation ?? 'linearRGB',
            );
            vGrad.setAttribute('x1', '0%');
            vGrad.setAttribute('y1', '0%');
            vGrad.setAttribute('x2', '0%');
            vGrad.setAttribute('y2', '100%');
            for (const ms of mirrorStops(gcy, 'y')) {
              const svgStop = document.createElementNS(svgNs, 'stop');
              svgStop.setAttribute('offset', `${(ms.offset * 100).toFixed(2)}%`);
              svgStop.setAttribute('stop-color', ms.color);
              vGrad.appendChild(svgStop);
            }
            defs.appendChild(vGrad);

            // Use clipPath to constrain the blend group to the shape
            const clipId = `${fillGradId}-clip`;
            const clipPath = document.createElementNS(svgNs, 'clipPath');
            clipPath.setAttribute('id', clipId);
            const clipUsePath = document.createElementNS(svgNs, 'path');
            clipUsePath.setAttribute('d', pathD);
            clipPath.appendChild(clipUsePath);
            defs.appendChild(clipPath);

            // Isolated group: black backdrop + two gradient layers with lighten blend.
            // lighten = per-channel max. Against black (0,0,0), first layer is identity.
            // Second layer's lighten against first = max(H, V) per channel.
            const blendGroup = document.createElementNS(svgNs, 'g');
            blendGroup.setAttribute('clip-path', `url(#${clipId})`);
            blendGroup.setAttribute('style', 'isolation: isolate');

            const bgRect = document.createElementNS(svgNs, 'rect');
            bgRect.setAttribute('width', '100%');
            bgRect.setAttribute('height', '100%');
            bgRect.setAttribute('fill', 'black');
            blendGroup.appendChild(bgRect);

            const hPath = document.createElementNS(svgNs, 'path');
            hPath.setAttribute('d', pathD);
            hPath.setAttribute('fill', `url(#${hGradId})`);
            hPath.setAttribute('style', 'mix-blend-mode: lighten');
            blendGroup.appendChild(hPath);

            const vPath = document.createElementNS(svgNs, 'path');
            vPath.setAttribute('d', pathD);
            vPath.setAttribute('fill', `url(#${vGradId})`);
            vPath.setAttribute('style', 'mix-blend-mode: lighten');
            blendGroup.appendChild(vPath);

            // Mark path as no-fill; the blend group handles it.
            // Tag the blend group so we can insert it before the main path later.
            path.setAttribute('fill', 'none');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (path as any).__rectBlendGroup = blendGroup;
          } else if (gradientFillData.type === 'radial') {
            const radialGrad = document.createElementNS(svgNs, 'radialGradient');
            radialGrad.setAttribute('id', fillGradId);
            radialGrad.setAttribute(
              'color-interpolation',
              gradientFillData.colorInterpolation ?? 'linearRGB',
            );
            radialGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
            const gcx = gradientFillData.cx ?? 0.5;
            const gcy = gradientFillData.cy ?? 0.5;
            radialGrad.setAttribute('cx', String(gcx * svgW));
            radialGrad.setAttribute('cy', String(gcy * svgH));
            // path="circle"/"shape": gradient reaches farthest corner
            const maxDx = Math.max(gcx, 1 - gcx);
            const maxDy = Math.max(gcy, 1 - gcy);
            radialGrad.setAttribute('r', String(Math.hypot(maxDx * svgW, maxDy * svgH)));
            for (const stop of getFocusedGradientStops(gradientFillData, {
              width: svgW,
              height: svgH,
            })) {
              const svgStop = document.createElementNS(svgNs, 'stop');
              svgStop.setAttribute('offset', `${stop.position}%`);
              svgStop.setAttribute('stop-color', stop.color);
              radialGrad.appendChild(svgStop);
            }
            defs.appendChild(radialGrad);
          } else {
            // Linear gradient
            const linearGrad = document.createElementNS(svgNs, 'linearGradient');
            linearGrad.setAttribute('id', fillGradId);
            linearGrad.setAttribute(
              'color-interpolation',
              gradientFillData.colorInterpolation ?? 'linearRGB',
            );
            linearGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
            const coords = angleToSvgGradientCoords(gradientFillData.angle);
            linearGrad.setAttribute('x1', String((parseFloat(coords.x1) / 100) * svgW));
            linearGrad.setAttribute('y1', String((parseFloat(coords.y1) / 100) * svgH));
            linearGrad.setAttribute('x2', String((parseFloat(coords.x2) / 100) * svgW));
            linearGrad.setAttribute('y2', String((parseFloat(coords.y2) / 100) * svgH));
            for (const stop of gradientFillData.stops) {
              const svgStop = document.createElementNS(svgNs, 'stop');
              svgStop.setAttribute('offset', `${stop.position}%`);
              svgStop.setAttribute('stop-color', stop.color);
              linearGrad.appendChild(svgStop);
            }
            defs.appendChild(linearGrad);
          }

          // For rect blend group, fill was already handled (path set to 'none', blend group added).
          if (!(gradientFillData.type === 'radial' && gradientFillData.pathType === 'rect')) {
            path.setAttribute('fill', `url(#${fillGradId})`);
          }
        } else if (fillCss === 'transparent') {
          path.setAttribute('fill', 'none');
        } else if (fillCss.includes('gradient')) {
          // Fallback for gradients without structured data (shouldn't normally happen)
          // Apply to wrapper as before
          wrapper.style.background = fillCss;
          path.setAttribute('fill', 'transparent');
        } else {
          path.setAttribute('fill', fillCss);
        }
      } else {
        path.setAttribute('fill', 'none');
      }
      // SmartArt circularArrow: force no stroke; fill already resolved via fillRef/solidFill above
      if (isCircularArrow) {
        // fillCss was already resolved (including fillRef fallback). Only override if still empty.
        if (!fillCss || fillCss === 'none' || fillCss === 'transparent') {
          // Try spPr > solidFill > color child as last resort
          const colorTags = ['srgbClr', 'schemeClr', 'scrgbClr', 'sysClr', 'hslClr', 'prstClr'];
          let fallbackFill = '';
          const solid = spPr.child('solidFill');
          if (solid.exists()) {
            for (const child of solid.allChildren()) {
              if (colorTags.includes(child.localName)) {
                fallbackFill = resolveColorToCss(child, ctx);
                break;
              }
            }
          }
          if (!fallbackFill && node.fill?.exists()) {
            for (const child of node.fill.allChildren()) {
              if (colorTags.includes(child.localName)) {
                fallbackFill = resolveColorToCss(child, ctx);
                break;
              }
            }
          }
          if (fallbackFill) path.setAttribute('fill', fallbackFill);
        }
        path.setAttribute('stroke', 'none');
      }

      // Resolve arrow ends and effective stroke width before applying stroke (so we can enforce min width for connectors)
      let effectiveHeadEnd = node.headEnd;
      let effectiveTailEnd = node.tailEnd;
      if ((!effectiveHeadEnd || !effectiveTailEnd) && effectiveLine?.exists()) {
        const fromLn = getLineEndsFromLn(effectiveLine);
        if (!effectiveHeadEnd && fromLn.headEnd) effectiveHeadEnd = fromLn.headEnd;
        if (!effectiveTailEnd && fromLn.tailEnd) effectiveTailEnd = fromLn.tailEnd;
      }
      // For gradient strokes, use first stop for marker-start and last stop for marker-end
      // so arrowhead colours match the visible gradient end rather than always using the lightest stop.
      const gradStartColor = gradientStroke
        ? getGradientMarkerColor(gradientStroke.stops, 'start', 'black')
        : strokeColor;
      const gradEndColor = gradientStroke
        ? getGradientMarkerColor(gradientStroke.stops, 'end', gradStartColor)
        : strokeColor;
      let effectiveStrokeWidth = gradientStroke ? gradientStroke.width : strokeWidth;
      if (isLineLike && (effectiveHeadEnd || effectiveTailEnd) && effectiveStrokeWidth <= 0) {
        effectiveStrokeWidth = 1; // so connector line and arrows both show (e.g. slide 24)
      }
      const effectiveStrokeLinecap =
        isLineLike && (effectiveHeadEnd || effectiveTailEnd) ? 'butt' : strokeLinecap;
      if (isLineLike && (effectiveHeadEnd || effectiveTailEnd) && effectiveStrokeWidth > 0) {
        pathD = collapseTinyMarkerEndSegments(
          pathD,
          effectiveStrokeWidth,
          !!effectiveHeadEnd,
          !!effectiveTailEnd,
        );
        path.setAttribute('d', pathD);
      }
      if (isLineLike && effectiveHeadEnd && effectiveStrokeWidth > 0) {
        const headInset = getHeadEndStartInset(effectiveHeadEnd, effectiveStrokeWidth);
        if (headInset > 0) {
          pathD = insetPathStart(pathD, headInset);
          path.setAttribute('d', pathD);
        }
      }
      if (isLineLike && effectiveTailEnd && effectiveStrokeWidth > 0) {
        const tailInset = getTailEndEndInset(effectiveTailEnd, effectiveStrokeWidth);
        if (tailInset > 0) {
          pathD = insetPathEnd(pathD, tailInset);
          path.setAttribute('d', pathD);
        }
      }

      // Stroke — gradient stroke or solid stroke (skip for circularArrow; already set stroke=none above)
      // For multi-path presets where the first sub-path specifies stroke:false (e.g. callout1/2/3,
      // accentCallout1/2/3), suppress stroke on the main path element — the leader line and accent
      // bar are rendered as separate sub-path elements with their own stroke settings.
      const mainPathStrokeSuppressed = multiPaths && multiPaths[0]?.stroke === false;
      let sharedGradientStrokePaint: { paint: string; width: number } | null = null;
      if (
        !isCircularArrow &&
        !mainPathStrokeSuppressed &&
        gradientStroke &&
        gradientStroke.stops.length > 0
      ) {
        sharedGradientStrokePaint = appendGradientStrokePaint(
          svgNs,
          defs,
          gradientStroke,
          { w: svgW, h: svgH },
          isLineLike,
        );
        applySvgStrokePresentation(
          path,
          sharedGradientStrokePaint.paint,
          sharedGradientStrokePaint.width,
          strokeDashKind,
          strokeDash,
          effectiveStrokeLinecap,
          strokeLinejoin,
        );
      } else if (
        !isCircularArrow &&
        !mainPathStrokeSuppressed &&
        effectiveStrokeWidth > 0 &&
        strokeColor !== 'transparent'
      ) {
        path.setAttribute('stroke', strokeColor);
        path.setAttribute('stroke-width', String(effectiveStrokeWidth));
        if (effectiveStrokeLinecap) path.setAttribute('stroke-linecap', effectiveStrokeLinecap);
        if (strokeLinejoin) path.setAttribute('stroke-linejoin', strokeLinejoin);
        const svgDashArray = svgDashArrayForKind(strokeDashKind, effectiveStrokeWidth);
        if (svgDashArray) {
          path.setAttribute('stroke-dasharray', svgDashArray);
        } else if (strokeDash === 'dashed') {
          path.setAttribute(
            'stroke-dasharray',
            `${effectiveStrokeWidth * 4},${effectiveStrokeWidth * 2}`,
          );
        } else if (strokeDash === 'dotted') {
          path.setAttribute(
            'stroke-dasharray',
            `${effectiveStrokeWidth},${effectiveStrokeWidth * 2}`,
          );
        }
      } else {
        path.setAttribute('stroke', 'none');
      }

      // Line end markers (arrowheads)
      // Use gradient start colour for head (marker-start) and end colour for tail (marker-end)
      if (effectiveStrokeWidth > 0 && (effectiveHeadEnd || effectiveTailEnd)) {
        if (effectiveHeadEnd) {
          const marker = createArrowMarker(
            svgNs,
            effectiveHeadEnd,
            gradStartColor,
            effectiveStrokeWidth,
            true,
          );
          if (marker) {
            defs.appendChild(marker);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            path.setAttribute('marker-start', `url(#${(marker as any)._markerId})`);
          }
        }

        if (effectiveTailEnd) {
          const marker = createArrowMarker(
            svgNs,
            effectiveTailEnd,
            gradEndColor,
            effectiveStrokeWidth,
            false,
          );
          if (marker) {
            defs.appendChild(marker);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            path.setAttribute('marker-end', `url(#${(marker as any)._markerId})`);
          }
        }
      }

      // Insert rect blend group (two linear gradients + lighten) before the main path
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((path as any).__rectBlendGroup) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        svg.appendChild((path as any).__rectBlendGroup);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (path as any).__rectBlendGroup;
      }

      svg.appendChild(path);

      if (blipFill.exists() && ctx.presentation.mediaResolver) {
        const task = resolveShapeBlipUrlAsync(blipFill, ctx)
          .then((lazyBlipUrl) => {
            if (!lazyBlipUrl) return;
            appendShapeBlipImage(
              svgNs,
              svg,
              defs,
              blipFill,
              pathD,
              { w: svgW, h: svgH },
              lazyBlipUrl,
              path,
            );
          })
          .catch(() => {
            // Keep the shape's fallback fill/stroke when lazy media cannot be decoded.
          });
        ctx.asyncTasks?.push(task);
        if (!ctx.asyncTasks) void task;
      }

      // --- Multi-path preset rendering ---
      // For complex shapes (scrolls, etc.) that have multiple sub-paths with different
      // fill modifiers (darkenLess for shadow areas, none for stroke-only detail lines).
      if (multiPaths && multiPaths.length > 1) {
        const mainPathFill = path.getAttribute('fill') ?? '';
        const presetLower = node.presetGeometry?.toLowerCase() ?? '';
        const shadingBaseFill =
          mainPathFill && !mainPathFill.startsWith('url(')
            ? mainPathFill
            : fillRef?.exists()
              ? resolveColorToCss(fillRef, ctx)
              : (gradientFillData?.stops[0]?.color ?? fillCss);
        const baseRgb = parseCssColorToRgb(shadingBaseFill);
        const appendTintedGradientFill = (
          amount: number,
          target: { r: number; g: number; b: number },
        ): string | undefined => {
          if (gradientFillData?.type !== 'linear' || gradientFillData.stops.length === 0)
            return undefined;
          const gradId = `grad-fill-detail-${++gradientIdCounter}`;
          const linearGrad = document.createElementNS(svgNs, 'linearGradient');
          linearGrad.setAttribute('id', gradId);
          linearGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
          linearGrad.setAttribute(
            'color-interpolation',
            gradientFillData.colorInterpolation ?? 'sRGB',
          );
          const coords = angleToSvgGradientCoords(gradientFillData.angle);
          linearGrad.setAttribute('x1', String((parseFloat(coords.x1) / 100) * svgW));
          linearGrad.setAttribute('y1', String((parseFloat(coords.y1) / 100) * svgH));
          linearGrad.setAttribute('x2', String((parseFloat(coords.x2) / 100) * svgW));
          linearGrad.setAttribute('y2', String((parseFloat(coords.y2) / 100) * svgH));
          for (const stop of gradientFillData.stops) {
            const svgStop = document.createElementNS(svgNs, 'stop');
            svgStop.setAttribute('offset', `${stop.position}%`);
            const stopRgb = parseCssColorToRgb(stop.color);
            svgStop.setAttribute(
              'stop-color',
              stopRgb ? mixRgb(stopRgb, target, amount) : stop.color,
            );
            linearGrad.appendChild(svgStop);
          }
          defs.appendChild(linearGrad);
          return `url(#${gradId})`;
        };
        const detailGradientStroke =
          gradientStroke &&
          gradientStroke.stops.length > 0 &&
          multiPaths.slice(1).some(({ stroke }) => stroke)
            ? (sharedGradientStrokePaint ??
              appendGradientStrokePaint(
                svgNs,
                defs,
                gradientStroke,
                { w: svgW, h: svgH },
                isLineLike,
              ))
            : null;
        // The first path was already rendered above as the main path.
        // Render additional sub-paths (darkenLess shadow, stroke-only detail lines).
        for (let pi = 1; pi < multiPaths.length; pi++) {
          const sp = multiPaths[pi];
          const extraPath = document.createElementNS(svgNs, 'path');
          extraPath.setAttribute('d', sp.d);
          if (sp.fill === 'none') {
            extraPath.setAttribute('fill', 'none');
          } else if (sp.fill === 'darkenLess') {
            extraPath.setAttribute(
              'fill',
              appendTintedGradientFill(0.15, { r: 0, g: 0, b: 0 }) ||
                (baseRgb ? mixRgb(baseRgb, { r: 0, g: 0, b: 0 }, 0.15) : 'rgba(0,0,0,0.15)'),
            );
          } else if (sp.fill === 'darken') {
            extraPath.setAttribute(
              'fill',
              appendTintedGradientFill(0.3, { r: 0, g: 0, b: 0 }) ||
                (baseRgb ? mixRgb(baseRgb, { r: 0, g: 0, b: 0 }, 0.3) : 'rgba(0,0,0,0.3)'),
            );
          } else if (sp.fill === 'lightenLess') {
            extraPath.setAttribute(
              'fill',
              appendTintedGradientFill(0.18, { r: 255, g: 255, b: 255 }) ||
                (baseRgb
                  ? mixRgb(baseRgb, { r: 255, g: 255, b: 255 }, 0.18)
                  : 'rgba(255,255,255,0.15)'),
            );
          } else if (sp.fill === 'lighten') {
            let canHighlight: string | undefined;
            if (
              presetLower === 'can' &&
              gradientFillData?.type === 'linear' &&
              gradientFillData.stops.length > 0
            ) {
              const faceGradId = `grad-fill-face-${++gradientIdCounter}`;
              const faceGrad = document.createElementNS(svgNs, 'linearGradient');
              faceGrad.setAttribute('id', faceGradId);
              faceGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
              faceGrad.setAttribute('color-interpolation', 'sRGB');
              const coords = angleToSvgGradientCoords(gradientFillData.angle);
              faceGrad.setAttribute('x1', String((parseFloat(coords.x1) / 100) * svgW));
              faceGrad.setAttribute('y1', String((parseFloat(coords.y1) / 100) * svgH));
              faceGrad.setAttribute('x2', String((parseFloat(coords.x2) / 100) * svgW));
              faceGrad.setAttribute('y2', String((parseFloat(coords.y2) / 100) * svgH));
              for (const stop of gradientFillData.stops) {
                const svgStop = document.createElementNS(svgNs, 'stop');
                svgStop.setAttribute('offset', `${stop.position}%`);
                svgStop.setAttribute('stop-color', applyTint(stop.color, 65000));
                faceGrad.appendChild(svgStop);
              }
              defs.appendChild(faceGrad);
              canHighlight = `url(#${faceGradId})`;
            } else if (presetLower === 'can' && mainPathFill.startsWith('url(')) {
              canHighlight = mainPathFill;
            }
            const gradientHighlight =
              presetLower === 'can'
                ? undefined
                : appendTintedGradientFill(0.3, { r: 255, g: 255, b: 255 });
            extraPath.setAttribute(
              'fill',
              canHighlight ||
                gradientHighlight ||
                (baseRgb
                  ? mixRgb(baseRgb, { r: 255, g: 255, b: 255 }, 0.3)
                  : 'rgba(255,255,255,0.3)'),
            );
          } else {
            // 'norm' — same fill as main path
            extraPath.setAttribute('fill', mainPathFill || 'none');
          }
          if (sp.stroke && !lineIsNoFill && detailGradientStroke) {
            const scaledStrokeWidth =
              sp.strokeWidthScale && Number.isFinite(sp.strokeWidthScale) && sp.strokeWidthScale > 0
                ? detailGradientStroke.width * sp.strokeWidthScale
                : detailGradientStroke.width;
            applySvgStrokePresentation(
              extraPath,
              detailGradientStroke.paint,
              scaledStrokeWidth,
              strokeDashKind,
              strokeDash,
              strokeLinecap,
              strokeLinejoin,
            );
          } else if (
            sp.stroke &&
            effectiveStrokeWidth > 0 &&
            strokeColor !== 'none' &&
            strokeColor !== 'transparent'
          ) {
            const isBorderCalloutLeader =
              node.presetGeometry?.toLowerCase() === 'bordercallout1' && sp.fill === 'none';
            const scaledStrokeWidth =
              sp.strokeWidthScale && Number.isFinite(sp.strokeWidthScale) && sp.strokeWidthScale > 0
                ? effectiveStrokeWidth * sp.strokeWidthScale
                : effectiveStrokeWidth;
            const extraStrokeWidth = isBorderCalloutLeader
              ? Math.max(scaledStrokeWidth, 2.4)
              : scaledStrokeWidth;
            applySvgStrokePresentation(
              extraPath,
              strokeColor,
              extraStrokeWidth,
              strokeDashKind,
              strokeDash,
              isBorderCalloutLeader ? 'round' : strokeLinecap,
              strokeLinejoin,
            );
            if (
              sp.maskToMainOutlineBandScale &&
              sp.maskToMainOutlineBandScale > 0 &&
              sp.maskToMainOutlineBandScale < 1
            ) {
              const maskId = `shape-detail-band-mask-${++gradientIdCounter}`;
              const mask = document.createElementNS(svgNs, 'mask');
              mask.setAttribute('id', maskId);
              mask.setAttribute('maskUnits', 'userSpaceOnUse');
              mask.setAttribute('maskContentUnits', 'userSpaceOnUse');
              const maskBg = document.createElementNS(svgNs, 'rect');
              maskBg.setAttribute('x', '0');
              maskBg.setAttribute('y', '0');
              maskBg.setAttribute('width', String(svgW));
              maskBg.setAttribute('height', String(svgH));
              maskBg.setAttribute('fill', 'black');
              mask.appendChild(maskBg);

              const outerPath = document.createElementNS(svgNs, 'path');
              outerPath.setAttribute('d', pathD);
              outerPath.setAttribute('fill', 'white');
              outerPath.setAttribute('stroke', 'none');
              mask.appendChild(outerPath);

              const insetScale = sp.maskToMainOutlineBandScale;
              const insetPath = document.createElementNS(svgNs, 'path');
              insetPath.setAttribute('d', pathD);
              insetPath.setAttribute('fill', 'black');
              insetPath.setAttribute('stroke', 'none');
              const tx = (svgW * (1 - insetScale)) / 2;
              const ty = (svgH * (1 - insetScale)) / 2;
              insetPath.setAttribute('transform', `translate(${tx} ${ty}) scale(${insetScale})`);
              mask.appendChild(insetPath);

              defs.appendChild(mask);
              extraPath.setAttribute('mask', `url(#${maskId})`);
            } else if (sp.maskToMainOutline) {
              const maskId = `shape-detail-mask-${++gradientIdCounter}`;
              const mask = document.createElementNS(svgNs, 'mask');
              mask.setAttribute('id', maskId);
              mask.setAttribute('maskUnits', 'userSpaceOnUse');
              mask.setAttribute('maskContentUnits', 'userSpaceOnUse');
              const maskBg = document.createElementNS(svgNs, 'rect');
              maskBg.setAttribute('x', '0');
              maskBg.setAttribute('y', '0');
              maskBg.setAttribute('width', String(svgW));
              maskBg.setAttribute('height', String(svgH));
              maskBg.setAttribute('fill', 'black');
              mask.appendChild(maskBg);
              const maskPath = document.createElementNS(svgNs, 'path');
              maskPath.setAttribute('d', pathD);
              maskPath.setAttribute('fill', 'none');
              maskPath.setAttribute('stroke', 'white');
              const maskStrokeWidth = Math.max(
                extraStrokeWidth *
                  (sp.maskStrokeScale && sp.maskStrokeScale > 0 ? sp.maskStrokeScale : 3),
                extraStrokeWidth,
              );
              maskPath.setAttribute('stroke-width', String(maskStrokeWidth));
              maskPath.setAttribute('stroke-linecap', 'round');
              maskPath.setAttribute('stroke-linejoin', 'round');
              mask.appendChild(maskPath);
              defs.appendChild(mask);
              extraPath.setAttribute('mask', `url(#${maskId})`);
            }
          } else if (sp.stroke && !lineIsNoFill && !usesOoxmlRuntimeMultiPath) {
            // Detail lines without explicit line style: avoid using identical fill color,
            // otherwise guide lines (e.g. chartX diagonals) become visually invisible.
            const detailStroke = baseRgb ? mixRgb(baseRgb, { r: 0, g: 0, b: 0 }, 0.55) : '#666666';
            extraPath.setAttribute('stroke', detailStroke);
            extraPath.setAttribute('stroke-width', '1');
          } else {
            extraPath.setAttribute('stroke', 'none');
          }
          svg.appendChild(extraPath);
        }
      }

      const hasResolvedSolidShapeFill = !gradientFillData && /^#[0-9a-f]{6}$/i.test(fillCss);
      const shape3dPaintKind = useBackgroundFill
        ? 'unknown'
        : blipFill.exists()
          ? 'picture'
          : spPr.child('gradFill').exists() || gradientFillData
            ? 'gradient'
            : spPr.child('pattFill').exists()
              ? 'pattern'
              : spPr.child('grpFill').exists()
                ? 'group'
                : spPr.child('noFill').exists()
                  ? 'none'
                  : spPr.child('solidFill').exists() ||
                      node.fill?.localName === 'solidFill' ||
                      hasResolvedSolidShapeFill
                    ? 'solid'
                    : 'unknown';
      const shape3dSourceTextBody = node.textBody;
      const ownShape3dBodyPr = shape3dSourceTextBody?.bodyProperties;
      const shape3dAutofit = (['spAutoFit', 'normAutofit', 'noAutofit'] as const).find((mode) =>
        ownShape3dBodyPr?.child(mode).exists(),
      );
      const groupChildScale = ctx.groupChildScale;
      const hasNonIdentityGroupScale = Boolean(
        groupChildScale &&
        Number.isFinite(groupChildScale.x) &&
        Number.isFinite(groupChildScale.y) &&
        groupChildScale.x > 0 &&
        groupChildScale.y > 0 &&
        (Math.abs(groupChildScale.x - 1) > 1e-6 || Math.abs(groupChildScale.y - 1) > 1e-6),
      );
      shape3dPlan = buildStaticShape3DPlan(
        node.shape3d,
        {
          nodeType: 'shape',
          presetGeometry: node.presetGeometry,
          width: svgW,
          height: svgH,
          sourceBounds: hasNonIdentityGroupScale
            ? {
                width: svgW / groupChildScale!.x,
                height: svgH / groupChildScale!.y,
              }
            : undefined,
          isLineLike,
          paintKind: shape3dPaintKind,
          baseFill: /^#[0-9a-f]{6}$/i.test(fillCss) ? fillCss : undefined,
          hasVisibleText:
            node.textBody?.paragraphs.some((paragraph) =>
              paragraph.runs.some((run) => run.text.trim().length > 0),
            ) ?? false,
          container:
            (ctx.groupDepth ?? 0) > 0
              ? 'group'
              : ctx.nodeOrigin === 'master'
                ? 'master'
                : ctx.nodeOrigin === 'layout'
                  ? 'layout'
                  : node.placeholder
                    ? 'placeholder'
                    : 'standalone-slide',
          hasStyleReference: styleNode.exists(),
          hasCustomGeometry: node.customGeometry?.exists() ?? false,
          customGeometryProfile: classifyShape3DCustomGeometry(node.customGeometry),
          hasVisibleStroke: path.getAttribute('stroke') !== 'none',
          rotation: node.rotation,
          flipH: node.flipH,
          flipV: node.flipV,
          textPlane: shape3dSourceTextBody
            ? {
                wrap: ownShape3dBodyPr?.attr('wrap'),
                anchor: ownShape3dBodyPr?.attr('anchor'),
                autofit: shape3dAutofit ?? 'none',
                vertical: ownShape3dBodyPr?.attr('vert'),
                hasIndependentBounds: node.textBoxBounds !== undefined,
              }
            : undefined,
        },
        ctx,
      );
      appendStaticShape3DEffects({
        svg,
        defs,
        basePath: path,
        pathD,
        bounds: { width: svgW, height: svgH },
        plan: shape3dPlan,
        ctx,
      });

      // Some multi-path detail rendering adds masks/gradients after the initial defs population.
      if (defs.children.length > 0 && !defs.parentNode) {
        svg.insertBefore(defs, svg.firstChild);
      }

      // circularArrow: ensure no stroke and remove markers
      if (isCircularArrow) {
        path.setAttribute('stroke', 'none');
        path.removeAttribute('stroke-width');
        path.removeAttribute('marker-start');
        path.removeAttribute('marker-end');
      }

      // --- Action button icon overlay (legacy fallback) ---
      // Only used for action buttons that don't have multiPathPresets entries.
      // Shapes with multiPathPresets already include the icon in their darken sub-paths.
      if (node.presetGeometry && !multiPaths) {
        const iconD = getActionButtonIconPath(node.presetGeometry, pathW, pathH);
        if (iconD) {
          const iconPath = document.createElementNS(svgNs, 'path');
          iconPath.setAttribute('d', iconD);
          // PowerPoint uses a darkened shade (~50%) of the fill colour for action button icons.
          let iconFill = '#333333';
          if (fillCss && fillCss !== 'transparent' && fillCss !== 'none') {
            const m = fillCss.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
            if (m) {
              const r = parseInt(m[1], 16);
              const g = parseInt(m[2], 16);
              const b = parseInt(m[3], 16);
              // Shade at 50%: darken each channel by half
              iconFill = rgbToHex(Math.round(r * 0.5), Math.round(g * 0.5), Math.round(b * 0.5));
            }
          }
          iconPath.setAttribute('fill', iconFill);
          iconPath.setAttribute('stroke', 'none');
          svg.appendChild(iconPath);
        }
      }

      // (Can top ellipse overlay removed — now handled by multiPathPresets 'can' lighten sub-path)

      wrapper.appendChild(svg);
    }
  } else if (fillCss && fillCss !== 'transparent') {
    // No geometry but has fill — apply as background color
    if (fillCss.includes('gradient')) {
      wrapper.style.background = fillCss;
    } else {
      wrapper.style.backgroundColor = fillCss;
    }
  }

  if (useBackgroundFill && mainSvg) {
    applyShapeBackgroundFill(mainSvg, node, ctx);
  }

  // ---- Render text overlay (only when there is visible text; skip for decorative shapes with empty txBody) ----
  const textBody = node.textBody ? resolveTextFields(node.textBody, ctx) : undefined;
  if (textBody && textBody.paragraphs.length > 0 && hasVisibleText(textBody)) {
    const warpedText = renderWarpedTextBody(
      textBody === node.textBody ? node : { ...node, textBody },
      ctx,
    );
    if (warpedText) {
      wrapper.appendChild(warpedText);
    } else {
      const textContainer = document.createElement('div');
      textContainer.style.position = 'absolute';
      const presetTextBounds =
        !node.textBoxBounds && !node.customGeometry?.exists()
          ? getOoxmlPresetTextRectangle(node.presetGeometry ?? '', w, h, node.adjustments)
          : null;
      // Keep the full-shape percentage layout and independent txXfrm semantics intact.
      const textBounds =
        node.textBoxBounds ??
        (presetTextBounds &&
        !(
          presetTextBounds.x === 0 &&
          presetTextBounds.y === 0 &&
          presetTextBounds.w === w &&
          presetTextBounds.h === h
        )
          ? presetTextBounds
          : undefined);
      if (textBounds) {
        textContainer.style.left = `${textBounds.x}px`;
        textContainer.style.top = `${textBounds.y}px`;
        textContainer.style.width = `${textBounds.w}px`;
        textContainer.style.height = `${textBounds.h}px`;
      } else {
        textContainer.style.left = '0';
        textContainer.style.top = '0';
        textContainer.style.width = '100%';
        textContainer.style.height = '100%';
      }
      textContainer.style.display = 'flex';
      textContainer.style.flexDirection = 'column';
      textContainer.style.boxSizing = 'border-box';
      // Isolate text layout from host pre/nowrap styles; bodyPr wrap=none overrides below.
      textContainer.style.whiteSpace = 'normal';
      // Overflow handling based on bodyPr auto-fit mode:
      // - spAutoFit: shape resizes to fit text → overflow visible
      // - normAutofit: text shrinks to fit shape → apply fontScale, overflow hidden
      // - noAutofit: fixed font size, with independent explicit clip/overflow axes
      // - (default, no child): PowerPoint implicitly auto-shrinks simple single-line labels
      const spAutoFit = getEffectiveBodyPrChild(textBody, 'spAutoFit');
      const hasSpAutoFit = spAutoFit?.exists();
      const normAutofit = getEffectiveBodyPrChild(textBody, 'normAutofit');
      const hasNormAutofit = normAutofit?.exists();
      const noAutofit = getEffectiveBodyPrChild(textBody, 'noAutofit');
      const hasNoAutofit = noAutofit?.exists();
      const bodyPr = textBody.bodyProperties;
      const fallbackBp = textBody.layoutBodyProperties;
      const textWrap =
        (bodyPr ? bodyPr.attr('wrap') : undefined) ??
        (fallbackBp ? fallbackBp.attr('wrap') : undefined);
      const horzOverflow =
        (bodyPr ? bodyPr.attr('horzOverflow') : undefined) ??
        (fallbackBp ? fallbackBp.attr('horzOverflow') : undefined);
      const vertOverflow =
        (bodyPr ? bodyPr.attr('vertOverflow') : undefined) ??
        (fallbackBp ? fallbackBp.attr('vertOverflow') : undefined);
      const ownTextAnchor = bodyPr ? bodyPr.attr('anchor') : undefined;
      const fallbackTextAnchor = fallbackBp ? fallbackBp.attr('anchor') : undefined;
      const resolvedTextAnchor = ownTextAnchor || fallbackTextAnchor;
      const spAutoFitAllowsHorizontalOverflow =
        hasSpAutoFit && !hasNormAutofit && horzOverflow === 'overflow';
      const spAutoFitAllowsVerticalOverflow =
        hasSpAutoFit && !hasNormAutofit && vertOverflow === 'overflow';
      const usesImplicitSingleLineFit =
        !hasSpAutoFit &&
        !hasNormAutofit &&
        !hasNoAutofit &&
        isSingleLineTextBody(textBody) &&
        !hasBulletParagraph(textBody) &&
        (textWrap === 'none' ||
          (textWrap === undefined && isShortImplicitSingleLineLabel(textBody)));
      const usesNoAutofitSingleLineTitleFit =
        hasNoAutofit &&
        horzOverflow !== 'clip' &&
        vertOverflow !== 'clip' &&
        isTitlePlaceholder(node.placeholder) &&
        isSingleLineTextBody(textBody);
      const usesNearFitSingleLineWrap =
        !hasSpAutoFit &&
        !hasNormAutofit &&
        !hasNoAutofit &&
        textWrap === 'square' &&
        isSingleLineTextBody(textBody) &&
        isShortImplicitSingleLineLabel(textBody) &&
        !hasBulletParagraph(textBody);
      textContainer.style.overflowX = 'visible';
      // noAutofit means "don't auto-fit" — NOT "clip text". PowerPoint allows text to
      // overflow the shape boundary visibly.
      textContainer.style.overflowY = 'visible';
      if (hasNoAutofit) {
        textContainer.style.overflowX = horzOverflow === 'clip' ? 'clip' : 'visible';
        textContainer.style.overflowY = vertOverflow === 'clip' ? 'clip' : 'visible';
      }

      // normAutofit: PowerPoint stores the computed fontScale (1000ths of percent).
      // Apply it as a CSS transform to shrink text so it fits the shape.
      let needsDynamicAutofit = false;
      let usesNativeShapeAutofitCandidate = false;
      if (hasNormAutofit && normAutofit) {
        textContainer.style.overflowX = 'hidden';
        textContainer.style.overflowY = 'hidden';
        const lnSpcReduction = parseTextPercentage(normAutofit.attr('lnSpcReduction')) ?? 0;
        // renderTextBody applies normAutofit@fontScale to run and paragraph font sizes.
        // The container transform is reserved for additional browser-measured shrink.
        needsDynamicAutofit = true;
        if (lnSpcReduction > 0) {
          const lnFactor = Math.max(0, 1 - lnSpcReduction);
          textContainer.style.lineHeight = `${lnFactor}`;
        }
      }
      // spAutoFit resizes the shape to contain the text. Keep the bounded measurement
      // path for compact labels and explicit overflow axes; a standalone text box can
      // switch to native shape growth after its wrapped and unwrapped bounds are known.
      if (hasSpAutoFit && !hasNormAutofit) {
        if (spAutoFitAllowsHorizontalOverflow === spAutoFitAllowsVerticalOverflow) {
          const overflow = spAutoFitAllowsHorizontalOverflow ? 'visible' : 'hidden';
          textContainer.style.overflowX = overflow;
          textContainer.style.overflowY = overflow;
        } else {
          // CSS computes visible/hidden to auto/hidden (and the inverse), which creates
          // a scroll container. `clip` bounds one axis without changing the visible axis.
          textContainer.style.overflowX = spAutoFitAllowsHorizontalOverflow ? 'visible' : 'clip';
          textContainer.style.overflowY = spAutoFitAllowsVerticalOverflow ? 'visible' : 'clip';
        }
        needsDynamicAutofit =
          !spAutoFitAllowsHorizontalOverflow || !spAutoFitAllowsVerticalOverflow;
        const textFlow =
          (bodyPr ? bodyPr.attr('vert') : undefined) ??
          (fallbackBp ? fallbackBp.attr('vert') : undefined);
        usesNativeShapeAutofitCandidate =
          node.source.child('nvSpPr').child('cNvSpPr').attr('txBox') === '1' &&
          !node.textBoxBounds &&
          textWrap === 'square' &&
          (textFlow === undefined || textFlow === 'horz') &&
          (resolvedTextAnchor === undefined || resolvedTextAnchor === 't') &&
          horzOverflow === undefined &&
          vertOverflow === undefined;
      }
      // When no autofit mode is serialized, PowerPoint still keeps simple
      // single-line shape labels within the shape bounds instead of wrapping them
      // into neighboring content. Measure and apply the same bounded shrink.
      if (usesImplicitSingleLineFit) {
        textContainer.style.overflowX = 'hidden';
        textContainer.style.overflowY = 'hidden';
        needsDynamicAutofit = true;
      }
      // Office-authored title placeholders often inherit layout-level noAutofit even
      // when the title box is visually one line tall. Browser font fallback can make
      // the same single-line title wrap, so measure it and only shrink when wrapping
      // would overflow the title box.
      if (usesNoAutofitSingleLineTitleFit) {
        needsDynamicAutofit = true;
      }
      // Office can keep a short, square-wrapped heading on one line when its glyph
      // metrics only narrowly exceed the text box. Measure these boxes, but accept
      // at most a 2% width correction so deliberate multi-line layouts stay wrapped.
      if (usesNearFitSingleLineWrap) {
        needsDynamicAutofit = true;
      }

      let isVerticalText = false;
      let verticalTextMode: DrawingMLVerticalTextMode | undefined;
      let textAnchor: string | null | undefined;
      const isSingleLineSpAutoFit =
        !!hasSpAutoFit && !hasNormAutofit && isSingleLineTextBody(textBody);
      const hasCenteredParagraphs = hasExplicitCenteredParagraph(textBody);

      // Apply bodyPr (text body properties)
      // Use layout/master bodyPr as fallback for missing attributes
      {
        {
          // Text wrap: only wrap="none" should force single-line.
          // Title placeholders without explicit wrap should still be allowed to wrap.
          if (textWrap === 'none') {
            textContainer.style.whiteSpace = 'nowrap';
          }
        }

        // Vertical alignment (anchor): prefer shape's own, then layout placeholder
        const anchor = resolvedTextAnchor;
        const hasExplicitTextAnchor =
          ownTextAnchor !== undefined || fallbackTextAnchor !== undefined;
        textAnchor = anchor;
        const vert =
          (bodyPr ? bodyPr.attr('vert') : null) || (fallbackBp ? fallbackBp.attr('vert') : null);
        if (anchor === 't') {
          textContainer.style.justifyContent = 'flex-start';
        } else if (anchor === 'ctr') {
          textContainer.style.justifyContent = 'center';
        } else if (anchor === 'b') {
          textContainer.style.justifyContent = 'flex-end';
        } else {
          textContainer.style.justifyContent = 'flex-start';
        }

        // Internal margins (insets): prefer shape's own, then layout, then OOXML defaults
        const lIns =
          (bodyPr ? bodyPr.numAttr('lIns') : undefined) ??
          (fallbackBp ? fallbackBp.numAttr('lIns') : undefined);
        const tIns =
          (bodyPr ? bodyPr.numAttr('tIns') : undefined) ??
          (fallbackBp ? fallbackBp.numAttr('tIns') : undefined);
        const rIns =
          (bodyPr ? bodyPr.numAttr('rIns') : undefined) ??
          (fallbackBp ? fallbackBp.numAttr('rIns') : undefined);
        const bIns =
          (bodyPr ? bodyPr.numAttr('bIns') : undefined) ??
          (fallbackBp ? fallbackBp.numAttr('bIns') : undefined);

        // Default insets are 91440 EMU (0.1 inch) for L/R, 45720 EMU (0.05 inch) for T/B
        const leftPad = lIns !== undefined ? emuToPx(lIns) : emuToPx(91440);
        const topPad = tIns !== undefined ? emuToPx(tIns) : emuToPx(45720);
        const rightPad = rIns !== undefined ? emuToPx(rIns) : emuToPx(91440);
        const bottomPad = bIns !== undefined ? emuToPx(bIns) : emuToPx(45720);
        const textBoxHeight = textBounds?.h ?? node.size.h;
        const collapseVerticalInsets =
          usesImplicitSingleLineFit &&
          !vert &&
          anchor === 'ctr' &&
          textBoxHeight > 0 &&
          topPad + bottomPad >= textBoxHeight;
        const effectiveTopPad = collapseVerticalInsets ? 0 : topPad;
        const effectiveBottomPad = collapseVerticalInsets ? 0 : bottomPad;

        textContainer.style.paddingLeft = `${leftPad}px`;
        textContainer.style.paddingTop = `${effectiveTopPad}px`;
        textContainer.style.paddingRight = `${rightPad}px`;
        textContainer.style.paddingBottom = `${effectiveBottomPad}px`;

        // Vertical text support (bodyPr@vert)
        if (vert === 'eaVert') {
          applyVerticalTextFlow(textContainer, textAnchor);
          isVerticalText = true;
          verticalTextMode = vert;
        } else if (vert === 'mongolianVert') {
          applyVerticalTextFlow(textContainer, textAnchor, undefined, 'vertical-lr');
          isVerticalText = true;
          verticalTextMode = vert;
        } else if (vert === 'wordArtVert') {
          applyVerticalTextFlow(textContainer, textAnchor, 'upright', 'vertical-lr');
          isVerticalText = true;
          verticalTextMode = vert;
        } else if (vert === 'wordArtVertRtl') {
          applyVerticalTextFlow(textContainer, textAnchor, 'upright');
          isVerticalText = true;
          verticalTextMode = vert;
        } else if (vert === 'vert') {
          applyVerticalTextFlow(textContainer, textAnchor, 'sideways');
          isVerticalText = true;
          verticalTextMode = vert;
        } else if (vert === 'vert270') {
          applyVerticalTextFlow(textContainer, textAnchor, 'sideways');
          appendTransform(textContainer, 'rotate(180deg)');
          isVerticalText = true;
          verticalTextMode = vert;
        }

        if (
          isSingleLineSpAutoFit &&
          !hasExplicitTextAnchor &&
          !isVerticalText &&
          textWrap !== 'none' &&
          hasCenteredParagraphs
        ) {
          textContainer.style.justifyContent = 'center';
        }
      }

      // Diagram text can carry its own txXfrm rotation; apply it inside the shape wrapper.
      if (node.textBoxBounds?.rotation && node.textBoxBounds.rotation !== 0) {
        appendTransform(textContainer, `rotate(${node.textBoxBounds.rotation}deg)`);
        textContainer.style.transformOrigin = 'center center';
      }

      // PowerPoint counters the text's horizontal axis for flipped shapes. With flipH this
      // keeps text readable; with flipV it produces the 180-degree upside-down text Office shows.
      if (node.flipH || node.flipV) {
        const existing = textContainer.style.transform || '';
        textContainer.style.transform = `${existing} scaleX(-1)`.trim();
      }

      // Resolve fontRef color from shape style element (used by SmartArt diagram shapes
      // where text color is specified via dsp:style > a:fontRef > a:schemeClr).
      let fontRefColor: string | undefined;
      const shapeStyle = node.source.child('style');
      if (shapeStyle.exists()) {
        const fontRef = shapeStyle.child('fontRef');
        if (fontRef.exists() && fontRef.allChildren().length > 0) {
          fontRefColor = resolveColorToCss(fontRef, ctx);
        }
      }

      const paragraphCount = visibleParagraphCount(textBody);
      const textOptions = {
        trimOuterParagraphSpacing: true,
        defaultLineHeight:
          paragraphCount > 1
            ? OFFICE_MULTI_PARAGRAPH_LINE_HEIGHT
            : OFFICE_SINGLE_PARAGRAPH_LINE_HEIGHT,
        ...(fontRefColor ? { fontRefColor } : {}),
        ...(isVerticalText ? { isVerticalText } : {}),
        ...(verticalTextMode ? { verticalTextMode } : {}),
        ...(hasSpAutoFit && !hasNormAutofit
          ? (() => {
              const hasExplicitSpacing = hasExplicitParagraphSpacing(textBody);
              const shouldUseOfficeWrappedLineHeight =
                !hasExplicitSpacing &&
                textWrap !== 'none' &&
                (paragraphCount > 1 ||
                  visibleTextLength(textBody) > IMPLICIT_SINGLE_LINE_LABEL_MAX_CHARS);

              return isSingleLineSpAutoFit &&
                !isVerticalText &&
                (textWrap === 'none' || hasCenteredParagraphs)
                ? {
                    compactSingleLineSpacing: true,
                    defaultLineHeight: '1',
                  }
                : shouldUseOfficeWrappedLineHeight
                  ? {
                      defaultLineHeight: '1.1',
                    }
                  : {};
            })()
          : {}),
      };

      renderTextBody(textBody, node.placeholder, ctx, textContainer, textOptions);
      applyStaticShape3DTextPlane(textContainer, shape3dPlan);
      wrapper.appendChild(textContainer);
      if (!isVerticalText) applyTextColumns(textBody, textContainer, wrapper, ctx);

      // Dynamic text fit: measure rendered text and compute any additional scale
      // needed after OOXML fontScale, spAutoFit, or implicit single-line fitting.
      if (needsDynamicAutofit) {
        const baseWrapperWidth = wrapper.style.width;
        const baseWrapperHeight = wrapper.style.height;
        const baseTransform = textContainer.style.transform;
        const baseTransformOrigin = textContainer.style.transformOrigin;
        const baseWidth = textContainer.style.width;
        const baseHeight = textContainer.style.height;
        const baseWhiteSpace = textContainer.style.whiteSpace;
        const baseOverflowY = textContainer.style.overflowY;
        const baseSvgWidth = mainSvg?.getAttribute('width') ?? null;
        const baseSvgHeight = mainSvg?.getAttribute('height') ?? null;
        const baseSvgPreserveAspectRatio = mainSvg?.getAttribute('preserveAspectRatio') ?? null;
        const applyDynamicAutofit = () => {
          wrapper.style.width = baseWrapperWidth;
          wrapper.style.height = baseWrapperHeight;
          textContainer.style.transform = baseTransform;
          textContainer.style.transformOrigin = baseTransformOrigin;
          textContainer.style.width = baseWidth;
          textContainer.style.height = baseHeight;
          textContainer.style.whiteSpace = baseWhiteSpace;
          textContainer.style.overflowY = baseOverflowY;
          if (mainSvg) {
            if (baseSvgWidth === null) mainSvg.removeAttribute('width');
            else mainSvg.setAttribute('width', baseSvgWidth);
            if (baseSvgHeight === null) mainSvg.removeAttribute('height');
            else mainSvg.setAttribute('height', baseSvgHeight);
            if (baseSvgPreserveAspectRatio === null) {
              mainSvg.removeAttribute('preserveAspectRatio');
            } else {
              mainSvg.setAttribute('preserveAspectRatio', baseSvgPreserveAspectRatio);
            }
          }

          // The wrapper is not always in the DOM yet, so temporarily attach it offscreen to measure.
          const wasConnected = wrapper.isConnected;
          const savedWrapperVisibility = wrapper.style.visibility;
          const measurementRoot = ctx.measurementRoot?.isConnected
            ? ctx.measurementRoot
            : document.body;
          if (!wasConnected) {
            wrapper.style.visibility = 'hidden';
            measurementRoot.appendChild(wrapper);
          }

          // Temporarily neutralise vertical alignment so content overflows downward
          // (flex-end would push content upward, making scrollHeight == clientHeight).
          const savedJC = textContainer.style.justifyContent;
          const savedWhiteSpace = textContainer.style.whiteSpace;
          textContainer.style.justifyContent = 'flex-start';
          const containerW = textContainer.clientWidth;
          const containerH = textContainer.clientHeight;
          const wrappedContentH = textContainer.scrollHeight;
          const wrappedContentW = textContainer.scrollWidth;
          let contentW = wrappedContentW;
          let contentH = wrappedContentH;
          const wrappedWidthFits =
            containerW > 0 && wrappedContentW <= containerW + WRAPPED_AUTOFIT_WIDTH_TOLERANCE_PX;
          const wrappedHeightTolerance = isSingleLineSpAutoFit
            ? SINGLE_PARAGRAPH_WRAPPED_AUTOFIT_HEIGHT_TOLERANCE
            : WRAPPED_AUTOFIT_HEIGHT_TOLERANCE;
          const wrappedHeightFits =
            containerH > 0 &&
            (wrappedContentH <= containerH ||
              (!spAutoFitAllowsVerticalOverflow &&
                wrappedWidthFits &&
                wrappedContentH <= containerH * wrappedHeightTolerance));
          const wrappedFits =
            containerW > 0 && containerH > 0 && wrappedWidthFits && wrappedHeightFits;
          const hasToleratedVerticalMetricOverhang =
            hasSpAutoFit &&
            !hasNormAutofit &&
            !spAutoFitAllowsVerticalOverflow &&
            wrappedWidthFits &&
            wrappedHeightFits &&
            wrappedContentH > containerH &&
            containerH > 0;
          const hasIgnoredImplicitSingleLineVerticalOverflow =
            usesImplicitSingleLineFit &&
            wrappedWidthFits &&
            wrappedContentH > containerH &&
            containerH > 0;
          // Wrapped normAutofit text shrinks to its wrapped height. Skip the single-line
          // width probe when wrapping already fits the width so the font follows the
          // wrapped lines instead of the unwrapped line width.
          const wrappedTextCanReflow = textWrap !== 'none';
          const normAutofitPrefersWrappedMeasurement =
            hasNormAutofit && !hasSpAutoFit && wrappedTextCanReflow && wrappedWidthFits;
          const shouldMeasureUnwrappedWidth =
            !isVerticalText &&
            !spAutoFitAllowsHorizontalOverflow &&
            !wrappedFits &&
            !normAutofitPrefersWrappedMeasurement &&
            (!wrappedWidthFits ||
              isSingleLineSpAutoFit ||
              usesImplicitSingleLineFit ||
              usesNoAutofitSingleLineTitleFit ||
              usesNearFitSingleLineWrap);
          let measuredUnwrappedWidth = false;
          if (shouldMeasureUnwrappedWidth) {
            textContainer.style.whiteSpace = 'nowrap';
            contentW = textContainer.scrollWidth;
            contentH = textContainer.scrollHeight;
            measuredUnwrappedWidth = true;
            textContainer.style.whiteSpace = savedWhiteSpace;
          }
          textContainer.style.justifyContent = savedJC;
          if (!wasConnected) {
            if (wrapper.parentNode === measurementRoot) {
              measurementRoot.removeChild(wrapper);
            }
            wrapper.style.visibility = savedWrapperVisibility;
          }
          const unwrappedWidthScale =
            measuredUnwrappedWidth && contentW > 0 ? containerW / contentW : 1;
          const shouldGrowStandaloneTextBox =
            usesNativeShapeAutofitCandidate &&
            !wrappedFits &&
            (visibleParagraphCount(textBody) > 1 ||
              (measuredUnwrappedWidth &&
                (contentH <= containerH || hasExplicitVisibleRunFontSize(textBody)) &&
                unwrappedWidthScale < SP_AUTOFIT_UNWRAPPED_WIDTH_SCALE_FLOOR));
          if (shouldGrowStandaloneTextBox) {
            const fittedWrapperWidth =
              textWrap === 'none' ? Math.max(minW, contentW) : Math.max(minW, containerW);
            const fittedWrapperHeight = Math.max(minH, wrappedContentH);
            wrapper.style.width = `${fittedWrapperWidth}px`;
            wrapper.style.height = `${fittedWrapperHeight}px`;
            textContainer.style.overflowX = 'visible';
            textContainer.style.overflowY = 'visible';
            if (mainSvg) {
              mainSvg.setAttribute('width', String(fittedWrapperWidth));
              mainSvg.setAttribute('height', String(fittedWrapperHeight));
              if (fittedWrapperWidth !== minW || fittedWrapperHeight !== minH) {
                mainSvg.setAttribute('preserveAspectRatio', 'none');
              }
            }
            return;
          }
          let scale = 1;
          const fitWidthOnly =
            usesNoAutofitSingleLineTitleFit ||
            usesImplicitSingleLineFit ||
            usesNearFitSingleLineWrap;
          const usesUnwrappedNoScaleFit =
            hasSpAutoFit &&
            !hasNormAutofit &&
            textWrap !== 'none' &&
            measuredUnwrappedWidth &&
            !wrappedHeightFits &&
            contentW <= containerW + WRAPPED_AUTOFIT_WIDTH_TOLERANCE_PX &&
            contentH <= containerH;
          if (usesUnwrappedNoScaleFit) {
            textContainer.style.whiteSpace = 'nowrap';
          }
          if (
            !spAutoFitAllowsHorizontalOverflow &&
            contentW > containerW + WRAPPED_AUTOFIT_WIDTH_TOLERANCE_PX &&
            containerW > 0
          ) {
            const widthScale = containerW / contentW;
            const canFitWrappedLinesByWidth =
              hasSpAutoFit &&
              !hasNormAutofit &&
              !wrappedHeightFits &&
              contentH <= containerH &&
              widthScale >= SP_AUTOFIT_UNWRAPPED_WIDTH_SCALE_FLOOR;
            const usesSingleLineSpAutoFitWidthFit =
              hasSpAutoFit &&
              !hasNormAutofit &&
              isSingleLineSpAutoFit &&
              (textWrap === undefined || textWrap === 'none' || hasCenteredParagraphs);
            const canUseUnwrappedWidthScale =
              !hasSpAutoFit ||
              hasNormAutofit ||
              canFitWrappedLinesByWidth ||
              usesSingleLineSpAutoFitWidthFit ||
              usesImplicitSingleLineFit ||
              usesNoAutofitSingleLineTitleFit ||
              usesNearFitSingleLineWrap;
            if (
              canUseUnwrappedWidthScale &&
              (!usesNoAutofitSingleLineTitleFit ||
                widthScale >= NO_AUTOFIT_TITLE_METRIC_SCALE_FLOOR) &&
              (!usesNearFitSingleLineWrap || widthScale >= NEAR_FIT_SINGLE_LINE_WRAP_SCALE_FLOOR)
            ) {
              scale = Math.min(scale, widthScale);
            }
          }
          const usesUnwrappedWidthFit =
            ((hasSpAutoFit && !hasNormAutofit) || usesNearFitSingleLineWrap) &&
            scale < 1 &&
            contentH <= containerH &&
            !wrappedHeightFits;
          if (usesUnwrappedWidthFit) {
            textContainer.style.whiteSpace = 'nowrap';
          }
          if (
            !fitWidthOnly &&
            !usesUnwrappedNoScaleFit &&
            !usesUnwrappedWidthFit &&
            !spAutoFitAllowsVerticalOverflow &&
            !wrappedHeightFits &&
            contentH > containerH &&
            containerH > 0
          ) {
            scale = Math.min(scale, containerH / contentH);
          }
          if (
            !fitWidthOnly &&
            !usesUnwrappedNoScaleFit &&
            !usesUnwrappedWidthFit &&
            !spAutoFitAllowsVerticalOverflow &&
            scale === 1 &&
            !wrappedHeightFits &&
            wrappedContentH > containerH &&
            containerH > 0
          ) {
            scale = containerH / wrappedContentH;
          }
          if (scale < 1) {
            if (!textContainer.style.transform) {
              textContainer.style.transformOrigin = 'top left';
            }
            appendTransform(textContainer, `scale(${scale})`);
            textContainer.style.width = expandCssLengthForScale(baseWidth, scale);
            textContainer.style.height = expandCssLengthForScale(baseHeight, scale);
          } else if (
            hasToleratedVerticalMetricOverhang ||
            hasIgnoredImplicitSingleLineVerticalOverflow
          ) {
            // Pair visible vertical overflow with clip rather than hidden on the
            // other axis. CSS otherwise computes hidden/visible as hidden/auto,
            // creating a scrollbar that also steals text wrapping width.
            if (textContainer.style.overflowX === 'hidden') {
              textContainer.style.overflowX = 'clip';
            }
            textContainer.style.overflowY = 'visible';
          }
        };

        const scheduleDynamicAutofit = () => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => requestAnimationFrame(applyDynamicAutofit));
          } else {
            setTimeout(applyDynamicAutofit, 0);
          }
        };

        applyDynamicAutofit();
        scheduleDynamicAutofit();
        if (document.fonts?.status === 'loading' && document.fonts.ready) {
          void document.fonts.ready.then(() => scheduleDynamicAutofit()).catch(() => undefined);
        }
      }
    }
  }

  // ---- Effects (explicit effectLst or theme effectRef fallback) ----
  let effectiveEffectLst = spPr.child('effectLst');
  if (!effectiveEffectLst.exists()) {
    const effectRef = node.source.child('style').child('effectRef');
    const idx = effectRef.numAttr('idx') ?? 0;
    if (idx > 0 && (ctx.theme.effectStyles?.length ?? 0) >= idx) {
      const themeEffect = ctx.theme.effectStyles[idx - 1];
      if (themeEffect.exists()) {
        const lst = themeEffect.child('effectLst');
        if (lst.exists()) effectiveEffectLst = lst;
      }
    }
  }

  if (effectiveEffectLst.exists()) {
    const outerShdw = effectiveEffectLst.child('outerShdw');
    if (outerShdw.exists()) {
      // A supported camera plane replaces the ordinary path with a projected polygon. Keep the
      // resolved OOXML shadow on the visible surface instead of filtering the hidden source path.
      const outerShadowPath =
        shape3dPlan?.mode === 'camera-projected-plane'
          ? (mainSvg?.querySelector<SVGPathElement>('path[data-pptx-shape3d-projected-plane]') ??
            mainPath)
          : mainPath;
      const outerShadowBounds =
        shape3dPlan?.mode === 'camera-projected-plane'
          ? (() => {
              const xs = shape3dPlan.corners.map((point) => point.x);
              const ys = shape3dPlan.corners.map((point) => point.y);
              const x = Math.min(...xs);
              const y = Math.min(...ys);
              return {
                x,
                y,
                w: Math.max(...xs) - x,
                h: Math.max(...ys) - y,
              };
            })()
          : mainSvgBounds;
      const dir = outerShdw.numAttr('dir') ?? 0; // direction in 60000ths of degree
      const dist = outerShdw.numAttr('dist') ?? 0; // distance in EMU
      const blurRad = outerShdw.numAttr('blurRad') ?? 0; // blur radius in EMU
      const sx = outerShdw.numAttr('sx'); // horizontal scale (100000 = 100%)
      const sy = outerShdw.numAttr('sy'); // vertical scale (100000 = 100%)
      const algn = outerShdw.attr('algn'); // alignment anchor (t, b, tl, tr, etc.)

      const dirDeg = dir / 60000;
      const distPx = emuToPx(dist);
      const blurPx = emuToPx(blurRad);
      // The projected replacement path is emitted directly in camera-space coordinates while the
      // OOXML effect lengths are still expressed for the source plane. Carry the measured
      // horizontal projection scale into blur and distance. Native orthographic planes contract
      // that effect footprint slightly even when the projected width is unchanged.
      const cameraShadowScale =
        shape3dPlan?.mode === 'camera-projected-plane' && outerShadowBounds
          ? shape3dPlan.camera.kind === 'perspective'
            ? Math.min(4, Math.max(1, outerShadowBounds.w / Math.max(shape3dPlan.bounds.width, 1)))
            : Math.min(
                4,
                Math.max(
                  0.25,
                  (outerShadowBounds.w / Math.max(shape3dPlan.bounds.width, 1)) * 0.95,
                ),
              )
          : 1;
      const cameraShadowFilterOptions =
        shape3dPlan?.mode === 'camera-projected-plane'
          ? ({ colorInterpolation: 'sRGB' } as const)
          : {};
      const svgBlurPx = blurPx * cameraShadowScale;
      const offsetX = distPx * cameraShadowScale * Math.cos((dirDeg * Math.PI) / 180);
      const offsetY = distPx * cameraShadowScale * Math.sin((dirDeg * Math.PI) / 180);

      // Resolve shadow color
      let shadowColor = 'rgba(0,0,0,0.4)';
      let shadowRgb = { r: 0, g: 0, b: 0 };
      const { color: shdColor, alpha: shdAlpha } = resolveColor(outerShdw, ctx);
      if (shdColor) {
        const hex = shdColor.startsWith('#') ? shdColor : `#${shdColor}`;
        const { r: sr, g: sg, b: sb } = hexToRgb(hex);
        shadowRgb = { r: sr, g: sg, b: sb };
        shadowColor = `rgba(${sr},${sg},${sb},${shdAlpha.toFixed(3)})`;
      }

      const explicitEffectLst = spPr.child('effectLst');
      const effectChildren = explicitEffectLst.children();
      const preset = node.presetGeometry?.toLowerCase() ?? '';
      const groupScale = ctx.groupChildScale;
      const groupDepth = ctx.groupDepth ?? 0;
      const hasVerifiedGroupScale =
        (groupDepth === 0 && !groupScale) ||
        (groupDepth === 1 &&
          !!groupScale &&
          Number.isFinite(groupScale.x) &&
          Number.isFinite(groupScale.y) &&
          Math.abs(groupScale.x - BOUNDED_OUTER_SHADOW_GROUP_SCALE) <= 0.000001 &&
          Math.abs(groupScale.y - BOUNDED_OUTER_SHADOW_GROUP_SCALE) <= 0.000001);
      const isStandaloneShape = groupDepth === 0 && !groupScale;
      const isVerifiedGroupChild = groupDepth === 1 && hasVerifiedGroupScale;
      const normalizedDirection = ((dir % 21600000) + 21600000) % 21600000;
      const hasVerifiedScale =
        (sx == null && sy == null) ||
        (sx != null &&
          sy != null &&
          sx > 0 &&
          sy > 0 &&
          Math.abs(sx - sy) <= 0.000001 &&
          BOUNDED_OUTER_SHADOW_SCALES.has(sx));
      const hasOpaqueDirectSolidFill =
        spPr.child('solidFill').exists() && isOpaqueCssColor(fillCss);
      const hasOpaqueDirectLinearGradient =
        spPr.child('gradFill').exists() &&
        gradientFillData?.type === 'linear' &&
        gradientFillData.stops.length === 2 &&
        gradientFillData.stops.every((stop) => isOpaqueCssColor(stop.color));
      const shadowColorChildren = outerShdw.children();
      const shadowColorNode = shadowColorChildren.length === 1 ? shadowColorChildren[0] : undefined;
      const shadowColorModifiers = shadowColorNode?.children() ?? [];
      const hasVerifiedSrgbShadowColor =
        shadowColorNode?.localName === 'srgbClr' &&
        /^[0-9a-f]{6}$/i.test(shadowColorNode.attr('val') ?? '') &&
        shadowColorModifiers.length === 1 &&
        shadowColorModifiers[0].localName === 'alpha' &&
        shadowColorModifiers[0].numAttr('val') === 35000;
      const hasVerifiedSchemeShadowColor =
        shadowColorNode?.localName === 'schemeClr' &&
        !!shadowColorNode.attr('val') &&
        shadowColorModifiers.length === 3 &&
        shadowColorNode.child('lumMod').numAttr('val') === 60000 &&
        shadowColorNode.child('lumOff').numAttr('val') === 10000 &&
        shadowColorNode.child('alpha').numAttr('val') === 35000;
      const hasAbsentScale = sx == null && sy == null;
      const normalizedAlignment = algn?.toLowerCase();
      const matchesVerifiedMatrixRow =
        (isStandaloneShape &&
          preset === 'rect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 127000 &&
          outerShdw.attr('dist') == null &&
          outerShdw.attr('dir') == null &&
          hasAbsentScale &&
          algn == null) ||
        (isStandaloneShape &&
          preset === 'roundrect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 50800 &&
          dist === 38100 &&
          normalizedDirection === 5400000 &&
          hasAbsentScale &&
          algn == null) ||
        (isStandaloneShape &&
          preset === 'ellipse' &&
          hasOpaqueDirectLinearGradient &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 101600 &&
          dist === 76200 &&
          normalizedDirection === 2700000 &&
          hasAbsentScale &&
          normalizedAlignment === 'ctr') ||
        (isStandaloneShape &&
          preset === 'rect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 115455 &&
          dist === 46182 &&
          outerShdw.attr('dir') == null &&
          sx === 102000 &&
          sy === 102000 &&
          normalizedAlignment === 'ctr') ||
        (isStandaloneShape &&
          preset === 'rect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 317500 &&
          dist === 127000 &&
          normalizedDirection === 8100000 &&
          sx === 92000 &&
          sy === 92000 &&
          normalizedAlignment === 'tr') ||
        (isVerifiedGroupChild &&
          preset === 'roundrect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSrgbShadowColor &&
          blurRad === 76200 &&
          dist === 50800 &&
          normalizedDirection === 2700000 &&
          hasAbsentScale &&
          algn == null) ||
        (isStandaloneShape &&
          preset === 'rect' &&
          hasOpaqueDirectSolidFill &&
          hasVerifiedSchemeShadowColor &&
          blurRad === 101600 &&
          dist === 50800 &&
          normalizedDirection === 5400000 &&
          sx === 100000 &&
          sy === 100000 &&
          normalizedAlignment === 'b');
      const supportsBoundedOrdinaryOuterShadow =
        BOUNDED_OUTER_SHADOW_BLUR_RADII.has(blurRad) &&
        BOUNDED_OUTER_SHADOW_DISTANCES.has(dist) &&
        BOUNDED_OUTER_SHADOW_DIRECTIONS.has(normalizedDirection) &&
        isBoundedOuterShadowAlignment(algn) &&
        hasVerifiedScale &&
        Math.abs(shdAlpha - 0.35) <= 0.000001 &&
        (outerShdw.numAttr('kx') ?? 0) === 0 &&
        (outerShdw.numAttr('ky') ?? 0) === 0 &&
        outerShdw.attr('rotWithShape') === '0' &&
        explicitEffectLst.exists() &&
        explicitEffectLst.child('outerShdw').element === outerShdw.element &&
        effectChildren.length === 1 &&
        effectChildren[0].localName === 'outerShdw' &&
        (preset === 'rect' || preset === 'roundrect' || preset === 'ellipse') &&
        (hasOpaqueDirectSolidFill || hasOpaqueDirectLinearGradient) &&
        (hasVerifiedSrgbShadowColor || hasVerifiedSchemeShadowColor) &&
        node.line?.child('noFill').exists() === true &&
        (!node.textBody || !hasVisibleText(node.textBody)) &&
        node.rotation === 0 &&
        !node.flipH &&
        !node.flipV &&
        !node.shape3d &&
        !ctx.groupTransformHasRotationOrFlip &&
        hasVerifiedGroupScale &&
        matchesVerifiedMatrixRow;

      // PowerPoint outerShdw with sx/sy creates a scaled shadow copy, then draws the
      // shape on top. Use a real silhouette clone for the narrow verified lane and
      // retain the existing approximation for more complex combinations.
      if (sx != null && sy != null && sx > 0 && sy > 0) {
        const scaleX = sx / 100000;
        const scaleY = sy / 100000;
        const supportsScaledSilhouette =
          supportsBoundedOrdinaryOuterShadow &&
          Math.abs(scaleX - scaleY) <= 0.000001 &&
          Math.abs(scaleX - 1) > 0.000001 &&
          !!mainSvgNs &&
          !!mainSvg &&
          !!mainDefs &&
          !!mainPath &&
          !!mainSvgBounds;

        if (
          supportsScaledSilhouette &&
          mainSvgNs &&
          mainSvg &&
          mainDefs &&
          mainPath &&
          mainSvgBounds
        ) {
          appendScaledOuterShadowSilhouette(mainSvgNs, mainSvg, mainDefs, mainPath, mainSvgBounds, {
            dx: offsetX,
            dy: offsetY,
            blur: blurPx,
            scaleX,
            scaleY,
            alignment: normalizeOuterShadowAlignment(algn),
            color: shadowRgb,
            opacity: shdAlpha,
          });
        } else {
          const shapeW = node.size?.w ?? 100;
          const shapeH = node.size?.h ?? 100;

          // For line-like shapes, sx/sy should scale line thickness, not full line length.
          // Using shape width here can explode spread on long connectors (slide 68 regression).
          let spreadBasisW = shapeW;
          let spreadBasisH = shapeH;
          if (isLineLike || shapeW <= 1 || shapeH <= 1) {
            const lineWEmu = node.line?.numAttr('w') ?? 12700;
            const lineThickness = Math.max(1, emuToPx(lineWEmu));
            spreadBasisW = lineThickness;
            spreadBasisH = lineThickness;
          }

          // Spread = how far the shadow extends beyond the shape on each side
          const spreadX = (spreadBasisW * (scaleX - 1)) / 2;
          const spreadY = (spreadBasisH * (scaleY - 1)) / 2;
          const spread = Math.max(0, (spreadX + spreadY) / 2);

          // Alignment shifts the shadow anchor point; compute extra offset
          let alignOffX = 0;
          let alignOffY = 0;
          if (algn) {
            // OOXML algn is an enum (t, b, l, r, tl, tr, bl, br, ctr), not a substring bag.
            // Exact matching avoids misinterpreting "ctr" as containing both "t" and "r".
            const a = algn.toLowerCase();
            if (a === 't' || a === 'tl' || a === 'tr')
              alignOffY = (spreadBasisH * (scaleY - 1)) / 2;
            if (a === 'b' || a === 'bl' || a === 'br')
              alignOffY = (-spreadBasisH * (scaleY - 1)) / 2;
            if (a === 'l' || a === 'tl' || a === 'bl')
              alignOffX = (spreadBasisW * (scaleX - 1)) / 2;
            if (a === 'r' || a === 'tr' || a === 'br')
              alignOffX = (-spreadBasisW * (scaleX - 1)) / 2;
          }

          // When a scaled-up shadow overhang is tiny relative to blurPx, PowerPoint's
          // Gaussian blur distributes energy across the full blur area. The visible
          // edge receives only a fraction of the original alpha. Scaled-down shadows
          // still remain visible through their offset/blur, so do not attenuate them
          // to zero just because they have no positive spread.
          const effectiveBlur = spread > 0 ? Math.min(blurPx, spread * 3) : blurPx;
          let effectiveAlpha = shdAlpha;
          if (spread > 0 && blurPx > 0 && spread < blurPx) {
            effectiveAlpha = shdAlpha * (spread / blurPx);
          }

          // Skip shadow entirely if effective alpha is negligible
          if (effectiveAlpha >= 0.01) {
            const bsX = offsetX + alignOffX;
            const bsY = offsetY + alignOffY;
            // Recompute shadow color with attenuated alpha
            let attenuatedColor = shadowColor;
            if (shdColor) {
              const hex2 = shdColor.startsWith('#') ? shdColor : `#${shdColor}`;
              const { r: sr2, g: sg2, b: sb2 } = hexToRgb(hex2);
              shadowRgb = { r: sr2, g: sg2, b: sb2 };
              attenuatedColor = `rgba(${sr2},${sg2},${sb2},${effectiveAlpha.toFixed(4)})`;
            }
            if (!isLineLike && mainSvgNs && mainDefs && outerShadowPath && outerShadowBounds) {
              applySvgDropShadowFilter(mainSvgNs, mainDefs, outerShadowPath, outerShadowBounds, {
                dx: bsX,
                dy: bsY,
                blur: effectiveBlur * cameraShadowScale,
                color: shadowRgb,
                opacity: effectiveAlpha,
                ...cameraShadowFilterOptions,
              });
            } else {
              wrapper.style.boxShadow = `${bsX.toFixed(1)}px ${bsY.toFixed(1)}px ${effectiveBlur.toFixed(1)}px ${spread.toFixed(1)}px ${attenuatedColor}`;
            }
          }
        }
      } else {
        if (!isLineLike && mainSvgNs && mainDefs && outerShadowPath && outerShadowBounds) {
          applySvgDropShadowFilter(mainSvgNs, mainDefs, outerShadowPath, outerShadowBounds, {
            dx: offsetX,
            dy: offsetY,
            blur: svgBlurPx,
            color: shadowRgb,
            opacity: shdAlpha,
            stdDeviationScale:
              supportsBoundedOrdinaryOuterShadow && dist === 0
                ? BOUNDED_ZERO_DISTANCE_OUTER_SHADOW_STDDEV_PER_BLUR_RADIUS
                : undefined,
            ...cameraShadowFilterOptions,
          });
        } else {
          appendCssFilter(
            wrapper,
            `drop-shadow(${offsetX.toFixed(1)}px ${offsetY.toFixed(1)}px ${blurPx.toFixed(1)}px ${shadowColor})`,
          );
        }
      }
    }

    const glow = effectiveEffectLst.child('glow');
    if (glow.exists()) {
      applyGlowFilter(wrapper, glow, ctx);
    }

    const softEdge = effectiveEffectLst.child('softEdge');
    if (softEdge.exists() && !isLineLike && mainSvgNs && mainDefs && mainPath && mainSvgBounds) {
      const radiusPx = emuToPx(softEdge.numAttr('rad') ?? 0);
      if (radiusPx > 0) {
        applySvgSoftEdgeFilter(mainSvgNs, mainDefs, mainPath, mainSvgBounds, radiusPx);
      }
    }

    const innerShdw = effectiveEffectLst.child('innerShdw');
    if (innerShdw.exists() && !isLineLike && mainSvgNs && mainDefs && mainPath && mainSvgBounds) {
      const dir = innerShdw.numAttr('dir') ?? 0;
      const distPx = emuToPx(innerShdw.numAttr('dist') ?? 0);
      const blurPx = emuToPx(innerShdw.numAttr('blurRad') ?? 0);
      const dirDeg = dir / 60000;
      const offsetX = distPx * Math.cos((dirDeg * Math.PI) / 180);
      const offsetY = distPx * Math.sin((dirDeg * Math.PI) / 180);
      const { color, alpha } = resolveColor(innerShdw, ctx);
      if (color && alpha > 0) {
        const hex = color.startsWith('#') ? color : `#${color}`;
        applySvgInnerShadowFilter(mainSvgNs, mainDefs, mainPath, mainSvgBounds, {
          dx: offsetX,
          dy: offsetY,
          blur: blurPx,
          color: hexToRgb(hex),
          opacity: alpha,
        });
      }
    }

    const reflection = effectiveEffectLst.child('reflection');
    if (reflection.exists()) {
      applyReflectionEffect(wrapper, reflection, { w: minW, h: minH });
    }
  }

  // ---- Shape-level hyperlink / action button navigation ----
  if (node.hlinkClick && ctx.onNavigate) {
    const { action, rId } = node.hlinkClick;
    const rel = rId ? ctx.slide.rels.get(rId) : undefined;
    const slideIndex = resolveSlideNavigationIndex(ctx, action, rel);
    if (slideIndex !== undefined) {
      wrapper.style.cursor = 'pointer';
      wrapper.title = node.hlinkClick.tooltip || slideJumpTitle(slideIndex);
      wrapper.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.onNavigate!({ slideIndex });
      });
    } else if (rId) {
      // External URL link
      if (rel && isExternalTargetMode(rel.targetMode) && isAllowedExternalUrl(rel.target)) {
        wrapper.style.cursor = 'pointer';
        wrapper.title = node.hlinkClick.tooltip || rel.target;
        wrapper.addEventListener('click', (e) => {
          e.stopPropagation();
          ctx.onNavigate!({ url: rel.target });
        });
      }
    }
  }

  return wrapper;
}
