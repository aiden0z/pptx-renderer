// New primary exports (v2 API)
export { PptxViewer } from './core/Viewer';
export type {
  ViewerOptions,
  FitMode,
  ListRenderOptions,
  ThumbnailRenderOptions,
  SearchHighlightHandle,
  SearchHighlightOptions,
  PptxViewerEventMap,
  PreviewInput,
} from './core/Viewer';

// Deprecated aliases (v1 compat)
export { PptxRenderer } from './core/Renderer';
export type { RendererOptions } from './core/Renderer';

export { parseZip, parseZipLazyMedia, RECOMMENDED_ZIP_LIMITS } from './parser/ZipParser';
export type { ZipParseLimits } from './parser/ZipParser';
export type {
  MediaResolver,
  MetafileConversionRequest,
  MetafileConverter,
  MetafileFormat,
  ResolvedMedia,
} from './utils/media';
export type { ExternalMediaPolicy } from './utils/urlSafety';

export {
  buildPresentation,
  materializeAllSlideNodes,
  materializeSlideNodes,
} from './model/Presentation';
export type { BuildPresentationOptions, PresentationData } from './model/Presentation';

export { serializePresentation } from './export/serializePresentation';
export type {
  SerializedPresentation,
  SerializedSlide,
  SerializedTemplate,
  SerializedNode,
} from './export/serializePresentation';

// Model-level text search
export { buildTextIndex, searchPresentation, searchText } from './search/TextSearch';
export type {
  SearchTextKind,
  TextBounds,
  TextIndexEntry,
  TextIndexOptions,
  TextSearchOptions,
  TextSearchResult,
} from './search/TextSearch';

// Headless single-slide rendering
export { renderSlide } from './renderer/SlideRenderer';
export type { SlideHandle, SlideRendererOptions } from './renderer/SlideRenderer';
export { DEFAULT_EMBEDDED_FONT_LIMITS } from './renderer/EmbeddedFontLoader';
export type { EmbeddedFontLimits } from './renderer/EmbeddedFontLoader';
export type { FontFaceConfig } from './renderer/ConfiguredFontLoader';
export type { PdfjsOptions, PdfjsConfig } from './utils/pdfRenderer';

// Model types
export type { SlideData, SlideNode } from './model/Slide';
export type { ThemeData } from './model/Theme';
export type {
  BaseNodeData,
  Position,
  Size,
  NodeType,
  PlaceholderInfo,
  HlinkAction,
} from './model/nodes/BaseNode';
export type {
  ShapeNodeData,
  TextBody,
  TextParagraph,
  TextRun,
  LineEndInfo,
  TextBoxBounds,
} from './model/nodes/ShapeNode';
export type { MathFormula, MathNode, MathRowNode } from './model/nodes/MathNode';
export type { PicNodeData, CropRect } from './model/nodes/PicNode';
export type {
  Shape3DProperties,
  Scene3DProperties,
  Shape3DFormatProperties,
  Shape3DBevelProperties,
  Shape3DColorObservation,
  Shape3DRotation,
  Shape3DParseIssue,
} from './model/nodes/Shape3D';
export type { TableNodeData, TableCell, TableRow } from './model/nodes/TableNode';
export type { GroupNodeData } from './model/nodes/GroupNode';
export type { ChartNodeData } from './model/nodes/ChartNode';
export type { PptxFiles } from './parser/ZipParser';
