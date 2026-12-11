import { PDFHighlightViewer as IPDFHighlightViewer } from './api.js';
import {
  PDFSource,
  ViewerOptions,
  LoadPDFOptions,
  BBoxOrigin,
  BBox,
  BBoxDimensions,
  BoundingBox,
  TextRange,
  SelectionWithMetadata,
  PerformanceMetrics,
  HighlightAnalytics,
  AccessibilityFeatures,
  InteractionMode,
  InputHighlightData,
  HighlightsIndex,
  HighlightStyle,
  HighlightLabelStyle,
  ZoomValue,
  ZoomMode,
  ThumbnailOptions,
  PageRotationDegrees,
  RotationDirection,
} from './types.js';
import { PDFEngine } from './core/pdf-engine.js';
import { ViewportManager } from './core/viewport-manager.js';
import { UnifiedLayerBuilder, TextLayerViewport } from './core/unified-layer-builder.js';
import { UnifiedInteractionHandler, InteractionCallbacks } from './core/interaction-handler.js';
import { PerformanceOptimizer } from './core/performance-optimizer.js';
import { buildHighlightsIndex } from './utils/highlight-adapter.js';
import {
  applyHighlightVisualStyle,
  getHighlightBaseOpacity,
  getHighlightHoverOpacity,
  resolveHighlightStyle,
} from './utils/highlight-style.js';
import {
  appendLabelIcon,
  applyBaseOutlineStyle,
  applyLabelOutlineStyle,
  applyLabelStyle,
  scaleLabelStyle,
} from './utils/label-style.js';
import {
  clockwiseToCcw,
  displayRotationToClockwise,
  rotateBoundingBoxForCcwRotation,
} from './utils/rotate-bbox.js';
import { sumPdfIntrinsicAndUserRotation } from './utils/pdf-rotation-math.js';

const CONTAINER_PADDING = 40;
const ZOOM_STEP = 1.2;
/** Trailing debounce for re-fitting the page while the container is being resized. */
const FIT_ZOOM_RESIZE_DEBOUNCE_MS = 100;
/** Scale differences below this are treated as unchanged, so a re-fit does not re-render for nothing. */
const FIT_ZOOM_EPSILON = 0.001;
type FitZoomMode = ZoomMode.AUTO | ZoomMode.PAGE_FIT;
type EventCallback = (data?: unknown) => void;

export class PDFHighlightViewer implements IPDFHighlightViewer {
  private pdfEngine: PDFEngine;
  private viewportManager: ViewportManager;
  private layerBuilder: UnifiedLayerBuilder;
  private interactionHandler: UnifiedInteractionHandler;
  private performanceOptimizer: PerformanceOptimizer;

  private container: HTMLElement | null = null;
  private pdfContainer: HTMLElement | null = null;
  private pageContainers = new Map<number, HTMLElement>();

  private options: ViewerOptions;
  private highlightsIndex: HighlightsIndex = {
    highlights: [],
    byId: new Map(),
    pages: {},
    occurrences: [],
  };
  private currentPage = 1;
  private currentScale = 1.5;
  /* Keep one PDF-space anchor across zooms, including rounded/clamped scroll positions. */
  private zoomAnchor: {
    pageNumber: number;
    pageY: number;
    viewportY: number;
    scrollTop: number;
  } | null = null;
  private zoomLayoutPending = false;
  /* Fit mode the reader selected, kept so the scale follows container resizes; `null` = fixed scale. */
  private fitZoomMode: FitZoomMode | null = null;
  /* Incremented by every zoom request, so a fit computed for an outdated request is dropped. */
  private zoomRequestId = 0;
  private resizeObserver: ResizeObserver | null = null;
  private fitResizeTimer: ReturnType<typeof setTimeout> | null = null;
  /* Border-box size, which a vertical scrollbar appearing or disappearing does not change. */
  private lastContainerSize: { width: number; height: number } | null = null;
  private layoutVersion = 0;
  private totalPages = 0;
  /** Actual number of pages in the loaded PDF (1..documentNumPages). */
  private documentNumPages = 0;
  /** When set, only these physical page numbers are shown; null = all pages. */
  private selectedPages: number[] | null = null;
  private selectedTermId: string | null = null;
  private isInitialized = false;

  private navIndex = -1;

  private pageDimensions = new Map<number, { width: number; height: number }>();
  /** Intrinsic page size in normalized units (PDF default viewport at currentScale / scale). */
  private intrinsicPageNormalized = new Map<number, { width: number; height: number }>();
  /** Extra clockwise rotation per page on top of PDF `/Rotate`. */
  private pageDisplayRotations = new Map<number, PageRotationDegrees>();
  private defaultPageHeight = 800;

  private eventListeners: { event: string; callback: EventCallback }[] = [];
  private scrollListener: (() => void) | null = null;
  private analytics: HighlightAnalytics = {
    totalHighlights: 0,
    mostViewedPages: [],
    interactionHeatmap: {},
    averageTimePerPage: 0,
  };

  constructor() {
    this.options = {
      enableTextSelection: false,
      enableVirtualScrolling: true,
      bufferPages: 2,
      maxCachedPages: 10,
      interactionMode: 'hybrid',
      performanceMode: false,
      accessibility: true,
      bboxOrigin: 'bottom-right',
    };
    this.pdfEngine = new PDFEngine(this.options);
    this.viewportManager = new ViewportManager(
      this.options.bufferPages,
      this.options.maxCachedPages
    );
    this.layerBuilder = new UnifiedLayerBuilder();
    this.performanceOptimizer = new PerformanceOptimizer({
      maxCacheSize: this.options.maxCachedPages ? this.options.maxCachedPages * 10 : 100,
      frameBudget: this.options.performanceMode ? 8 : 16,
    });

    // Setup interaction callbacks
    const interactionCallbacks: InteractionCallbacks = {
      onHighlightHover: (event) => this.emit('highlightHover', event),
      onHighlightBlur: (termId) => this.emit('highlightBlur', termId),
      onHighlightClick: (event) => this.emit('highlightClick', event),
      onTextSelected: (event) => this.emit('textSelected', event),
      onSelectionChanged: (selection) => this.emit('selectionChanged', selection),
      onInteractionModeChanged: (mode) => this.emit('interactionModeChanged', mode),
    };

    this.interactionHandler = new UnifiedInteractionHandler(interactionCallbacks);
  }

  // =============================================================================
  // Initialization
  // =============================================================================

  async init(container: HTMLElement, options?: ViewerOptions): Promise<void> {
    if (this.isInitialized) {
      throw new Error('Viewer is already initialized');
    }

    // Merge options
    this.options = { ...this.options, ...options };
    this.pdfEngine.setOutputScaleOptions({
      maxPixelRatio: this.options.maxPixelRatio,
      maxCanvasPixels: this.options.maxCanvasPixels,
    });

    // Store container reference
    this.container = container;

    // Setup container
    this.setupContainer();

    // Load CSS
    this.loadCSS();

    // Initialize interaction handler
    this.interactionHandler.init(this.container);

    // Setup scroll handling
    this.setupScrollHandling();

    // Keep fit zoom modes in sync with the container size
    this.setupResizeHandling();

    // Initialize accessibility if enabled
    if (this.options.accessibility) {
      this.setupAccessibility();
    }

    this.syncPageDisplayRotationsFromOptions();

    this.isInitialized = true;
    this.emit('initialized');
  }

  private syncPageDisplayRotationsFromOptions(): void {
    this.pageDisplayRotations.clear();
    const raw = this.options.pageDisplayRotations;
    if (!raw) return;
    for (const [key, value] of Object.entries(raw)) {
      const n = Number(key);
      if (Number.isInteger(n) && n >= 1) {
        this.pageDisplayRotations.set(n, value);
      }
    }
  }

  /**
   * Setup container with proper structure and styling
   */
  private setupContainer(): void {
    if (!this.container) return;

    // Add viewer class
    this.container.className = (this.container.className + ' pdf-highlight-viewer').trim();

    // Create PDF container
    this.pdfContainer = document.createElement('div');
    this.pdfContainer.className = 'pdf-container';
    this.container.appendChild(this.pdfContainer);

    // Setup container styles
    this.container.style.position = 'relative';
    this.container.style.overflow = 'auto';
    /*
     * This viewer restores its own reading position during zoom. Native scroll
     * anchoring can apply another adjustment after async canvas/text rendering,
     * shifting the viewport and making the next zoom capture the wrong anchor.
     */
    this.container.style.overflowAnchor = 'none';
  }

  /**
   * Load CSS dynamically
   */
  private loadCSS(): void {
    // Check if CSS is already loaded
    if (document.getElementById('pdf-highlight-viewer-styles')) {
      return;
    }

    const style = document.createElement('style');
    style.id = 'pdf-highlight-viewer-styles';
    style.textContent = `
      .pdf-highlight-viewer {
        position: relative;
        width: 100%;
        height: 100%;
        overflow: auto;
        background: var(--phk-bg, var(--bg-layer-base, #f5f7fa));
      }
      
      .pdf-container {
        position: relative;
        margin: 0 auto;
        padding: 20px;
      }
      
      .pdf-page-container {
        position: relative;
        margin: 0 auto 20px;
        box-shadow: 0 2px 8px var(--phk-shadow, var(--shadow-sm-2, #2764d90f));
        background: white;
        border-radius: 4px;
      }
      
      .pdf-canvas {
        position: relative;
        z-index: 1;
        display: block;
        width: 100%;
        height: auto;
        user-select: none;
      }
      
      .unified-layer {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 2;
        pointer-events: none;
      }
      
      .highlight-wrapper {
        position: absolute;
        pointer-events: all;
        cursor: pointer;
        transition: opacity 0.2s ease;
      }
      
      .highlight-wrapper:hover {
        opacity: 0.8;
      }
      
      .highlight-background {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: -1;
        border-radius: 2px;
        opacity: 0.3;
      }
      
      /* Text segment styling */
      .text-segment {
        position: relative;
        z-index: 1;
        color: var(--phk-text, var(--text-primary, #161b2d));
        font-family: inherit;
        white-space: pre;
      }
      
      .text-segment.selectable {
        user-select: text;
      }
      
      /* Loading states */
      .pdf-page-container.loading {
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--phk-text-secondary, var(--text-secondary, #57647a));
      }

      .pdf-page-container.loading::after {
        content: "Loading page...";
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        font-size: 12px;
        color: var(--phk-text-tertiary, var(--text-tertiary, #848e9c));
        background: var(--phk-bg-raised, var(--bg-layer-raised, #fcfcfc));
        padding: 4px 8px;
        border-radius: 4px;
        pointer-events: none;
        z-index: 10;
      }
      
      .highlight-label {
        max-width: 150px;
        white-space: normal;
        word-break: break-word;
        flex-shrink: 1;
      }
    `;
    document.head.appendChild(style);
  }

