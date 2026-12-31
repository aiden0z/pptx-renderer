/**
 * Text renderer — converts OOXML text body into HTML DOM elements
 * with full 7-level style inheritance.
 */

import {
  findMatchingLayoutPlaceholder,
  findMatchingMasterPlaceholder,
  getPlaceholderInfo,
  masterPlaceholderType,
} from '../model/placeholderMatching';
import { SafeXmlNode } from '../parser/XmlParser';
import { RenderContext } from './RenderContext';
import type { TextBody, TextParagraph, TextRun } from '../model/nodes/ShapeNode';
import { PlaceholderInfo } from '../model/nodes/BaseNode';
import { resolveColor, resolveColorToCss, resolveFill } from './StyleResolver';
import { emuToPx, pctToDecimal, angleToDeg } from '../parser/units';
import { parseOoxmlBool } from '../parser/booleans';
import { isExternalTargetMode } from '../parser/RelParser';
import { isAllowedExternalMediaUrl, isAllowedExternalUrl } from '../utils/urlSafety';
import { findMediaByTarget, findMediaByTargetAsync, getOrCreateBlobUrl } from '../utils/media';
import { getEffectiveBodyPrChild, parseTextPercentage } from './TextBodyProperties';
import { cssFontFamilyStack, resolveThemeFontStack } from './fontResolver';
import { resolveSlideNavigationIndex, slideJumpTitle } from './navigation';
import { renderMathFormula } from './MathRenderer';

// ---------------------------------------------------------------------------
// Style Inheritance Helpers
// ---------------------------------------------------------------------------

function compactNumericTokenText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const token = text.trim();
  if (token.length === 0 || token.length > 32) return undefined;
  return /^[+-]?(?:\d+(?:[.,]\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s*(?:%|[A-Za-z]{1,4})?$/.test(
    token,
  )
    ? token
    : undefined;
}

function isCompactNumericToken(text: string | undefined): boolean {
  return compactNumericTokenText(text) !== undefined;
}

function appendWhitespacePreservingText(parent: HTMLElement, text: string): void {
  if (!text) return;
  parent.appendChild(document.createTextNode(text.replace(/ {2}/g, ' \u00a0')));
}

const TERMINAL_HANGING_PUNCTUATION = /^(.*?)(\S)([)\]}〉》」』】〕〗〙〛）］｝”’]+)(\s*)$/su;

function appendTerminalHangingPunctuation(parent: HTMLElement, text: string): boolean {
  const match = TERMINAL_HANGING_PUNCTUATION.exec(text);
  if (!match) return false;

  const [, prefix, anchorGlyph, punctuation, trailingWhitespace] = match;
  appendWhitespacePreservingText(parent, prefix);

  const cluster = document.createElement('span');
  cluster.dataset.pptxHangingPunctuationCluster = 'true';
  cluster.style.display = 'inline-block';
  cluster.style.whiteSpace = 'nowrap';
  cluster.appendChild(document.createTextNode(anchorGlyph));

  const hanging = document.createElement('span');
  hanging.dataset.pptxHangingPunctuation = 'true';
  hanging.style.display = 'inline-block';
  hanging.style.width = '0px';
  hanging.style.overflow = 'visible';
  hanging.style.whiteSpace = 'nowrap';
  hanging.textContent = punctuation;
  cluster.appendChild(hanging);
  parent.appendChild(cluster);

  appendWhitespacePreservingText(parent, trailingWhitespace);
  return true;
}

function findCompactNumericRunGroups(runs: TextRun[]): Map<number, number> {
  const groups = new Map<number, number>();
  let nextGroupId = 1;

  for (let i = 0; i < runs.length; i++) {
    if (groups.has(i)) continue;

    let text = '';
    let bestEnd = -1;
    for (let j = i; j < runs.length && j < i + 4; j++) {
      const part = runs[j].text;
      if (runs[j].math || part === undefined || part === '\n' || part.includes('\t')) break;
      text += part;
      if (text.trim().length > 32) break;
      if (j > i && isCompactNumericToken(text)) bestEnd = j;
    }

    if (bestEnd > i) {
      const groupId = nextGroupId++;
      for (let k = i; k <= bestEnd; k++) {
        groups.set(k, groupId);
      }
      i = bestEnd;
    }
  }

  return groups;
}

/**
 * Find paragraph properties at a specific indent level from a list style node.
 * Tries lvl{n}pPr (where n = level + 1), then falls back to defPPr.
 */
function findStyleAtLevel(styleNode: SafeXmlNode | undefined, level: number): SafeXmlNode {
  if (!styleNode || !styleNode.exists()) {
    return new SafeXmlNode(null);
  }
  // Try level-specific style (lvl1pPr, lvl2pPr, etc.)
  const lvlNode = styleNode.child(`lvl${level + 1}pPr`);
  if (lvlNode.exists()) return lvlNode;
  // Fall back to default
  return styleNode.child('defPPr');
}

/**
 * Determine the placeholder category for style inheritance.
 * Returns 'title', 'body', or 'other'.
 */
function getPlaceholderCategory(
  placeholder: PlaceholderInfo | undefined,
): 'title' | 'body' | 'other' {
  if (!placeholder || !placeholder.type) return 'other';
  const t = placeholder.type;
  if (t === 'title' || t === 'ctrTitle') return 'title';
  if (
    t === 'body' ||
    t === 'subTitle' ||
    t === 'obj' ||
    t === 'dt' ||
    t === 'ftr' ||
    t === 'sldNum'
  ) {
    return 'body';
  }
  return 'other';
}

/**
 * Extract lstStyle from a placeholder shape node.
 */
function getPlaceholderLstStyle(phNode: SafeXmlNode): SafeXmlNode | undefined {
  const txBody = phNode.child('txBody');
  if (!txBody.exists()) return undefined;
  const lstStyle = txBody.child('lstStyle');
  return lstStyle.exists() ? lstStyle : undefined;
}

/**
 * Merge a source paragraph property node onto a target style object.
 * Later calls override earlier values (higher priority wins).
 */
interface MergedParagraphStyle {
  align?: string;
  rtl?: boolean;
  /** Whether Office East Asian typography and line-breaking rules are enabled. */
  eastAsianLineBreak?: boolean;
  /** Whether terminal punctuation may hang outside the authored text bounds. */
  hangingPunctuation?: boolean;
  marginLeft?: number;
  textIndent?: number;
  defaultTabSize?: number;
  tabStops?: { position: number; align: string }[];
  lineHeight?: string;
  /** OOXML spcPct as a 0-1 ratio. One Office line is approximately 1.19 CSS em. */
  lineHeightPercent?: number;
  /** True when lineHeight comes from spcPts (absolute pt value). For CJK fonts, CSS line-height
   *  with absolute values may not produce exact spacing because the font's content area can exceed
   *  the line-height. When true, we use block-level line wrappers instead of <br> for line breaks. */
  lineHeightAbsolute?: boolean;
  spaceBefore?: number;
  spaceBeforePct?: number; // percentage of font size (0-1 range)
  spaceAfter?: number;
  spaceAfterPct?: number; // percentage of font size (0-1 range)
  bulletChar?: string;
  bulletFont?: string;
  bulletAutoNum?: string;
  bulletAutoNumStartAt?: number;
  bulletSizePct?: number;
  bulletSizePt?: number;
  bulletColorFollowsText?: boolean;
  bulletNone?: boolean;
  /** When set, bullet color is taken from this OOXML buClr node (a:buClr with srgbClr/schemeClr child). */
  bulletColorNode?: SafeXmlNode;
  defRPr?: SafeXmlNode;
  defRPrs?: SafeXmlNode[];
}

const OFFICE_LINE_HEIGHT_EM = 1.19;

function officeLinePoints(ratio: number, fontSizePt: number): number {
  return Number((ratio * fontSizePt * OFFICE_LINE_HEIGHT_EM).toFixed(3));
}

