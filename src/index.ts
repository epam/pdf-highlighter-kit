import { PDFHighlightViewer } from './PDFHighlightViewer.js';

export { PDFHighlightViewer } from './PDFHighlightViewer.js';
export { RotationDirection, ZoomMode } from './types.js';

export type { PDFHighlightViewer as IPDFHighlightViewer } from './api.js';

export type {
  AccessibilityFeatures,
  AnalysisResult,
  BBox,
  BBoxOrigin,
  BoundingBox,
  EventSystem,
  HeavyTask,
  HighlightAnalytics,
  HighlightClickEvent,
  HighlightHoverEvent,
  HighlightLabelStyle,
  HighlightSelectEvent,
  HighlightStyle,
  InputHighlightData,
  InteractionIntent,
  InteractionMode,
  LoadPDFOptions,
  MemoryMetrics,
  Page,
  PageDisplayRotationClockwise,
  PageRotationDegrees,
  PageChangeEvent,
  PDFSource,
  PerformanceMetrics,
  PerformanceWarningEvent,
  Priority,
  RenderCompleteEvent,
  RenderingQueue,
  Segment,
  SelectionCopyEvent,
  SelectionHighlightEvent,
  SelectionState,
  SelectionWithMetadata,
  TextContent,
  TextItem,
  TextRange,
  TextSelectionEvent,
  ThumbnailOptions,
  UserAction,
  ViewerOptions,
  Viewport,
  ZoomChangeEvent,
  ZoomValue,
} from './types.js';

export { UnifiedInteractionHandler } from './core/interaction-handler.js';
export { PDFEngine } from './core/pdf-engine.js';
export {
  MemoryManager,
  PerformanceOptimizer,
  RenderOptimizer,
  RTree,
  WorkerTaskManager,
} from './core/performance-optimizer.js';
export { TextSegmentation } from './core/text-segmentation.js';
export { UnifiedLayerBuilder } from './core/unified-layer-builder.js';
export type { TextLayerViewport } from './core/unified-layer-builder.js';
export { ViewportManager } from './core/viewport-manager.js';

export {
  clockwiseToCcw,
  displayRotationToClockwise,
  rotateBoundingBoxForCcwRotation,
  rotatePointCcw,
} from './utils/rotate-bbox.js';
export {
  normalizePdfRotationDegrees,
  PDF_ROTATION_FULL_CIRCLE_DEGREES,
  sumPdfIntrinsicAndUserRotation,
} from './utils/pdf-rotation-math.js';
export {
  b64toArrayBuffer,
  b64toBlob,
  blobToArrayBuffer,
  createPDFDataURL,
  detectPDFSourceType,
  extractPDFMetadata,
  normalizePDFSource,
  processBase64InChunks,
  validateBase64PDF,
} from './utils/pdf-utils.js';
export type { PDFSourceType } from './utils/pdf-utils.js';

export { configurePDFViewer, getConfig, resetConfig } from './config.js';
export type { PDFViewerConfig } from './config.js';

export { getWorkerSource, isWorkerReady, setupWorker } from './utils/worker-loader-simple.js';

export default PDFHighlightViewer;