  /**
   * Setup scroll handling for virtual viewport management
   */
  private setupScrollHandling(): void {
    if (!this.container) return;

    let scrollTimeout: number;
    let isScrolling = false;

    this.scrollListener = () => {
      if (!isScrolling) {
        isScrolling = true;
        this.container?.classList.add('scrolling');
      }

      clearTimeout(scrollTimeout);
      scrollTimeout = window.setTimeout(() => {
        isScrolling = false;
        this.container?.classList.remove('scrolling');
        this.handleScroll();
      }, 50); // Reduced debounce time for better responsiveness
    };

    this.container.addEventListener('scroll', this.scrollListener);
  }

  /** Use actual page bounds: average heights drift for mixed-size documents. */
  private getViewportPages(): { visiblePages: number[]; currentPage: number } {
    const visiblePages: number[] = [];
    let currentPage = this.currentPage;
    let largestVisibleHeight = 0;
    if (!this.container) return { visiblePages, currentPage };

    const top = this.container.scrollTop;
    const bottom = top + this.container.clientHeight;
    for (const [pageNumber, element] of this.pageContainers) {
      const pageTop = this.getPageScrollTop(pageNumber);
      const visibleHeight =
        Math.min(bottom, pageTop + element.offsetHeight) - Math.max(top, pageTop);
      if (visibleHeight <= 0) continue;
      visiblePages.push(pageNumber);
      /* A small tail of the preceding page must not replace the cited page. */
      if (visibleHeight > largestVisibleHeight) {
        largestVisibleHeight = visibleHeight;
        currentPage = pageNumber;
      }
    }
    return { visiblePages, currentPage };
  }

  private getPageScrollTop(pageNumber: number): number {
    const el = this.pageContainers.get(pageNumber);
    if (el) return el.offsetTop;
    return this.viewportManager.getScrollPositionForPage(pageNumber);
  }

  /**
   * Handle scroll events for virtual viewport management
   */
  private handleScroll(): void {
    if (!this.container || this.zoomLayoutPending) return;

    const { visiblePages, currentPage } = this.getViewportPages();
    const bufferPages = this.viewportManager.getBufferPages(visiblePages, 1);

    // 1. RENDER VISIBLE PAGES IMMEDIATELY - No delays, no complex logic
    visiblePages.forEach((pageNumber) => {
      const pageContainer = this.pageContainers.get(pageNumber);
      if (pageContainer && !pageContainer.classList.contains('rendered')) {
        // Render immediately for visible pages
        this.renderPage(pageNumber).catch((error) => {
          console.error(`Failed to render visible page ${pageNumber}:`, error);
        });
      }
    });

    // 2. RENDER BUFFER PAGES WITH SMALL DELAY
    setTimeout(() => {
      if (this.zoomLayoutPending) return;
      bufferPages.forEach((pageNumber) => {
        const pageContainer = this.pageContainers.get(pageNumber);
        if (pageContainer && !pageContainer.classList.contains('rendered')) {
          this.renderPage(pageNumber).catch((error) => {
            console.error(`Failed to render buffer page ${pageNumber}:`, error);
          });
        }
      });
    }, 100);

    // 3. UNLOAD DISTANT PAGES (simple logic)
    const allRelevantPages = new Set([...visiblePages, ...bufferPages]);
    this.pageContainers.forEach((pageContainer, pageNumber) => {
      if (
        !allRelevantPages.has(pageNumber) &&
        (pageContainer.classList.contains('rendered') ||
          pageContainer.querySelector(':scope > .pdf-zoom-preview'))
      ) {
        const distance = Math.min(...visiblePages.map((vp) => Math.abs(pageNumber - vp)));
        if (distance > 5) {
          // Only unload if really far
          pageContainer.innerHTML = '';
          pageContainer.classList.remove('rendered');
          this.setPagePlaceholderSize(pageContainer, pageNumber);
        }
      }
    });

    // Update current page
    if (visiblePages.length > 0) {
      this.updateCurrentPage(currentPage);
    }
  }

  /**
   * Record `pageNumber` as the current page and emit `pageChanged` when it differs
   */
  private updateCurrentPage(pageNumber: number): void {
    if (pageNumber === this.currentPage) return;
    const previousPage = this.currentPage;
    this.currentPage = pageNumber;
    this.emit('pageChanged', {
      currentPage: pageNumber,
      previousPage,
      totalPages: this.totalPages,
    });
  }

  /**
   * Set placeholder size for a page container using real PDF dimensions
   */
  private setPagePlaceholderSize(pageContainer: HTMLElement, pageNumber: number): void {
    const dimensions = this.pageDimensions.get(pageNumber);
    if (dimensions) {
      pageContainer.style.height = `${dimensions.height}px`;
      pageContainer.style.width = `${dimensions.width}px`;
    } else {
      // Fallback to default height
      pageContainer.style.height = `${this.defaultPageHeight}px`;
    }
  }

  private getUserClockwiseRotation(pageNumber: number): PageRotationDegrees {
    return this.pageDisplayRotations.get(pageNumber) ?? 0;
  }

  private effectiveViewportRotationDegrees(
    intrinsicRotateDegrees: number,
    pageNumber: number
  ): number {
    return sumPdfIntrinsicAndUserRotation(
      intrinsicRotateDegrees,
      this.getUserClockwiseRotation(pageNumber)
    );
  }

  /**
   * Get and cache display page dimensions (rotated viewport pixels at currentScale)
   * and intrinsic normalized size for highlight mapping.
   */
  private async getPageDimensions(pageNumber: number): Promise<{ width: number; height: number }> {
    const cachedDisplay = this.pageDimensions.get(pageNumber);
    const cachedIntrinsic = this.intrinsicPageNormalized.get(pageNumber);
    if (cachedDisplay && cachedIntrinsic) {
      return cachedDisplay;
    }

    const pdfPage = await this.pdfEngine.getPage(pageNumber);
    const intrinsicVp = pdfPage.getViewport({ scale: this.currentScale });
    const scale = this.currentScale > 0 ? this.currentScale : 1;
    this.intrinsicPageNormalized.set(pageNumber, {
      width: intrinsicVp.width / scale,
      height: intrinsicVp.height / scale,
    });

    const effectiveRotation = this.effectiveViewportRotationDegrees(pdfPage.rotate, pageNumber);
    const displayVp = pdfPage.getViewport({
      scale: this.currentScale,
      rotation: effectiveRotation,
    });

    const dimensions = {
      width: displayVp.width,
      height: displayVp.height,
    };
    this.pageDimensions.set(pageNumber, dimensions);
    return dimensions;
  }

  /**
   * Setup accessibility features
   */
  private setupAccessibility(): void {
    if (!this.container) return;

    // Add ARIA attributes
    this.container.setAttribute('role', 'application');
    this.container.setAttribute('aria-label', 'PDF Highlight Viewer');
    this.container.setAttribute('tabindex', '0');

    // Add keyboard navigation
    this.container.addEventListener('keydown', this.handleKeyboardNavigation.bind(this));
  }

  /**
   * Handle keyboard navigation
   */
  private handleKeyboardNavigation(event: KeyboardEvent): void {
    const displayed = this.getDisplayedPageList();
    if (displayed.length === 0) return;

    const currentIdx = displayed.indexOf(this.currentPage);
    const idx = currentIdx >= 0 ? currentIdx : 0;

    switch (event.key) {
      case 'PageDown':
      case 'ArrowDown':
        if (idx < displayed.length - 1) this.setPage(displayed[idx + 1]);
        event.preventDefault();
        break;
      case 'PageUp':
      case 'ArrowUp':
        if (idx > 0) this.setPage(displayed[idx - 1]);
        event.preventDefault();
        break;
      case 'Home':
        this.setPage(displayed[0]);
        event.preventDefault();
        break;
      case 'End':
        this.setPage(displayed[displayed.length - 1]);
        event.preventDefault();
        break;
      case '+':
      case '=':
        this.setZoom(this.currentScale * ZOOM_STEP);
        event.preventDefault();
        break;
      case '-':
        this.setZoom(this.currentScale / ZOOM_STEP);
        event.preventDefault();
        break;
    }
  }

  // =============================================================================
  // PDF Management
  // =============================================================================

  async loadPDF(source: PDFSource, options?: LoadPDFOptions): Promise<void> {
    if (!this.isInitialized) {
      throw new Error('Viewer must be initialized before loading PDF');
    }

    this.zoomAnchor = null;
    this.zoomLayoutPending = false;
    this.layoutVersion++;

    try {
      await this.pdfEngine.loadDocument(source);

      const docInfo = this.pdfEngine.getDocumentInfo();
      this.documentNumPages = docInfo.numPages;

      this.syncPageDisplayRotationsFromOptions();

      const rawSelected = options?.selectedPages ?? this.options.selectedPages;
      const selectedPages = this.normalizeSelectedPages(rawSelected, this.documentNumPages);

      this.selectedPages = selectedPages;
      this.totalPages = selectedPages !== null ? selectedPages.length : this.documentNumPages;

      this.viewportManager.setSelectedPages(selectedPages);
      this.viewportManager.setTotalPages(this.totalPages);

      await this.createPageContainers();

      const displayed = this.getDisplayedPageList();
      this.currentPage = displayed.length > 0 ? displayed[0] : 1;

      await this.loadInitialPages();

      if (this.options.enableVirtualScrolling === false) {
        await this.renderAllPagesBatched(2);
      }

      this.emit('pdfLoaded', { totalPages: this.totalPages });
    } catch (error) {
      this.emit('error', { type: 'pdf-load-error', error });
      throw error;
    }
  }

  /**
   * Normalize selectedPages: filter to 1..numPages, dedupe, sort. Empty result => null (show all).
   */
  private normalizeSelectedPages(
    raw: number[] | undefined | null,
    numPages: number
  ): number[] | null {
    if (!raw || raw.length === 0) return null;
    const set = new Set<number>();
    for (const p of raw) {
      if (Number.isInteger(p) && p >= 1 && p <= numPages) set.add(p);
    }
    if (set.size === 0) return null;
    return Array.from(set).sort((a, b) => a - b);
  }

  /** List of physical page numbers to display (either selectedPages or 1..documentNumPages). */
  private getDisplayedPageList(): number[] {
    if (this.selectedPages !== null && this.selectedPages.length > 0) {
      return this.selectedPages;
    }
    const list: number[] = [];
    for (let i = 1; i <= this.documentNumPages; i++) {
      list.push(i);
    }
    return list;
  }

  /**
   * Create DOM containers for displayed pages only (selectedPages or all)
   */
  private async createPageContainers(): Promise<void> {
    if (!this.pdfContainer) return;

    this.pdfContainer.innerHTML = '';
    this.pageContainers.clear();

    const displayed = this.getDisplayedPageList();
    if (displayed.length === 0) return;

    const firstPageDimensions = await this.getPageDimensions(displayed[0]);
    const avgPageHeight = firstPageDimensions.height;

    for (const pageNumber of displayed) {
      const pageContainer = document.createElement('div');
      pageContainer.className = 'pdf-page-container';
      pageContainer.setAttribute('data-page-number', pageNumber.toString());
      pageContainer.style.marginBottom = '20px';
      pageContainer.style.position = 'relative';

      const dimensions = await this.getPageDimensions(pageNumber);
      pageContainer.style.height = `${dimensions.height}px`;
      pageContainer.style.width = `${dimensions.width}px`;

      this.pdfContainer.appendChild(pageContainer);
      this.pageContainers.set(pageNumber, pageContainer);
    }

    this.viewportManager.updateDimensions(this.container?.clientHeight || 600, avgPageHeight);
  }