function mergeParagraphProps(target: MergedParagraphStyle, pPr: SafeXmlNode): void {
  if (!pPr.exists()) return;

  const algn = pPr.attr('algn');
  if (algn) target.align = algn;

  const rtl = pPr.attr('rtl');
  if (rtl !== undefined) target.rtl = parseOoxmlBool(rtl);

  const eaLnBrk = pPr.attr('eaLnBrk');
  if (eaLnBrk !== undefined) target.eastAsianLineBreak = parseOoxmlBool(eaLnBrk);

  const hangingPunct = pPr.attr('hangingPunct');
  if (hangingPunct !== undefined) target.hangingPunctuation = parseOoxmlBool(hangingPunct);

  const marL = pPr.numAttr('marL');
  if (marL !== undefined) target.marginLeft = emuToPx(marL);

  const indent = pPr.numAttr('indent');
  if (indent !== undefined) target.textIndent = emuToPx(indent);

  const defTabSz = pPr.numAttr('defTabSz');
  if (defTabSz !== undefined) target.defaultTabSize = emuToPx(defTabSz);

  const tabLst = pPr.child('tabLst');
  if (tabLst.exists()) {
    target.tabStops = tabLst
      .children('tab')
      .flatMap((tab) => {
        const position = tab.numAttr('pos');
        return position === undefined
          ? []
          : [{ position: emuToPx(position), align: tab.attr('algn') ?? 'l' }];
      })
      .sort((a, b) => a.position - b.position);
  }

  // Line spacing
  // OOXML spcPct: 100000 = one Office line. PowerPoint's native baseline distance is
  // approximately 1.19× the font size in the native oracle, while CSS unitless
  // line-height 1 is only 1em. Keep the Office line unit explicit before mapping to CSS.
  // IMPORTANT: We must use UNITLESS CSS line-height values (e.g., 1.0, 1.2)
  // instead of percentages (e.g., 100%, 120%). CSS percentage line-height is
  // computed once against the element's own font-size and inherited as a FIXED
  // pixel value — so a parent div with line-height:120% and font-size:16px
  // inherits 19.2px to ALL children, even those with font-size:80pt.
  // Unitless values are inherited as-is and each child recomputes against its
  // own font-size.
  const lnSpc = pPr.child('lnSpc');
  if (lnSpc.exists()) {
    const spcPct = lnSpc.child('spcPct');
    if (spcPct.exists()) {
      const val = parseTextPercentage(spcPct.attr('val'));
      if (val !== undefined) {
        target.lineHeightPercent = val;
        target.lineHeight = `${(val * OFFICE_LINE_HEIGHT_EM).toFixed(3)}`;
        target.lineHeightAbsolute = false;
      }
    }
    const spcPts = lnSpc.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) {
        target.lineHeight = `${val / 100}pt`;
        target.lineHeightPercent = undefined;
        target.lineHeightAbsolute = true;
      }
    }
  }

  // Space before
  const spcBef = pPr.child('spcBef');
  if (spcBef.exists()) {
    const spcPts = spcBef.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) {
        target.spaceBefore = val / 100;
        target.spaceBeforePct = undefined;
      }
    }
    const spcPct = spcBef.child('spcPct');
    if (spcPct.exists()) {
      const val = parseTextPercentage(spcPct.attr('val'));
      if (val !== undefined) {
        target.spaceBeforePct = val;
        target.spaceBefore = undefined;
      }
    }
  }

  // Space after
  const spcAft = pPr.child('spcAft');
  if (spcAft.exists()) {
    const spcPts = spcAft.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) {
        target.spaceAfter = val / 100;
        target.spaceAfterPct = undefined;
      }
    }
    const spcPct = spcAft.child('spcPct');
    if (spcPct.exists()) {
      const val = parseTextPercentage(spcPct.attr('val'));
      if (val !== undefined) {
        target.spaceAfterPct = val;
        target.spaceAfter = undefined;
      }
    }
  }

  // Bullets
  const buChar = pPr.child('buChar');
  if (buChar.exists()) {
    target.bulletAutoNum = undefined;
    target.bulletAutoNumStartAt = undefined;
    target.bulletChar = buChar.attr('char') || '';
    target.bulletNone = false;
  }
  const buAutoNum = pPr.child('buAutoNum');
  if (buAutoNum.exists()) {
    target.bulletChar = undefined;
    target.bulletAutoNumStartAt = undefined;
    target.bulletAutoNum = buAutoNum.attr('type') || 'arabicPeriod';
    const startAt = buAutoNum.numAttr('startAt');
    // ST_TextBulletStartAtNum bounds the initial value used for repeated letters.
    if (startAt !== undefined && Number.isInteger(startAt) && startAt >= 1 && startAt <= 32767) {
      target.bulletAutoNumStartAt = startAt;
    }
    target.bulletNone = false;
  }
  const buNone = pPr.child('buNone');
  if (buNone.exists()) {
    target.bulletNone = true;
    target.bulletChar = undefined;
    target.bulletAutoNum = undefined;
  }
  const buFont = pPr.child('buFont');
  if (buFont.exists()) {
    target.bulletFont = buFont.attr('typeface');
  }
  const buSzPct = pPr.child('buSzPct');
  if (buSzPct.exists()) {
    const val = parseTextPercentage(buSzPct.attr('val'));
    if (val !== undefined) {
      target.bulletSizePct = val;
      target.bulletSizePt = undefined;
    }
  }
  const buSzPts = pPr.child('buSzPts');
  if (buSzPts.exists()) {
    const val = buSzPts.numAttr('val');
    if (val !== undefined) {
      target.bulletSizePt = val / 100;
      target.bulletSizePct = undefined;
    }
  }
  const buSzTx = pPr.child('buSzTx');
  if (buSzTx.exists()) {
    target.bulletSizePct = undefined;
    target.bulletSizePt = undefined;
  }
  // Bullet color follows text color (a:buClrTx). This must override inherited bullet colors.
  const buClrTx = pPr.child('buClrTx');
  if (buClrTx.exists()) {
    target.bulletColorFollowsText = true;
    target.bulletColorNode = undefined;
  }
  // Explicit bullet color (a:buClr); when present overrides buClrTx/defRPr for bullet color.
  const buClr = pPr.child('buClr');
  if (buClr.exists()) {
    target.bulletColorNode = buClr;
    target.bulletColorFollowsText = false;
  }

  // Default run properties (used as fallback for runs without rPr)
  const defRPr = pPr.child('defRPr');
  if (defRPr.exists()) {
    target.defRPr = defRPr;
    target.defRPrs ??= [];
    target.defRPrs.push(defRPr);
  }
}

// ---------------------------------------------------------------------------
// Run Style Resolution
// ---------------------------------------------------------------------------

interface MergedRunStyle {
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
  fontFamily?: string;
  fontFamilyStack?: string[];
  hlinkClick?: string;
  hlinkSlideIndex?: number;
  hlinkTooltip?: string;
  /** Character spacing (tracking) in points — from a:spc @val (hundredths of pt). */
  letterSpacingPt?: number;
  /** Kerning: minimum font size (pt) for kerning; 0 = always kern. */
  kern?: number;
  /** Text capitalization: "all" = ALL CAPS, "small" = SMALL CAPS, "none" = normal. */
  cap?: string;
  /** Baseline shift in percentage (positive = superscript, negative = subscript). */
  baseline?: number;
  /** CSS gradient string for text fill (from rPr > gradFill). */
  textGradientCss?: string;
  /** CSS background for text fill (from rPr > pattFill). */
  textPatternCss?: string;
  /** Picture fill node clipped to the run glyphs (from rPr > blipFill). */
  textPictureFill?: SafeXmlNode;
  /** CSS background color for a:highlight. */
  highlightColor?: string;
  /** Explicit underline CSS color from a:uFill. */
  underlineColor?: string;
  /** True when underline color should follow the effective text color. */
  underlineFollowsText?: boolean;
  /** When true, text fill is transparent (a:noFill on rPr). */
  textNoFill?: boolean;
  /** Text outline width in px (from a:ln on rPr). */
  textOutlineWidth?: number;
  /** Text outline CSS color (solid fill on ln). */
  textOutlineColor?: string;
  /** Text outline CSS gradient (gradient fill on ln) — used as mask-image for fade effect. */
  textOutlineGradientCss?: string;
  /** CSS text-shadow fragments from a:rPr/a:effectLst effects. */
  textShadow?: string;
}

function getRunColorKind(rPr: SafeXmlNode | undefined): 'none' | 'defaultTextScheme' | 'explicit' {
  if (!rPr?.exists()) return 'none';
  if (
    rPr.child('gradFill').exists() ||
    rPr.child('pattFill').exists() ||
    rPr.child('blipFill').exists() ||
    rPr.child('noFill').exists()
  ) {
    return 'explicit';
  }
  const solidFill = rPr.child('solidFill');
  if (!solidFill.exists()) return 'none';
  const scheme = solidFill.child('schemeClr').attr('val');
  return scheme === 'tx1' || scheme === 'tx2' ? 'defaultTextScheme' : 'explicit';
}

