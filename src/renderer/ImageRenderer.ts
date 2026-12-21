/**
 * Image renderer — converts PicNodeData into positioned HTML image/video/audio elements.
 */

import { PicNodeData } from '../model/nodes/PicNode';
import { RenderContext } from './RenderContext';
import {
  findMediaByTarget,
  findMediaByTargetAsync,
  getOrCreateBlobUrl,
  resolveMediaPath,
  type MetafileConverter,
  type MetafileFormat,
} from '../utils/media';
import { isExternalTargetMode, RelEntry } from '../parser/RelParser';
import { resolveColor, resolveFill, resolveLineStyle } from './StyleResolver';
import { hexToRgb } from '../utils/color';
import { parseEmfContent } from '../utils/emfParser';
import { renderPdfToImage } from '../utils/pdfRenderer';
import { emuToPx } from '../parser/units';
import { SafeXmlNode } from '../parser/XmlParser';
import { isAllowedExternalMediaUrl, isAllowedExternalUrl } from '../utils/urlSafety';
import { resolveSlideNavigationIndex, slideJumpTitle } from './navigation';
import { renderCustomGeometry } from '../shapes/customGeometry';
import { getPresetShapeClipPath } from '../shapes/presets';
import { splitTiledPatternFillCss } from './cssValues';
import {
  applyStaticShape3DPicturePlane,
  appendStaticShape3DEffects,
  buildStaticShape3DPlan,
  type StaticShape3DPlan,
} from './Shape3DRenderer';

/**
 * Check if a file extension is an unsupported legacy format (WMF only now; EMF is handled).
 */
function isUnsupportedFormat(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return ext === 'wmf';
}

/**
 * Return the metafile format of a media path, if any.
 */
function metafileFormat(path: string): MetafileFormat | undefined {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return ext === 'emf' || ext === 'wmf' ? ext : undefined;
}

let pictureClipPathIdCounter = 0;

function resolveImageRelUrl(
  rel: RelEntry,
  ctx: RenderContext,
): string | undefined | Promise<string | undefined> {
  if (isExternalTargetMode(rel.targetMode)) {
    return isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : undefined;
  }

  const resolved = findMediaByTarget(rel.target, ctx.presentation.media);
  if (!resolved) {
    if (!ctx.presentation.mediaResolver) return undefined;
    return findMediaByTargetAsync(
      rel.target,
      ctx.presentation.media,
      ctx.presentation.mediaResolver,
    )
      .then((value) => {
        if (ctx.signal?.aborted || !value || isUnsupportedFormat(value.mediaPath)) return undefined;
        return getOrCreateBlobUrl(value.mediaPath, value.data, ctx.mediaUrlCache);
      })
      .catch(() => undefined);
  }
  const { mediaPath, data } = resolved;
  if (isUnsupportedFormat(mediaPath)) return undefined;

  return getOrCreateBlobUrl(mediaPath, data, ctx.mediaUrlCache);
}

// ---------------------------------------------------------------------------
// Image Rendering
// ---------------------------------------------------------------------------

/**
 * Render a picture node into an absolutely-positioned HTML element.
 *
 * Handles:
 * - Standard images (png, jpg, gif, svg, bmp)
 * - Unsupported formats (emf, wmf) with placeholder
 * - Video elements with controls
 * - Audio elements with controls
 * - Crop via CSS clip-path
 * - Rotation and flip transforms
 */
export function renderImage(node: PicNodeData, ctx: RenderContext): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.style.position = 'absolute';
  wrapper.style.left = `${node.position.x}px`;
  wrapper.style.top = `${node.position.y}px`;
  wrapper.style.width = `${node.size.w}px`;
  wrapper.style.height = `${node.size.h}px`;
  wrapper.style.overflow = 'hidden';
  const geometryClipPath = getPictureGeometryClipPath(node);

  // Apply transforms
  const transforms: string[] = [];
  if (node.rotation !== 0) {
    transforms.push(`rotate(${node.rotation}deg)`);
  }
  if (node.flipH && !geometryClipPath) {
    transforms.push('scaleX(-1)');
  }
  if (node.flipV && !geometryClipPath) {
    transforms.push('scaleY(-1)');
  }
  if (transforms.length > 0) {
    wrapper.style.transform = transforms.join(' ');
  }

  applyPictureShapeProperties(wrapper, node, ctx);

  // ---- Handle video ----
  if (node.isVideo) {
    renderVideo(node, ctx, wrapper);
    return wrapper;
  }

  // ---- Handle audio ----
  if (node.isAudio) {
    renderAudio(node, ctx, wrapper);
    return wrapper;
  }

  // ---- Resolve image data ----
  const embedId = node.blipEmbed;
  let url: string | undefined;

  if (embedId) {
    const rel = ctx.slide.rels.get(embedId);
    if (!rel) {
      renderPlaceholder(wrapper, 'Missing image reference');
      return wrapper;
    }

    if (isExternalTargetMode(rel.targetMode)) {
      url = isAllowedExternalMediaUrl(rel.target, ctx.externalMedia) ? rel.target : undefined;
      if (!url) {
        renderPlaceholder(wrapper, 'Image not found');
        return wrapper;
      }
    } else {
      const mediaPathForType = resolveMediaPath(rel.target);
      if (isUnsupportedFormat(mediaPathForType) && !ctx.metafileConverter) {
        renderUnsupportedPlaceholder(wrapper, mediaPathForType);
        return wrapper;
      }

      const resolved = findMediaByTarget(rel.target, ctx.presentation.media);
      if (!resolved) {
        if (ctx.presentation.mediaResolver) {
          const task = findMediaByTargetAsync(
            rel.target,
            ctx.presentation.media,
            ctx.presentation.mediaResolver,
          )
            .then((lazyResolved) => {
              if (ctx.signal?.aborted) return;
              if (!lazyResolved) {
                renderPlaceholder(wrapper, 'Image not found');
                return;
              }

              return renderResolvedImage(
                node,
                ctx,
                wrapper,
                lazyResolved.mediaPath,
                lazyResolved.data,
              );
            })
            .catch(() => {
              if (!ctx.signal?.aborted) renderPlaceholder(wrapper, 'Image not found');
            });
          ctx.asyncTasks?.push(task);
          if (!ctx.asyncTasks) void task;
          return wrapper;
        }

        renderPlaceholder(wrapper, 'Image not found');
        return wrapper;
      }
      renderResolvedImage(node, ctx, wrapper, resolved.mediaPath, resolved.data);
      return wrapper;
    }
  } else if (node.blipLink) {
    const linked = resolveMediaUrl(node.blipLink, ctx);
    if (linked instanceof Promise) {
      const task = linked.then((linkedUrl) => {
        if (ctx.signal?.aborted) return;
        if (linkedUrl) renderImageUrl(node, ctx, wrapper, linkedUrl);
        else renderPlaceholder(wrapper, 'Image not found');
      });
      ctx.asyncTasks?.push(task);
      return wrapper;
    }
    url = linked;
    if (!url) {
      renderPlaceholder(wrapper, 'Image not found');
      return wrapper;
    }
  } else {
    renderPlaceholder(wrapper, 'No image data');
    return wrapper;
  }

  renderImageUrl(node, ctx, wrapper, url);
  return wrapper;
}