  /**
   * Load initial pages (simple and reliable)
   */
  private async loadInitialPages(): Promise<void> {
    if (!this.container) return;

    const visiblePages = this.viewportManager.getVisiblePages(0, this.container.clientHeight);
    const firstPage = this.getDisplayedPageList()[0];
    if (firstPage === undefined) return;

    try {
      await this.renderPage(firstPage);
    } catch (error) {
      console.error('Failed to load initial page:', error);
    }

    setTimeout(() => {
      visiblePages
        .filter((page) => page !== firstPage)
        .forEach((pageNumber) => {
          this.renderPage(pageNumber).catch((error) => {
            console.error(`Failed to load initial page ${pageNumber}:`, error);
          });
        });
    }, 100);
  }

  private async renderAllPagesBatched(batchSize = 2): Promise<void> {
    const displayed = this.getDisplayedPageList();
    for (let i = 0; i < displayed.length; i += batchSize) {
      const batch: Promise<void>[] = [];
      for (let j = i; j < i + batchSize && j < displayed.length; j++) {
        const pageNumber = displayed[j];
        const pageContainer = this.pageContainers.get(pageNumber);
        if (pageContainer && !pageContainer.classList.contains('rendered')) {
          batch.push(
            this.renderPage(pageNumber).catch((error) => {
              console.error(`Failed to render page ${pageNumber}:`, error);
            })
          );
        }
      }
      await Promise.all(batch);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  /**
   * Render a specific page
   */
  private async renderPage(pageNumber: number): Promise<void> {
    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer || this.zoomLayoutPending) return;
    const layoutVersion = this.layoutVersion;
    const renderScale = this.currentScale;

    // Check if already rendered
    if (pageContainer.classList.contains('rendered')) {
      return;
    }

    try {
      // Keep the previous raster visible without a loading overlay during zoom.
      if (!pageContainer.querySelector('canvas')) pageContainer.classList.add('loading');

      const pdfPage = await this.pdfEngine.getPage(pageNumber);
      if (layoutVersion !== this.layoutVersion) return;
      const effectiveRotation = this.effectiveViewportRotationDegrees(pdfPage.rotate, pageNumber);

      // Render PDF canvas
      const canvas = await this.pdfEngine.renderPage(
        pageNumber,
        renderScale,
        undefined,
        effectiveRotation
      );

      if (layoutVersion !== this.layoutVersion) return;

      // Replace the old image only once the new raster is ready.
      pageContainer.innerHTML = '';
      pageContainer.appendChild(canvas);
      const pageSize = this.getPageCssSize(pageNumber, canvas);
      pageContainer.style.height = `${pageSize.height}px`;
      pageContainer.style.width = `${pageSize.width}px`;
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.display = 'block';
      pageContainer.style.position = 'relative';

      // Add text layer for selection (must be added before highlights)
      await this.addTextLayerToPage(pageNumber);

      // Add simple highlight overlays
      await this.addHighlightsToPage(pageNumber, pageSize.width, pageSize.height);

      if (layoutVersion !== this.layoutVersion) return;

      // Mark as rendered and remove loading state
      pageContainer.classList.add('rendered');
      pageContainer.classList.remove('loading');

      this.emit('renderComplete', {
        pageNumber,
        renderTime: 0,
        highlightCount: this.getHighlightCountForPage(pageNumber),
      });
    } catch (error) {
      pageContainer.classList.remove('loading');
      console.error(`Failed to render page ${pageNumber}:`, error);
      this.emit('renderError', { pageNumber, error });
    }
  }

  preloadPages(pageNumbers: number[]): Promise<void> {
    return Promise.all(pageNumbers.map((pageNumber) => this.renderPage(pageNumber))).then(() => {
      return;
    });
  }

  /** Keep an explicit navigation target at its current viewport position during zoom. */
  private rememberNavigationAnchor(pageNumber: number, pageY = 0): void {
    if (!this.container) return;
    const scrollTop = this.container.scrollTop;
    this.zoomAnchor = {
      pageNumber,
      pageY,
      viewportY: this.getPageScrollTop(pageNumber) + pageY * this.currentScale - scrollTop,
      scrollTop,
    };
  }

  setPage(pageNumber: number): void {
    const displayed = this.getDisplayedPageList();
    if (!displayed.includes(pageNumber)) return;
    this.zoomAnchor = null;

    if (this.container) {
      this.container.scrollTop = this.getPageScrollTop(pageNumber);
      this.rememberNavigationAnchor(pageNumber);
    }
    /*
     * Update the current page synchronously rather than waiting for the scroll
     * event: a zoom re-render started before that event fires restores the
     * scroll position from `currentPage`, and would otherwise return to the
     * previous page.
     */
    this.updateCurrentPage(pageNumber);
  }

  getZoom(): number {
    return this.currentScale;
  }

  setZoom(value: ZoomValue): void {
    if (value === ZoomMode.AUTO || value === ZoomMode.PAGE_FIT) {
      this.fitZoomMode = value;
      this.cancelFitResize();
      this.lastContainerSize = this.readContainerSize();
      void this.applyFitZoom(value, false);
    } else {
      this.setFixedZoom(value);
    }
  }

  /** Leaves any fit mode and applies a fixed scale. */
  private setFixedZoom(scale: number): void {
    this.fitZoomMode = null;
    this.zoomRequestId++;
    this.cancelFitResize();
    this.applyZoom(scale);
  }

  private applyZoom(scale: number): void {
    const previousScale = this.currentScale;
    this.currentScale = this.clampScale(scale);

    // Re-render visible pages with new scale
    void this.reRenderVisiblePages(previousScale);

    this.emit('zoomChanged', { scale: this.currentScale, previousScale });
  }

  /**
   * Applies the scale of a fit mode. With `skipIfUnchanged`, a scale equal to
   * the current one is not re-applied, so a resize that keeps the fit does not
   * re-render the pages.
   */
  private async applyFitZoom(mode: FitZoomMode, skipIfUnchanged: boolean): Promise<void> {
    const requestId = ++this.zoomRequestId;
    const scales = await this.computeFitScales();
    if (requestId !== this.zoomRequestId || this.fitZoomMode !== mode) return;
    const scale = mode === ZoomMode.AUTO ? scales.scaleX : Math.min(scales.scaleX, scales.scaleY);
    if (!Number.isFinite(scale) || scale <= 0) return;
    if (
      skipIfUnchanged &&
      Math.abs(this.clampScale(scale) - this.currentScale) < FIT_ZOOM_EPSILON
    ) {
      return;
    }
    this.applyZoom(scale);
  }

  private clampScale(scale: number): number {
    return Math.max(0.5, Math.min(5.0, scale));
  }

  private setupResizeHandling(): void {
    if (!this.container || typeof ResizeObserver === 'undefined') return;
    this.lastContainerSize = this.readContainerSize();
    this.resizeObserver = new ResizeObserver(() => this.handleContainerResize());
    this.resizeObserver.observe(this.container);
  }

  private readContainerSize(): { width: number; height: number } | null {
    if (!this.container) return null;
    return { width: this.container.offsetWidth, height: this.container.offsetHeight };
  }

  /** Re-fits the page, debounced, when the container size that the active fit mode depends on changes. */
  private handleContainerResize(): void {
    const size = this.readContainerSize();
    const previous = this.lastContainerSize;
    this.lastContainerSize = size;
    const mode = this.fitZoomMode;
    // A hidden (zero-size) container has nothing to fit; the next visible size re-fits.
    if (!mode || !size || size.width === 0 || size.height === 0) return;
    const hasWidthChanged = previous?.width !== size.width;
    const hasHeightChanged = previous?.height !== size.height;
    // Auto fits the width only; page fit depends on both dimensions.
    if (!hasWidthChanged && !(mode === ZoomMode.PAGE_FIT && hasHeightChanged)) return;
    this.cancelFitResize();
    this.fitResizeTimer = setTimeout(() => {
      this.fitResizeTimer = null;
      if (this.fitZoomMode === mode) void this.applyFitZoom(mode, true);
    }, FIT_ZOOM_RESIZE_DEBOUNCE_MS);
  }

  private cancelFitResize(): void {
    if (this.fitResizeTimer !== null) {
      clearTimeout(this.fitResizeTimer);
      this.fitResizeTimer = null;
    }
  }

  private async computeFitScales(): Promise<{ scaleX: number; scaleY: number }> {
    if (!this.container) {
      return { scaleX: 1, scaleY: 1 };
    }
    const pageNum = this.currentPage || 1;
    const page = await this.pdfEngine.getPage(pageNum);
    const effectiveRotation = this.effectiveViewportRotationDegrees(page.rotate, pageNum);
    const viewport = page.getViewport({ scale: 1, rotation: effectiveRotation });
    const scaleX = (this.container.clientWidth - CONTAINER_PADDING) / viewport.width;
    const scaleY = (this.container.clientHeight - CONTAINER_PADDING) / viewport.height;
    return { scaleX, scaleY };
  }

  zoomIn(): void {
    this.setFixedZoom(this.currentScale * ZOOM_STEP);
  }

  zoomOut(): void {
    this.setFixedZoom(this.currentScale / ZOOM_STEP);
  }

  resetZoom(): void {
    this.setFixedZoom(1.5);
  }

  getCurrentPage(): number {
    return this.currentPage;
  }

  getTotalPages(): number {
    return this.totalPages;
  }

  setPageDisplayRotation(
    pageNumber: number,
    degrees: PageRotationDegrees,
    direction: RotationDirection = RotationDirection.Clockwise
  ): void {
    if (degrees === 0) {
      this.pageDisplayRotations.delete(pageNumber);
      if (this.options.pageDisplayRotations) {
        const next = { ...this.options.pageDisplayRotations };
        delete next[pageNumber];
        this.options.pageDisplayRotations = Object.keys(next).length > 0 ? next : undefined;
      }
    } else {
      const cw = displayRotationToClockwise(degrees, direction);
      this.pageDisplayRotations.set(pageNumber, cw);
      this.options.pageDisplayRotations = {
        ...(this.options.pageDisplayRotations ?? {}),
        [pageNumber]: cw,
      };
    }

    void this.reRenderVisiblePages();
    this.emit('pageRotationChanged', { pageNumber, degrees, direction });
  }

  getPageDisplayRotation(pageNumber: number): PageRotationDegrees {
    return this.pageDisplayRotations.get(pageNumber) ?? 0;
  }

  async getThumbnails(
    pageNumbers: number[],
    options?: ThumbnailOptions
  ): Promise<Map<number, HTMLCanvasElement>> {
    const viewportRotations: Record<number, number> = { ...(options?.viewportRotations ?? {}) };
    for (const n of pageNumbers) {
      if (viewportRotations[n] !== undefined) continue;
      const pdfPage = await this.pdfEngine.getPage(n);
      viewportRotations[n] = this.effectiveViewportRotationDegrees(pdfPage.rotate, n);
    }
    return this.pdfEngine.getThumbnails(pageNumbers, { ...options, viewportRotations });
  }

  async getThumbnailsDataUrl(
    pageNumbers: number[],
    options?: ThumbnailOptions
  ): Promise<Map<number, string>> {
    const canvases = await this.getThumbnails(pageNumbers, options);
    const format = options?.format ?? 'image/webp';
    const quality = options?.quality ?? 0.85;
    const result = new Map<number, string>();
    canvases.forEach((canvas, pageNumber) => {
      result.set(pageNumber, canvas.toDataURL(format, quality));
    });
    return result;
  }
  // =============================================================================
  // Text Selection Management
  // =============================================================================

  /**
   * Enable text selection functionality
   */
  enableTextSelection(): void {
    if (!this.options.enableTextSelection) {
      this.options.enableTextSelection = true;

      // Add text layers to all currently rendered pages
      this.pageContainers.forEach(async (pageContainer, pageNumber) => {
        if (pageContainer.classList.contains('rendered')) {
          await this.addTextLayerToPage(pageNumber);
        }
      });

      this.emit('textSelectionEnabled');
    }
  }

  /**
   * Disable text selection functionality
   */
  disableTextSelection(): void {
    if (this.options.enableTextSelection) {
      this.options.enableTextSelection = false;

      // Remove text layers from all pages
      this.pageContainers.forEach((pageContainer) => {
        const textLayer = pageContainer.querySelector('.text-layer');
        if (textLayer) {
          textLayer.remove();
        }
      });

      this.emit('textSelectionDisabled');
    }
  }

  /**
   * Toggle text selection functionality
   */
  toggleTextSelection(): boolean {
    if (this.options.enableTextSelection) {
      this.disableTextSelection();
      return false;
    } else {
      this.enableTextSelection();
      return true;
    }
  }

  /**
   * Check if text selection is currently enabled
   */
  isTextSelectionEnabled(): boolean {
    return this.options.enableTextSelection || false;
  }

  // =============================================================================
  // Highlight Management
  // =============================================================================

  loadHighlights(data: InputHighlightData[]): void {
    this.highlightsIndex = buildHighlightsIndex(data);
    this.navIndex = -1;

    this.updateAnalytics();

    // refresh rendered pages
    this.updateAllUnifiedLayers();

    this.buildAllSpatialIndices();

    this.emit('highlightsLoaded', { count: data.length });
  }

  addHighlight(highlight: InputHighlightData): void {
    const prev = this.highlightsIndex.byId.get(highlight.id);

    const affectedPages = new Set<number>();
    prev?.bboxes?.forEach((b) => affectedPages.add(b.page));
    highlight.bboxes.forEach((b) => affectedPages.add(b.page));

    const nextList = [...this.highlightsIndex.highlights];
    const idx = nextList.findIndex((h) => h.id === highlight.id);

    if (idx >= 0) nextList[idx] = highlight;
    else nextList.push(highlight);

    this.highlightsIndex = buildHighlightsIndex(nextList);
    this.navIndex = -1;

    this.updateAnalytics();

    // Refresh only affected pages
    for (const pageNumber of affectedPages) {
      this.refreshHighlightLayerForPage(pageNumber);
      void this.updatePageUnifiedLayer(pageNumber);
      this.buildSpatialIndexForPage(pageNumber);
    }

    this.emit('highlightAdded', { highlight, pages: Array.from(affectedPages) });
  }

  removeHighlight(termId: string): void {
    const prev = this.highlightsIndex.byId.get(termId);
    if (!prev) return;

    const affectedPages = new Set<number>();
    prev.bboxes.forEach((b) => affectedPages.add(b.page));

    const nextList = this.highlightsIndex.highlights.filter((h) => h.id !== termId);
    this.highlightsIndex = buildHighlightsIndex(nextList);
    this.navIndex = -1;

    // If removed highlight was selected — clear selection visuals
    if (this.selectedTermId === termId) {
      this.selectedTermId = null;
      this.clearSelectedTermHighlighting();
    }

    this.updateAnalytics();

    for (const pageNumber of affectedPages) {
      this.refreshHighlightLayerForPage(pageNumber);
      void this.updatePageUnifiedLayer(pageNumber);
      this.buildSpatialIndexForPage(pageNumber);
    }

    this.emit('highlightRemoved', { termId, pages: Array.from(affectedPages) });
  }

  updateHighlightStyle(
    termId: string,
    stylePatch: Partial<HighlightStyle>,
    labelStylePatch?: Partial<HighlightLabelStyle>
  ): void {
    const prev = this.highlightsIndex.byId.get(termId);
    if (!prev) return;

    const next: InputHighlightData = {
      ...prev,
      style: {
        ...(prev.style ?? {}),
        ...stylePatch,
      } as HighlightStyle,
      labelStyle: labelStylePatch
        ? {
            ...(prev.labelStyle ?? {}),
            ...labelStylePatch,
          }
        : prev.labelStyle,
    };

    const affectedPages = new Set<number>();
    prev.bboxes.forEach((b) => affectedPages.add(b.page));

    const nextList = [...this.highlightsIndex.highlights];
    const idx = nextList.findIndex((h) => h.id === termId);
    if (idx >= 0) nextList[idx] = next;

    this.highlightsIndex = buildHighlightsIndex(nextList);

    this.navIndex = -1;

    this.updateAnalytics();

    for (const pageNumber of affectedPages) {
      this.refreshHighlightLayerForPage(pageNumber);
      void this.updatePageUnifiedLayer(pageNumber);
      this.buildSpatialIndexForPage(pageNumber);
    }

    this.emit('styleUpdated', { termId, style: next.style, patch: stylePatch });
  }

  /**
   * Update unified layer for a specific page
   */
  private async updatePageUnifiedLayer(pageNumber: number): Promise<void> {
    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer) return;

    const pageData = this.pdfEngine.getPageData(pageNumber);
    if (!pageData?.textContent) return;

    const normalizedHighlights = this.highlightsIndex.highlights.map((highlight) => ({
      ...highlight,
      bboxes: highlight.bboxes.map((bbox) => {
        const normalized = this.normalizeBBoxForPage(
          bbox,
          bbox.page,
          highlight.bboxSourceDimensions,
          highlight.bboxOrigin
        );
        return {
          ...bbox,
          x1: normalized.x1,
          y1: normalized.y1,
          x2: normalized.x2,
          y2: normalized.y2,
        };
      }),
    }));

    let viewport: TextLayerViewport | undefined;
    try {
      const pdfPage = await this.pdfEngine.getPage(pageNumber);
      const effectiveRotation = this.effectiveViewportRotationDegrees(pdfPage.rotate, pageNumber);
      viewport = pdfPage.getViewport({
        scale: this.currentScale,
        rotation: effectiveRotation,
      });
    } catch {
      viewport = undefined;
    }

    this.layerBuilder.updateHighlights(
      pageContainer,
      normalizedHighlights,
      pageNumber,
      pageData.textContent,
      this.currentScale,
      viewport
    );
  }
  /**
   * Update all unified layers
   */
  private updateAllUnifiedLayers(): void {
    this.pageContainers.forEach((pageContainer, pageNumber) => {
      // Only update pages that are already rendered
      if (pageContainer.classList.contains('rendered')) {
        // Remove existing highlight layer first
        const existingHighlightLayer = pageContainer.querySelector('.highlight-layer');
        if (existingHighlightLayer) {
          existingHighlightLayer.remove();
        }

        // Re-add highlights to already rendered pages
        const canvas = pageContainer.querySelector('canvas');
        if (canvas) {
          const pageSize = this.getPageCssSize(pageNumber, canvas);
          this.addHighlightsToPage(pageNumber, pageSize.width, pageSize.height);
        }
      }
    });
  }