function mergeRunProps(target: MergedRunStyle, rPr: SafeXmlNode, ctx: RenderContext): void {
  if (!rPr.exists()) return;

  const sz = rPr.numAttr('sz');
  if (sz !== undefined) target.fontSize = sz / 100; // hundredths of point -> pt

  const b = rPr.attr('b');
  if (b !== undefined) target.bold = parseOoxmlBool(b);

  const i = rPr.attr('i');
  if (i !== undefined) target.italic = parseOoxmlBool(i);

  const u = rPr.attr('u');
  if (u !== undefined && u !== 'none') target.underline = true;
  if (u === 'none') target.underline = false;

  const strike = rPr.attr('strike');
  if (strike !== undefined && strike !== 'noStrike') target.strikethrough = true;
  if (strike === 'noStrike') target.strikethrough = false;

  const highlight = rPr.child('highlight');
  if (highlight.exists()) {
    target.highlightColor = resolveColorToCss(highlight, ctx);
  }

  const uFill = rPr.child('uFill');
  if (uFill.exists()) {
    const uSolidFill = uFill.child('solidFill');
    if (uSolidFill.exists()) {
      target.underlineColor = resolveColorToCss(uSolidFill, ctx);
      target.underlineFollowsText = false;
    }
  }
  const uFillTx = rPr.child('uFillTx');
  if (uFillTx.exists()) {
    target.underlineFollowsText = true;
    target.underlineColor = undefined;
  }

  // Color from solidFill or gradFill child
  const solidFill = rPr.child('solidFill');
  if (solidFill.exists()) {
    delete target.textGradientCss;
    delete target.textPatternCss;
    delete target.textPictureFill;
    delete target.textNoFill;
    const { color, alpha } = resolveColor(solidFill, ctx);
    const hex = color.startsWith('#') ? color : `#${color}`;
    if (alpha < 1) {
      const { r, g, b: bl } = hexToRgbInternal(hex);
      target.color = `rgba(${r},${g},${bl},${alpha.toFixed(3)})`;
    } else {
      target.color = hex;
    }
  }
  const gradFill = rPr.child('gradFill');
  if (gradFill.exists()) {
    delete target.color;
    delete target.textPatternCss;
    delete target.textPictureFill;
    delete target.textNoFill;
    const css = resolveGradientForText(gradFill, ctx);
    if (css) target.textGradientCss = css;
  }
  const pattFill = rPr.child('pattFill');
  if (pattFill.exists()) {
    delete target.color;
    delete target.textGradientCss;
    delete target.textPictureFill;
    delete target.textNoFill;
    const css = resolveFill(rPr, ctx);
    if (css) target.textPatternCss = css;
  }
  const blipFill = rPr.child('blipFill');
  if (blipFill.exists()) {
    delete target.color;
    delete target.textGradientCss;
    delete target.textPatternCss;
    delete target.textNoFill;
    target.textPictureFill = blipFill;
  }

  // Font family. Office often writes separate Latin/East Asian typefaces in the
  // same run; keep them as a CSS fallback stack so CJK glyphs use the EA face.
  const fontFamilyStack: string[] = [];
  const languageHints = [rPr.attr('lang'), rPr.attr('altLang')];
  for (const fontNodeName of ['latin', 'ea', 'cs'] as const) {
    const fontNode = rPr.child(fontNodeName);
    if (!fontNode.exists()) continue;
    const typeface = fontNode.attr('typeface');
    if (!typeface) continue;
    fontFamilyStack.push(...resolveThemeFontStack([typeface], ctx, languageHints));
  }
  if (fontFamilyStack.length > 0) {
    target.fontFamily = fontFamilyStack[0];
    target.fontFamilyStack = fontFamilyStack;
  }

  // Hyperlink
  const hlinkClick = rPr.child('hlinkClick');
  if (hlinkClick.exists()) {
    // The actual target is in the slide rels, referenced by r:id.
    const rId = hlinkClick.attr('id') ?? hlinkClick.attr('r:id');
    const rel = rId ? ctx.slide.rels.get(rId) : undefined;
    const action = hlinkClick.attr('action');
    const slideIndex = resolveSlideNavigationIndex(ctx, action, rel);
    if (slideIndex !== undefined && ctx.onNavigate) {
      target.hlinkSlideIndex = slideIndex;
      target.hlinkTooltip = hlinkClick.attr('tooltip');
      if (target.underline === undefined) target.underline = true;
    } else if (rel && isExternalTargetMode(rel.targetMode) && isAllowedExternalUrl(rel.target)) {
      target.hlinkClick = rel.target;
      if (target.underline === undefined) target.underline = true;
    }
  }

  // Character spacing (compact/tracking): rPr@spc in hundredths of a point
  const spc = rPr.numAttr('spc');
  if (spc !== undefined) target.letterSpacingPt = spc / 100;

  // Kerning: rPr@kern = minimum font size (hundredths of pt) to apply kerning; 0 = always
  const kern = rPr.numAttr('kern');
  if (kern !== undefined) target.kern = kern / 100;

  // Text capitalization: cap="all" (ALL CAPS) or cap="small" (SMALL CAPS)
  const cap = rPr.attr('cap');
  if (cap !== undefined) target.cap = cap;

  // Baseline shift: positive = superscript, negative = subscript (in 1000ths of percent)
  const baseline = rPr.numAttr('baseline');
  if (baseline !== undefined) target.baseline = baseline;

  const effectLst = rPr.child('effectLst');
  const outerShdw = effectLst.child('outerShdw');
  if (outerShdw.exists()) {
    const textOuterShadow = resolveTextOuterShadow(outerShdw, ctx);
    if (textOuterShadow) appendTextShadow(target, textOuterShadow);
  }

  const glow = effectLst.child('glow');
  if (glow.exists()) {
    const textGlowShadow = resolveTextGlowShadow(glow, ctx);
    if (textGlowShadow) appendTextShadow(target, textGlowShadow);
  }

  // Text noFill: a:noFill on rPr makes text interior transparent
  if (rPr.child('noFill').exists()) {
    delete target.color;
    delete target.textGradientCss;
    delete target.textPatternCss;
    delete target.textPictureFill;
    target.textNoFill = true;
  }

  // Text outline: a:ln on rPr defines text stroke/outline
  const ln = rPr.child('ln');
  if (ln.exists() && !ln.child('noFill').exists()) {
    const lnW = ln.numAttr('w');
    target.textOutlineWidth = lnW ? emuToPx(lnW) : 0.75; // default ~0.75px
    // Solid fill on outline
    const lnSolid = ln.child('solidFill');
    if (lnSolid.exists()) {
      const { color: c, alpha: a } = resolveColor(lnSolid, ctx);
      target.textOutlineColor = colorToCssLocal(c, a);
    }
    // Gradient fill on outline — build CSS gradient for mask effect
    const lnGrad = ln.child('gradFill');
    if (lnGrad.exists()) {
      target.textOutlineGradientCss = resolveGradientForText(lnGrad, ctx);
    }
  }
}

function mergeParagraphDefaultRunProps(
  target: MergedRunStyle,
  paragraphStyle: MergedParagraphStyle,
  ctx: RenderContext,
): void {
  for (const defRPr of paragraphStyle.defRPrs ?? []) {
    mergeRunProps(target, defRPr, ctx);
  }
}

function getParagraphDefaultRunStyle(
  paragraphStyle: MergedParagraphStyle,
  ctx: RenderContext,
): MergedRunStyle {
  const style: MergedRunStyle = {};
  mergeParagraphDefaultRunProps(style, paragraphStyle, ctx);
  return style;
}

/**
 * Minimal hex-to-rgb parser for inline use.
 */