function renderResolvedImage(
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  mediaPath: string,
  data: Uint8Array,
): void | Promise<void> {
  if (ctx.signal?.aborted) return;
  const format = metafileFormat(mediaPath);
  if (format) {
    const metafileData = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (ctx.metafileConverter) {
      return renderConvertedMetafile(
        node,
        ctx,
        wrapper,
        mediaPath,
        metafileData,
        format,
        ctx.metafileConverter,
      );
    }
    return renderBuiltInMetafile(node, ctx, wrapper, mediaPath, metafileData, format);
  }

  const url = getOrCreateBlobUrl(mediaPath, data, ctx.mediaUrlCache);
  renderImageUrl(node, ctx, wrapper, url);
}

function renderImageUrl(
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  url: string,
): void {
  const blipFill = node.source.child('blipFill');
  const blip = blipFill.child('blip');
  const blipOpacity = resolveBlipOpacity(blip);

  const tile = blipFill.child('tile');
  const stretch = blipFill.child('stretch');
  const fillRect = stretch.child('fillRect');
  const pictureOutline = resolvePictureOutlineStyle(node, ctx);
  const spPr = node.source.child('spPr');
  const shape3dPlan = buildStaticShape3DPlan(
    node.shape3d,
    {
      nodeType: 'picture',
      presetGeometry: node.presetGeometry,
      width: node.size.w,
      height: node.size.h,
      paintKind: 'picture',
      isTiledPicture: tile.exists(),
      hasStretchMode: stretch.exists(),
      hasStretchFillRect: fillRect.exists(),
      hasBlipEffects: blip.allChildren().length > 0,
      hasPictureBackgroundFill: ['solidFill', 'gradFill', 'pattFill', 'blipFill', 'grpFill'].some(
        (name) => spPr.child(name).exists(),
      ),
      hasCustomGeometry: node.customGeometry?.exists() ?? false,
      hasStyleReference: node.source.child('style').exists(),
      hasVisibleStroke: pictureOutline !== undefined,
      rotation: node.rotation,
      flipH: node.flipH,
      flipV: node.flipV,
      sourceCrop: node.crop,
    },
    ctx,
  );
  if (tile.exists()) {
    wrapper.style.backgroundImage = `url("${url}")`;
    wrapper.style.backgroundRepeat = 'repeat';
    wrapper.style.backgroundSize = 'auto';
    if (blipOpacity < 1) {
      wrapper.style.opacity = `${Number(blipOpacity.toFixed(4))}`;
    }
    return;
  }

  const fillRectBox = fillRect.exists() ? getFillRectBox(fillRect) : undefined;
  const geometryClipPath = getPictureGeometryClipPath(node);
  const shape3dClipPath =
    shape3dPlan.mode === 'orthographic-top-bevel'
      ? (geometryClipPath ??
        `M0,0 L${node.size.w},0 L${node.size.w},${node.size.h} L0,${node.size.h} Z`)
      : geometryClipPath;
  if (shape3dClipPath) {
    const clippedPictureOutline =
      shape3dPlan.mode === 'orthographic-top-bevel' ? pictureOutline : undefined;
    if (shape3dPlan.mode === 'orthographic-top-bevel') {
      wrapper.style.overflow = 'visible';
      if (clippedPictureOutline) {
        wrapper.style.border = '';
        wrapper.style.boxSizing = '';
      }
    }
    renderClippedSvgImage(
      node,
      wrapper,
      url,
      shape3dClipPath,
      blip,
      ctx,
      fillRectBox,
      shape3dPlan,
      clippedPictureOutline,
    );
    if (blipOpacity < 1) {
      wrapper.style.opacity = `${Number(blipOpacity.toFixed(4))}`;
    }
    return;
  }

  // Create image element
  const img = document.createElement('img');
  img.src = url;
  img.style.width = '100%';
  img.style.height = '100%';
  img.style.maxWidth = 'none';
  img.style.maxHeight = 'none';
  img.style.objectFit = 'fill';
  img.style.display = 'block';
  img.draggable = false;

  if (fillRectBox) {
    applyImageFillRect(img, fillRectBox);
  }

  // Apply crop if present.
  // OOXML srcRect defines what portion of the source image is cropped away.
  // The REMAINING visible region must stretch to fill the entire shape bounding box.
  // We achieve this by scaling the <img> larger than the wrapper and offsetting it,
  // relying on the wrapper's overflow:hidden to clip.
  if (node.crop) {
    const { top, right, bottom, left } = node.crop;
    // Visible fraction of original image in each dimension
    const visibleW = 1 - left - right;
    const visibleH = 1 - top - bottom;
    // Guard against degenerate crops (<=0 visible)
    if (visibleW > 0.001 && visibleH > 0.001) {
      // Scale image so the visible portion fills the wrapper exactly
      const scaleX = 1 / visibleW; // e.g. if 95.4% visible → scale to ~104.8%
      const scaleY = 1 / visibleH;
      // Use pixel values for offset — CSS margin-top/margin-left percentages are
      // both relative to the containing block's WIDTH (not height), which causes
      // incorrect offsets for non-square wrappers with significant crops.
      const wrapperW = node.size.w * ((fillRectBox?.width ?? 100) / 100);
      const wrapperH = node.size.h * ((fillRectBox?.height ?? 100) / 100);
      img.style.width = `${(scaleX * wrapperW).toFixed(4)}px`;
      img.style.height = `${(scaleY * wrapperH).toFixed(4)}px`;
      img.style.marginLeft = `${(-left * scaleX * wrapperW).toFixed(4)}px`;
      img.style.marginTop = `${(-top * scaleY * wrapperH).toFixed(4)}px`;
    }
  }

  // --- Blip effects ---
  if (blipOpacity < 1) {
    wrapper.style.opacity = `${Number(blipOpacity.toFixed(4))}`;
  }

  // Grayscale: render the image luminance-only.
  const grayscl = blip.child('grayscl');
  if (grayscl.exists()) {
    appendCssFilter(img, 'grayscale(1)');
  }

  // Duotone: recolor image (dark→color1, light→color2)
  const duotone = blip.child('duotone');
  if (duotone.exists()) {
    applyDuotoneFilter(duotone, ctx, img, wrapper);
  }

  // Luminance: brightness/contrast adjustment
  const lum = blip.child('lum');
  if (lum.exists()) {
    applyLumEffect(lum, img, ctx.signal);
  }

  // BiLevel: threshold to black/white
  const biLevel = blip.child('biLevel');
  if (biLevel.exists()) {
    applyBiLevelEffect(biLevel, img, ctx.signal);
  }

  if (shape3dPlan.mode === 'camera-projected-picture-plane') {
    const pictureStage = document.createElement('div');
    pictureStage.style.position = 'absolute';
    pictureStage.style.left = '0';
    pictureStage.style.top = '0';
    pictureStage.style.width = '100%';
    pictureStage.style.height = '100%';
    pictureStage.style.overflow = 'hidden';
    if (applyStaticShape3DPicturePlane(pictureStage, shape3dPlan)) {
      wrapper.style.overflow = 'visible';
      img.style.filter = `brightness(${shape3dPlan.lighting.brightness})`;
      pictureStage.appendChild(img);
      const lighting = document.createElement('div');
      lighting.dataset.pptxShape3dPictureLighting = 'threePt:t';
      lighting.style.position = 'absolute';
      lighting.style.inset = '0';
      lighting.style.pointerEvents = 'none';
      lighting.style.backgroundColor = `rgba(255, 255, 255, ${shape3dPlan.lighting.opacity})`;
      pictureStage.appendChild(lighting);
      wrapper.appendChild(pictureStage);
      return;
    }
  }

  wrapper.appendChild(img);
}