  /**
   * Re-render visible pages (e.g., after zoom change)
   */
  private async reRenderVisiblePages(previousScale?: number): Promise<void> {
    if (!this.container) return;

    const layoutVersion = ++this.layoutVersion;
    if (previousScale === undefined) {
      this.zoomAnchor = null;
    } else if (
      !this.zoomAnchor ||
      (!this.zoomLayoutPending &&
        Math.abs(this.container.scrollTop - this.zoomAnchor.scrollTop) > 1)
    ) {
      const pageNumber = this.getViewportPages().currentPage;
      const offset = this.container.scrollTop - this.getPageScrollTop(pageNumber);
      this.zoomAnchor = {
        pageNumber,
        pageY: Math.max(0, offset) / previousScale,
        viewportY: Math.max(0, -offset),
        scrollTop: this.container.scrollTop,
      };
    }
    const anchor = this.zoomAnchor;
    const pageToKeep = anchor?.pageNumber ?? this.getViewportPages().currentPage;
    const offsetToKeep = anchor ? anchor.pageY * this.currentScale - anchor.viewportY : 0;
    this.zoomLayoutPending = previousScale !== undefined;

    /* Keep mounted canvases alive. The engine invalidates them by scale/rotation;
     * clearing its canvas pool here would erase images still on screen. */
    this.pageDimensions.clear();
    this.intrinsicPageNormalized.clear();
    const nextDimensions = new Map<number, { width: number; height: number }>();
    let totalHeight = 0;
    let validDimensions = 0;

    /* Prepare asynchronously without mutating the visible document. */
    for (const [pageNumber, pageContainer] of this.pageContainers) {
      try {
        const dimensions = await this.getPageDimensions(pageNumber);
        if (layoutVersion !== this.layoutVersion) return;
        nextDimensions.set(pageNumber, dimensions);
        totalHeight += dimensions.height;
        validDimensions++;
      } catch {
        if (layoutVersion !== this.layoutVersion) return;
        nextDimensions.set(pageNumber, {
          width: parseFloat(pageContainer.style.width) || pageContainer.offsetWidth,
          height: this.defaultPageHeight,
        });
      }
    }

    /* Commit page geometry and scroll together, with no asynchronous gap. Keep a
     * scaled copy of the existing DOM until each replacement raster is ready. */
    for (const [pageNumber, pageContainer] of this.pageContainers) {
      const dimensions = nextDimensions.get(pageNumber)!;
      if (pageContainer.childElementCount > 0) {
        let preview = pageContainer.querySelector<HTMLElement>(':scope > .pdf-zoom-preview');
        if (!preview) {
          preview = document.createElement('div');
          preview.className = 'pdf-zoom-preview';
          preview.style.width = pageContainer.style.width;
          preview.style.height = pageContainer.style.height;
          preview.style.position = 'absolute';
          preview.style.inset = '0';
          preview.style.transformOrigin = '0 0';
          while (pageContainer.firstChild) preview.appendChild(pageContainer.firstChild);
          pageContainer.appendChild(preview);
        }
        const width = parseFloat(preview.style.width) || dimensions.width;
        const height = parseFloat(preview.style.height) || dimensions.height;
        preview.style.transform = `scale(${dimensions.width / width}, ${dimensions.height / height})`;
      }
      pageContainer.classList.remove('rendered', 'loading');
      pageContainer.style.height = `${dimensions.height}px`;
      pageContainer.style.width = `${dimensions.width}px`;
    }

    // Calculate new average page height and update viewport manager
    const avgPageHeight =
      validDimensions > 0 ? totalHeight / validDimensions : this.defaultPageHeight;
    this.viewportManager.updateDimensions(this.container?.clientHeight || 600, avgPageHeight);

    // Restore the reading position after all page containers have their new sizes.
    this.container.scrollTop = Math.max(0, this.getPageScrollTop(pageToKeep) + offsetToKeep);
    if (anchor) anchor.scrollTop = this.container.scrollTop;
    this.zoomLayoutPending = false;
    this.updateCurrentPage(pageToKeep);

    const { visiblePages: visiblePagesAfterRestore } = this.getViewportPages();

    // Render visible pages immediately
    for (const pageNumber of visiblePagesAfterRestore) {
      if (layoutVersion !== this.layoutVersion) return;
      try {
        await this.renderPage(pageNumber);
      } catch (error) {
        console.error(`Failed to re-render page ${pageNumber}:`, error);
      }
    }
  }