function hexToRgbInternal(hex: string): { r: number; g: number; b: number } {
  const cleaned = hex.replace(/^#/, '');
  const num = parseInt(
    cleaned.length === 3
      ? cleaned[0] + cleaned[0] + cleaned[1] + cleaned[1] + cleaned[2] + cleaned[2]
      : cleaned,
    16,
  );
  return { r: (num >> 16) & 0xff, g: (num >> 8) & 0xff, b: num & 0xff };
}

/**
 * Convert resolved color + alpha to CSS color string.
 */
function colorToCssLocal(color: string, alpha: number): string {
  const hex = color.startsWith('#') ? color : `#${color}`;
  if (alpha >= 1) return hex;
  const { r, g, b } = hexToRgbInternal(hex);
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

function resolveTextGlowShadow(glow: SafeXmlNode, ctx: RenderContext): string | undefined {
  const radiusPx = emuToPx(glow.numAttr('rad') ?? 0);
  if (!(radiusPx > 0)) return undefined;

  const { color, alpha } = resolveColor(glow, ctx);
  if (!color || alpha <= 0) return undefined;

  return `0px 0px ${radiusPx.toFixed(1)}px ${colorToCssLocal(color, alpha)}`;
}

function resolveTextOuterShadow(outerShdw: SafeXmlNode, ctx: RenderContext): string | undefined {
  const distPx = emuToPx(outerShdw.numAttr('dist') ?? 0);
  const blurPx = emuToPx(outerShdw.numAttr('blurRad') ?? 0);
  const dirDeg = (outerShdw.numAttr('dir') ?? 0) / 60000;
  const offsetX = distPx * Math.cos((dirDeg * Math.PI) / 180);
  const offsetY = distPx * Math.sin((dirDeg * Math.PI) / 180);

  const { color, alpha } = resolveColor(outerShdw, ctx);
  if (!color || alpha <= 0) return undefined;

  return `${offsetX.toFixed(1)}px ${offsetY.toFixed(1)}px ${blurPx.toFixed(1)}px ${colorToCssLocal(color, alpha)}`;
}

function appendTextShadow(target: MergedRunStyle, shadow: string): void {
  target.textShadow = target.textShadow ? `${target.textShadow}, ${shadow}` : shadow;
}

function getResolvedRunColor(rPr: SafeXmlNode | undefined, ctx: RenderContext): string | undefined {
  if (!rPr?.exists()) return undefined;
  const style: MergedRunStyle = {};
  mergeRunProps(style, rPr, ctx);
  return style.color;
}

function normalizeCssColorForCompare(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const trimmed = color.trim().toLowerCase();
  if (trimmed.startsWith('#')) {
    const { r, g, b } = hexToRgbInternal(trimmed);
    return `${r},${g},${b},1`;
  }
  const match = trimmed.match(/^rgba?\(([^)]+)\)$/);
  if (!match) return trimmed;
  const parts = match[1].split(',').map((part) => part.trim());
  if (parts.length < 3) return trimmed;
  const [r, g, b] = parts;
  const alpha = parts[3] ?? '1';
  return `${Number(r)},${Number(g)},${Number(b)},${Number(alpha)}`;
}

function colorsEqualForCompare(a: string | undefined, b: string | undefined): boolean {
  const normalizedA = normalizeCssColorForCompare(a);
  const normalizedB = normalizeCssColorForCompare(b);
  return normalizedA !== undefined && normalizedA === normalizedB;
}

function hasSrgbSolidFill(rPr: SafeXmlNode | undefined): boolean {
  return rPr?.child('solidFill').child('srgbClr').exists() ?? false;
}

function runHasHyperlink(rPr: SafeXmlNode | undefined): boolean {
  return rPr?.child('hlinkClick').exists() ?? false;
}

function hasRenderableHyperlink(runStyle: MergedRunStyle): boolean {
  return Boolean(runStyle.hlinkClick) || runStyle.hlinkSlideIndex !== undefined;
}

function hasMatchingNonHyperlinkTextColor(
  run: TextRun,
  paragraph: TextParagraph,
  runColor: string | undefined,
  ctx: RenderContext,
): boolean {
  if (!runColor) return false;
  for (const otherRun of paragraph.runs) {
    if (otherRun === run || runHasHyperlink(otherRun.properties)) continue;
    const otherColor = getResolvedRunColor(otherRun.properties, ctx);
    if (colorsEqualForCompare(runColor, otherColor)) return true;
  }
  const endParaColor = getResolvedRunColor(paragraph.endParaRPr, ctx);
  return colorsEqualForCompare(runColor, endParaColor);
}

function shouldUseHyperlinkThemeColor(
  run: TextRun,
  paragraph: TextParagraph,
  runStyle: MergedRunStyle,
  runColorKind: ReturnType<typeof getRunColorKind>,
  hasExplicitRunColor: boolean,
  ctx: RenderContext,
): boolean {
  if (!hasRenderableHyperlink(runStyle)) return false;
  if (!hasExplicitRunColor || runColorKind === 'defaultTextScheme') return true;
  if (runColorKind !== 'explicit' || !hasSrgbSolidFill(run.properties)) return false;
  return hasMatchingNonHyperlinkTextColor(run, paragraph, runStyle.color, ctx);
}

/**
 * Resolve a gradient fill node into a CSS linear-gradient string.
 * Used for text outline gradient effects.
 */
function resolveGradientForText(gradFill: SafeXmlNode, ctx: RenderContext): string {
  const gsLst = gradFill.child('gsLst');
  const stops: { position: number; color: string }[] = [];
  for (const gs of gsLst.children('gs')) {
    const pos = gs.numAttr('pos') ?? 0;
    const posPercent = pctToDecimal(pos) * 100;
    const { color, alpha } = resolveColor(gs, ctx);
    stops.push({ position: posPercent, color: colorToCssLocal(color, alpha) });
  }
  if (stops.length === 0) return '';
  stops.sort((a, b) => a.position - b.position);
  const stopsStr = stops.map((s) => `${s.color} ${s.position.toFixed(1)}%`).join(', ');
  const lin = gradFill.child('lin');
  if (lin.exists()) {
    const angle = angleToDeg(lin.numAttr('ang') ?? 0);
    const cssAngle = (angle + 90) % 360;
    return `linear-gradient(${cssAngle.toFixed(1)}deg, ${stopsStr})`;
  }
  return `linear-gradient(180deg, ${stopsStr})`;
}

function applyClippedTextBackground(element: HTMLElement, css: string): void {
  element.style.background = css;
  // jsdom currently drops valid multi-layer background shorthand with
  // background-size. Preserve the generated pattern as longhand declarations too.
  if (!element.style.background && css.includes(' 0 0 / 8px 8px, ')) {
    const layers = css.split(' 0 0 / 8px 8px, ');
    const backgroundColor = layers[layers.length - 1]?.trim();
    const backgroundImages = layers.slice(0, -1).map((layer) => layer.trim());
    if (backgroundImages.length > 0) {
      element.style.backgroundImage = backgroundImages.join(', ');
      element.style.backgroundSize = backgroundImages.map(() => '8px 8px').join(', ');
    }
    if (backgroundColor) {
      element.style.backgroundColor = backgroundColor;
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (element.style as any).webkitBackgroundClip = 'text';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (element.style as any).backgroundClip = 'text';
  element.style.color = 'transparent';
}

function resolveTextPictureUrl(blipFill: SafeXmlNode, ctx: RenderContext): string | undefined {
  const blip = blipFill.child('blip');
  const relId =
    blip.attr('embed') ?? blip.attr('r:embed') ?? blip.attr('link') ?? blip.attr('r:link');
  if (!relId) return undefined;
  const rel = ctx.slide.rels.get(relId);
  if (!rel) return undefined;
  if (isExternalTargetMode(rel.targetMode)) {
    return isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : undefined;
  }
  const resolved = findMediaByTarget(rel.target, ctx.presentation.media);
  if (!resolved) return undefined;
  return getOrCreateBlobUrl(resolved.mediaPath, resolved.data, ctx.mediaUrlCache);
}

async function resolveTextPictureUrlAsync(
  blipFill: SafeXmlNode,
  ctx: RenderContext,
): Promise<string | undefined> {
  const blip = blipFill.child('blip');
  const relId =
    blip.attr('embed') ?? blip.attr('r:embed') ?? blip.attr('link') ?? blip.attr('r:link');
  if (!relId) return undefined;
  const rel = ctx.slide.rels.get(relId);
  if (!rel) return undefined;
  if (isExternalTargetMode(rel.targetMode)) {
    return isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : undefined;
  }
  const resolved = await findMediaByTargetAsync(
    rel.target,
    ctx.presentation.media,
    ctx.presentation.mediaResolver,
  );
  if (!resolved) return undefined;
  return getOrCreateBlobUrl(resolved.mediaPath, resolved.data, ctx.mediaUrlCache);
}

function applyClippedTextPicture(element: HTMLElement, blipFill: SafeXmlNode, url: string): void {
  const escapedUrl = url.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  element.style.backgroundImage = `url("${escapedUrl}")`;
  if (blipFill.child('tile').exists()) {
    element.style.backgroundRepeat = 'repeat';
  } else {
    element.style.backgroundSize = '100% 100%';
    element.style.backgroundPosition = 'center';
    element.style.backgroundRepeat = 'no-repeat';
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (element.style as any).webkitBackgroundClip = 'text';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (element.style as any).backgroundClip = 'text';
  element.style.color = 'transparent';
}

function applyTextPictureFill(
  element: HTMLElement,
  blipFill: SafeXmlNode,
  ctx: RenderContext,
): void {
  const immediateUrl = resolveTextPictureUrl(blipFill, ctx);
  if (immediateUrl) {
    applyClippedTextPicture(element, blipFill, immediateUrl);
    return;
  }
  if (!ctx.presentation.mediaResolver) return;

  const task = resolveTextPictureUrlAsync(blipFill, ctx)
    .then((url) => {
      if (!url || ctx.signal?.aborted) return;
      applyClippedTextPicture(element, blipFill, url);
    })
    .catch(() => {
      // Preserve the normal text fallback when lazy package media cannot be loaded.
    });
  ctx.asyncTasks?.push(task);
  if (!ctx.asyncTasks) void task;
}

type ExplicitTabAxis = 'horizontal' | 'vertical';

function appendExplicitTabText(
  element: HTMLElement,
  text: string,
  markers: HTMLElement[],
  axis: ExplicitTabAxis,
): void {
  const parts = text.split('\t');
  for (const [index, part] of parts.entries()) {
    appendWhitespacePreservingText(element, part);
    if (index === parts.length - 1) continue;
    const marker = document.createElement('span');
    marker.dataset.pptxTabStop = 'explicit';
    marker.setAttribute('aria-hidden', 'true');
    marker.style.display = 'inline-block';
    marker.style.width = axis === 'vertical' ? '1px' : '0px';
    marker.style.height = axis === 'vertical' ? '0px' : '1px';
    marker.style.overflow = 'hidden';
    element.appendChild(marker);
    markers.push(marker);
  }
}

function rangeInlineSize(range: Range, axis: ExplicitTabAxis, scale: number): number {
  const rects = Array.from(range.getClientRects()).filter((rect) =>
    axis === 'vertical' ? rect.height > 0 : rect.width > 0,
  );
  if (rects.length === 0) return 0;
  if (axis === 'vertical') {
    const firstColumnRight = rects[0].right;
    const firstColumnRects = rects.filter((rect) => Math.abs(rect.right - firstColumnRight) < 1);
    const top = Math.min(...firstColumnRects.map((rect) => rect.top));
    const bottom = Math.max(...firstColumnRects.map((rect) => rect.bottom));
    return (bottom - top) / scale;
  }
  const firstLineTop = rects[0].top;
  const firstLineRects = rects.filter((rect) => Math.abs(rect.top - firstLineTop) < 1);
  const left = Math.min(...firstLineRects.map((rect) => rect.left));
  const right = Math.max(...firstLineRects.map((rect) => rect.right));
  return (right - left) / scale;
}

function decimalFieldOffset(
  paragraph: HTMLElement,
  marker: HTMLElement,
  nextMarker: HTMLElement | undefined,
  axis: ExplicitTabAxis,
  scale: number,
  fallbackSize: number,
): number {
  const fieldRange = document.createRange();
  fieldRange.setStartAfter(marker);
  if (nextMarker) fieldRange.setEndBefore(nextMarker);
  else fieldRange.setEnd(paragraph, paragraph.childNodes.length);

  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!fieldRange.intersectsNode(node)) continue;
    const decimalIndex = node.data.search(/[.,\u066b\u066c]/);
    if (decimalIndex < 0) continue;

    const beforeDecimal = document.createRange();
    beforeDecimal.setStartAfter(marker);
    beforeDecimal.setEnd(node, decimalIndex);
    const decimalGlyph = document.createRange();
    decimalGlyph.setStart(node, decimalIndex);
    decimalGlyph.setEnd(node, decimalIndex + 1);
    return (
      rangeInlineSize(beforeDecimal, axis, scale) + rangeInlineSize(decimalGlyph, axis, scale) / 2
    );
  }
  return fallbackSize;
}

function nextTabCandidate(
  cursor: number,
  tabStops: NonNullable<MergedParagraphStyle['tabStops']>,
  defaultTabSize: number,
): { position: number; align: string } {
  const explicit = tabStops.find((candidate) => candidate.position > cursor + 0.01);
  if (explicit) return explicit;
  return {
    position: (Math.floor(cursor / defaultTabSize) + 1) * defaultTabSize,
    align: 'l',
  };
}

function applyExplicitTabLayout(
  paragraph: HTMLElement,
  markers: HTMLElement[],
  tabStops: NonNullable<MergedParagraphStyle['tabStops']>,
  defaultTabSize: number,
  axis: ExplicitTabAxis,
): void {
  const offsetSize = axis === 'vertical' ? paragraph.offsetHeight : paragraph.offsetWidth;
  if (!paragraph.isConnected || offsetSize <= 0) return;
  const paragraphRect = paragraph.getBoundingClientRect();
  const renderedSize = axis === 'vertical' ? paragraphRect.height : paragraphRect.width;
  const scale = renderedSize / offsetSize;
  if (!Number.isFinite(scale) || scale <= 0) return;

  for (const [index, marker] of markers.entries()) {
    if (axis === 'vertical') marker.style.height = '0px';
    else marker.style.width = '0px';
    const markerRect = marker.getBoundingClientRect();
    const cursor =
      axis === 'vertical'
        ? (markerRect.top - paragraphRect.top) / scale
        : (markerRect.left - paragraphRect.left) / scale;
    const nextMarker = markers[index + 1];
    const fieldRange = document.createRange();
    fieldRange.setStartAfter(marker);
    if (nextMarker) fieldRange.setEndBefore(nextMarker);
    else fieldRange.setEnd(paragraph, paragraph.childNodes.length);
    const fieldSize = rangeInlineSize(fieldRange, axis, scale);

    let candidate = nextTabCandidate(cursor, tabStops, defaultTabSize);
    const fieldOffset =
      candidate.align === 'ctr'
        ? fieldSize / 2
        : candidate.align === 'r'
          ? fieldSize
          : candidate.align === 'dec'
            ? decimalFieldOffset(paragraph, marker, nextMarker, axis, scale, fieldSize)
            : 0;
    let spacerSize = candidate.position - cursor - fieldOffset;

    // If an aligned field would overlap the preceding content, advance to the
    // next default interval rather than emitting a negative spacer.
    if (spacerSize < 0) {
      candidate = {
        position: (Math.floor((cursor + fieldOffset) / defaultTabSize) + 1) * defaultTabSize,
        align: candidate.align,
      };
      spacerSize = candidate.position - cursor - fieldOffset;
    }

    marker.dataset.pptxTabAlign = candidate.align;
    marker.dataset.pptxTabPosition = String(candidate.position);
    if (axis === 'vertical') marker.style.height = `${Math.max(0, spacerSize)}px`;
    else marker.style.width = `${Math.max(0, spacerSize)}px`;
  }
}

function withConnectedTextMeasurement(
  paragraph: HTMLElement,
  ctx: RenderContext,
  measure: () => void,
): void {
  if (paragraph.isConnected) {
    measure();
    return;
  }

  const root = ctx.measurementRoot;
  if (!root || root.isConnected || !root.contains(paragraph) || !document.body) return;
  const originalParent = root.parentNode;
  const originalNextSibling = root.nextSibling;
  const previous = {
    position: root.style.position,
    left: root.style.left,
    top: root.style.top,
    visibility: root.style.visibility,
    pointerEvents: root.style.pointerEvents,
    contain: root.style.contain,
  };
  root.style.position = 'fixed';
  root.style.left = '-100000px';
  root.style.top = '0';
  root.style.visibility = 'hidden';
  root.style.pointerEvents = 'none';
  root.style.contain = 'layout style paint';
  document.body.appendChild(root);
  try {
    measure();
  } finally {
    if (originalParent) originalParent.insertBefore(root, originalNextSibling);
    else root.remove();
    root.style.position = previous.position;
    root.style.left = previous.left;
    root.style.top = previous.top;
    root.style.visibility = previous.visibility;
    root.style.pointerEvents = previous.pointerEvents;
    root.style.contain = previous.contain;
  }
}

function scheduleTerminalHangingPunctuation(
  paragraph: HTMLElement,
  element: HTMLElement,
  text: string,
  ctx: RenderContext,
): void {
  const match = TERMINAL_HANGING_PUNCTUATION.exec(text);
  if (!match) return;
  const [, prefix, anchorGlyph, punctuation] = match;
  const anchorStart = prefix.length;
  const punctuationStart = anchorStart + anchorGlyph.length;
  const punctuationEnd = punctuationStart + punctuation.length;

  const nextFrame = () =>
    new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });
  const measure = () => {
    if (ctx.signal?.aborted) return;
    withConnectedTextMeasurement(paragraph, ctx, () => {
      element.replaceChildren(document.createTextNode(text));
      const textNode = element.firstChild;
      if (!(textNode instanceof Text)) return;

      const anchorRange = document.createRange();
      anchorRange.setStart(textNode, anchorStart);
      anchorRange.setEnd(textNode, punctuationStart);
      const punctuationRange = document.createRange();
      punctuationRange.setStart(textNode, punctuationStart);
      punctuationRange.setEnd(textNode, punctuationEnd);
      const anchorRect = anchorRange.getBoundingClientRect();
      const punctuationRects = Array.from(punctuationRange.getClientRects());
      const isOrphaned = punctuationRects.some(
        (rect) => rect.width > 0 && Math.abs(rect.top - anchorRect.top) > 1,
      );
      if (!isOrphaned) return;

      element.replaceChildren();
      appendTerminalHangingPunctuation(element, text);
    });
  };
  const task = nextFrame()
    .then(() => {
      measure();
      return document.fonts?.ready;
    })
    .then(() => nextFrame())
    .then(() => {
      if (ctx.signal?.aborted) return;
      measure();
    });
  ctx.asyncTasks?.push(task);
  if (!ctx.asyncTasks) void task;
}