function pctAttr(node: SafeXmlNode, name: string): number {
  return (node.numAttr(name) ?? 0) / 1000;
}

interface FillRectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PictureOutlineStyle {
  width: number;
  color: string;
  dash: string;
  dashKind: string;
  linecap?: 'butt' | 'round' | 'square';
  linejoin?: 'miter' | 'round' | 'bevel';
}

function getFillRectBox(fillRect: SafeXmlNode): FillRectBox {
  const left = pctAttr(fillRect, 'l');
  const top = pctAttr(fillRect, 't');
  const right = pctAttr(fillRect, 'r');
  const bottom = pctAttr(fillRect, 'b');

  return {
    left,
    top,
    width: 100 - left - right,
    height: 100 - top - bottom,
  };
}

function applyImageFillRect(img: HTMLImageElement, fillRect: FillRectBox): void {
  img.style.position = 'absolute';
  img.style.left = `${fillRect.left}%`;
  img.style.top = `${fillRect.top}%`;
  img.style.width = `${fillRect.width}%`;
  img.style.height = `${fillRect.height}%`;
}

function getPictureGeometryClipPath(node: PicNodeData): string | undefined {
  const sourceCustomGeometry = node.source.child('spPr').child('custGeom');
  const customGeometry =
    node.customGeometry ?? (sourceCustomGeometry.exists() ? sourceCustomGeometry : undefined);
  if (customGeometry?.exists()) {
    const extNode = node.source.child('spPr').child('xfrm').child('ext');
    const sourceExtentEmu = {
      w: extNode.numAttr('cx') ?? 0,
      h: extNode.numAttr('cy') ?? 0,
    };
    const d = renderCustomGeometry(customGeometry, node.size.w, node.size.h, sourceExtentEmu);
    return d || undefined;
  }

  const sourcePreset = node.source.child('spPr').child('prstGeom').attr('prst');
  const preset = node.presetGeometry ?? sourcePreset;
  if (!preset || preset === 'rect') return undefined;
  const d = getPresetShapeClipPath(preset, node.size.w, node.size.h, node.geometryAdjustments);
  return d || undefined;
}

function getClipTransform(node: PicNodeData): string | undefined {
  if (node.flipH && node.flipV) return `translate(${node.size.w} ${node.size.h}) scale(-1 -1)`;
  if (node.flipH) return `translate(${node.size.w} 0) scale(-1 1)`;
  if (node.flipV) return `translate(0 ${node.size.h}) scale(1 -1)`;
  return undefined;
}

function renderClippedSvgImage(
  node: PicNodeData,
  wrapper: HTMLElement,
  url: string,
  clipPathD: string,
  blip: SafeXmlNode,
  ctx: RenderContext,
  fillRectBox?: FillRectBox,
  shape3dPlan?: StaticShape3DPlan,
  pictureOutline?: PictureOutlineStyle,
): void {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${node.size.w} ${node.size.h}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.style.display = 'block';
  svg.style.overflow = shape3dPlan?.mode === 'orthographic-top-bevel' ? 'visible' : 'hidden';

  const clipId = `picture-clip-${pictureClipPathIdCounter++}`;
  const defs = document.createElementNS(svgNs, 'defs');
  const clipPath = document.createElementNS(svgNs, 'clipPath');
  clipPath.setAttribute('id', clipId);
  clipPath.setAttribute('clipPathUnits', 'userSpaceOnUse');
  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', clipPathD);
  const clipTransform = getClipTransform(node);
  if (clipTransform) {
    path.setAttribute('transform', clipTransform);
  }
  clipPath.appendChild(path);
  defs.appendChild(clipPath);
  svg.appendChild(defs);

  const image = document.createElementNS(svgNs, 'image');
  image.setAttribute('href', url);
  image.setAttribute('preserveAspectRatio', 'none');
  applyClippedBlipEffects(image, defs, blip, ctx, clipId);
  if (clipTransform) {
    image.setAttribute('transform', clipTransform);
  }
  const clippedImageGroup = document.createElementNS(svgNs, 'g');
  clippedImageGroup.setAttribute('clip-path', `url(#${clipId})`);

  let x = ((fillRectBox?.left ?? 0) / 100) * node.size.w;
  let y = ((fillRectBox?.top ?? 0) / 100) * node.size.h;
  let width = ((fillRectBox?.width ?? 100) / 100) * node.size.w;
  let height = ((fillRectBox?.height ?? 100) / 100) * node.size.h;

  if (node.crop) {
    const { top, right, bottom, left } = node.crop;
    const visibleW = 1 - left - right;
    const visibleH = 1 - top - bottom;
    if (visibleW > 0.001 && visibleH > 0.001) {
      const scaleX = 1 / visibleW;
      const scaleY = 1 / visibleH;
      width *= scaleX;
      height *= scaleY;
      x += -left * scaleX * ((fillRectBox?.width ?? 100) / 100) * node.size.w;
      y += -top * scaleY * ((fillRectBox?.height ?? 100) / 100) * node.size.h;
    }
  }

  image.setAttribute('x', String(x));
  image.setAttribute('y', String(y));
  image.setAttribute('width', String(width));
  image.setAttribute('height', String(height));
  wrapper.appendChild(svg);
  svg.appendChild(clippedImageGroup);
  clippedImageGroup.appendChild(image);
  if (shape3dPlan) {
    appendStaticShape3DEffects({
      svg,
      defs,
      pathD: clipPathD,
      bounds: { width: node.size.w, height: node.size.h },
      plan: shape3dPlan,
      ctx,
    });
  }
  if (pictureOutline) {
    const outline = document.createElementNS(svgNs, 'path');
    outline.dataset.pptxPictureOutline = 'true';
    outline.setAttribute('d', clipPathD);
    outline.setAttribute('fill', 'none');
    outline.setAttribute('stroke', pictureOutline.color);
    outline.setAttribute('stroke-width', String(pictureOutline.width));
    if (pictureOutline.linecap) outline.setAttribute('stroke-linecap', pictureOutline.linecap);
    if (pictureOutline.linejoin) outline.setAttribute('stroke-linejoin', pictureOutline.linejoin);
    if (pictureOutline.dashKind !== 'solid') {
      const unit = Math.max(1, pictureOutline.width);
      const dashArray = pictureOutline.dashKind.includes('dot')
        ? `${unit},${unit * 2}`
        : `${unit * 4},${unit * 2}`;
      outline.setAttribute('stroke-dasharray', dashArray);
    }
    outline.setAttribute('pointer-events', 'none');
    svg.appendChild(outline);
  }
}