  // =============================================================================
  // Text Selection Implementation
  // =============================================================================

  textSelection = {
    enable: (): void => {
      this.interactionHandler.setInteractionMode('select');
    },

    disable: (): void => {
      this.interactionHandler.setInteractionMode('highlight');
    },

    getSelection: (): string => {
      const selection = window.getSelection();
      return selection ? selection.toString() : '';
    },

    getSelectionWithContext: (): SelectionWithMetadata | null => {
      return this.interactionHandler.getSelectionWithContext();
    },

    clearSelection: (): void => {
      this.interactionHandler.clearSelection();
    },

    selectText: (_range: TextRange): void => {
      // TODO: Implement programmatic text selection
    },

    copySelection: (format: 'plain' | 'formatted' | 'citation' = 'plain'): void => {
      const selection = this.textSelection.getSelection();
      if (selection) {
        navigator.clipboard.writeText(selection).catch(console.error);
        this.emit('selectionCopied', { text: selection, format });
      }
    },

    createHighlightFromSelection: (style?: HighlightStyle): InputHighlightData | null => {
      const selectionData = this.textSelection.getSelectionWithContext();
      if (!selectionData) return null;

      const id = `selection-${Date.now()}`;

      const highlight: InputHighlightData = {
        id,
        bboxes: [], // still TODO: compute bboxes from selection
        style,
        tooltipText: selectionData.text,
        metadata: {
          pages: selectionData.pages,
          context: selectionData.context,
          range: selectionData.range,
        },
      };

      this.addHighlight(highlight);

      this.emit('selectionHighlighted', { text: selectionData.text, termId: id });
      return highlight;
    },
  };

  // =============================================================================
  // Navigation
  // =============================================================================

  private getNavOccurrences(): {
    termId: string;
    pageNumber: number;
    occurrenceIndex: number;
    x1: number;
    y1: number;
  }[] {
    const list: {
      termId: string;
      pageNumber: number;
      occurrenceIndex: number;
      x1: number;
      y1: number;
    }[] = [];

    for (const h of this.highlightsIndex.highlights) {
      for (let i = 0; i < h.bboxes.length; i++) {
        const b = h.bboxes[i];
        const normalized = this.normalizeBBoxForPage(
          b,
          b.page,
          h.bboxSourceDimensions,
          h.bboxOrigin
        );
        list.push({
          termId: h.id,
          pageNumber: b.page,
          occurrenceIndex: i,
          x1: normalized.x1,
          y1: normalized.y1,
        });
      }
    }

    list.sort((a, b) => a.pageNumber - b.pageNumber || a.y1 - b.y1 || a.x1 - b.x1);
    return list;
  }

  goToHighlight(termId: string, occurrenceIndex = 0): void {
    const highlight = this.getHighlightById(termId);
    if (!highlight) return;

    const bbox = highlight.bboxes[occurrenceIndex];
    if (!bbox) return;

    const page = bbox.page;
    const normalizedBBox = this.normalizeBBoxForPage(
      bbox,
      page,
      highlight.bboxSourceDimensions,
      highlight.bboxOrigin
    );

    this.highlightSelectedTerm(termId);

    this.setPage(page);

    void this.renderPage(page)
      .then(() => {
        const pageContainer = this.pageContainers.get(page);
        if (!pageContainer || !this.container) {
          this.emit('navigationComplete', { termId, pageNumber: page, occurrenceIndex });
          return;
        }

        const pageTop = pageContainer.offsetTop;
        const y = normalizedBBox.y1 * this.currentScale;
        this.container.scrollTop = Math.max(0, pageTop + y - 60);
        this.rememberNavigationAnchor(page, normalizedBBox.y1);

        this.emit('navigationComplete', { termId, pageNumber: page, occurrenceIndex });
      })
      .catch((error) => {
        console.error('goToHighlight render/scroll failed:', error);
        this.emit('navigationError', { termId, pageNumber: page, occurrenceIndex, error });
      });
  }

  nextHighlight(): void {
    const list = this.getNavOccurrences();
    if (list.length === 0) return;

    this.navIndex = (this.navIndex + 1) % list.length;
    const next = list[this.navIndex];
    this.goToHighlight(next.termId, next.occurrenceIndex);
  }

  previousHighlight(): void {
    const list = this.getNavOccurrences();
    if (list.length === 0) return;

    this.navIndex = (this.navIndex - 1 + list.length) % list.length;
    const prev = list[this.navIndex];
    this.goToHighlight(prev.termId, prev.occurrenceIndex);
  }

  goToCoordinate(pageNumber: number, x: number, y: number): void {
    this.setPage(pageNumber);

    if (!this.container) return;

    const pageTop = this.getPageScrollTop(pageNumber);
    const normalizedBBox = this.normalizeBBoxForPage(
      { page: pageNumber, x1: x, y1: y, x2: x, y2: y },
      pageNumber,
      this.options.bboxSourceDimensions,
      this.options.bboxOrigin
    );
    const targetY =
      pageTop + normalizedBBox.y1 * this.currentScale - this.container.clientHeight * 0.3;

    this.container.scrollTop = Math.max(0, targetY);
    this.rememberNavigationAnchor(pageNumber, normalizedBBox.y1);

    this.emit('coordinateNavigation', { pageNumber, x, y });
  }

  // =============================================================================
  // Search & Filter
  // =============================================================================

  searchHighlights(query: string): InputHighlightData[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    return this.highlightsIndex.highlights.filter((h) => {
      if (h.id.toLowerCase().includes(q)) return true;
      if ((h.tooltipText ?? '').toLowerCase().includes(q)) return true;

      if (h.metadata) {
        try {
          return JSON.stringify(h.metadata).toLowerCase().includes(q);
        } catch {
          // ignore non-serializable metadata
        }
      }

      return false;
    });
  }

  // =============================================================================
  // Interaction Modes
  // =============================================================================

  setInteractionMode(mode: InteractionMode): void {
    this.interactionHandler.setInteractionMode(mode);
  }

  getInteractionMode(): InteractionMode {
    return this.interactionHandler.getInteractionMode();
  }

  // =============================================================================
  // Performance & Analytics
  // =============================================================================

  getPerformanceMetrics(): PerformanceMetrics {
    const baseMetrics = this.performanceOptimizer.getPerformanceMetrics();

    const renderedPages = Array.from(this.pageContainers.values()).filter((container) =>
      container.classList.contains('rendered')
    ).length;

    const memoryEstimate = renderedPages * 2; // ~2MB per rendered page (rough estimate)

    return {
      ...baseMetrics,
      memoryUsage: {
        pages: renderedPages,
        highlights: this.highlightsIndex.highlights.length,
        cache: this.pageDimensions.size,
        total: memoryEstimate,
      },
    };
  }
  /**
   * Get current memory and performance stats
   */
  getMemoryStats(): {
    renderedPages: number;
    totalPages: number;
    estimatedMemoryMB: number;
    cachedDimensions: number;
  } {
    const renderedPages = Array.from(this.pageContainers.entries()).filter(([_, container]) =>
      container.classList.contains('rendered')
    ).length;

    return {
      renderedPages,
      totalPages: this.totalPages,
      estimatedMemoryMB: renderedPages * 2, // ~2MB per page
      cachedDimensions: this.pageDimensions.size,
    };
  }

  getAnalytics(): HighlightAnalytics {
    return { ...this.analytics };
  }

  enableProfiling(): void {
    // TODO: Enable detailed performance profiling
  }

  disableProfiling(): void {
    // TODO: Disable detailed performance profiling
  }

  // =============================================================================
  // Accessibility
  // =============================================================================

  accessibility: AccessibilityFeatures = {
    enableKeyboardNavigation: (): void => {
      // Already enabled in setupAccessibility
    },

    enableScreenReader: (): void => {
      // Add screen reader support
      if (this.container) {
        this.container.setAttribute('aria-live', 'polite');
      }
    },

    setAriaLabels: (labels: Record<string, string>): void => {
      // Apply ARIA labels
      Object.entries(labels).forEach(([selector, label]) => {
        const elements = this.container?.querySelectorAll(selector);
        elements?.forEach((el) => el.setAttribute('aria-label', label));
      });
    },

    announceHighlight: (termId: string): void => {
      // Announce highlight to screen readers
      const announcement = document.createElement('div');
      announcement.setAttribute('aria-live', 'assertive');
      announcement.setAttribute('aria-atomic', 'true');
      announcement.style.position = 'absolute';
      announcement.style.left = '-10000px';
      announcement.textContent = `Highlighted term: ${termId}`;
      document.body.appendChild(announcement);

      setTimeout(() => document.body.removeChild(announcement), 1000);
    },
  };

  // =============================================================================
  // Event Management
  // =============================================================================

  addEventListener(event: string, callback: EventCallback): void {
    this.eventListeners.push({ event, callback });
  }

  removeEventListener(event: string, callback: EventCallback): void {
    const index = this.eventListeners.findIndex(
      (listener) => listener.event === event && listener.callback === callback
    );
    if (index !== -1) {
      this.eventListeners.splice(index, 1);
    }
  }

  emit(event: string, data?: unknown): void {
    this.eventListeners
      .filter((listener) => listener.event === event)
      .forEach((listener) => {
        try {
          listener.callback(data);
        } catch (error) {
          console.error(`Error in event listener for ${event}:`, error);
        }
      });
  }

  // =============================================================================
  // Utility Methods
  // =============================================================================

  exportAsImage(format: 'png' | 'jpeg' = 'png', quality = 0.9): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      if (!ctx || !this.pdfContainer) {
        reject(new Error('Canvas context not available'));
        return;
      }