function scheduleExplicitTabLayout(
  paragraph: HTMLElement,
  markers: HTMLElement[],
  tabStops: NonNullable<MergedParagraphStyle['tabStops']>,
  defaultTabSize: number,
  ctx: RenderContext,
  axis: ExplicitTabAxis,
): void {
  const nextFrame = () =>
    new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });
  const measure = () => {
    if (ctx.signal?.aborted) return;
    withConnectedTextMeasurement(paragraph, ctx, () =>
      applyExplicitTabLayout(paragraph, markers, tabStops, defaultTabSize, axis),
    );
  };
  const task = nextFrame()
    .then(() => {
      measure();
      return document.fonts?.ready;
    })
    .then(() => {
      if (ctx.signal?.aborted) return;
      measure();
    });
  ctx.asyncTasks?.push(task);
  if (!ctx.asyncTasks) void task;
}

// ---------------------------------------------------------------------------
// Bullet Generation
// ---------------------------------------------------------------------------

function generateAutoNumber(type: string, num: number): string {
  const scheme = /^(alpha|roman)(Uc|Lc)(Period|ParenR|ParenBoth)$/.exec(type);
  if (scheme) {
    // DrawingML repeats a letter after Z: AA, BB, ..., ZZ, AAA.
    const value =
      scheme[1] === 'roman'
        ? toRoman(num)
        : String.fromCharCode(65 + ((num - 1) % 26)).repeat(Math.ceil(num / 26));
    const label = scheme[2] === 'Lc' ? value.toLowerCase() : value;
    if (scheme[3] === 'ParenBoth') return `(${label})`;
    return scheme[3] === 'ParenR' ? `${label})` : `${label}.`;
  }

  switch (type) {
    case 'arabicPeriod':
      return `${num}.`;
    case 'arabicParenR':
      return `${num})`;
    case 'arabicParenBoth':
      return `(${num})`;
    case 'arabicPlain':
      return `${num}`;
    default:
      return `${num}.`;
  }
}