/** Apply color effects to the existing SVG image, preserving one decoded media resource. */
function applyClippedBlipEffects(
  image: SVGImageElement,
  defs: SVGDefsElement,
  blip: SafeXmlNode,
  ctx: RenderContext,
  id: string,
): void {
  const ns = 'http://www.w3.org/2000/svg';
  const filter = document.createElementNS(ns, 'filter');
  filter.id = `${id}-effects`;
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  const grayscale = () => {
    const matrix = document.createElementNS(ns, 'feColorMatrix');
    matrix.setAttribute('type', 'matrix');
    matrix.setAttribute(
      'values',
      '0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0 0 0 1 0',
    );
    filter.appendChild(matrix);
  };
  const transfer = (values: Array<{ slope: number; intercept: number }>) => {
    const component = document.createElementNS(ns, 'feComponentTransfer');
    for (const [i, channel] of ['R', 'G', 'B'].entries()) {
      const fn = document.createElementNS(ns, `feFunc${channel}`);
      fn.setAttribute('type', 'linear');
      fn.setAttribute('slope', String(values[i].slope));
      fn.setAttribute('intercept', String(values[i].intercept));
      component.appendChild(fn);
    }
    filter.appendChild(component);
  };
  if (blip.child('grayscl').exists()) grayscale();
  const duotone = blip.child('duotone');
  const colors = duotone.allChildren().map((color) => resolveColor(color, ctx).color);
  if (colors.length >= 2 && colors[0] && colors[1]) {
    const dark = hexToRgb(colors[0]);
    const light = hexToRgb(colors[1]);
    grayscale();
    transfer(
      (['r', 'g', 'b'] as const).map((channel) => ({
        slope: (light[channel] - dark[channel]) / 255,
        intercept: dark[channel] / 255,
      })),
    );
  }
  const lum = blip.child('lum');
  if (lum.exists()) {
    const contrast = (lum.numAttr('contrast') ?? 0) / 100000;
    const bright = (lum.numAttr('bright') ?? 0) / 100000;
    transfer(
      Array.from({ length: 3 }, () => ({ slope: 1 + contrast, intercept: bright - contrast / 2 })),
    );
  }
  const biLevel = blip.child('biLevel');
  if (biLevel.exists()) {
    grayscale();
    const threshold = (biLevel.numAttr('thresh') ?? 50000) / 100000;
    // First move the threshold to 0.5, then discretize into black/white.
    transfer(Array.from({ length: 3 }, () => ({ slope: 1, intercept: 0.5 - threshold })));
    const component = document.createElementNS(ns, 'feComponentTransfer');
    for (const channel of ['R', 'G', 'B']) {
      const fn = document.createElementNS(ns, `feFunc${channel}`);
      fn.setAttribute('type', 'discrete');
      fn.setAttribute('tableValues', '0 1');
      component.appendChild(fn);
    }
    filter.appendChild(component);
  }
  if (filter.children.length) {
    defs.appendChild(filter);
    image.setAttribute('filter', `url(#${filter.id})`);
  }
}

function applyPictureShapeProperties(
  wrapper: HTMLElement,
  node: PicNodeData,
  ctx: RenderContext,
): void {
  applyPictureFill(wrapper, node, ctx);
  applyPictureOutline(wrapper, node, ctx);
  applyPictureEffects(wrapper, node, ctx);
  applyPictureHyperlink(wrapper, node, ctx);
}

function applyPictureFill(wrapper: HTMLElement, node: PicNodeData, ctx: RenderContext): void {
  const spPr = node.source.child('spPr');
  const fillCss = resolveFill(spPr, ctx);
  if (!fillCss) return;
  applyCssFillBackground(wrapper, fillCss);
}

function applyCssFillBackground(el: HTMLElement, fillCss: string): void {
  clearCssFillBackground(el);

  if (fillCss.includes('gradient') && fillCss.includes(' 0 0 / ')) {
    const tiled = splitTiledPatternFillCss(fillCss);
    if (tiled) {
      el.style.backgroundImage = tiled.imageLayers;
      el.style.backgroundSize = '8px 8px';
      el.style.backgroundRepeat = 'repeat';
      el.style.backgroundColor = tiled.color;
      return;
    }
  }

  if (
    fillCss.includes('gradient') ||
    fillCss.startsWith('url(') ||
    fillCss.includes('repeating-')
  ) {
    el.style.background = fillCss;
  } else {
    el.style.backgroundColor = fillCss;
  }
}

function clearCssFillBackground(el: HTMLElement): void {
  el.style.background = '';
  el.style.backgroundColor = '';
  el.style.backgroundImage = '';
  el.style.backgroundRepeat = '';
  el.style.backgroundSize = '';
}