      // TODO: Implement image export
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Failed to create blob'));
          }
        },
        `image/${format}`,
        quality
      );
    });
  }

  getViewport() {
    return {
      pageNumber: this.currentPage,
      scale: this.currentScale,
      scrollTop: this.container?.scrollTop || 0,
      visibleArea: {
        x: 0,
        y: this.container?.scrollTop || 0,
        width: this.container?.clientWidth || 0,
        height: this.container?.clientHeight || 0,
      },
    };
  }

  refresh(): void {
    // Re-render current viewport
    this.reRenderVisiblePages();
    this.updateAllUnifiedLayers();
    this.emit('refreshComplete');
  }

  // =============================================================================
  // Private Helper Methods
  // =============================================================================

  private refreshHighlightLayerForPage(pageNumber: number): void {
    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer || !pageContainer.classList.contains('rendered')) return;

    const existingHighlightLayer = pageContainer.querySelector('.highlight-layer');
    if (existingHighlightLayer) existingHighlightLayer.remove();

    const canvas = pageContainer.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas) return;

    const pageSize = this.getPageCssSize(pageNumber, canvas);
    this.addHighlightsToPage(pageNumber, pageSize.width, pageSize.height);
  }

  /**
   * Page size in CSS pixels. The canvas backing store is in device pixels
   * (see `getOutputScale`), so its `width`/`height` are not layout sizes.
   */
  private getPageCssSize(
    pageNumber: number,
    canvas: HTMLCanvasElement
  ): { width: number; height: number } {
    const dimensions = this.pageDimensions.get(pageNumber);
    if (dimensions) return dimensions;

    const outputScale = Number(canvas.dataset.outputScale) || 1;
    return { width: canvas.width / outputScale, height: canvas.height / outputScale };
  }

  /**
   * Add highlights to a rendered page
   */
  private async addHighlightsToPage(
    pageNumber: number,
    canvasWidth: number,
    canvasHeight: number
  ): Promise<void> {
    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer) return;

    // Check if highlights already added
    if (pageContainer.querySelector('.highlight-layer')) {
      return;
    }

    try {
      const scale = this.currentScale;

      const highlightLayer = document.createElement('div');
      highlightLayer.className = 'highlight-layer';
      highlightLayer.style.position = 'absolute';
      highlightLayer.style.top = '0';
      highlightLayer.style.left = '0';
      highlightLayer.style.width = `${canvasWidth}px`;
      highlightLayer.style.height = `${canvasHeight}px`;
      highlightLayer.style.zIndex = '2';
      highlightLayer.style.pointerEvents = 'none';

      for (const highlight of this.highlightsIndex.highlights) {
        const style = highlight.style;
        const resolvedStyle = resolveHighlightStyle(style);

        for (let bboxIndex = 0; bboxIndex < highlight.bboxes.length; bboxIndex++) {
          const bbox = highlight.bboxes[bboxIndex];
          if (bbox.page !== pageNumber) continue;

          const normalizedBBox = this.normalizeBBoxForPage(
            bbox,
            pageNumber,
            highlight.bboxSourceDimensions,
            highlight.bboxOrigin
          );

          const highlightDiv = document.createElement('div');
          highlightDiv.className = 'highlight';
          highlightDiv.setAttribute('data-term-id', highlight.id);
          highlightDiv.setAttribute('data-page', String(pageNumber));
          highlightDiv.setAttribute('data-bbox-index', String(bboxIndex));

          const left = Math.round(normalizedBBox.x1 * scale);
          const top = Math.round(normalizedBBox.y1 * scale);
          const width = Math.round((normalizedBBox.x2 - normalizedBBox.x1) * scale);
          const height = Math.round((normalizedBBox.y2 - normalizedBBox.y1) * scale);

          highlightDiv.style.position = 'absolute';
          highlightDiv.style.left = `${left}px`;
          highlightDiv.style.top = `${top}px`;
          highlightDiv.style.width = `${width}px`;
          highlightDiv.style.height = `${height}px`;

          highlightDiv.style.pointerEvents = 'auto';
          highlightDiv.style.cursor = 'pointer';
          highlightDiv.style.boxSizing = 'border-box';
          highlightDiv.style.userSelect = 'none';

          const highlightVisual = document.createElement('span');
          highlightVisual.className = 'highlight-visual';
          applyHighlightVisualStyle(highlightVisual, resolvedStyle);
          applyBaseOutlineStyle(highlightVisual, style);
          highlightDiv.appendChild(highlightVisual);

          const baseOpacity = getHighlightBaseOpacity(style);

          const overlappingCount = this.countOverlappingHighlights(
            highlightLayer,
            normalizedBBox,
            scale
          );
          const effectiveOpacity = Math.max(
            0.05,
            baseOpacity / Math.max(1, overlappingCount * 0.7)
          );

          highlightVisual.style.opacity = effectiveOpacity.toString();
          highlightDiv.dataset.originalOpacity = effectiveOpacity.toString();

          const hoverOpacity = getHighlightHoverOpacity(style, effectiveOpacity);
          const termLabelsSelector = `.highlight-label[data-term-id="${highlight.id}"]`;

          highlightDiv.addEventListener('mouseenter', () => {
            if (this.options.highlightsConfig?.enableMultilineHover) {
              const same = highlightLayer.querySelectorAll(
                `.highlight[data-term-id="${highlight.id}"]`
              );
              same.forEach((el) => {
                const htmlEl = el as HTMLDivElement;
                const visual = htmlEl.querySelector<HTMLElement>('.highlight-visual');
                if (visual) visual.style.opacity = String(hoverOpacity);
              });
              this.getLabelsForTerm(highlightLayer, highlight.id).forEach((sameLabel) => {
                sameLabel.style.opacity = String(hoverOpacity);
              });

              const other = highlightLayer.querySelectorAll(
                `.highlight[data-term-id]:not([data-term-id="${highlight.id}"])`
              );
              other.forEach((el) => {
                const htmlEl = el as HTMLDivElement;
                const visual = htmlEl.querySelector<HTMLElement>('.highlight-visual');
                if (visual) visual.style.opacity = '0.1';
              });
              highlightLayer
                .querySelectorAll<HTMLElement>(
                  `.highlight-label:not([data-term-id="${highlight.id}"])`
                )
                .forEach((otherLabel) => {
                  otherLabel.style.opacity = '0.1';
                });
            } else {
              highlightVisual.style.opacity = String(hoverOpacity);
            }
            highlightLayer.querySelectorAll<HTMLElement>(termLabelsSelector).forEach((labelEl) => {
              labelEl.style.opacity = String(hoverOpacity);
            });
          });

          highlightDiv.addEventListener('mouseleave', () => {
            if (this.options.highlightsConfig?.enableMultilineHover) {
              const all = highlightLayer.querySelectorAll('.highlight[data-term-id]');
              const baseOpacityByTermId = new Map<string, string>();
              all.forEach((el) => {
                const htmlEl = el as HTMLDivElement;
                const original = htmlEl.dataset.originalOpacity ?? '0.3';
                const visual = htmlEl.querySelector<HTMLElement>('.highlight-visual');
                if (visual) visual.style.opacity = original;
                const termId = htmlEl.getAttribute('data-term-id');
                if (termId) {
                  baseOpacityByTermId.set(termId, original);
                }
              });
              highlightLayer
                .querySelectorAll<HTMLElement>('.highlight-label')
                .forEach((allLabel) => {
                  const allTermId = allLabel.getAttribute('data-term-id');
                  if (!allTermId) return;
                  const fallbackBaseOpacity = baseOpacityByTermId.get(allTermId);
                  if (fallbackBaseOpacity !== undefined) {
                    allLabel.style.opacity = fallbackBaseOpacity;
                    return;
                  }
                  const allHighlight = this.getHighlightById(allTermId);
                  allLabel.style.opacity = String(
                    typeof allHighlight?.style?.opacity === 'number'
                      ? allHighlight.style.opacity
                      : 0.3
                  );
                });
            } else {
              highlightVisual.style.opacity = highlightDiv.dataset.originalOpacity ?? '0.3';
            }
            highlightLayer.querySelectorAll<HTMLElement>(termLabelsSelector).forEach((labelEl) => {
              labelEl.style.opacity = String(effectiveOpacity);
            });
          });

          highlightLayer.appendChild(highlightDiv);

          if (highlight.label || highlight.beforeIcon) {
            const effectiveLabelStyle =
              highlight.isLabelScalable && scale !== 1
                ? scaleLabelStyle(highlight.labelStyle, scale)
                : highlight.labelStyle;
            const labelEl = document.createElement('span');
            labelEl.className = 'highlight-label';
            labelEl.setAttribute('data-term-id', highlight.id);
            labelEl.setAttribute('data-bbox-index', String(bboxIndex));
            labelEl.dataset.baseLeft = String(left);
            labelEl.dataset.baseTop = String(top);
            const { left: labelOffsetLeft, top: labelOffsetTop } =
              this.getLabelOffsets(effectiveLabelStyle);
            labelEl.style.position = 'absolute';
            labelEl.style.left = `${left + labelOffsetLeft}px`;
            labelEl.style.top = `${top + labelOffsetTop}px`;
            labelEl.style.boxSizing = 'border-box';
            labelEl.style.zIndex = '3';
            labelEl.style.transform = 'translateX(-100%)';
            labelEl.style.display = 'flex';
            labelEl.style.alignItems = 'flex-start';
            labelEl.style.justifyContent = 'flex-end';
            labelEl.style.gap = highlight.isLabelScalable ? `${4 * scale}px` : '4px';
            labelEl.style.pointerEvents = 'auto';
            labelEl.style.cursor = 'pointer';
            labelEl.style.whiteSpace = 'normal';
            labelEl.style.wordBreak = 'break-word';
            labelEl.style.maxWidth = `${left + labelOffsetLeft}px`;

            if (
              effectiveLabelStyle?.borderColor !== undefined ||
              effectiveLabelStyle?.borderWidth !== undefined
            ) {
              const borderColor = effectiveLabelStyle?.borderColor ?? 'currentColor';
              const borderWidth = effectiveLabelStyle?.borderWidth ?? '1px';
              labelEl.style.border = `${borderWidth} solid ${borderColor}`;
            }
            applyLabelOutlineStyle(labelEl, effectiveLabelStyle);

            applyLabelStyle(labelEl, effectiveLabelStyle);
            labelEl.style.opacity = String(effectiveOpacity);

            appendLabelIcon(labelEl, highlight.beforeIcon, effectiveLabelStyle);
            if (highlight.label) {
              const textSpan = document.createElement('span');
              textSpan.style.minWidth = '0';
              textSpan.textContent = highlight.label;
              labelEl.appendChild(textSpan);
            }

            highlightLayer.appendChild(labelEl);
          }
        }
      }

      pageContainer.appendChild(highlightLayer);

      if (this.selectedTermId) {
        this.applySelectionToPage(pageNumber);
      }
    } catch (error) {
      console.error(`Failed to add highlights to page ${pageNumber}:`, error);
    }
  }

  private getHighlightById(termId: string): InputHighlightData | undefined {
    const byId = this.highlightsIndex?.byId;
    if (byId && typeof byId.get === 'function') {
      const fromMap = byId.get(termId) as InputHighlightData | undefined;
      if (fromMap) return fromMap;
    }

    return this.highlightsIndex.highlights.find((h) => h.id === termId);
  }

  private getHighlightStyle(termId: string): HighlightStyle | undefined {
    return this.getHighlightById(termId)?.style;
  }

  private getLabelOffsets(style?: Partial<HighlightLabelStyle>): { left: number; top: number } {
    return {
      left: style?.offsetLeft ?? 0,
      top: style?.offsetTop ?? -1,
    };
  }

  private getLabelsForTerm(highlightLayer: Element, termId: string): HTMLElement[] {
    return Array.from(
      highlightLayer.querySelectorAll<HTMLElement>(`.highlight-label[data-term-id="${termId}"]`)
    );
  }

  private getHighlightElements(root: ParentNode, termId?: string): HTMLElement[] {
    const selector = termId
      ? `.highlight[data-term-id="${termId}"], .highlight-wrapper[data-term-id="${termId}"]`
      : '.highlight, .highlight-wrapper';

    return Array.from(root.querySelectorAll<HTMLElement>(selector));
  }

  /**
   * Update highlights colors for specified page
   * */
  updateHighlightsStyles(pageNumber: number, hoveredIds?: string[]) {
    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer) return;

    const highlightLayer = pageContainer.querySelector('.highlight-layer');
    if (!highlightLayer) return;

    const allHighlights = pageContainer.querySelectorAll<HTMLDivElement>(
      '.highlight, .highlight-wrapper'
    );
    allHighlights.forEach((el) => {
      const termId = el.getAttribute('data-term-id');
      if (!termId) return;

      const highlight = this.getHighlightById(termId);
      const style = this.getHighlightStyle(termId);
      const {
        backgroundColor: bg,
        borderColor,
        borderWidth,
      } = resolveHighlightStyle(style, el.style.backgroundColor || '#848e9c');

      const visual = el.querySelector<HTMLElement>('.highlight-visual') ?? el;
      visual.style.backgroundColor = bg;
      visual.style.border = `${borderWidth} solid ${borderColor}`;
      applyBaseOutlineStyle(visual, style);
      const highlightBaseOpacity =
        typeof style?.opacity === 'number'
          ? style.opacity
          : parseFloat(el.dataset.originalOpacity ?? '0.3');

      const bboxIdx = el.getAttribute('data-bbox-index');
      const isWrapper = el.classList.contains('highlight-wrapper');
      const scale = this.currentScale;
      const effectiveLabelStyle =
        highlight?.isLabelScalable && scale !== 1
          ? scaleLabelStyle(highlight.labelStyle, scale)
          : highlight?.labelStyle;
      const labelEl = isWrapper
        ? el.querySelector<HTMLElement>('.highlight-label')
        : bboxIdx !== null
          ? highlightLayer.querySelector<HTMLElement>(
              `.highlight-label[data-term-id="${termId}"][data-bbox-index="${bboxIdx}"]`
            )
          : highlightLayer.querySelector<HTMLElement>(`.highlight-label[data-term-id="${termId}"]`);
      if (labelEl) {
        if (!isWrapper) {
          const baseLabelLeft = parseFloat(labelEl.dataset.baseLeft ?? '0');
          const baseLabelTop = parseFloat(labelEl.dataset.baseTop ?? '0');
          const { left: labelOffsetLeft, top: labelOffsetTop } =
            this.getLabelOffsets(effectiveLabelStyle);
          labelEl.style.left = `${baseLabelLeft + labelOffsetLeft}px`;
          labelEl.style.top = `${baseLabelTop + labelOffsetTop}px`;
        }
        applyLabelStyle(labelEl, effectiveLabelStyle);
        applyLabelOutlineStyle(labelEl, effectiveLabelStyle);
        labelEl.style.opacity = String(highlightBaseOpacity);
      }

      if (
        this.options.highlightsConfig?.enableMultilineHover &&
        hoveredIds &&
        Array.isArray(hoveredIds)
      ) {
        const baseOpacity = style
          ? getHighlightBaseOpacity(style)
          : parseFloat(el.dataset.originalOpacity ?? '0.3');

        const hoverOpacity = getHighlightHoverOpacity(style, baseOpacity);

        if (hoveredIds.includes(termId)) {
          visual.style.opacity = String(hoverOpacity);
          if (labelEl) {
            labelEl.style.opacity = String(hoverOpacity);
          }
        } else if (hoveredIds.length > 0) {
          visual.style.opacity = '0.1';
          if (labelEl) {
            labelEl.style.opacity = '0.1';
          }
        } else {
          visual.style.opacity = String(baseOpacity);
          if (labelEl) {
            labelEl.style.opacity = String(baseOpacity);
          }
        }
      }
    });
  }

  /**
   * Build spatial index for a specific page
   */
  private buildSpatialIndexForPage(pageNumber: number): void {
    const refs = this.highlightsIndex.pages[String(pageNumber)] ?? [];
    const normalizedRefs = refs.map((ref) => {
      const highlight = this.highlightsIndex.byId.get(ref.id);
      return {
        ...ref,
        bbox: this.normalizeBBoxForPage(
          highlight?.bboxes[ref.bboxIndex] ?? {
            ...ref.bbox,
            page: ref.page,
          },
          ref.page,
          highlight?.bboxSourceDimensions,
          highlight?.bboxOrigin
        ),
      };
    });
    this.performanceOptimizer.buildSpatialIndex(normalizedRefs, pageNumber);
  }

  private toPageCoordinateDimensions(pixelDimensions: { width: number; height: number }): {
    width: number;
    height: number;
  } {
    const scale = this.currentScale > 0 ? this.currentScale : 1;
    return {
      width: pixelDimensions.width / scale,
      height: pixelDimensions.height / scale,
    };
  }

  private normalizeBBoxForPage(
    bbox: BBox | (BoundingBox & { page?: number }),
    pageNumber: number,
    bboxSourceDimensions?: BBoxDimensions,
    bboxOrigin?: BBoxOrigin
  ): BoundingBox {
    const origin: BBoxOrigin = bboxOrigin ?? this.options.bboxOrigin ?? 'bottom-right';
    const computedSourceDimensions = bboxSourceDimensions ?? this.options.bboxSourceDimensions;
    const intrinsic = this.intrinsicPageNormalized.get(pageNumber);
    if (!intrinsic) {
      throw new Error(`Page dimensions for page ${pageNumber} are not available`);
    }

    const pageWidth = intrinsic.width;
    const pageHeight = intrinsic.height;

    let x1 = bbox.x1;
    let x2 = bbox.x2;
    let y1 = bbox.y1;
    let y2 = bbox.y2;

    if (
      computedSourceDimensions &&
      computedSourceDimensions.width &&
      computedSourceDimensions.height
    ) {
      const xScale = pageWidth / computedSourceDimensions.width;
      const yScale = pageHeight / computedSourceDimensions.height;
      x1 *= xScale;
      x2 *= xScale;
      y1 *= yScale;
      y2 *= yScale;
    }

    if (origin.endsWith('right')) {
      x1 = pageWidth - x1;
      x2 = pageWidth - x2;
    }

    if (origin.startsWith('bottom')) {
      y1 = pageHeight - y1;
      y2 = pageHeight - y2;
    }

    let result: BoundingBox = {
      x1: Math.min(x1, x2),
      y1: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2),
    };

    const userCw = this.getUserClockwiseRotation(pageNumber);
    if (userCw !== 0) {
      const ccw = clockwiseToCcw(userCw);
      result = rotateBoundingBoxForCcwRotation(result, pageWidth, pageHeight, ccw);
    }

    return result;
  }
  /**
   * Build spatial indices for displayed pages only
   */
  private buildAllSpatialIndices(): void {
    for (const pageNumber of this.getDisplayedPageList()) {
      this.buildSpatialIndexForPage(pageNumber);
    }
  }

  /**
   * Get the number of highlights on a given page.
   *
   * This reads from the precomputed `highlightsIndex.pages` map, which stores
   * arrays of highlight references keyed by the page number as a string.
   * If there are no references for the requested page, an empty array is used,
   * and the method returns 0.
   *
   * @param pageNumber - The 1-based page number to count highlights for.
   * @returns The total number of highlight references on the page.
   */
  private getHighlightCountForPage(pageNumber: number): number {
    const refs = this.highlightsIndex.pages[String(pageNumber)] ?? [];
    return refs.length;
  }

  /**
   * Update analytics information based on the current highlights index.
   *
   * This method recalculates the total number of highlights by reading the
   * length of `this.highlightsIndex.highlights` and updates the
   * `this.analytics` object with the new `totalHighlights` value, while
   * preserving all other existing analytics properties.
   */
  private updateAnalytics(): void {
    const totalHighlights = this.highlightsIndex.highlights.length;

    this.analytics = {
      ...this.analytics,
      totalHighlights,
    };
  }

  /**
   * Highlight all instances of a selected term
   */
  highlightSelectedTerm(termId: string): void {
    if (!this.container) return;

    // Store the selected term ID for persistence across page renders
    this.selectedTermId = termId;

    // Remove previous selection highlighting
    this.clearSelectedTermHighlighting(false);

    // Add selected class to all instances of this term
    const termElements = this.getHighlightElements(this.container, termId);

    termElements.forEach((element) => {
      element.classList.add('selected-term');

      // Override inline styles for selected term
      const htmlElement = element as HTMLElement;
      htmlElement.style.opacity = '0.75';
      htmlElement.style.filter = 'brightness(1.05) contrast(1.05) saturate(1.1)';
      htmlElement.style.boxShadow =
        '0 0 0 1px rgba(255, 255, 255, 0.6), 0 0 4px var(--phk-accent-alpha, var(--stroke-accent-alpha, #2764d933))';
      htmlElement.style.transform = 'scale(1.02)';
      htmlElement.style.zIndex = '12';
      htmlElement.style.borderWidth = '1px';
      htmlElement.style.transition = 'all 0.3s ease';
    });

    // Also dim all other highlights
    const allHighlights = this.getHighlightElements(this.container);

    allHighlights.forEach((element) => {
      const elementTermId = element.getAttribute('data-term-id');
      if (!elementTermId || elementTermId !== termId) {
        element.classList.add('dimmed-highlight');

        // Override inline styles for dimmed highlights
        const htmlElement = element as HTMLElement;
        htmlElement.style.opacity = '0.15';
        htmlElement.style.filter = 'brightness(0.6) contrast(0.7) saturate(0.4) grayscale(0.3)';
        htmlElement.style.transition = 'all 0.3s ease';
      }
    });
  }

  /**
   * Clear selected term highlighting
   */
  clearSelectedTermHighlighting(clearStoredSelection = true): void {
    if (!this.container) return;

    if (clearStoredSelection) {
      this.selectedTermId = null;
    }

    const selectedElements = this.container.querySelectorAll(
      '.highlight.selected-term, .highlight-wrapper.selected-term'
    );
    selectedElements.forEach((element) => {
      element.classList.remove('selected-term');

      // Reset inline styles for selected elements
      const htmlElement = element as HTMLElement;
      htmlElement.style.filter = '';
      htmlElement.style.boxShadow = '';
      htmlElement.style.transform = '';
      htmlElement.style.borderWidth = '';
      // Keep original opacity as it was set by the original rendering
    });

    const dimmedElements = this.container.querySelectorAll(
      '.highlight.dimmed-highlight, .highlight-wrapper.dimmed-highlight'
    );
    dimmedElements.forEach((element) => {
      element.classList.remove('dimmed-highlight');

      // Reset inline styles for dimmed elements
      const htmlElement = element as HTMLElement;
      htmlElement.style.filter = '';
      htmlElement.style.transform = '';
      htmlElement.style.boxShadow = '';
      htmlElement.style.borderWidth = '';

      // Restore original opacity from stored value
      const originalOpacity = htmlElement.dataset.originalOpacity;
      if (originalOpacity) {
        htmlElement.style.opacity = originalOpacity;
        delete htmlElement.dataset.originalOpacity;
      } else {
        htmlElement.style.opacity = '0.3'; // Default fallback
      }
    });
  }

  /**
   * Add text layer for text selection functionality
   */
  private async addTextLayerToPage(pageNumber: number): Promise<void> {
    // Check if text selection is enabled
    if (!this.options.enableTextSelection) {
      return;
    }

    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer) return;

    // Check if text layer already exists
    if (pageContainer.querySelector('.text-layer')) {
      return;
    }

    try {
      const pdfPage = await this.pdfEngine.getPage(pageNumber);
      const effectiveRotation = this.effectiveViewportRotationDegrees(pdfPage.rotate, pageNumber);
      const viewport = pdfPage.getViewport({
        scale: this.currentScale,
        rotation: effectiveRotation,
      });

      // Extract text content from PDF
      const textContent = await pdfPage.getTextContent();

      // Create text layer container
      const textLayer = document.createElement('div');
      textLayer.className = 'text-layer';
      textLayer.style.position = 'absolute';
      textLayer.style.left = '0';
      textLayer.style.top = '0';
      textLayer.style.width = `${viewport.width}px`;
      textLayer.style.height = `${viewport.height}px`;
      textLayer.style.overflow = 'hidden';
      textLayer.style.lineHeight = '1';
      textLayer.style.zIndex = '1'; // Below highlights but above canvas
      // textLayer.style.opacity = '0.1'; // Uncomment for debugging text boundaries

      // Process text items with proper PDF coordinate transformation
      textContent.items.forEach((item) => {
        if (!('str' in item) || !('transform' in item) || !('fontName' in item)) {
          return;
        }
        if (!item.str || !item.str.trim()) return; // Skip empty text

        const textSpan = document.createElement('span');
        textSpan.textContent = item.str;
        textSpan.style.position = 'absolute';
        textSpan.style.color = 'transparent'; // Invisible text for selection
        textSpan.style.backgroundColor = 'transparent'; // No background interference
        // textSpan.style.border = '1px solid blue'; // Uncomment for debugging boundaries
        textSpan.style.cursor = 'text';
        textSpan.style.userSelect = 'text';
        textSpan.style.whiteSpace = 'pre';
        textSpan.style.pointerEvents = 'auto';

        // Use PDF.js transform matrix directly for accurate positioning
        const transform = item.transform;

        // Extract position and scaling from transform matrix
        const scaleX = transform[0];
        const scaleY = transform[3];
        const translateX = transform[4];
        const translateY = transform[5];

        // Apply viewport transformation to get screen coordinates
        const [screenX, screenY] = viewport.convertToViewportPoint(translateX, translateY);

        // Calculate font size with proper viewport scaling
        const fontSize = Math.abs(scaleY) * this.currentScale;

        // Calculate text width with proper viewport scaling
        let textWidth: number;
        if (item.width) {
          // Use PDF.js provided width and apply viewport scaling
          textWidth = item.width * this.currentScale;
        } else {
          // Calculate based on font metrics with scaling
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.font = `${fontSize}px ${item.fontName || 'serif'}`;
            const metrics = ctx.measureText(item.str);
            textWidth = metrics.width;
          } else {
            // Fallback calculation with scaling
            textWidth = fontSize * item.str.length * 0.6;
          }
        }

        // Apply horizontal scaling from transform matrix
        const horizontalScale = Math.abs(scaleX);
        const verticalScale = Math.abs(scaleY);
        if (Math.abs(horizontalScale - verticalScale) > 0.01) {
          const scaleRatio = horizontalScale / verticalScale;
          textWidth = textWidth * scaleRatio;
        }

        // Set position and dimensions using screen coordinates
        textSpan.style.left = `${screenX}px`;
        textSpan.style.top = `${screenY - fontSize}px`; // Adjust for text baseline
        textSpan.style.width = `${textWidth}px`;
        textSpan.style.height = `${fontSize}px`;
        textSpan.style.fontSize = `${fontSize}px`;
        textSpan.style.fontFamily = item.fontName || 'serif';
        textSpan.style.overflow = 'hidden'; // Prevent text from extending beyond width
        textSpan.style.textOverflow = 'clip'; // Clip text at boundaries
        textSpan.style.whiteSpace = 'nowrap'; // Prevent text wrapping
        textSpan.style.letterSpacing = '0px'; // Remove any letter spacing interference
        textSpan.style.wordSpacing = '0px'; // Remove word spacing interference

        // Add data attributes for debugging
        textSpan.setAttribute('data-text', item.str);
        textSpan.setAttribute('data-width', textWidth.toString());
        textSpan.setAttribute('data-original-width', item.width?.toString() || 'unknown');

        // Handle horizontal scaling if different from vertical
        if (Math.abs(horizontalScale - verticalScale) > 0.1) {
          const scaleRatio = horizontalScale / verticalScale;
          textSpan.style.transform = `scaleX(${scaleRatio})`;
          textSpan.style.transformOrigin = '0 0';
        }

        // Handle rotation if present in transform
        if (Math.abs(transform[1]) > 0.01 || Math.abs(transform[2]) > 0.01) {
          const angle = (Math.atan2(transform[1], transform[0]) * 180) / Math.PI;
          textSpan.style.transform = `rotate(${angle}deg)`;
        }

        textLayer.appendChild(textSpan);
      });

      pageContainer.appendChild(textLayer);
    } catch (error) {
      console.error(`Failed to add text layer to page ${pageNumber}:`, error);
    }
  }

  /**
   * Count overlapping highlights at the same coordinates
   */
  private countOverlappingHighlights(
    highlightLayer: HTMLElement,
    coord: BoundingBox,
    scale: number
  ): number {
    const targetLeft = coord.x1 * scale;
    const targetTop = coord.y1 * scale;
    const targetWidth = (coord.x2 - coord.x1) * scale;
    const targetHeight = (coord.y2 - coord.y1) * scale;

    const existingHighlights = highlightLayer.children;
    let overlappingCount = 0;

    for (const existingHighlight of existingHighlights) {
      const existing = existingHighlight as HTMLElement;
      const existingLeft = parseFloat(existing.style.left);
      const existingTop = parseFloat(existing.style.top);
      const existingWidth = parseFloat(existing.style.width);
      const existingHeight = parseFloat(existing.style.height);

      // Check if highlights overlap significantly (>80% overlap)
      const overlapLeft = Math.max(targetLeft, existingLeft);
      const overlapTop = Math.max(targetTop, existingTop);
      const overlapRight = Math.min(targetLeft + targetWidth, existingLeft + existingWidth);
      const overlapBottom = Math.min(targetTop + targetHeight, existingTop + existingHeight);

      if (overlapRight > overlapLeft && overlapBottom > overlapTop) {
        const overlapArea = (overlapRight - overlapLeft) * (overlapBottom - overlapTop);
        const targetArea = targetWidth * targetHeight;
        const overlapPercentage = overlapArea / targetArea;

        if (overlapPercentage > 0.8) {
          overlappingCount++;
        }
      }
    }

    return overlappingCount;
  }

  /**
   * Apply selected term highlighting to a specific page
   */
  private applySelectionToPage(pageNumber: number): void {
    if (!this.selectedTermId) return;

    const pageContainer = this.pageContainers.get(pageNumber);
    if (!pageContainer) return;

    // Find all highlights in this page
    const allHighlights = pageContainer.querySelectorAll('.highlight, .highlight-wrapper');

    // Apply styling to all highlights
    allHighlights.forEach((element) => {
      const elementTermId = element.getAttribute('data-term-id');
      const htmlElement = element as HTMLElement;

      if (elementTermId === this.selectedTermId) {
        // Apply selected styling to matching terms
        element.classList.add('selected-term');
        element.classList.remove('dimmed-highlight');

        htmlElement.style.opacity = '0.75';
        htmlElement.style.filter = 'brightness(1.05) contrast(1.05) saturate(1.1)';
        htmlElement.style.boxShadow =
          '0 0 0 1px rgba(255, 255, 255, 0.6), 0 0 4px var(--phk-accent-alpha, var(--stroke-accent-alpha, #2764d933))';
        htmlElement.style.transform = 'scale(1.02)';
        htmlElement.style.zIndex = '12';
        htmlElement.style.borderWidth = '1px';
        htmlElement.style.transition = 'all 0.3s ease';
      } else {
        // Apply dimmed styling to non-selected highlights
        element.classList.add('dimmed-highlight');
        element.classList.remove('selected-term');

        // Store original opacity to restore later
        if (!htmlElement.dataset.originalOpacity) {
          htmlElement.dataset.originalOpacity = htmlElement.style.opacity || '0.3';
        }

        htmlElement.style.opacity = '0.15';
        htmlElement.style.filter = 'brightness(0.6) contrast(0.7) saturate(0.4) grayscale(0.3)';
        htmlElement.style.transform = '';
        htmlElement.style.boxShadow = '';
        htmlElement.style.borderWidth = '';
        htmlElement.style.transition = 'all 0.3s ease';
      }
    });
  }

  // =============================================================================
  // Cleanup
  // =============================================================================

  destroy(): void {
    this.zoomAnchor = null;
    this.zoomLayoutPending = false;
    this.fitZoomMode = null;
    this.zoomRequestId++;
    this.cancelFitResize();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.lastContainerSize = null;
    this.layoutVersion++;
    // Remove event listeners
    if (this.scrollListener && this.container) {
      this.container.removeEventListener('scroll', this.scrollListener);
    }

    // Destroy components
    this.pdfEngine.destroy();
    this.interactionHandler.destroy();
    this.performanceOptimizer.destroy();

    // Clear DOM references
    this.container = null;
    this.pdfContainer = null;
    this.pageContainers.clear();

    // Clear state
    this.eventListeners = [];
    this.isInitialized = false;
    this.pageDimensions.clear();
    this.intrinsicPageNormalized.clear();
    this.pageDisplayRotations.clear();

    this.emit('destroyed');
  }
}

export default PDFHighlightViewer;