function toRoman(num: number): string {
  const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
  const syms = ['M', 'CM', 'D', 'CD', 'C', 'XC', 'L', 'XL', 'X', 'IX', 'V', 'IV', 'I'];
  let result = '';
  let remaining = num;
  for (let i = 0; i < vals.length; i++) {
    while (remaining >= vals[i]) {
      result += syms[i];
      remaining -= vals[i];
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main Render Function
// ---------------------------------------------------------------------------

/**
 * Render a text body into the provided container element.
 *
 * Implements style inheritance:
 * 1. presentation.defaultTextStyle
 * 2. master.defaultTextStyle
 * 3. master.textStyles[category] (titleStyle / bodyStyle / otherStyle)
 * 4. master placeholder lstStyle
 * 5. layout placeholder lstStyle
 * 6. shape lstStyle
 * 7. paragraph pPr
 * 8. run rPr
 */
/** Optional overrides when rendering text (e.g. table cell style text properties from tcTxStyle). */
export type DrawingMLVerticalTextMode =
  | 'eaVert'
  | 'mongolianVert'
  | 'vert'
  | 'vert270'
  | 'wordArtVert'
  | 'wordArtVertRtl';

interface RenderTextBodyOptions {
  /** When set, used as text color when the run has no explicit color (e.g. table style tcTxStyle). */
  cellTextColor?: string;
  /** When set, applies bold from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextBold?: boolean;
  /** When set, applies italic from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextItalic?: boolean;
  /** When set, applies font family from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextFontFamily?: string | string[];
  /** fontRef color from shape style (e.g. SmartArt). Overrides template styles but yields to explicit paragraph/run fills. */
  fontRefColor?: string;
  /** True when the text container uses vertical writing mode. */
  isVerticalText?: boolean;
  /** Effective DrawingML bodyPr@vert mode for mode-specific layout semantics. */
  verticalTextMode?: DrawingMLVerticalTextMode;
  /** Fallback CSS line-height when OOXML inheritance does not specify one. */
  defaultLineHeight?: string;
  /** Collapse paragraph spacing outside the first/last visible paragraph. */
  trimOuterParagraphSpacing?: boolean;
  /** Treat absolute line spacing as inter-line spacing for a single-line paragraph. */
  compactSingleLineSpacing?: boolean;
}

export function resolveTextFields(textBody: TextBody, ctx: RenderContext): TextBody {
  let changed = false;
  const slideNumber = String((ctx.presentation.firstSlideNum ?? 1) + ctx.slide.index);
  const paragraphs = textBody.paragraphs.map((paragraph) => {
    let paragraphChanged = false;
    const runs = paragraph.runs.map((run) => {
      if (run.fieldType?.toLowerCase() !== 'slidenum') return run;
      changed = true;
      paragraphChanged = true;
      return { ...run, text: slideNumber };
    });
    return paragraphChanged ? { ...paragraph, runs } : paragraph;
  });
  return changed ? { ...textBody, paragraphs } : textBody;
}

export function renderTextBody(
  sourceTextBody: TextBody,
  placeholder: PlaceholderInfo | undefined,
  ctx: RenderContext,
  container: HTMLElement,
  options?: RenderTextBodyOptions,
): void {
  const textBody = resolveTextFields(sourceTextBody, ctx);
  const layoutPh = placeholder
    ? findMatchingLayoutPlaceholder(
        ctx.layout.placeholders.map((entry) => entry.node),
        placeholder,
        getPlaceholderInfo,
      )
    : undefined;
  const layoutPhType = layoutPh ? getPlaceholderInfo(layoutPh).type : undefined;
  // Follow the parent's parent: a local slide type does not rewire layout -> master.
  const masterInfo = layoutPh ? { type: layoutPhType } : placeholder;
  const category = getPlaceholderCategory(
    masterInfo ? { type: masterPlaceholderType(masterInfo.type) } : undefined,
  );
  // ShapeRenderer may already configure fitting/vertical flow. Other callers (tables)
  // need a local whitespace boundary so host pre/nowrap does not leak into paragraphs.
  if (!container.style.whiteSpace) {
    const wrap =
      textBody.bodyProperties?.attr('wrap') ?? textBody.layoutBodyProperties?.attr('wrap');
    container.style.whiteSpace = wrap === 'none' ? 'nowrap' : 'normal';
  }

  // Parse normAutofit from bodyPr (font scaling + line spacing reduction)
  let fontScale = 1;
  let lnSpcReduction = 0;
  const normAutofit = getEffectiveBodyPrChild(textBody, 'normAutofit');
  if (normAutofit?.exists()) {
    const fs = parseTextPercentage(normAutofit.attr('fontScale'));
    if (fs !== undefined) fontScale = fs; // 100000 = 100%
    const lsr = parseTextPercentage(normAutofit.attr('lnSpcReduction'));
    if (lsr !== undefined) lnSpcReduction = lsr; // e.g., 20000 = 20%
  }

  const bulletCounters = new Map<number, { type: string; start: number; next: number }>();
  const visibleParagraphIndexes = textBody.paragraphs
    .map((paragraph, index) => ({
      index,
      visible: paragraph.runs.some((run) => run.text != null && run.text.length > 0),
    }))
    .filter((item) => item.visible)
    .map((item) => item.index);
  const firstVisibleParagraphIndex = visibleParagraphIndexes[0];
  const lastVisibleParagraphIndex = visibleParagraphIndexes[visibleParagraphIndexes.length - 1];
  const singleVisibleParagraph =
    visibleParagraphIndexes.length === 1 ? visibleParagraphIndexes[0] : undefined;

  for (const [paragraphIndex, paragraph] of textBody.paragraphs.entries()) {
    const paraDiv = document.createElement('div');
    paraDiv.style.width = '100%';
    paraDiv.style.minWidth = '0px';
    paraDiv.style.maxWidth = '100%';
    paraDiv.style.boxSizing = 'border-box';
    paraDiv.style.overflowWrap = 'anywhere';
    const level = paragraph.level;
    if (
      options?.verticalTextMode === 'wordArtVert' ||
      options?.verticalTextMode === 'wordArtVertRtl'
    ) {
      paraDiv.style.wordBreak = 'keep-all';
    }
    const hasLineBreaks = paragraph.runs.some((r) => r.text === '\n');
    const isSingleLineAutoFitParagraph =
      options?.compactSingleLineSpacing &&
      paragraphIndex === singleVisibleParagraph &&
      !hasLineBreaks;

    // ---- Build merged paragraph style (7-level inheritance) ----
    const merged: MergedParagraphStyle = {};

    // Level 1: presentation defaultTextStyle
    mergeParagraphProps(merged, findStyleAtLevel(ctx.presentation.defaultTextStyle, level));

    // Level 2: master defaultTextStyle
    mergeParagraphProps(merged, findStyleAtLevel(ctx.master.defaultTextStyle, level));

    // Level 3: master text styles by category
    const masterTextStyle =
      category === 'title'
        ? ctx.master.textStyles.titleStyle
        : category === 'body'
          ? ctx.master.textStyles.bodyStyle
          : ctx.master.textStyles.otherStyle;
    mergeParagraphProps(merged, findStyleAtLevel(masterTextStyle, level));

    // Level 4: master placeholder lstStyle
    if (masterInfo) {
      const masterPh = findMatchingMasterPlaceholder(
        ctx.master.placeholders,
        masterInfo.type,
        getPlaceholderInfo,
      );
      if (masterPh) {
        const lstStyle = getPlaceholderLstStyle(masterPh);
        mergeParagraphProps(merged, findStyleAtLevel(lstStyle, level));
      }
    }

    // Level 5: layout placeholder lstStyle
    if (layoutPh) {
      const lstStyle = getPlaceholderLstStyle(layoutPh);
      mergeParagraphProps(merged, findStyleAtLevel(lstStyle, level));
    }

    // Level 6: shape lstStyle
    mergeParagraphProps(merged, findStyleAtLevel(textBody.listStyle, level));

    // Level 7: paragraph pPr
    if (paragraph.properties) {
      mergeParagraphProps(merged, paragraph.properties);
    }

    // ---- Apply paragraph styles ----
    if (merged.align) {
      const alignMap: Record<string, string> = {
        l: 'left',
        ctr: 'center',
        r: 'right',
        just: 'justify',
        justLow: 'justify',
        dist: 'justify',
        thaiDist: 'justify',
      };
      paraDiv.style.textAlign = alignMap[merged.align] || 'left';
    }
    if (merged.rtl !== undefined) {
      paraDiv.style.direction = merged.rtl ? 'rtl' : 'ltr';
    }
    // DrawingML defaults eaLnBrk to true. CSS line-break is inherited, so set an
    // explicit paragraph boundary: `auto` keeps East Asian typographic rules,
    // while `anywhere` models Office's behavior when those rules are disabled.
    paraDiv.style.lineBreak = merged.eastAsianLineBreak === false ? 'anywhere' : 'auto';
    if (merged.marginLeft !== undefined) {
      paraDiv.style.paddingLeft = `${merged.marginLeft}px`;
    }
    if (merged.textIndent !== undefined) {
      paraDiv.style.textIndent = `${merged.textIndent}px`;
    }
    // Compute effective line-height (with optional lnSpcReduction from normAutofit)
    let effectiveLineHeight = merged.lineHeight ?? options?.defaultLineHeight;
    if (effectiveLineHeight) {
      if (lnSpcReduction > 0 && merged.lineHeightPercent !== undefined) {
        effectiveLineHeight = `${(
          Math.max(0, merged.lineHeightPercent - lnSpcReduction) * OFFICE_LINE_HEIGHT_EM
        ).toFixed(3)}`;
      } else if (lnSpcReduction > 0 && !effectiveLineHeight.includes('pt')) {
        const parsed = parseFloat(effectiveLineHeight);
        if (!isNaN(parsed)) {
          effectiveLineHeight = `${Math.max(
            0,
            parsed - lnSpcReduction * OFFICE_LINE_HEIGHT_EM,
          ).toFixed(3)}`;
        }
      }
      if (options?.isVerticalText && !merged.lineHeightAbsolute) {
        effectiveLineHeight = '1';
      } else if (isSingleLineAutoFitParagraph && merged.lineHeightAbsolute) {
        effectiveLineHeight = 'normal';
      }
      paraDiv.style.lineHeight = effectiveLineHeight!;
    }
    const firstVisibleTextRun = paragraph.runs.find(
      (run) => run.text != null && run.text.length > 0 && run.text !== '\n' && run.text !== '\t',
    );
    const hasVisibleRuns = firstVisibleTextRun !== undefined;

    // Keep the paragraph strut aligned with visible text. A leading soft break
    // owns its own run properties and is styled separately in the run loop.
    const defaultRunStyle = getParagraphDefaultRunStyle(merged, ctx);
    const paragraphRunStyle = { ...defaultRunStyle };
    const paragraphRunProperties = firstVisibleTextRun
      ? firstVisibleTextRun.properties
      : (paragraph.runs.find((run) => run.text === '\n' && run.properties)?.properties ??
        paragraph.endParaRPr ??
        paragraph.runs[0]?.properties);
    if (paragraphRunProperties) {
      mergeRunProps(paragraphRunStyle, paragraphRunProperties, ctx);
    }
    const effectiveFontSize = paragraphRunStyle.fontSize ?? 12;
    // Browser line boxes include a "strut" based on the block element's own font size.
    // Keep the paragraph block in sync with Office's effective run size so tiny
    // multi-paragraph labels do not inherit a 13px page font and overflow their boxes.
    paraDiv.style.fontSize = `${effectiveFontSize * fontScale}pt`;
    if (!firstVisibleTextRun) {
      const paragraphFont = paragraphRunStyle.fontFamilyStack ?? paragraphRunStyle.fontFamily;
      if (paragraphFont) paraDiv.style.fontFamily = cssFontFamilyStack(paragraphFont);
    }

    const trimSpaceBefore =
      options?.trimOuterParagraphSpacing && paragraphIndex === firstVisibleParagraphIndex;
    const trimSpaceAfter =
      options?.trimOuterParagraphSpacing && paragraphIndex === lastVisibleParagraphIndex;

    if (trimSpaceBefore) {
      paraDiv.style.marginTop = '0px';
    } else if (merged.spaceBefore !== undefined) {
      paraDiv.style.marginTop = `${merged.spaceBefore}pt`;
    } else if (merged.spaceBeforePct !== undefined) {
      paraDiv.style.marginTop = `${officeLinePoints(merged.spaceBeforePct, effectiveFontSize)}pt`;
    }
    if (trimSpaceAfter) {
      paraDiv.style.marginBottom = '0px';
    } else if (merged.spaceAfter !== undefined) {
      paraDiv.style.marginBottom = `${merged.spaceAfter}pt`;
    } else if (merged.spaceAfterPct !== undefined) {
      paraDiv.style.marginBottom = `${officeLinePoints(merged.spaceAfterPct, effectiveFontSize)}pt`;
    }

    // ---- Bullets ----
    // Suppress bullets for metadata placeholders (slide number, date, footer)
    // Also suppress for empty paragraphs (no visible runs) — PowerPoint never shows bullets for them
    const suppressBullet =
      !hasVisibleRuns ||
      placeholder?.type === 'sldNum' ||
      placeholder?.type === 'dt' ||
      placeholder?.type === 'ftr' ||
      placeholder?.type === 'title' ||
      placeholder?.type === 'ctrTitle' ||
      placeholder?.type === 'subTitle';
    let bulletPrefix = '';
    if (!suppressBullet) {
      // A new parent starts fresh child lists, but a child never advances its parent.
      for (const depth of bulletCounters.keys()) {
        if (depth > level) bulletCounters.delete(depth);
      }
      const type = merged.bulletAutoNum;
      if (type && !merged.bulletNone) {
        // PowerPoint can repeat the same startAt on every item of a sequence.
        const startAt = merged.bulletAutoNumStartAt;
        let counter = bulletCounters.get(level);
        if (
          !counter ||
          counter.type !== type ||
          (startAt !== undefined && counter.start !== startAt)
        ) {
          const start = startAt ?? 1;
          counter = { type, start, next: start };
          bulletCounters.set(level, counter);
        }
        bulletPrefix = generateAutoNumber(type, counter.next);
        counter.next++;
      } else {
        bulletCounters.delete(level);
        if (!merged.bulletNone && merged.bulletChar) bulletPrefix = merged.bulletChar;
      }
    }

    if (bulletPrefix) {
      const bulletSpan = document.createElement('span');
      bulletSpan.textContent = bulletPrefix + ' ';
      const marginLeft = merged.marginLeft;
      const textIndent = merged.textIndent;
      const useHangingBulletGutter =
        marginLeft !== undefined && marginLeft > 0 && textIndent !== undefined && textIndent < 0;
      if (useHangingBulletGutter) {
        const markerLeft = Math.max(0, marginLeft + textIndent);
        const markerWidth = Math.max(0, marginLeft - markerLeft);
        paraDiv.style.textIndent = '0px';
        if (merged.align === 'ctr' || merged.align === 'r') {
          paraDiv.style.paddingLeft = '0px';
          bulletSpan.style.display = 'inline-block';
          bulletSpan.style.width = `${markerWidth}px`;
          bulletSpan.style.whiteSpace = 'pre';
        } else {
          paraDiv.style.position = 'relative';
          bulletSpan.style.position = 'absolute';
          bulletSpan.style.left = `${markerLeft}px`;
          bulletSpan.style.top = '0px';
          bulletSpan.style.width = `${markerWidth}px`;
          bulletSpan.style.whiteSpace = 'pre';
        }
      }
      if (merged.bulletFont) {
        bulletSpan.style.fontFamily = cssFontFamilyStack(
          resolveThemeFontStack([merged.bulletFont], ctx),
        );
      }
      const bulletFontSize = merged.bulletSizePt ?? effectiveFontSize * (merged.bulletSizePct ?? 1);
      bulletSpan.style.fontSize = `${bulletFontSize * fontScale}pt`;
      // Bullet color: explicit buClr > first visible run text color > inherited defaults > fallback.
      let bulletColor: string | undefined;
      const firstVisibleRunTextColor = (): string | undefined => {
        if (!firstVisibleTextRun) return undefined;
        const runStyle = getParagraphDefaultRunStyle(merged, ctx);
        if (firstVisibleTextRun.properties) {
          mergeRunProps(runStyle, firstVisibleTextRun.properties, ctx);
        }
        return (
          runStyle.color ??
          options?.fontRefColor ??
          options?.cellTextColor ??
          (runStyle.textNoFill ? 'transparent' : undefined)
        );
      };
      if (merged.bulletColorNode && merged.bulletColorNode.exists()) {
        bulletColor = resolveColorToCss(merged.bulletColorNode, ctx);
      }
      if (bulletColor === undefined) {
        bulletColor = firstVisibleRunTextColor();
      }
      // Fallback: check shape's lstStyle defRPr for color (same as run fallback)
      if (bulletColor === undefined && textBody.listStyle) {
        const lstStyleLevel = findStyleAtLevel(textBody.listStyle, level);
        if (lstStyleLevel.exists()) {
          const lstDefRPr = lstStyleLevel.child('defRPr');
          if (lstDefRPr.exists()) {
            const fallbackStyle: MergedRunStyle = {};
            mergeRunProps(fallbackStyle, lstDefRPr, ctx);
            if (fallbackStyle.color !== undefined) {
              bulletColor = fallbackStyle.color;
            }
          }
        }
      }
      bulletSpan.style.color =
        bulletColor ?? options?.fontRefColor ?? options?.cellTextColor ?? '#000000';
      paraDiv.appendChild(bulletSpan);
    }

    // ---- Render runs ----
    const compactNumericRunGroups = findCompactNumericRunGroups(paragraph.runs);
    const compactNumericGroupElements = new Map<number, HTMLElement>();
    const terminalHangingCandidates: { element: HTMLElement; text: string }[] = [];
    let lastContentRunIndex = -1;
    for (let index = paragraph.runs.length - 1; index >= 0; index--) {
      const run = paragraph.runs[index];
      if (run.math || (run.text !== undefined && run.text.length > 0)) {
        lastContentRunIndex = index;
        break;
      }
    }
    const explicitTabMarkers: HTMLElement[] = [];
    const hasSupportedVerticalTabAlignment =
      !options?.isVerticalText || merged.tabStops?.every((tab) => tab.align === 'l');
    const canResolveExplicitTabs =
      !!merged.tabStops?.length &&
      merged.rtl !== true &&
      hasSupportedVerticalTabAlignment &&
      (merged.align === undefined || merged.align === 'l');
    const explicitTabAxis: ExplicitTabAxis = options?.isVerticalText ? 'vertical' : 'horizontal';
    if (options?.isVerticalText) {
      // Vertical DrawingML advances on the physical Y axis. Give each paragraph
      // the text-frame height for wrapping and let its column shrink to content
      // so the parent flex container can place the column horizontally.
      paraDiv.style.width = 'auto';
      paraDiv.style.maxWidth = 'none';
      paraDiv.style.height = '100%';
      paraDiv.style.minHeight = '0px';
      paraDiv.style.maxHeight = '100%';
    }
    if (!hasVisibleRuns) {
      // Empty paragraph — still need to maintain spacing
      paraDiv.appendChild(document.createElement('br'));
    }

    // When line spacing is absolute (spcPts) and paragraph has line breaks,
    // wrap each line in a block-level div with explicit height. This ensures
    // exact spacing regardless of font metrics (CJK fonts e.g. Microsoft YaHei have
    // content areas taller than font-size, causing CSS line-height to be
    // overridden by the font's natural spacing).
    // Set tab-size when paragraph contains tab characters (default OOXML tab spacing = 914400 EMU = 96px)
    if (paragraph.runs.some((r) => r.text?.includes('\t'))) {
      const defaultTabPx = merged.defaultTabSize ?? 96; // 914400 EMU at 96 dpi
      paraDiv.style.tabSize = `${defaultTabPx}px`;
    }
    const useLineWrappers = merged.lineHeightAbsolute && hasLineBreaks && effectiveLineHeight;
    let currentLineDiv: HTMLElement | null = null;
    if (useLineWrappers) {
      currentLineDiv = document.createElement('div');
      currentLineDiv.style.height = effectiveLineHeight!;
      currentLineDiv.style.overflow = 'visible';
      paraDiv.appendChild(currentLineDiv);
    }

    for (const [runIndex, run] of paragraph.runs.entries()) {
      if (run.text === '\n' && useLineWrappers) {
        // Absolute line spacing owns the line height, so start the next fixed-height line.
        currentLineDiv = document.createElement('div');
        currentLineDiv.style.height = effectiveLineHeight!;
        currentLineDiv.style.overflow = 'visible';
        paraDiv.appendChild(currentLineDiv);
        continue;
      }

      // Build merged run style
      const runStyle: MergedRunStyle = {};

      // Apply default run properties from merged paragraph defRPr
      mergeParagraphDefaultRunProps(runStyle, merged, ctx);

      // Level 8: run rPr
      if (run.properties) {
        mergeRunProps(runStyle, run.properties, ctx);
      }

      // Fallback: if no color resolved yet, check the shape's lstStyle defRPr.
      // This handles the case where paragraph pPr has an empty <a:defRPr/> that
      // overwrites the lstStyle's defRPr (which may carry solidFill color).
      if (runStyle.color === undefined && textBody.listStyle) {
        const lstStyleLevel = findStyleAtLevel(textBody.listStyle, level);
        if (lstStyleLevel.exists()) {
          const lstDefRPr = lstStyleLevel.child('defRPr');
          if (lstDefRPr.exists()) {
            const fallbackStyle: MergedRunStyle = {};
            mergeRunProps(fallbackStyle, lstDefRPr, ctx);
            if (fallbackStyle.color !== undefined) {
              runStyle.color = fallbackStyle.color;
            }
          }
        }
      }

      // Determine if this should be a link
      let element: HTMLElement;
      if (run.text === '\n') {
        element = document.createElement('span');
      } else if (run.math) {
        element = renderMathFormula(run.math);
      } else if (runStyle.hlinkSlideIndex !== undefined) {
        const span = document.createElement('span');
        const slideIndex = runStyle.hlinkSlideIndex;
        span.setAttribute('role', 'link');
        span.tabIndex = 0;
        span.title = runStyle.hlinkTooltip || slideJumpTitle(slideIndex);
        span.style.cursor = 'pointer';
        span.addEventListener('click', (e) => {
          e.stopPropagation();
          ctx.onNavigate?.({ slideIndex });
        });
        span.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          ctx.onNavigate?.({ slideIndex });
        });
        element = span;
      } else if (runStyle.hlinkClick) {
        const a = document.createElement('a');
        a.href = runStyle.hlinkClick;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        element = a;
      } else {
        element = document.createElement('span');
      }

      // Preserve consecutive spaces by alternating with &nbsp; so they survive
      // HTML whitespace collapse without being stretched by text-align:justify.
      // Tabs still need white-space:pre for tab-stop rendering.
      const compactNumericToken = run.math ? undefined : compactNumericTokenText(run.text);
      const usesElementLevelTextPaint =
        !!runStyle.textGradientCss ||
        !!runStyle.textPatternCss ||
        !!runStyle.textPictureFill ||
        !!runStyle.textNoFill ||
        runStyle.textOutlineWidth !== undefined ||
        !!runStyle.textOutlineColor ||
        !!runStyle.textOutlineGradientCss;
      const shouldSplitCompactNumericToken =
        !!run.text &&
        !!compactNumericToken &&
        run.text !== compactNumericToken &&
        !usesElementLevelTextPaint;
      if (run.text === '\n') {
        element.appendChild(document.createElement('br'));
      } else if (run.math) {
        // The MathML subtree already carries the formula text and topology.
      } else if (canResolveExplicitTabs && run.text?.includes('\t')) {
        appendExplicitTabText(element, run.text, explicitTabMarkers, explicitTabAxis);
      } else if (run.text && run.text.includes('\t')) {
        element.textContent = run.text;
        element.style.whiteSpace = 'pre';
      } else if (
        merged.hangingPunctuation === true &&
        runIndex === lastContentRunIndex &&
        run.text &&
        !run.text.includes('  ') &&
        TERMINAL_HANGING_PUNCTUATION.test(run.text)
      ) {
        // Preserve normal layout unless the browser actually strands the final
        // punctuation on another line. The post-layout pass applies the fallback
        // only for that unsupported CSS hanging-punctuation case.
        element.textContent = run.text;
        terminalHangingCandidates.push({ element, text: run.text });
      } else if (shouldSplitCompactNumericToken) {
        const tokenStart = run.text.indexOf(compactNumericToken);
        const tokenEnd = tokenStart + compactNumericToken.length;
        appendWhitespacePreservingText(element, run.text.slice(0, tokenStart));
        const tokenSpan = document.createElement('span');
        tokenSpan.textContent = compactNumericToken;
        tokenSpan.style.whiteSpace = 'nowrap';
        element.appendChild(tokenSpan);
        appendWhitespacePreservingText(element, run.text.slice(tokenEnd));
      } else if (run.text && / {2}/.test(run.text)) {
        // Replace pairs of spaces with " &nbsp;" so browsers cannot collapse them,
        // while normal spaces between words remain stretchable for justify.
        const escaped = run.text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/ {2}/g, ' \u00a0');
        element.innerHTML = escaped;
      } else {
        element.textContent = run.text;
      }
      if (
        compactNumericToken &&
        (run.text === compactNumericToken ||
          (!!run.text && run.text !== compactNumericToken && usesElementLevelTextPaint))
      ) {
        // Office keeps compact number/unit tokens together, e.g. "80%" or "15 %".
        element.style.whiteSpace = 'nowrap';
      }

      // Apply run styles (with normAutofit fontScale)
      // Default to 12pt if no font size specified at any inheritance level
      const fontSize = runStyle.fontSize || 12;
      element.style.fontSize = `${fontSize * fontScale}pt`;
      // Bold: explicit run rPr > cellTextBold (table style tcTxStyle) > inherited styles
      const hasExplicitRunBold = run.properties?.attr('b') !== undefined;
      if (hasExplicitRunBold ? runStyle.bold : (options?.cellTextBold ?? runStyle.bold)) {
        element.style.fontWeight = 'bold';
      }
      // Italic: explicit run rPr > cellTextItalic (table style tcTxStyle) > inherited styles
      const hasExplicitRunItalic = run.properties?.attr('i') !== undefined;
      if (hasExplicitRunItalic ? runStyle.italic : (options?.cellTextItalic ?? runStyle.italic)) {
        element.style.fontStyle = 'italic';
      }

      const decorations: string[] = [];
      if (runStyle.underline) decorations.push('underline');
      if (runStyle.strikethrough) decorations.push('line-through');
      if (decorations.length > 0) {
        element.style.textDecoration = decorations.join(' ');
      }
      if (runStyle.highlightColor) {
        element.style.backgroundColor = runStyle.highlightColor;
      }

      // Local run/paragraph fills override style references; inherited template fills do not.
      // Hyperlink theme rules are resolved independently below.
      const runColorKind = getRunColorKind(run.properties);
      const hasExplicitRunColor = runColorKind !== 'none';
      let effectiveColor: string | undefined;
      const hasParagraphColor = getRunColorKind(paragraph.properties?.child('defRPr')) !== 'none';
      if (hasExplicitRunColor || hasParagraphColor) {
        effectiveColor = runStyle.color;
      } else if (options?.cellTextColor) {
        effectiveColor = options.cellTextColor;
      } else if (options?.fontRefColor) {
        effectiveColor = options.fontRefColor;
      } else {
        effectiveColor = runStyle.color;
      }

      // Hyperlink default color: Office often writes default text fills on hyperlink
      // runs (tx1/tx2, or the same srgb color as surrounding text) but displays
      // those runs with the theme hlink color.
      if (
        shouldUseHyperlinkThemeColor(
          run,
          paragraph,
          runStyle,
          runColorKind,
          hasExplicitRunColor,
          ctx,
        )
      ) {
        const hlinkHex = ctx.theme.colorScheme.get('hlink');
        if (hlinkHex) {
          effectiveColor = hlinkHex.startsWith('#') ? hlinkHex : `#${hlinkHex}`;
        }
      }

      if (effectiveColor) {
        element.style.color = effectiveColor;
      } else {
        // No explicit color from run/paragraph/style: use black so text does not inherit page CSS (e.g. body { color: #e0e0e0 })
        element.style.color = '#000000';
      }
      if (runStyle.underlineFollowsText && effectiveColor) {
        element.style.textDecorationColor = effectiveColor;
      }
      if (runStyle.underlineColor) {
        element.style.textDecorationColor = runStyle.underlineColor;
      }
      if (runStyle.textShadow) {
        element.style.textShadow = runStyle.textShadow;
      }

      // Gradient text fill: use background-clip to paint text with gradient
      if (runStyle.textGradientCss) {
        applyClippedTextBackground(element, runStyle.textGradientCss);
      }
      if (runStyle.textPatternCss) {
        applyClippedTextBackground(element, runStyle.textPatternCss);
      }
      if (runStyle.textPictureFill) {
        applyTextPictureFill(element, runStyle.textPictureFill, ctx);
      }

      // Text outline (a:ln on rPr) and noFill handling
      if (runStyle.textNoFill || runStyle.textOutlineWidth) {
        const strokeW = runStyle.textOutlineWidth ?? 0.75;
        if (runStyle.textNoFill && runStyle.textOutlineGradientCss) {
          // Ghost text: no fill + gradient outline → show outline fading via mask
          const outlineColor = '#ffffff'; // base stroke color (gradient applied via mask)
          element.style.color = 'transparent';
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeWidth = `${strokeW}px`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeColor = outlineColor;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).paintOrder = 'stroke fill';
          // Use mask-image to apply the gradient fade to the entire text element
          const maskGrad = runStyle.textOutlineGradientCss;
          element.style.maskImage = maskGrad;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitMaskImage = maskGrad;
        } else if (runStyle.textNoFill && runStyle.textOutlineColor) {
          // Ghost text with solid outline
          element.style.color = 'transparent';
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeWidth = `${strokeW}px`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeColor = runStyle.textOutlineColor;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).paintOrder = 'stroke fill';
        } else if (runStyle.textNoFill) {
          // noFill with no outline — invisible text (but keep space)
          element.style.color = 'transparent';
        } else if (runStyle.textOutlineColor) {
          // Outline with normal fill
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeWidth = `${strokeW}px`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).webkitTextStrokeColor = runStyle.textOutlineColor;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (element.style as any).paintOrder = 'stroke fill';
        }
      }

      // Font family: explicit run rPr > cellTextFontFamily (table style) > inherited > theme fallback
      const hasExplicitRunFont =
        run.properties?.child('latin').exists() ||
        run.properties?.child('ea').exists() ||
        run.properties?.child('cs').exists();
      const effectiveFont = hasExplicitRunFont
        ? (runStyle.fontFamilyStack ?? runStyle.fontFamily)
        : (options?.cellTextFontFamily ?? runStyle.fontFamilyStack ?? runStyle.fontFamily);
      if (effectiveFont) {
        const resolvedFont = resolveThemeFontStack(
          Array.isArray(effectiveFont) ? effectiveFont : [effectiveFont],
          ctx,
        );
        element.style.fontFamily = cssFontFamilyStack(resolvedFont);
      } else {
        // Fallback to theme minor font
        const fallback = ctx.theme.minorFont.latin || ctx.theme.minorFont.ea;
        if (fallback) {
          element.style.fontFamily = cssFontFamilyStack(fallback);
        }
      }

      // Character spacing (a:spc) — compact/tracking in points
      const usesWordArtVerticalAdvance =
        options?.verticalTextMode === 'wordArtVert' ||
        options?.verticalTextMode === 'wordArtVertRtl';
      if (runStyle.letterSpacingPt !== undefined) {
        element.style.letterSpacing = usesWordArtVerticalAdvance
          ? `calc(0.2em + ${runStyle.letterSpacingPt}pt)`
          : `${runStyle.letterSpacingPt}pt`;
      } else if (usesWordArtVerticalAdvance) {
        // PowerPoint's stacked WordArt advances glyphs at 1.3x the font size.
        // Chromium's upright glyph box supplies the remaining ~1.1em.
        element.style.letterSpacing = '0.2em';
      }
      // Kerning (a:kern): val = min font size (pt) to kern; 0 = always kern
      if (runStyle.kern !== undefined) {
        const effectivePt = (runStyle.fontSize || 12) * fontScale;
        element.style.fontKerning = effectivePt >= runStyle.kern ? 'normal' : 'none';
      }

      // Text capitalization (a:rPr@cap)
      if (runStyle.cap === 'all') {
        element.style.textTransform = 'uppercase';
      } else if (runStyle.cap === 'small') {
        element.style.fontVariant = 'small-caps';
      }

      // Baseline shift (superscript/subscript)
      if (runStyle.baseline !== undefined && runStyle.baseline !== 0) {
        // OOXML baseline is in 1000ths of percent; positive = superscript, negative = subscript
        const shiftPct = runStyle.baseline / 1000;
        element.style.verticalAlign = `${shiftPct}%`;
        // Reduce font size for super/subscript
        if (Math.abs(shiftPct) >= 20) {
          element.style.fontSize = `${fontSize * fontScale * 0.65}pt`;
        }
      }

      // Append to the current line wrapper (when using absolute line spacing)
      // or directly to the paragraph div
      const appendTarget = currentLineDiv ?? paraDiv;
      const compactGroupId = compactNumericRunGroups.get(runIndex);
      if (compactGroupId !== undefined) {
        let group = compactNumericGroupElements.get(compactGroupId);
        if (!group) {
          group = document.createElement('span');
          group.style.whiteSpace = 'nowrap';
          compactNumericGroupElements.set(compactGroupId, group);
          appendTarget.appendChild(group);
        }
        group.appendChild(element);
      } else {
        appendTarget.appendChild(element);
      }
    }

    // endParaRPr: when the paragraph ends with a line break (trailing \n),
    // the end-of-paragraph mark (endParaRPr) defines the font size for the
    // trailing blank line. Without this, bottom-anchored text boxes render
    // content too low because the trailing space is too small.
    if (paragraph.endParaRPr) {
      const lastRun = paragraph.runs[paragraph.runs.length - 1];
      if (lastRun?.text === '\n') {
        const epSz = paragraph.endParaRPr.numAttr('sz');
        if (epSz !== undefined) {
          const spacer = document.createElement('span');
          spacer.textContent = '\u200B'; // zero-width space to maintain line height
          spacer.style.fontSize = `${(epSz / 100) * fontScale}pt`;
          const target = currentLineDiv ?? paraDiv;
          target.appendChild(spacer);
        }
      }
    }

    container.appendChild(paraDiv);
    for (const candidate of terminalHangingCandidates) {
      scheduleTerminalHangingPunctuation(paraDiv, candidate.element, candidate.text, ctx);
    }
    if (canResolveExplicitTabs && explicitTabMarkers.length > 0 && merged.tabStops) {
      scheduleExplicitTabLayout(
        paraDiv,
        explicitTabMarkers,
        merged.tabStops,
        merged.defaultTabSize ?? 96,
        ctx,
        explicitTabAxis,
      );
    }
  }
}