function resolvePictureOutlineStyle(
  node: PicNodeData,
  ctx: RenderContext,
): PictureOutlineStyle | undefined {
  const lnRef = node.source.child('style').child('lnRef');
  const lineIsNoFill = node.line?.child('noFill').exists() ?? false;
  if (lineIsNoFill) return undefined;

  const hasExplicitLine = node.line?.exists() ?? false;
  const themeLineFromLnRef =
    !hasExplicitLine &&
    lnRef.exists() &&
    (lnRef.numAttr('idx') ?? 0) > 0 &&
    (ctx.theme.lineStyles?.length ?? 0) >= (lnRef.numAttr('idx') ?? 0)
      ? ctx.theme.lineStyles![(lnRef.numAttr('idx') ?? 1) - 1]
      : undefined;
  const line = hasExplicitLine ? node.line! : themeLineFromLnRef;
  if (!line?.exists()) return undefined;

  const style = resolveLineStyle(line, ctx, lnRef);
  if (style.width <= 0 || style.color === 'transparent') return undefined;

  const cap = line.attr('cap');
  const linecap =
    cap === 'rnd' ? 'round' : cap === 'sq' ? 'square' : cap === 'flat' ? 'butt' : undefined;
  const linejoin = line.child('round').exists()
    ? 'round'
    : line.child('bevel').exists()
      ? 'bevel'
      : line.child('miter').exists()
        ? 'miter'
        : undefined;
  return { ...style, linecap, linejoin };
}

function applyPictureOutline(wrapper: HTMLElement, node: PicNodeData, ctx: RenderContext): void {
  const style = resolvePictureOutlineStyle(node, ctx);
  if (!style) return;

  wrapper.style.boxSizing = 'border-box';
  wrapper.style.border = `${style.width}px ${style.dash} ${style.color}`;
}

function applyPictureEffects(wrapper: HTMLElement, node: PicNodeData, ctx: RenderContext): void {
  const effectLst = node.source.child('spPr').child('effectLst');
  if (!effectLst.exists()) return;

  const outerShdw = effectLst.child('outerShdw');
  if (outerShdw.exists()) {
    applyPictureOuterShadow(wrapper, node, outerShdw, ctx);
  }

  const glow = effectLst.child('glow');
  if (glow.exists()) {
    applyPictureGlow(wrapper, glow, ctx);
  }

  const softEdge = effectLst.child('softEdge');
  if (softEdge.exists()) {
    applyPictureSoftEdge(wrapper, node, softEdge);
  }

  const reflection = effectLst.child('reflection');
  if (reflection.exists()) {
    applyPictureReflection(wrapper, reflection);
  }
}

function applyPictureOuterShadow(
  wrapper: HTMLElement,
  node: PicNodeData,
  outerShdw: SafeXmlNode,
  ctx: RenderContext,
): void {
  const dir = outerShdw.numAttr('dir') ?? 0;
  const distPx = emuToPx(outerShdw.numAttr('dist') ?? 0);
  const blurPx = emuToPx(outerShdw.numAttr('blurRad') ?? 0);
  const dirDeg = dir / 60000;
  const offsetX = distPx * Math.cos((dirDeg * Math.PI) / 180);
  const offsetY = distPx * Math.sin((dirDeg * Math.PI) / 180);
  const shadowColor = resolveEffectColor(outerShdw, ctx, 'rgba(0,0,0,0.4)');

  const sx = outerShdw.numAttr('sx');
  const sy = outerShdw.numAttr('sy');
  if (sx != null && sy != null && sx > 0 && sy > 0) {
    const scaleX = sx / 100000;
    const scaleY = sy / 100000;
    const spreadX = (node.size.w * (scaleX - 1)) / 2;
    const spreadY = (node.size.h * (scaleY - 1)) / 2;
    const spread = Math.max(0, (spreadX + spreadY) / 2);
    wrapper.style.boxShadow = `${offsetX.toFixed(1)}px ${offsetY.toFixed(1)}px ${blurPx.toFixed(1)}px ${spread.toFixed(1)}px ${shadowColor}`;
    return;
  }

  appendCssFilter(
    wrapper,
    `drop-shadow(${offsetX.toFixed(1)}px ${offsetY.toFixed(1)}px ${blurPx.toFixed(1)}px ${shadowColor})`,
  );
}

function resolveEffectColor(node: SafeXmlNode, ctx: RenderContext, fallback: string): string {
  const { color, alpha } = resolveColor(node, ctx);
  if (!color) return fallback;
  const hex = color.startsWith('#') ? color : `#${color}`;
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

function appendCssFilter(el: HTMLElement, filter: string): void {
  const current = el.style.filter.trim();
  el.style.filter = current ? `${current} ${filter}` : filter;
}

function applyPictureGlow(wrapper: HTMLElement, glow: SafeXmlNode, ctx: RenderContext): void {
  const radiusPx = emuToPx(glow.numAttr('rad') ?? 0);
  if (!(radiusPx > 0)) return;

  const { color, alpha } = resolveColor(glow, ctx);
  if (!color || alpha <= 0) return;

  const hex = color.startsWith('#') ? color : `#${color}`;
  const { r, g, b } = hexToRgb(hex);
  appendCssFilter(
    wrapper,
    `drop-shadow(0px 0px ${radiusPx.toFixed(1)}px rgba(${r},${g},${b},${alpha.toFixed(3)}))`,
  );
}

function applyPictureSoftEdge(
  wrapper: HTMLElement,
  node: PicNodeData,
  softEdge: SafeXmlNode,
): void {
  const radiusPx = emuToPx(softEdge.numAttr('rad') ?? 0);
  if (!(radiusPx > 0)) return;

  const maxRadius = Math.max(0, Math.min(node.size.w, node.size.h) / 2);
  const clampedRadiusPx = maxRadius > 0 ? Math.min(radiusPx, maxRadius) : radiusPx;
  const radiusCss = `${Number(clampedRadiusPx.toFixed(4))}px`;
  const radiusVar = 'var(--pptx-soft-edge-radius)';
  const maskImage = [
    `linear-gradient(to right, transparent 0, black ${radiusVar}, black calc(100% - ${radiusVar}), transparent 100%)`,
    `linear-gradient(to bottom, transparent 0, black ${radiusVar}, black calc(100% - ${radiusVar}), transparent 100%)`,
  ].join(', ');

  wrapper.style.setProperty('--pptx-soft-edge-radius', radiusCss);
  wrapper.style.setProperty('-webkit-mask-image', maskImage);
  wrapper.style.setProperty('mask-image', maskImage);
  wrapper.style.setProperty('-webkit-mask-size', '100% 100%');
  wrapper.style.setProperty('mask-size', '100% 100%');
  wrapper.style.setProperty('-webkit-mask-repeat', 'no-repeat');
  wrapper.style.setProperty('mask-repeat', 'no-repeat');
  wrapper.style.setProperty('-webkit-mask-composite', 'source-in');
  wrapper.style.setProperty('mask-composite', 'intersect');
  const style = wrapper.style as CSSStyleDeclaration & {
    webkitMaskImage?: string;
    webkitMaskComposite?: string;
    maskImage?: string;
    maskComposite?: string;
  };
  style.webkitMaskImage = maskImage;
  style.maskImage = maskImage;
  style.webkitMaskComposite = 'source-in';
  style.maskComposite = 'intersect';
}

function applyPictureReflection(wrapper: HTMLElement, reflection: SafeXmlNode): void {
  const dist = emuToPx(reflection.numAttr('dist') ?? 0);
  const stA = (reflection.numAttr('stA') ?? 50000) / 100000;
  const endA = (reflection.numAttr('endA') ?? 0) / 100000;
  const stPos = Math.max(0, Math.min(100, (reflection.numAttr('stPos') ?? 0) / 1000));
  const endPos = Math.max(0, Math.min(100, (reflection.numAttr('endPos') ?? 100000) / 1000));
  const mask = `linear-gradient(to bottom, rgba(255,255,255,${stA.toFixed(3)}) ${stPos.toFixed(1)}%, rgba(255,255,255,${endA.toFixed(3)}) ${endPos.toFixed(1)}%)`;
  const reflectValue = `below ${dist.toFixed(1)}px ${mask}`;
  wrapper.style.setProperty('-webkit-box-reflect', reflectValue);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (wrapper.style as any).webkitBoxReflect = reflectValue;
}

function applyPictureHyperlink(wrapper: HTMLElement, node: PicNodeData, ctx: RenderContext): void {
  if (!node.hlinkClick || !ctx.onNavigate) return;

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
    return;
  }

  if (!rId) return;
  if (!rel || !isExternalTargetMode(rel.targetMode) || !isAllowedExternalUrl(rel.target)) return;

  wrapper.style.cursor = 'pointer';
  wrapper.title = node.hlinkClick.tooltip || rel.target;
  wrapper.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.onNavigate!({ url: rel.target });
  });
}

/**
 * Resolve overall image opacity from OOXML blip alpha modifiers.
 *
 * Supported today:
 * - alphaModFix amt="N"
 * - alphaMod val="N"
 * - alphaOff val="N"
 */
function resolveBlipOpacity(blip: SafeXmlNode): number {
  let alpha = 1;

  const alphaModFix = blip.child('alphaModFix');
  if (alphaModFix.exists()) {
    alpha *= (alphaModFix.numAttr('amt') ?? 100000) / 100000;
  }

  const alphaMod = blip.child('alphaMod');
  if (alphaMod.exists()) {
    alpha *= (alphaMod.numAttr('val') ?? 100000) / 100000;
  }

  const alphaOff = blip.child('alphaOff');
  if (alphaOff.exists()) {
    alpha += (alphaOff.numAttr('val') ?? 0) / 100000;
  }

  return Math.max(0, Math.min(1, alpha));
}

/**
 * Render a video element inside the wrapper.
 */
function renderVideo(node: PicNodeData, ctx: RenderContext, wrapper: HTMLElement): void {
  renderAudioVideo(node, ctx, wrapper, 'video');
}

function renderAudio(node: PicNodeData, ctx: RenderContext, wrapper: HTMLElement): void {
  renderAudioVideo(node, ctx, wrapper, 'audio');
}

function renderAudioVideo(
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  kind: 'audio' | 'video',
): void {
  const media = resolveMediaUrl(node.mediaRId, ctx);
  const poster = resolveMediaUrl(node.blipEmbed ?? node.blipLink, ctx);
  const apply = (mediaUrl: string | undefined, posterUrl: string | undefined) => {
    if (ctx.signal?.aborted) return;
    if (mediaUrl) {
      const element = document.createElement(kind);
      element.src = mediaUrl;
      element.preload = 'none';
      element.controls = true;
      element.style.width = '100%';
      if (kind === 'video') {
        element.style.height = '100%';
        element.style.objectFit = 'contain';
        element.style.backgroundColor = '#000';
        if (posterUrl) (element as HTMLVideoElement).poster = posterUrl;
      } else {
        if (posterUrl) {
          const img = createFillImage(posterUrl);
          img.style.height = 'calc(100% - 32px)';
          img.style.objectFit = 'contain';
          wrapper.appendChild(img);
        }
        element.style.position = 'absolute';
        element.style.bottom = '0';
        element.style.left = '0';
      }
      wrapper.appendChild(element);
      ctx.signal?.addEventListener(
        'abort',
        () => {
          element.pause();
          element.removeAttribute('src');
          element.load();
        },
        { once: true },
      );
    } else if (posterUrl && kind === 'video') {
      wrapper.appendChild(createFillImage(posterUrl));
      const overlay = document.createElement('div');
      Object.assign(overlay.style, {
        position: 'absolute',
        inset: '0',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(0,0,0,0.3)',
        color: '#fff',
        fontSize: '24px',
      });
      overlay.textContent = '\u25B6';
      wrapper.appendChild(overlay);
    } else {
      renderPlaceholder(wrapper, kind === 'video' ? 'Video' : 'Audio');
    }
  };
  if (media instanceof Promise || poster instanceof Promise) {
    const task = Promise.all([media, poster]).then(([mediaUrl, posterUrl]) =>
      apply(mediaUrl, posterUrl),
    );
    ctx.asyncTasks?.push(task);
  } else apply(media, poster);
}

/** Resolve embedded eager/lazy media and allowlisted external relationships alike. */
function resolveMediaUrl(
  rId: string | undefined,
  ctx: RenderContext,
): string | undefined | Promise<string | undefined> {
  if (!rId) return undefined;
  const rel = ctx.slide.rels.get(rId);
  return rel ? resolveImageRelUrl(rel, ctx) : undefined;
}

/**
 * Render a placeholder div for missing or error content.
 */
function renderPlaceholder(wrapper: HTMLElement, message: string): void {
  const placeholder = document.createElement('div');
  placeholder.style.width = '100%';
  placeholder.style.height = '100%';
  placeholder.style.display = 'flex';
  placeholder.style.alignItems = 'center';
  placeholder.style.justifyContent = 'center';
  placeholder.style.backgroundColor = '#f0f0f0';
  placeholder.style.color = '#888';
  placeholder.style.fontSize = '12px';
  placeholder.style.border = '1px dashed #ccc';
  placeholder.textContent = message;
  wrapper.appendChild(placeholder);
}

/**
 * Render a placeholder for unsupported image formats (WMF).
 */
function renderUnsupportedPlaceholder(wrapper: HTMLElement, path: string): void {
  const ext = path.split('.').pop()?.toUpperCase() || 'Unknown';
  const placeholder = document.createElement('div');
  placeholder.style.width = '100%';
  placeholder.style.height = '100%';
  placeholder.style.display = 'flex';
  placeholder.style.flexDirection = 'column';
  placeholder.style.alignItems = 'center';
  placeholder.style.justifyContent = 'center';
  placeholder.style.backgroundColor = '#f5f5f5';
  placeholder.style.color = '#999';
  placeholder.style.fontSize = '11px';
  placeholder.style.border = '1px dashed #ddd';

  const icon = document.createElement('div');
  icon.style.fontSize = '24px';
  icon.style.marginBottom = '4px';
  icon.textContent = '\uD83D\uDDBC'; // framed picture emoji

  const label = document.createElement('div');
  label.textContent = `Unsupported format: ${ext}`;

  placeholder.appendChild(icon);
  placeholder.appendChild(label);
  wrapper.appendChild(placeholder);
}

// ---------------------------------------------------------------------------
// Metafile Rendering
// ---------------------------------------------------------------------------

/**
 * Render a metafile with the built-in handling: embedded EMF previews, WMF placeholder.
 */
function renderBuiltInMetafile(
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  mediaPath: string,
  data: Uint8Array,
  format: MetafileFormat,
): void | Promise<void> {
  if (format === 'emf') return renderEmf(data, node, ctx, wrapper, mediaPath);
  renderUnsupportedPlaceholder(wrapper, mediaPath);
}

interface PendingMetafile {
  url: Promise<string | undefined>;
  signal?: AbortSignal;
}

const pendingMetafiles = new WeakMap<Map<string, string>, Map<string, PendingMetafile>>();

/**
 * Convert a metafile once per media cache, sharing the conversion in flight
 * between the pictures that use it.
 */
function convertMetafileToUrl(
  ctx: RenderContext,
  mediaPath: string,
  data: Uint8Array,
  format: MetafileFormat,
  converter: MetafileConverter,
): Promise<string | undefined> {
  const pending = pendingMetafiles.get(ctx.mediaUrlCache) ?? new Map<string, PendingMetafile>();
  pendingMetafiles.set(ctx.mediaUrlCache, pending);
  const shared = pending.get(mediaPath);
  if (shared) {
    return shared.url.then((url) =>
      url || !shared.signal?.aborted || ctx.signal?.aborted
        ? url
        : convertMetafileToUrl(ctx, mediaPath, data, format, converter),
    );
  }

  const { signal } = ctx;
  const url = new Promise<Blob | undefined>((resolve) =>
    resolve(converter({ data, format, mediaPath, signal })),
  )
    .catch(() => undefined)
    .then((image) => {
      if (!image || signal?.aborted) return undefined;
      const created = URL.createObjectURL(image);
      ctx.mediaUrlCache.set(`${mediaPath}:metafile`, created);
      return created;
    })
    .finally(() => pending.delete(mediaPath));
  pending.set(mediaPath, { url, signal });
  return url;
}

/**
 * Render a metafile through the host converter, falling back to the built-in
 * handling when the converter resolves nothing or fails.
 */
function renderConvertedMetafile(
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  mediaPath: string,
  data: Uint8Array,
  format: MetafileFormat,
  converter: MetafileConverter,
): void | Promise<void> {
  const cached = ctx.mediaUrlCache.get(`${mediaPath}:metafile`);
  if (cached) {
    renderImageUrl(node, ctx, wrapper, cached);
    return;
  }

  const task = convertMetafileToUrl(ctx, mediaPath, data, format, converter).then((url) => {
    if (ctx.signal?.aborted) return;
    if (!url) return renderBuiltInMetafile(node, ctx, wrapper, mediaPath, data, format);
    renderImageUrl(node, ctx, wrapper, url);
  });
  ctx.asyncTasks?.push(task);
  return task;
}

/**
 * Render EMF content by extracting embedded PDF or bitmap data.
 */
function renderEmf(
  data: Uint8Array,
  node: PicNodeData,
  ctx: RenderContext,
  wrapper: HTMLElement,
  mediaPath: string,
): void | Promise<void> {
  const content = parseEmfContent(data);

  switch (content.type) {
    case 'pdf':
      return renderEmfPdf(content.data, wrapper, node, ctx, mediaPath);
    case 'bitmap':
      return renderEmfBitmap(content.imageData, wrapper, ctx, mediaPath);
    case 'empty':
      // Render nothing — transparent placeholder
      break;
    case 'unsupported':
      // Vector-only EMF cannot be faithfully rendered in the browser. A visible
      // placeholder is worse than transparent fallback because it pollutes the
      // slide with artifacts that are not present in PowerPoint/PDF exports.
      break;
  }
}

/**
 * Render an embedded PDF from EMF using pdfjs-dist.
 * Populates the wrapper asynchronously — the wrapper is returned immediately.
 */
function renderEmfPdf(
  pdfData: Uint8Array,
  wrapper: HTMLElement,
  node: PicNodeData,
  ctx: RenderContext,
  mediaPath: string,
): void | Promise<void> {
  const cacheKey = `${mediaPath}:emf-pdf`;
  const cached = ctx.mediaUrlCache.get(cacheKey);
  if (cached) {
    wrapper.appendChild(createFillImage(cached));
    return;
  }

  const task = renderPdfToImage(pdfData, node.size.w, node.size.h, ctx.pdfjs, ctx.signal)
    .then((url) => {
      if (!url) return;
      if (ctx.signal?.aborted) {
        URL.revokeObjectURL(url);
        return;
      }
      const existing = ctx.mediaUrlCache.get(cacheKey);
      if (existing) {
        URL.revokeObjectURL(url);
        wrapper.appendChild(createFillImage(existing));
      } else {
        ctx.mediaUrlCache.set(cacheKey, url);
        wrapper.appendChild(createFillImage(url));
      }
    })
    .catch(() => {
      // PDF rendering failed — leave wrapper empty (transparent)
    });
  ctx.asyncTasks?.push(task);
  return task;
}

/**
 * Render an embedded DIB bitmap from EMF.
 */
function renderEmfBitmap(
  imageData: ImageData,
  wrapper: HTMLElement,
  ctx: RenderContext,
  mediaPath: string,
): void | Promise<void> {
  const cacheKey = `${mediaPath}:emf-bitmap`;
  const cached = ctx.mediaUrlCache.get(cacheKey);
  if (cached) {
    wrapper.appendChild(createFillImage(cached));
    return;
  }

  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const canvasCtx = canvas.getContext('2d');
  if (!canvasCtx) return;

  canvasCtx.putImageData(imageData, 0, 0);
  const task = new Promise<void>((resolve) => {
    canvas.toBlob((blob) => {
      if (blob && !ctx.signal?.aborted) {
        const url = ctx.mediaUrlCache.get(cacheKey) ?? URL.createObjectURL(blob);
        ctx.mediaUrlCache.set(cacheKey, url);
        wrapper.appendChild(createFillImage(url));
      }
      resolve();
    }, 'image/png');
  });
  ctx.asyncTasks?.push(task);
  return task;
}

/**
 * Create an <img> element that fills its container.
 */
function createFillImage(url: string): HTMLImageElement {
  const img = document.createElement('img');
  img.src = url;
  img.style.width = '100%';
  img.style.height = '100%';
  img.style.objectFit = 'fill';
  img.style.display = 'block';
  img.draggable = false;
  return img;
}

// ---------------------------------------------------------------------------
// Duotone Effect
// ---------------------------------------------------------------------------

/**
 * Apply a duotone effect to an image via canvas pixel manipulation.
 *
 * OOXML `<a:duotone>` contains two color children (dark and light).
 * The image is converted to grayscale, then black→color1, white→color2.
 */
function applyDuotoneFilter(
  duotone: SafeXmlNode,
  ctx: RenderContext,
  img: HTMLImageElement,
  _wrapper: HTMLElement,
): void {
  // Extract the two colors (first = dark, second = light)
  const colorChildren = duotone.allChildren();
  if (colorChildren.length < 2) return;

  const { color: c1 } = resolveColor(colorChildren[0], ctx);
  const { color: c2 } = resolveColor(colorChildren[1], ctx);
  if (!c1 || !c2) return;

  const hex1 = c1.startsWith('#') ? c1 : `#${c1}`;
  const hex2 = c2.startsWith('#') ? c2 : `#${c2}`;
  const rgb1 = hexToRgb(hex1);
  const rgb2 = hexToRgb(hex2);

  // After the image loads, redraw it through a canvas with duotone applied
  const apply = () => {
    if (ctx.signal?.aborted) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const c = canvas.getContext('2d');
    if (!c) return;

    c.drawImage(img, 0, 0);
    const imageData = c.getImageData(0, 0, w, h);
    const data = imageData.data;

    for (let i = 0; i < data.length; i += 4) {
      // Convert to grayscale using luminance weights
      const gray = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      // Linearly interpolate between color1 (dark) and color2 (light)
      data[i] = Math.round(rgb1.r + (rgb2.r - rgb1.r) * gray);
      data[i + 1] = Math.round(rgb1.g + (rgb2.g - rgb1.g) * gray);
      data[i + 2] = Math.round(rgb1.b + (rgb2.b - rgb1.b) * gray);
      // Alpha channel (data[i+3]) is preserved
    }

    c.putImageData(imageData, 0, 0);
    img.src = canvas.toDataURL();
  };

  if (img.complete && img.naturalWidth) {
    apply();
  } else {
    img.addEventListener('load', apply, { once: true });
  }
}

// ---------------------------------------------------------------------------
// Luminance Effect
// ---------------------------------------------------------------------------

/**
 * Apply a luminance (brightness/contrast) effect to an image.
 *
 * OOXML `<a:lum>` supports `bright` (additive brightness offset, 0–100000 = 0–100%)
 * and `contrast` (multiplicative contrast, -100000 to 100000).
 * e.g. bright="100000" makes the entire image white (preserving alpha).
 */
function applyLumEffect(lum: SafeXmlNode, img: HTMLImageElement, signal?: AbortSignal): void {
  const bright = (lum.numAttr('bright') ?? 0) / 100000; // 0–1
  const contrast = (lum.numAttr('contrast') ?? 0) / 100000; // -1 to 1

  if (bright === 0 && contrast === 0) return;

  const apply = () => {
    if (signal?.aborted) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const c = canvas.getContext('2d');
    if (!c) return;

    c.drawImage(img, 0, 0);
    const imageData = c.getImageData(0, 0, w, h);
    const data = imageData.data;

    for (let i = 0; i < data.length; i += 4) {
      for (let ch = 0; ch < 3; ch++) {
        // Normalize to 0–1
        let v = data[i + ch] / 255;
        // Apply contrast (expand/compress around 0.5)
        if (contrast !== 0) {
          v = 0.5 + (v - 0.5) * (1 + contrast);
        }
        // Apply additive brightness offset
        v += bright;
        data[i + ch] = Math.round(Math.max(0, Math.min(255, v * 255)));
      }
      // Alpha preserved
    }

    c.putImageData(imageData, 0, 0);
    img.src = canvas.toDataURL();
  };

  if (img.complete && img.naturalWidth) {
    apply();
  } else {
    img.addEventListener('load', apply, { once: true });
  }
}

// ---------------------------------------------------------------------------
// BiLevel Effect
// ---------------------------------------------------------------------------

/**
 * Apply a bi-level (threshold) effect to an image.
 *
 * OOXML `<a:biLevel thresh="25000">` converts the image to black and white.
 * Each pixel's luminance is compared to the threshold (0–100000 = 0–100%).
 * Pixels above become white, pixels below become black. Alpha is preserved.
 */
function applyBiLevelEffect(
  biLevel: SafeXmlNode,
  img: HTMLImageElement,
  signal?: AbortSignal,
): void {
  const thresh = (biLevel.numAttr('thresh') ?? 50000) / 100000; // 0–1

  const apply = () => {
    if (signal?.aborted) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const c = canvas.getContext('2d');
    if (!c) return;

    c.drawImage(img, 0, 0);
    const imageData = c.getImageData(0, 0, w, h);
    const data = imageData.data;

    for (let i = 0; i < data.length; i += 4) {
      const gray = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      const val = gray >= thresh ? 255 : 0;
      data[i] = val;
      data[i + 1] = val;
      data[i + 2] = val;
      // Alpha preserved
    }

    c.putImageData(imageData, 0, 0);
    img.src = canvas.toDataURL();
  };

  if (img.complete && img.naturalWidth) {
    apply();
  } else {
    img.addEventListener('load', apply, { once: true });
  }
}
