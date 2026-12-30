/*
 * Obsidian integration and FB2 rendering.
 *
 * File map (in order):
 *   1. Imports.
 *   2. Types and default settings.
 *   3. Lookup tables mapping FB2 tags to HTML elements.
 *   4. Helper functions: encoding detection and the like.
 *   5. Fb2View — the reader itself, renders an FB2 file as a page.
 *   6. Fb2TocView — the table-of-contents side panel.
 *   7. Fb2ReaderPlugin — the conductor: registers the views, stores the
 *      settings (data.json) and the reading positions (localStorage).
 *   8. Fb2SettingTab — the plugin settings tab.
 */

import { BookSearch, normalizeQuery } from "./search";
import { character, SearchHighlights } from "./search-highlight";
import { Footnotes } from "./footnotes";
import { PageRenderer } from "./page-renderer";
import {
	App,
	base64ToArrayBuffer,
	debounce,
	FileView,
	ItemView,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
} from "obsidian";
import type { SettingDefinitionItem } from "obsidian";

// Internal identifiers of our two view types.
const VIEW_TYPE_FB2 = "fb2-reader-view";
const VIEW_TYPE_TOC = "fb2-reader-toc";
// XML namespace for xlink:href attributes (links inside FB2).
const XLINK_NS = "http://www.w3.org/1999/xlink";

// ---------------------------------------------------------------------------
// Types and defaults
// ---------------------------------------------------------------------------

// One entry in the book's table of contents.
interface TocItem {
	text: string; // chapter heading text
	depth: number; // nesting depth (chapter, sub-chapter, ...)
	el: HTMLElement; // the heading element on the page, so we can scroll to it
}

// One deferred rendering unit: an FB2 block waiting to be turned into HTML.
// Large books are rendered through a queue of these in per-frame slices,
// so opening a book never freezes the UI.
interface RenderJob {
	el: Element; // the FB2 block to render
	parent: HTMLElement; // where its HTML goes
	depth: number; // section nesting depth (drives heading levels)
	toc: boolean; // whether headings inside contribute TOC entries
}

// Saved reading position for one book.
interface ReadingPosition {
	index: number; // index of the block to resume reading from
	// Paged mode: how many pages into that block the page was, for a page in
	// the middle of one long block (a multi-page paragraph). Absent or 0: the
	// page the block starts on.
	sub?: number;
	// Scroll mode: fraction of a long block above the viewport.
	fraction?: number;
	ts: number; // when it was saved (used to evict the oldest entries)
}

// Reader color theme; the empty string means "same as Obsidian".
type Fb2Theme = "" | "light" | "dark" | "sepia" | "solarized-dark";

// Reading layout: the continuous scroll ("infinite page") or page-by-page.
type ReadingMode = "scroll" | "paged";

// All user-facing plugin settings.
interface Fb2Settings {
	fontFamily: string; // font ("" = same as Obsidian)
	fontSize: number; // font size in pixels
	lineHeight: number; // line spacing multiplier
	theme: Fb2Theme; // reader color theme
	textColor: string; // text color ("" = follow the theme)
	readingMode: ReadingMode; // scroll (infinite page) or paged
}

// Everything the plugin persists to disk (Obsidian stores it in data.json).
// Reading positions are deliberately NOT here — see POSITIONS_KEY.
interface Fb2Data {
	settings: Fb2Settings;
	// Whether the TOC panel has ever been added to the sidebar. It is put there
	// once, for the first book ever opened; after that a panel the user closed
	// stays closed, and the command brings it back.
	tocPanelCreated?: boolean;
}

// Reading positions are kept in the vault's localStorage rather than in
// data.json, which makes them strictly device-local: localStorage is WebView
// storage, not a file inside the vault, so no sync mechanism — Obsidian Sync,
// iCloud, Syncthing, Git — can carry it to another device. Keeping them out of
// data.json also means a synced data.json can no longer overwrite the whole
// position table at once. The trade-off is that positions are not part of a
// vault backup and are lost if Obsidian is reinstalled.
const POSITIONS_KEY = "fb2-reader-positions";

// Shape of data.json as written by older versions, which stored positions
// there. Read once on load so they can be migrated, then dropped.
interface LegacyFb2Data extends Partial<Fb2Data> {
	positions?: Record<string, ReadingPosition>;
}

// Defaults used on first run and by the "Reset to defaults" button.
const DEFAULT_SETTINGS: Fb2Settings = {
	fontFamily: "",
	fontSize: 16,
	lineHeight: 1.5,
	theme: "",
	textColor: "",
	readingMode: "paged",
};

// Text color presets for the settings dropdown: "color code → label".
const TEXT_COLORS: Record<string, string> = {
	"": "Default (theme)",
	"#000000": "Black",
	"#555555": "Dark gray",
	"#9c9ca4": "Light gray",
	"#ffffff": "White",
	"#5b4636": "Sepia brown",
	"#839496": "Solarized",
};

// ---------------------------------------------------------------------------
// Lookup tables: FB2 tag → HTML element
//
// FB2 is XML with its own tags (<section>, <poem>, <emphasis>...), so every
// tag has to be translated to HTML. Most translations are trivial, so instead
// of a long chain of conditionals they are described by three tables.
// ---------------------------------------------------------------------------

// Block-level container tags: rendered as a wrapper with a CSS class,
// with their children processed as blocks.
// Only <section> increases the nesting depth (which drives heading levels).
const BLOCK_CONTAINERS: Record<string, { tag: "div" | "blockquote"; cls: string }> = {
	section: { tag: "div", cls: "fb2-section" }, // book chapter
	epigraph: { tag: "div", cls: "fb2-epigraph" },
	poem: { tag: "div", cls: "fb2-poem" },
	stanza: { tag: "div", cls: "fb2-stanza" },
	annotation: { tag: "div", cls: "fb2-annotation" },
	cite: { tag: "blockquote", cls: "fb2-cite" }, // quotation
};

// Block-level tags rendered as a <p> with the given CSS class;
// their content is inline (emphasis, links, etc.).
const BLOCK_PARAGRAPHS: Record<string, string> = {
	p: "fb2-p", // regular paragraph
	subtitle: "fb2-subtitle",
	v: "fb2-verse", // line of a poem
	"text-author": "fb2-text-author", // author byline under a quote/epigraph
};

// Inline tags with a direct HTML counterpart.
const INLINE_TAGS: Record<string, keyof HTMLElementTagNameMap> = {
	strong: "strong",
	emphasis: "em",
	strikethrough: "s",
	sub: "sub",
	sup: "sup",
	code: "code",
};

// ---------------------------------------------------------------------------
// Helpers: reading and decoding the file
// ---------------------------------------------------------------------------

// Reads the encoding="..." declaration from the XML prolog, if any.
// The first 512 bytes are decoded as latin1 (safe for arbitrary bytes).
function declaredEncoding(buf: ArrayBuffer): string | null {
	const head = new TextDecoder("latin1").decode(buf.slice(0, 512));
	const m = head.match(/encoding=["']([\w-]+)["']/i);
	return m ? m[1].toLowerCase() : null;
}

// Turns the bytes of an FB2 file into text. The encoding is decided
// in three steps:
//   1. A UTF-16 BOM is reliable — decode as UTF-16 right away.
//   2. A declared non-UTF-8 encoding (windows-1251, koi8-r...) is used as is;
//      TextDecoder supports the legacy single-byte encodings natively.
//   3. Otherwise decode as strict UTF-8 (fatal: true): encoding declarations
//      lie often, and strict mode turns silent mojibake into an exception —
//      the trigger to fall back to windows-1251, the de facto FB2 default.
// A leading BOM is stripped by TextDecoder itself (ignoreBOM defaults
// to false).
function decodeFb2(buf: ArrayBuffer): string {
	const bom = new Uint8Array(buf.slice(0, 2));
	if (bom[0] === 0xff && bom[1] === 0xfe) {
		return new TextDecoder("utf-16le").decode(buf);
	}
	if (bom[0] === 0xfe && bom[1] === 0xff) {
		return new TextDecoder("utf-16be").decode(buf);
	}
	// UTF-16 without a BOM: XML must start with "<" (0x3C), so the first
	// 16-bit unit betrays the byte order. Without this check such a file
	// would fall through every later step (the NUL bytes hide the encoding
	// declaration from the latin1 sniff and break strict UTF-8) and come out
	// as windows-1251 mojibake.
	if (bom[0] === 0x3c && bom[1] === 0x00) {
		return new TextDecoder("utf-16le").decode(buf);
	}
	if (bom[0] === 0x00 && bom[1] === 0x3c) {
		return new TextDecoder("utf-16be").decode(buf);
	}

	const declared = declaredEncoding(buf);
	if (declared && declared !== "utf-8") {
		try {
			return new TextDecoder(declared).decode(buf);
		} catch {
			// Unknown encoding label — fall through to the UTF-8 path.
		}
	}

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return new TextDecoder("windows-1251").decode(buf);
	}
}

// Cached font list: querying the system is slow, so the first successful
// result is remembered.
let cachedSystemFonts: string[] | null = null;

async function getSystemFonts(): Promise<string[]> {
	if (cachedSystemFonts) return cachedSystemFonts;
	// window.queryLocalFonts is a relatively new browser API that may be
	// missing (it is Chromium-only), so type it manually and feature-detect.
	const queryLocalFonts = (
		window as { queryLocalFonts?: () => Promise<{ family: string }[]> }
	).queryLocalFonts;
	if (!queryLocalFonts) return [];
	try {
		const fonts: { family: string }[] = await queryLocalFonts.call(window);
		// Each family is listed once per style (regular, bold, italic...);
		// keep unique names and sort them.
		const families = Array.from(new Set(fonts.map((f) => f.family))).sort(
			(a, b) => a.localeCompare(b)
		);
		if (families.length) cachedSystemFonts = families;
		return families;
	} catch {
		return []; // permission denied — do without the list
	}
}

// Standard reading fonts shipped with iOS and iPadOS. Unlike desktop
// Chromium, WebKit (the only engine on iOS/iPadOS) exposes no
// queryLocalFonts API, so the installed fonts can't be enumerated there.
// These names are offered as suggestions instead; any other installed font
// can still be typed by hand.
const IOS_SYSTEM_FONTS: string[] = [
	"American Typewriter",
	"Arial",
	"Avenir",
	"Avenir Next",
	"Baskerville",
	"Charter",
	"Cochin",
	"Courier New",
	"Didot",
	"Futura",
	"Georgia",
	"Gill Sans",
	"Helvetica Neue",
	"Hoefler Text",
	"Iowan Old Style",
	"Marker Felt",
	"Menlo",
	"Noteworthy",
	"Optima",
	"Palatino",
	"Seravek",
	"Times New Roman",
	"Trebuchet MS",
	"Verdana",
];

// Shown on iOS/iPadOS in place of the font dropdown, explaining why the
// system font list is missing and how to proceed.
const IOS_FONT_DESC =
	"On iPhone and iPad the installed fonts can't be listed. Pick one of the " +
	"standard system fonts, or type the exact name of any font installed on " +
	"your device. Leave empty to use the Obsidian theme font.";

// Extracts the link target from an FB2 element. Real-world books spell the
// attribute in different ways (xlink:href, l:href, plain href), so try
// every variant in turn.
function getHref(el: Element): string | null {
	return (
		el.getAttributeNS(XLINK_NS, "href") ??
		el.getAttribute("l:href") ??
		el.getAttribute("xlink:href") ??
		el.getAttribute("href")
	);
}

// Copies the FB2 id attribute onto the created HTML element (as data-fb2-id)
// so the book's internal links (footnotes, cross-references) can find their
// target and scroll to it.
function copyId(from: Element, to: HTMLElement) {
	const id = from.getAttribute("id");
	if (id) to.setAttribute("data-fb2-id", id);
}

// ---------------------------------------------------------------------------
// Fb2View — the reader
//
// Obsidian creates an Fb2View instance when the user opens an .fb2 file and
// drives its lifecycle methods (onLoadFile and friends) itself.
// ---------------------------------------------------------------------------

class Fb2View extends FileView {
	// TOC entries of the current book; read by the Fb2TocView panel.
	tocItems: TocItem[] = [];
	tocLoading = false;

	private plugin: Fb2ReaderPlugin;
	private bookTitle = ""; // book title (used for the tab header)
	private binaries = new Map<string, string>(); // book images: id → data URL
	private collectToc = false; // whether TOC entries are being collected right now
	private renderQueue: RenderJob[] = []; // blocks still waiting to be rendered
	private renderPass = 0; // bumping this cancels an in-flight render
	// Bumped whenever the view starts loading a file or lets one go. Reading a
	// file is asynchronous, so a read belonging to a book the view has already
	// moved on from has to be dropped when it finally lands.
	private loadPass = 0;
	// Paged mode: the columns layer, current/total pages, the "X of Y" overlay
	// and a resize watcher.
	private bookEl: HTMLElement | null = null;
	private notes?: Footnotes;
	private paper?: PageRenderer;
	private measuring = false;
	private blocks?: HTMLElement[];
	private bodyBlocks: HTMLElement[] = [];
	private bodyIndexes: number[] = [];
	private pendingTarget?: HTMLElement;
	private pendingScroll?: number;
	private pendingFraction = 0;
	private settingsFrame = 0;
	private geometryChanged = () => {
		if (!this.bookEl || !this.positionRestored) return;
		if (!this.isPaged()) {
			this.showMatch();
			this.paintMatches();
			return;
		}
		this.paper?.invalidate();
		this.resizing = true;
		this.settleResizeDebounced();
	};
	private pageIndex = 0;
	private pageCount = 1;
	// The reading position: the block the reader's page opens with (-1 when
	// nothing has started yet — the cover pages), and how many pages into that
	// block the page is, for a page in the middle of one long block. It is what
	// gets saved, and every reflow is anchored on it: the page is whatever page
	// the block lands on after the layout. It is set from the saved position
	// when a book opens and recorded from the layout only when the reader
	// turns a page or follows a link — never after a reflow. See recordAnchor.
	private pageAnchor = 0;
	private anchorSubPage = 0;
	// True from the first resize event of a burst until the layout that settles
	// it, plus the size the book was last laid out for, so that events which
	// change nothing are ignored.
	private resizing = false;
	private lastWidth = -1;
	private lastHeight = -1;
	// Set once the book is rendered and the saved position has been applied.
	// Until then the reader sits at the start waiting for layout, and saving
	// would clobber the real position with 0.
	private positionRestored = false;
	private counterEl: HTMLElement | null = null;
	private resizeObserver: ResizeObserver | null = null;
	// Last block of the book, cached because recomputePagination measures
	// against it every time it runs.
	private lastBlock: HTMLElement | null = null;
	// Lays the book out for its new size, once the size has stopped changing.
	private settleResizeDebounced = debounce(() => this.settleResize(), 150);
	// True while the reader is covered for a reflow; see beginReflow.
	private reflowing = false;
	// Scroll fires dozens of times per second; saving once, 800 ms after
	// scrolling settles, is enough.
	private savePositionDebounced = debounce(
		() => this.saveReadingPosition(),
		800,
		true
	);

	constructor(leaf: WorkspaceLeaf, plugin: Fb2ReaderPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.navigation = true; // the tab takes part in back/forward history
	}

	// Called once when the view is created. Subscribe to scrolling to keep
	// the reading position up to date; registerDomEvent unsubscribes
	// automatically when the view closes.
	onload(): void {
		super.onload();
		this.registerDomEvent(this.contentEl, "scroll", () => {
			this.savePositionDebounced();
			if (!this.isPaged()) {
				if (this.pendingScroll === undefined && this.matchScroll !== this.contentEl.scrollTop) this.followMatch = false;
				this.paintMatches();
			}
		});
		this.registerDomEvent(this.contentEl, "transitionend", () => this.paintMatches());
		// The content element is made focusable (tabindex -1) so it can receive
		// key events once the reader is clicked.
		this.contentEl.tabIndex = -1;
		const fonts = this.contentEl.ownerDocument.fonts;
		fonts.addEventListener("loadingdone", this.geometryChanged);
		this.register(() => fonts.removeEventListener("loadingdone", this.geometryChanged));
		this.registerDomEvent(this.contentEl, "keydown", (e) => this.onKeyDown(e));
		this.registerDomEvent(this.contentEl, "click", (e) => this.onViewClick(e));
		// Re-paginate when the reader area changes size (window resize, sidebar
		// toggle, popout, tablet rotation). Cheap no-op in scroll mode.
		this.resizeObserver = new ResizeObserver(() => {
			// observe() fires once on its own, before any book is open. A book
			// still opening is laid out for whatever size it has once it is
			// rendered (see pumpRenderQueue), so nothing is done for it here
			// either — its events used to start a burst anchored on the front of
			// the book, which then settled on top of the restored position.
			if (!this.isPaged()) {
				this.finishScrollRestore();
				this.showMatch();
				this.paintMatches();
				return;
			}
			if (!this.bookEl || !this.positionRestored) return;
			const w = this.contentEl.clientWidth;
			const h = this.contentEl.clientHeight;
			// lastWidth/lastHeight hold the size the book was actually laid out
			// for, so a size it already fits is ignored.
			if (w === this.lastWidth && h === this.lastHeight) return;
			// Nothing is laid out here. A rotation fires this several times as the
			// window animates, and every layout was landing on screen, so the text
			// jumped around in front of the reader. Instead the reader is covered
			// and the book is laid out once the size stops changing, anchored on
			// the block they are on (pageAnchor). Rotating a tablet takes the
			// reader through a zero size too; that starts a burst like any other,
			// and settleResize leaves the book alone until it has an area again.
			if (!this.resizing) {
				this.resizing = true;
				if (!this.paper) this.beginReflow();
				this.paper?.cancel();
			}
			this.settleResizeDebounced();
		});
		this.resizeObserver.observe(this.contentEl);
	}

	private releaseLayout() {
		this.clearSearch();
		this.contentEl.win.cancelAnimationFrame(this.settingsFrame);
		this.savePositionDebounced.cancel();
		this.paper?.destroy();
		this.paper = undefined;
		this.measuring = false;
		this.blocks = undefined;
		this.bodyBlocks = [];
		this.bodyIndexes = [];
		this.notes?.clear();
		this.notes = undefined;
		this.pendingTarget = undefined;
		this.pendingScroll = undefined;
	}

	onunload(): void {
		// Backstops for a teardown that never reaches onUnloadFile: stop the work
		// still in flight, flush a pending position save while the file is still
		// known, and revoke the book's image URLs, which nothing else would free.
		this.loadPass++;
		this.renderPass++;
		this.settleResizeDebounced.cancel();
		this.endReflow();
		this.savePositionDebounced.run();
		this.releaseLayout();
		this.plugin.clearTocFor(this);
		this.clearBinaries();
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		super.onunload();
	}

	getViewType(): string {
		return VIEW_TYPE_FB2;
	}

	getDisplayText(): string {
		// Tab title: book title, else file name, else "FB2".
		return this.bookTitle || this.file?.basename || "FB2";
	}

	getIcon(): string {
		return "book-open"; // icon name from Obsidian's built-in set
	}

	canAcceptExtension(extension: string): boolean {
		return extension === "fb2";
	}

	// The main entry point: Obsidian calls it when this view has to open
	// a file. The whole pipeline happens here: bytes → text → XML → HTML.
	async onLoadFile(file: TFile): Promise<void> {
		const pass = ++this.loadPass;
		const container = this.contentEl;
		container.empty();
		this.settleResizeDebounced.cancel();
		this.resizing = false;
		this.endReflow(); // a cover must not carry over into the next book
		container.addClass("fb2-reader"); // CSS class the styles target
		this.tocItems = [];
		this.tocLoading = true;
		this.plugin.trackReader(this);

		// Step 1: read the file from the vault as bytes.
		let buf: ArrayBuffer;
		try {
			buf = await this.app.vault.readBinary(file);
		} catch (error) {
			if (pass !== this.loadPass) return;
			this.plugin.clearTocFor(this);
			throw error;
		}
		// The tab may have been closed, or sent to another book, while the file
		// was being read. Everything below builds object URLs and DOM for a book
		// nobody is looking at any more, and nothing would ever free them.
		if (pass !== this.loadPass) return;

		// Step 2: bytes → text (with encoding detection).
		const xml = decodeFb2(buf);
		// Step 3: text → XML tree.
		const doc = new DOMParser().parseFromString(xml, "application/xml");

		// On a parse error DOMParser does not throw; it inserts a special
		// <parsererror> tag into the document instead.
		if (doc.querySelector("parsererror")) {
			this.plugin.clearTocFor(this);
			container.createEl("p", {
				text: "Failed to parse the file: invalid XML.",
				cls: "fb2-error",
			});
			return;
		}

		// Step 4: collect images and start rendering. The TOC and reading
		// position are ready only once the render queue drains.
		this.collectBinaries(doc);
		this.pageIndex = 0;
		this.pageCount = 1;
		this.pageAnchor = 0;
		this.anchorSubPage = 0;
		this.lastWidth = -1;
		this.lastHeight = -1;
		this.positionRestored = false;
		this.bookEl = container.createDiv({ cls: "fb2-book" });
		this.applyModeClass();
		this.renderBook(doc, this.bookEl);
		this.plugin.ensureTocPanel();
	}

	// Called when the file is closed: save the position and clean up
	// so a large book is not kept in memory.
	async onUnloadFile(file: TFile): Promise<void> {
		this.loadPass++; // drop a file read that has not landed yet
		this.renderPass++; // cancel a render that may still be in flight
		this.settleResizeDebounced.cancel();
		this.endReflow();
		this.renderQueue = [];
		this.saveReadingPosition(file);
		this.releaseLayout();
		this.plugin.clearTocFor(this);
		this.clearBinaries();
		this.tocItems = [];
		this.bookTitle = "";
		this.contentEl.empty();
		this.bookEl = null;
		this.counterEl = null;
		this.lastBlock = null;
		this.pageIndex = 0;
		this.pageCount = 1;
		this.pageAnchor = 0;
		this.anchorSubPage = 0;
		this.resizing = false;
		this.lastWidth = -1;
		this.lastHeight = -1;
		this.positionRestored = false;
	}

	// --- Reading position ---

	// All text blocks of the book in document order. The reading position is
	// stored as an index into this list — more robust than a pixel offset,
	// which changes with font or window size.
	private getScrollBlocks(): HTMLElement[] {
		if (this.blocks) return this.blocks;
		return Array.from(
			(this.bookEl ?? this.contentEl).querySelectorAll<HTMLElement>(
				".fb2-p, .fb2-title, .fb2-subtitle, .fb2-verse, .fb2-image-block"
			)
		);
	}

	// Index of the first block currently in view — in scroll mode, the first
	// whose bottom edge is below the top of the viewport.
	private firstVisibleScrollIndex(): number {
		const top = this.contentEl.getBoundingClientRect().top;
		const blocks = this.getScrollBlocks();
		let lo = 0, hi = blocks.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (blocks[mid].getBoundingClientRect().bottom > top) hi = mid;
			else lo = mid + 1;
		}
		return lo < blocks.length ? lo : 0;
	}

	// Save the position as a block index. Both modes store it the same way, so
	// switching between scroll and paged keeps the reader's place.
	private saveReadingPosition(file = this.file) {
		// Before the restore the reader has not been placed anywhere yet, and
		// what is on screen is just the book still loading.
		if (!file || !this.positionRestored || this.notes?.visiting || this.pendingScroll !== undefined) return;
		if (this.isPaged()) {
			this.savePagedPosition(file);
			return;
		}
		// A reader with no area (a tab in the background) has nothing in view,
		// and measuring it would answer with the front of the book.
		if (!this.hasArea()) return;
		const index = this.firstVisibleScrollIndex();
		const rect = this.getScrollBlocks()[index]?.getBoundingClientRect();
		const offset = rect ? this.contentEl.getBoundingClientRect().top - rect.top : 0;
		const fraction = rect && offset > 0 && rect.height > this.contentEl.clientHeight
			? offset / rect.height : undefined;
		this.plugin.setPosition(file.path, index, 0, fraction);
	}

	// Whether the reader has any area to lay a book out in. A tab in the
	// background and a tablet in the middle of rotating both report none, and
	// nothing measured in either means anything.
	private hasArea(): boolean {
		return this.contentEl.clientWidth > 0 && this.contentEl.clientHeight > 0;
	}

	// Restore the position in scroll mode: scroll to the saved block. Paged
	// mode has no separate restore step — the saved block becomes the anchor
	// the very first layout is made for; see pumpRenderQueue.
	private restoreScrollPosition(index: number, fraction = 0) {
		this.pendingFraction = fraction;
		this.pendingScroll = index;
		this.contentEl.win.cancelAnimationFrame(this.settingsFrame);
		this.settingsFrame = this.contentEl.win.requestAnimationFrame(() => this.finishScrollRestore());
	}

	private finishScrollRestore() {
		if (this.pendingScroll === undefined || !this.hasArea() || this.isPaged()) return;
		const index = this.pendingScroll;
		this.pendingScroll = undefined;
		const block = this.getScrollBlocks()[this.resolveAnchor(index)];
		if (index <= 0 && !this.pendingFraction) this.contentEl.scrollTop = 0;
		else if (block) {
			const rect = block.getBoundingClientRect();
			this.contentEl.scrollTop += rect.top - this.contentEl.getBoundingClientRect().top +
				rect.height * this.pendingFraction;
		}
		this.positionRestored = true;
		this.showMatch();
		this.paintMatches();
	}

	// Clamps a block index — a saved position, or the first block in view when
	// the mode flips — to the book, which may have changed since it was saved.
	// Answers -1 for a book with no blocks at all.
	private resolveAnchor(index: number): number {
		const count = this.getScrollBlocks().length;
		if (!count) return -1;
		return Math.max(0, Math.min(index, count - 1));
	}

	// --- Paged mode ---
	//
	// The .fb2-book layer is laid out into full-width CSS columns of viewport
	// height; each column is one page. Turning a page slides the layer left
	// by one page width via a transform. All of this is inert in scroll mode.

	isPaged(): boolean {
		return this.plugin.fb2Settings.readingMode === "paged";
	}

	// Width of one page step in CSS pixels — the full viewport width. (The
	// book layer itself is narrower, by the side margins, so pages are centered
	// and neighbors stay off-screen.)
	private pageWidth(): number {
		return this.bookEl ? this.contentEl.clientWidth : 0;
	}

	// Which page a given element sits on. The book layer and the element are
	// both shifted by the current transform, so their difference is the
	// element's untranslated offset from the book's left edge. Dividing and
	// flooring (rather than rounding) is what makes this work for inline
	// elements too: a block starts at the column's left edge, but a footnote
	// marker sits at an arbitrary offset inside the column, which rounding
	// would push onto the next page. The 1px bias absorbs sub-pixel drift on
	// blocks that sit a hair to the left of their column.
	private pageOfElement(el: HTMLElement | Range): number {
		if (this.paper) return this.paper.pageOf(el);
		const w = this.pageWidth();
		if (!this.bookEl || w <= 0) return 0;
		const bookLeft = this.bookEl.getBoundingClientRect().left;
		const elLeft = el.getBoundingClientRect().left;
		return Math.max(0, Math.floor((elLeft - bookLeft + 1) / w));
	}

	// Covers the reader for the duration of a resize burst: the window goes
	// through several sizes as it animates, and the text jumped around on
	// screen until it settled. The cover is painted over the book rather than
	// hiding it, because the layout underneath is measured and must not be
	// disturbed.
	private beginReflow() {
		if (this.reflowing) return;
		this.reflowing = true;
		this.contentEl.addClass("fb2-reflowing");
	}

	private endReflow() {
		if (!this.reflowing) return;
		this.reflowing = false;
		this.contentEl.removeClass("fb2-reflowing");
	}

	// Lays the book out for the size it now has. Deferred from the resize
	// observer, so it runs once per burst however many events the burst had.
	private settleResize() {
		this.resizing = false;
		if (!this.isPaged() || !this.bookEl) {
			this.endReflow();
			return;
		}
		// Recorded even when it is zero: the book has to be laid out again when
		// the size comes back, whether or not it is the size it had before.
		this.lastWidth = this.contentEl.clientWidth;
		this.lastHeight = this.contentEl.clientHeight;
		if (!this.hasArea()) {
			this.endReflow();
			return;
		}
		this.recomputePagination();
		this.endReflow();
	}

	// Toggle the paged/scroll CSS class and create or drop the page counter.
	private applyModeClass() {
		const paged = this.isPaged();
		this.contentEl.toggleClass("fb2-paged", paged);
		this.notes?.setLinks(!paged);
		if (paged) {
			if (!this.counterEl) {
				this.counterEl = this.contentEl.createDiv({ cls: "fb2-page-counter" });
			}
		} else {
			this.paper?.destroy();
			this.paper = undefined;
			this.measuring = false;
			this.pendingTarget = undefined;
			this.counterEl?.remove();
			this.counterEl = null;
			this.settleResizeDebounced.cancel();
			this.resizing = false;
			this.endReflow();
			// Drop the inline paged styles so scroll mode lays out normally.
			this.bookEl?.setCssStyles({
				transform: "",
				transition: "",
				width: "",
				columnWidth: "",
				columnGap: "",
				columnFill: "",
			});
		}
	}

	// Measure the layout, update the page count and put the reader on the page
	// their anchor block landed on.
	private recomputePagination(columnsOnly = false) {
		const book = this.bookEl;
		if (!book || !this.isPaged()) return;
		const w = this.contentEl.clientWidth; // viewport width = one page step
		// Nothing can be measured in a viewport with no area, and a rotating
		// tablet reports one. This used to set pageCount to 1, which then clamped
		// the next page turn to the very start of the book; leaving the last good
		// figures alone until the size settles is what keeps the reader in place.
		if (!this.hasArea()) return;
		this.lastWidth = w;
		this.lastHeight = this.contentEl.clientHeight;
		// Build columns one page-text wide (viewport minus symmetric margins),
		// separated by a gap of twice the margin. The book layer is centered
		// (margin: 0 auto), so each page sits with equal side margins and the
		// neighboring columns fall entirely outside the clipped viewport.
		const fs =
			parseFloat(this.contentEl.win.getComputedStyle(book).fontSize) || 16;
		const margin = Math.round(fs * 1.5);
		const colW = Math.max(1, w - 2 * margin);
		if (!columnsOnly && this.notes?.labels.size) {
			if (!this.paper) {
				book.setCssStyles({ width: "", transform: "", transition: "", columnWidth: "", columnGap: "", columnFill: "" });
				this.notes.setLinks(false);
				// Above the restored page, a lazy image may never enter the
				// clipped viewport. Load the embedded blobs for measured books
				// so every page has the same geometry on reopen.
				for (const img of book.querySelectorAll("img")) img.loading = "eager";
				this.paper = new PageRenderer(book, this.notes);
			}
			this.measuring = true;
			this.paper.layoutFor(colW, count => {
				this.measuring = false;
				if (!count) {
					// A very small viewport or an indivisible block. Keep all
					// content accessible via the original columns and endnotes.
					this.paper?.destroy();
					this.paper = undefined;
					this.notes?.setLinks(true);
					this.recomputePagination(true);
					return;
				}
				if (this.getScrollBlocks()[this.pageAnchor]?.closest(".fb2-notes")) {
					this.pageAnchor = this.bodyIndexes[this.bodyIndexes.length - 1] ?? 0;
					this.anchorSubPage = 0;
				}
				this.finishPagination(count);
			});
			return;
		}
		book.setCssStyles({
			width: `${colW}px`,
			columnWidth: `${colW}px`,
			columnGap: `${2 * margin}px`,
			columnFill: "auto",
		});
		// Page count two ways and take the larger: scrollWidth is usually
		// accurate, but the page of the last block is a reliable backstop if a
		// browser under-reports the overflowing multicol width.
		const byScroll = Math.round(book.scrollWidth / w);
		const last = this.lastBlock;
		const byBlock = last ? this.pageOfElement(last) + 1 : 1;
		this.finishPagination(Math.max(1, byScroll, byBlock));
	}

	private finishPagination(count: number) {
		this.pageCount = count;
		this.goToPage(this.pageOfAnchor(), false);
		this.showMatch();
		if (this.pendingTarget) {
			const el = this.pendingTarget;
			this.pendingTarget = undefined;
			this.revealElement(el);
		}
	}

	// The page the anchor is on in the current layout: the page its block
	// starts on, plus the pages into the block the reader was, held within the
	// block — in a narrower or wider layout it spans a different number of
	// pages. An anchor of -1 is the front of the book, where the page number
	// recorded with it has to do.
	private pageOfAnchor(): number {
		if (this.pageAnchor < 0) return this.anchorSubPage;
		const blocks = this.getScrollBlocks();
		const el = blocks[Math.min(this.pageAnchor, blocks.length - 1)];
		if (!el) return 0;
		const first = this.pageOfElement(el);
		if (this.anchorSubPage <= 0) return first;
		return Math.min(first + this.anchorSubPage, this.lastPageOfElement(el));
	}

	// The page an element ends on. A block that continues onto later pages is
	// split into one fragment per column, and getClientRects lists them all.
	private lastPageOfElement(el: HTMLElement): number {
		if (this.paper) return this.paper.pageOf(el, true);
		const w = this.pageWidth();
		if (!this.bookEl || w <= 0) return 0;
		const bookLeft = this.bookEl.getBoundingClientRect().left;
		let last = this.pageOfElement(el);
		for (const r of Array.from(el.getClientRects())) {
			last = Math.max(last, Math.floor((r.left - bookLeft + 1) / w));
		}
		return last;
	}

	// Slide to a page (clamped to the valid range). Display only: the anchor
	// is left alone, so a reflow can call this freely — the block the reader
	// is on does not change because the page it sits on did. Nothing is done
	// in a viewport with no area: the page step is zero there, so the slide
	// would land on the front of the book.
	private goToPage(page: number, animate: boolean) {
		const book = this.bookEl;
		if (!book || !this.hasArea()) return;
		this.pageIndex = Math.max(0, Math.min(page, this.pageCount - 1));
		this.paintMatches();
		if (this.paper) {
			this.paper.show(this.pageIndex);
			this.updateCounter();
			return;
		}
		book.setCssStyles({
			transition: animate ? "transform 0.18s ease" : "none",
			transform: `translateX(${-this.pageIndex * this.pageWidth()}px)`,
		});
		this.updateCounter();
	}

	// A deliberate move to a page — a page turn, a link — which is where the
	// reading position changes: the anchor is read off the new page and saved.
	private turnToPage(page: number, animate: boolean) {
		if (!this.positionRestored || this.measuring || this.resizing || !this.hasArea()) return;
		this.followMatch = false;
		this.goToPage(page, animate);
		this.recordAnchor();
		this.saveReadingPosition();
	}

	// Index of the first block on a page. Blocks are in document order and
	// pages only ever grow along it, so a binary search finds it in a dozen
	// reads instead of walking the whole book for every page.
	private firstBlockOnPage(blocks: HTMLElement[], page: number): number {
		let lo = 0;
		let hi = blocks.length - 1;
		let found = -1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (this.pageOfElement(blocks[mid]) >= page) {
				if (this.pageOfElement(blocks[mid]) === page) found = mid;
				hi = mid - 1;
			} else {
				lo = mid + 1;
			}
		}
		return found;
	}

	// Index of the last block starting before a page — the block that a page
	// no block starts on is the middle of. Same bisection as above.
	private lastBlockBeforePage(blocks: HTMLElement[], page: number): number {
		let lo = 0;
		let hi = blocks.length - 1;
		let found = -1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (this.pageOfElement(blocks[mid]) < page) {
				found = mid;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return found;
	}

	private nextPage() {
		this.turnToPage(this.pageIndex + 1, true);
	}

	private prevPage() {
		this.turnToPage(this.pageIndex - 1, true);
	}

	// Reads the anchor off the current page: the block the page OPENS with —
	// the first one that starts on it, not the first one visible on it. A page
	// normally opens in the middle of a paragraph carried over from the page
	// before, and pageOfElement answers for that paragraph with the page it
	// starts on, which is the previous one; anchoring on the first visible
	// block would put every reflow a page back. When no block starts on the
	// page it is the middle of one long block, which is then the anchor, with
	// the number of pages into it recorded alongside; or nothing has started at
	// all — a front page carrying just the cover — and the page number has to
	// do.
	//
	// Only a deliberate move calls this, never a reflow: a reflow puts the
	// reader on whatever page the anchor block lands on, and re-reading the
	// anchor off that page would let the position creep whenever the block
	// the page opens with turns out to be a different one.
	//
	// Page math rather than viewport geometry, because pageOfElement compares
	// two rects that carry the same transform: the answer holds even while a
	// page turn is still animating, where reading the viewport would give the
	// page being slid away from. Nothing is read while the layout cannot be
	// trusted: before the book has been placed, in the middle of a resize
	// (the columns and the viewport disagree about their width until
	// settleResize), or in a viewport with no area.
	private recordAnchor() {
		if (!this.positionRestored || this.resizing || !this.hasArea()) return;
		const blocks = this.paper ? this.bodyBlocks : this.getScrollBlocks();
		const first = blocks.length ? this.firstBlockOnPage(blocks, this.pageIndex) : -1;
		if (first >= 0) {
			this.pageAnchor = this.paper ? this.bodyIndexes[first] : first;
			this.anchorSubPage = 0;
			return;
		}
		const at = blocks.length ? this.lastBlockBeforePage(blocks, this.pageIndex) : -1;
		if (at < 0) {
			this.pageAnchor = -1;
			this.anchorSubPage = this.pageIndex;
			return;
		}
		this.pageAnchor = this.paper ? this.bodyIndexes[at] : at;
		this.anchorSubPage = Math.max(0, this.pageIndex - this.pageOfElement(blocks[at]));
	}

	private savePagedPosition(file = this.file) {
		if (!file) return;
		// No anchor means nothing has started on this page or before it, so the
		// reader is on the cover pages at the very front: record the beginning.
		if (this.pageAnchor < 0 && !this.paper) this.plugin.setPosition(file.path, 0);
		else this.plugin.setPosition(file.path, this.pageAnchor, this.anchorSubPage);
	}

	private updateCounter() {
		this.counterEl?.setText(`${this.pageIndex + 1} / ${this.pageCount}`);
	}

	// Search state belongs to the reader, even when its sidebar is closed.
	searchDraft = "";
	search?: BookSearch;
	private highlights?: SearchHighlights;
	private searchOrigin?: { index: number; sub: number; scroll?: number };
	private followMatch = false;
	private matchScroll?: number;

	get canReturn() { return !!this.searchOrigin; }

	startSearch() {
		const query = normalizeQuery(this.searchDraft);
		if (!this.bookEl || this.tocLoading || !query) return;
		this.stopSearch();
		this.highlights = new SearchHighlights(this.bookEl, this.contentEl);
		this.search = new BookSearch(this.bookEl, query, jump => {
			if (jump) {
				this.followMatch = true;
				this.pendingTarget = undefined;
				this.showMatch();
			}
			this.paintMatches();
			this.plugin.refreshSearchFor(this);
		});
		void this.search.move(1);
	}

	private stopSearch() {
		this.followMatch = false;
		this.matchScroll = undefined;
		this.search?.cancel();
		this.search = undefined;
		this.highlights?.clear();
		this.highlights = undefined;
	}

	clearSearch(back = false) {
		const origin = this.searchOrigin;
		this.stopSearch();
		this.searchDraft = "";
		this.searchOrigin = undefined;
		this.plugin.refreshSearchFor(this);
		if (!back || !origin) return;
		this.notes?.back(this.contentEl);
		if (this.isPaged()) {
			this.pageAnchor = origin.index;
			this.anchorSubPage = origin.sub;
			this.goToPage(this.pageOfAnchor(), false);
			this.savePagedPosition();
		} else {
			if (origin.scroll !== undefined || origin.index < 0) this.contentEl.scrollTop = origin.scroll ?? 0;
			else this.getScrollBlocks()[origin.index]?.scrollIntoView({ block: "start" });
			this.saveReadingPosition();
		}
	}

	paintMatches() {
		if (this.search?.current) this.highlights?.update(this.search, this.isPaged() && !this.paper);
	}

	private showMatch() {
		const hit = this.search?.current;
		if (!this.followMatch || !hit || !this.hasArea() || !this.positionRestored ||
			this.measuring || this.resizing || this.pendingScroll !== undefined) return;
		const host = this.contentEl;
		this.notes?.back(host);
		this.searchOrigin ??= this.isPaged()
			? { index: this.pageAnchor, sub: this.anchorSubPage }
			: { index: this.firstVisibleScrollIndex(), sub: 0, scroll: host.scrollTop };
		const first = character(hit.start);
		if (this.isPaged()) {
			this.goToPage(this.pageOfElement(first), false);
			this.recordAnchor();
		} else {
			const rect = first.getBoundingClientRect();
			host.scrollTop += rect.top - host.getBoundingClientRect().top - (host.clientHeight - rect.height) / 2;
			this.matchScroll = host.scrollTop;
		}
		this.saveReadingPosition();
	}

	// Reveal an element (TOC entry or cross-reference target) in either mode.
	revealElement(el: HTMLElement) {
		this.followMatch = false;
		if (this.isPaged() && (!this.positionRestored || this.measuring || this.resizing || !this.hasArea())) {
			this.pendingTarget = el;
			return;
		}
		this.notes?.clear();
		if (!this.isPaged()) {
			this.pendingScroll = undefined;
			this.positionRestored = true;
			el.scrollIntoView({ behavior: "smooth", block: "start" });
			return;
		}
		this.turnToPage(this.pageOfElement(el), true);
	}

	// Called by the plugin after any settings change: switch layout if the
	// reading mode flipped, and re-paginate (metrics may have changed).
	onSettingsChanged() {
		if (!this.bookEl) return;
		// A book still rendering is laid out for the current settings once it is
		// rendered (see pumpRenderQueue); only the mode class is needed now.
		if (!this.positionRestored && this.pendingScroll === undefined) {
			this.applyModeClass();
			return;
		}
		const wasPaged = this.contentEl.hasClass("fb2-paged");
		this.notes?.back(this.contentEl);
		const anchor = wasPaged ? this.pageAnchor : this.pendingScroll ??
			(this.hasArea() ? this.firstVisibleScrollIndex() :
				this.plugin.getPosition(this.file?.path ?? "")?.index ?? 0);
		this.contentEl.win.cancelAnimationFrame(this.settingsFrame);
		this.paper?.invalidate();
		this.applyModeClass();
		if (!this.isPaged()) {
			this.restoreScrollPosition(anchor);
			return;
		}
		this.pendingScroll = undefined;
		this.positionRestored = true;
		if (!wasPaged) {
			this.contentEl.scrollTop = 0;
			this.pageAnchor = this.resolveAnchor(anchor);
			this.anchorSubPage = 0;
		}
		this.settingsFrame = this.contentEl.win.requestAnimationFrame(() => this.recomputePagination());
	}

	// --- Paged mode: input ---

	private onKeyDown(e: KeyboardEvent) {
		if (e.key === "Escape" && this.notes?.visiting) {
			e.preventDefault();
			e.stopPropagation();
			this.notes.back(this.contentEl);
			return;
		}
		if (!this.isPaged()) return;
		if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
			e.preventDefault();
			this.nextPage();
		} else if (e.key === "ArrowLeft" || e.key === "PageUp") {
			e.preventDefault();
			this.prevPage();
		}
	}

	private onViewClick(e: MouseEvent) {
		if (!this.isPaged()) return;
		// Don't turn while selecting text or when a link was clicked.
		const sel = this.contentEl.win.getSelection();
		if (sel && !sel.isCollapsed) return;
		if ((e.target as HTMLElement).closest("a[href], button")) return;
		this.contentEl.focus({ preventScroll: true }); // enable keyboard paging
		const rect = this.contentEl.getBoundingClientRect();
		if (e.clientX - rect.left < rect.width / 2) this.prevPage();
		else this.nextPage();
	}

	// --- Rendering ---

	// FB2 images live at the end of the file in <binary> tags as base64 text.
	// Each one is decoded into a Blob and exposed as an object URL — far
	// lighter than data URLs, which keep the full base64 string in memory
	// (and in every <img> src). The URLs are revoked in clearBinaries when
	// the file closes; forgetting that would leak the blobs for the whole
	// session.
	private collectBinaries(doc: Document) {
		this.clearBinaries();
		for (const bin of Array.from(doc.getElementsByTagName("binary"))) {
			const id = bin.getAttribute("id");
			if (!id) continue; // an image without an id cannot be referenced
			const type = bin.getAttribute("content-type") || "image/jpeg";
			const data = (bin.textContent || "").replace(/\s+/g, ""); // strip line breaks
			try {
				const blob = new Blob([base64ToArrayBuffer(data)], { type });
				this.binaries.set(id, URL.createObjectURL(blob));
			} catch {
				// broken base64 — skip this image
			}
		}
	}

	// Revokes every object URL created for the current book.
	private clearBinaries() {
		for (const url of this.binaries.values()) URL.revokeObjectURL(url);
		this.binaries.clear();
	}

	// Top level of rendering: title page, then every <body>
	// (the main text and, as a separate block, the footnotes).
	// Bodies are not rendered here directly — their blocks are queued and
	// rendered in per-frame slices by pumpRenderQueue.
	private renderBook(doc: Document, root: HTMLElement) {
		this.renderQueue = [];
		const pass = ++this.renderPass;

		const titleInfo = doc.querySelector("description > title-info");
		this.collectToc = false;
		if (titleInfo) this.renderTitleInfo(titleInfo, root);

		for (const body of Array.from(doc.querySelectorAll("FictionBook > body"))) {
			// <body name="notes"> holds footnotes; keep their headings out of the TOC.
			const isNotes = body.getAttribute("name") === "notes";
			const bodyEl = root.createDiv({
				cls: isNotes ? "fb2-body fb2-notes" : "fb2-body",
			});
			if (isNotes) bodyEl.createEl("hr"); // divider before the footnotes
			this.renderQueue.push(...this.childJobs(body, bodyEl, 1, !isNotes));
		}

		root.addEventListener("click", (evt) => {
			const clicked = evt.target as HTMLElement;
			const marker = clicked.closest<HTMLElement>("a[data-note][href]");
			if (marker && this.notes) {
				evt.preventDefault();
				if (this.isPaged()) {
					const section = this.notes.sources.get(marker.dataset.note!);
					if (section) this.revealElement(section);
				} else {
					this.savePositionDebounced.cancel();
					this.saveReadingPosition();
					this.notes.open(marker, this.contentEl);
				}
				return;
			}
			const link = clicked.closest("a[data-fb2-target]");
			if (!link) return;
			evt.preventDefault();
			const target = link.getAttribute("data-fb2-target");
			const dest = root.querySelector(
				`[data-fb2-id="${CSS.escape(target ?? "")}"]`
			);
			if (!dest || (dest.closest(".fb2-notes") && this.paper)) return;
			this.revealElement(dest as HTMLElement);
		});

		this.pumpRenderQueue(pass);
	}

	// Turns the children of an FB2 element into render jobs.
	private childJobs(
		el: Element,
		parent: HTMLElement,
		depth: number,
		toc: boolean
	): RenderJob[] {
		return Array.from(el.children).map((child) => ({
			el: child,
			parent,
			depth,
			toc,
		}));
	}

	// Renders queued blocks in ~12 ms slices, yielding to the browser between
	// slices, so even a huge book never freezes the UI. Once the queue drains,
	// refreshes the TOC panel and restores the reading position.
	private pumpRenderQueue(pass: number) {
		const deadline = performance.now() + 12;
		while (this.renderQueue.length) {
			if (performance.now() > deadline) {
				// contentEl.win: schedule on the window owning this view,
				// which matters when the reader lives in a popout window.
				this.contentEl.win.requestAnimationFrame(() => {
					// A new render (or file close) may have started meanwhile.
					if (pass === this.renderPass) this.pumpRenderQueue(pass);
				});
				return;
			}
			const job = this.renderQueue.shift() as RenderJob;
			this.collectToc = job.toc;
			this.renderBlock(job.el, job.parent, job.depth);
		}
		this.collectToc = false;
		if (!this.bookEl) return;
		this.notes = new Footnotes(this.bookEl);
		this.notes.setLinks(!this.isPaged());
		const blocks = this.getScrollBlocks();
		this.blocks = blocks;
		this.bodyIndexes = [];
		this.bodyBlocks = blocks.filter((el, index) => {
			if (el.closest(".fb2-notes")) return false;
			this.bodyIndexes.push(index);
			return true;
		});
		this.lastBlock = blocks[blocks.length - 1] ?? null;
		this.tocLoading = false;
		this.plugin.refreshTocFor(this);
		if (!this.isPaged()) {
			const saved = this.file ? this.plugin.getPosition(this.file.path) : undefined;
			this.restoreScrollPosition(saved?.index ?? 0, saved?.fraction);
			return;
		}
		// The saved block becomes the anchor, and the first layout is made for
		// it. A viewport with no area yet (a tab in the background, a tablet
		// mid-rotation) lays nothing out; the resize observer lays the book out,
		// for the same anchor, once it has one.
		const pos = this.file ? this.plugin.getPosition(this.file.path) : undefined;
		this.pageAnchor = this.resolveAnchor(pos?.index ?? 0);
		// The pages into the block only mean anything for the block they were
		// recorded for.
		this.anchorSubPage = pos && this.pageAnchor === pos.index ? pos.sub ?? 0 : 0;
		if ((!pos || pos.index < 0) && this.notes.labels.size) {
			this.pageAnchor = -1;
			this.anchorSubPage = pos?.sub ?? 0;
		}
		this.positionRestored = true;
		this.recomputePagination();
	}

	// Title page: cover, title, authors, annotation.
	private renderTitleInfo(info: Element, root: HTMLElement) {
		const header = root.createDiv({ cls: "fb2-title-page" });

		const coverImage = info.querySelector("coverpage > image");
		if (coverImage) this.renderImage(coverImage, header, "fb2-cover");

		const title = info.querySelector("book-title")?.textContent?.trim();
		if (title) {
			this.bookTitle = title;
			header.createEl("h1", { text: title, cls: "fb2-book-title" });
		}

		// For each <author>, join first/middle/last name with spaces,
		// skipping missing parts; drop authors that end up empty.
		const authors = Array.from(info.querySelectorAll(":scope > author"))
			.map((a) =>
				["first-name", "middle-name", "last-name"]
					.map((tag) => a.querySelector(tag)?.textContent?.trim())
					.filter(Boolean)
					.join(" ")
			)
			.filter(Boolean);
		if (authors.length) {
			header.createEl("p", { text: authors.join(", "), cls: "fb2-authors" });
		}

		const annotation = info.querySelector("annotation");
		if (annotation) {
			// Queued (not rendered inline): the queue is still empty at this
			// point, so the annotation is rendered in the very first slice.
			this.renderQueue.push(
				...this.childJobs(
					annotation,
					header.createDiv({ cls: "fb2-annotation" }),
					1,
					false
				)
			);
		}
	}

	// The heart of the reader: turns one FB2 block tag into HTML.
	// Leaf blocks (paragraphs, tables...) are rendered immediately; container
	// blocks create their wrapper and queue their children to the FRONT of the
	// render queue, which keeps depth-first document order while letting
	// pumpRenderQueue slice the work across frames.
	private renderBlock(el: Element, parent: HTMLElement, depth: number) {
		const tag = el.localName; // tag name without prefixes, e.g. "section"

		// Case 1: a container tag from BLOCK_CONTAINERS.
		const container = BLOCK_CONTAINERS[tag];
		if (container) {
			const box = parent.createEl(container.tag, { cls: container.cls });
			copyId(el, box);
			this.renderQueue.unshift(
				...this.childJobs(
					el,
					box,
					tag === "section" ? depth + 1 : depth,
					this.collectToc
				)
			);
			return;
		}

		// Case 2: a paragraph tag from BLOCK_PARAGRAPHS.
		const paragraphCls = BLOCK_PARAGRAPHS[tag];
		if (paragraphCls) {
			const p = parent.createEl("p", { cls: paragraphCls });
			copyId(el, p);
			this.renderInlineChildren(el, p);
			return;
		}

		// Case 3: special tags that need their own logic.
		switch (tag) {
			case "title": {
				// Chapter heading. The level (h2, h3...) depends on the section
				// nesting depth; HTML has nothing deeper than h6.
				const level = Math.min(depth + 1, 6);
				const heading = parent.createEl(
					`h${level}` as keyof HTMLElementTagNameMap,
					{ cls: "fb2-title" }
				);
				// An FB2 heading may consist of several <p> elements —
				// render each on its own line (separated by <br>).
				const tocText: string[] = [];
				for (const child of Array.from(el.children)) {
					if (child.localName !== "p") continue;
					if (heading.childNodes.length) heading.createEl("br");
					this.renderInlineChildren(child, heading);
					// TOC text, without the footnote markers a heading may
					// carry — their bare numbers would read as part of it.
					const clone = child.cloneNode(true) as Element;
					for (const note of Array.from(
						clone.querySelectorAll('a[type="note"]')
					)) {
						note.remove();
					}
					const text = clone.textContent?.trim();
					if (text) tocText.push(text);
				}
				// Also add a TOC entry (except inside the footnotes body).
				if (this.collectToc) {
					this.tocItems.push({ text: tocText.join(" "), depth, el: heading });
				}
				break;
			}
			case "empty-line":
				parent.createDiv({ cls: "fb2-empty-line" }); // vertical gap
				break;
			case "image":
				this.renderImage(el, parent, "fb2-image-block");
				break;
			case "table": {
				// Copy <tr> rows and <td>/<th> cells over as they are.
				const table = parent.createEl("table", { cls: "fb2-table" });
				// Avoid splitting a table across a page break in paged mode.
				table.setCssStyles({ breakInside: "avoid" });
				for (const tr of Array.from(el.querySelectorAll("tr"))) {
					const rowEl = table.createEl("tr");
					for (const cell of Array.from(tr.children)) {
						const cellTag = cell.localName === "th" ? "th" : "td";
						this.renderInlineChildren(cell, rowEl.createEl(cellTag));
					}
				}
				break;
			}
			default:
				// Unknown tag: don't render it itself, but keep its content.
				// A tag with element children is walked recursively; a tag
				// holding only text (e.g. <date> inside a poem) degrades to
				// a paragraph so the text isn't silently dropped.
				if (el.children.length) {
					this.renderQueue.unshift(
						...this.childJobs(el, parent, depth, this.collectToc)
					);
				} else {
					const text = el.textContent?.trim();
					if (text) parent.createEl("p", { cls: "fb2-p", text });
				}
		}
	}

	// Renders all content of the element (both tags and text nodes) inline.
	private renderInlineChildren(el: Element, parent: HTMLElement) {
		for (const node of Array.from(el.childNodes)) {
			this.renderInline(node, parent);
		}
	}

	// Renders inline content: text, emphasis, links, footnotes...
	private renderInline(node: Node, parent: HTMLElement) {
		// Plain text between tags — append as is.
		if (node.nodeType === Node.TEXT_NODE) {
			parent.appendText(node.textContent ?? "");
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return; // skip comments etc.
		const el = node as Element;
		const tag = el.localName;

		// Simple tags from INLINE_TAGS: <emphasis> → <em> and so on.
		const htmlTag = INLINE_TAGS[tag];
		if (htmlTag) {
			this.renderInlineChildren(el, parent.createEl(htmlTag));
			return;
		}

		switch (tag) {
			case "image":
				this.renderImage(el, parent, "fb2-image-inline");
				break;
			case "a": {
				const href = getHref(el) ?? "";
				if (el.getAttribute("type") === "note") {
					const raw = (el.textContent ?? "").trim();
					const marker = raw.match(/\d+/)?.[0] ?? raw;
					// Trim a trailing space left by the preceding text so the
					// superscript sits directly on the previous word.
					const prev = parent.lastChild;
					if (prev && prev.nodeType === Node.TEXT_NODE) {
						prev.textContent = (prev.textContent ?? "").replace(/\s+$/, "");
					}
					const sup = parent.createEl("sup", { cls: "fb2-note-ref" });
					if (href.startsWith("#") && href.length > 1) {
						sup.createEl("a", { text: marker, attr: { "data-note": href.slice(1) } });
					} else sup.textContent = marker;
					break;
				}
				const anchor = parent.createEl("a", { cls: "fb2-link" });
				if (href.startsWith("#")) {
					// Internal cross-reference (e.g. chapter): store the target
					// in data-fb2-target — clicks are handled in renderBook.
					anchor.setAttribute("data-fb2-target", href.slice(1));
					anchor.setAttribute("href", "#");
				} else if (/^https?:\/\//i.test(href)) {
					// External link: http(s) only. A malicious file could carry
					// a javascript: or other scheme URL — clicking it would run
					// code in the renderer, so anything else stays inert
					// (the <a> keeps its text but gets no href).
					anchor.setAttribute("href", href);
				}
				this.renderInlineChildren(el, anchor);
				break;
			}
			default:
				// Unknown inline tag — at least render its content.
				this.renderInlineChildren(el, parent);
		}
	}

	// Inserts an image: resolves the "#id" reference to an object URL
	// in the binaries map and creates an <img> element. loading="lazy" defers
	// fetching/decoding until the image approaches the viewport.
	private renderImage(el: Element, parent: HTMLElement, cls: string) {
		const href = getHref(el);
		if (!href || !href.startsWith("#")) return;
		const src = this.binaries.get(href.slice(1));
		if (!src) return;
		const img = parent.createEl("img", { cls });
		img.loading = "lazy";
		img.decoding = "async";
		const pass = this.loadPass;
		const loaded = () => {
			if (pass !== this.loadPass || !img.isConnected) return;
			img.addClass("fb2-image-ready");
			this.geometryChanged();
		};
		img.addEventListener("load", loaded, { once: true });
		img.addEventListener("error", loaded, { once: true });
		img.src = src;
		const alt = el.getAttribute("alt");
		if (alt) img.alt = alt;
		// Block images shouldn't be split across a page break in paged mode.
		if (cls === "fb2-image-block") img.setCssStyles({ breakInside: "avoid" });
	}
}

// ---------------------------------------------------------------------------
// Fb2TocView — the table-of-contents side panel
//
// Computes nothing itself: it displays the tocItems list collected
// by the reader view.
// ---------------------------------------------------------------------------

class Fb2TocView extends ItemView {
	// The reader whose TOC is currently shown (null — none).
	private source: Fb2View | null = null;

	constructor(leaf: WorkspaceLeaf, private plugin: Fb2ReaderPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_TOC;
	}

	getDisplayText(): string {
		return "FB2 table of contents";
	}

	getIcon(): string {
		return "book-open"; // match the reader view's book icon
	}

	async onOpen(): Promise<void> {
		// A deferred sidebar tab may have missed every reader event.
		this.setSource(this.plugin.tocSource);
	}

	// Called by the plugin when the active book changes; re-renders the panel.
	setSource(view: Fb2View | null) {
		this.source = view;
		this.render();
	}

	private updateSearch?: () => void;

	refreshSearch(view: Fb2View) {
		if (view === this.source) this.updateSearch?.();
	}

	private renderSearch(view: Fb2View) {
		const bar = this.contentEl.createDiv({ cls: "fb2-search" });
		const input = bar.createEl("input", {
			type: "text", placeholder: "Search in book", attr: { "aria-label": "Search in book" },
		});
		const actions = bar.createDiv({ cls: "fb2-search-actions" });
		const submit = actions.createEl("button", { text: "Search" });
		const clear = actions.createEl("button", { text: "Clear" });
		const status = bar.createDiv({ cls: "fb2-search-status", attr: { role: "status" } });
		const nav = bar.createDiv({ cls: "fb2-search-actions" });
		const prev = nav.createEl("button", { text: "Previous" });
		const next = nav.createEl("button", { text: "Next" });
		const back = bar.createEl("button", { text: "Return to reading" });
		const update = this.updateSearch = () => {
			if (input.value !== view.searchDraft) input.value = view.searchDraft;
			const search = view.search;
			submit.disabled = !normalizeQuery(input.value);
			clear.disabled = !input.value && !search;
			status.hidden = !search;
			nav.hidden = !search?.total;
			back.hidden = !view.canReturn;
			prev.disabled = !search || search.busy || search.number <= 1;
			next.disabled = !search || search.busy || (search.done && search.number === search.total);
			status.textContent = !search ? "" : search.busy ? "Searching..." : !search.total ? "No matches found" :
				`${search.number} of ${search.total}${search.done ? "" : " found"}`;
		};
		input.oninput = () => { view.searchDraft = input.value; update(); };
		const reveal = (fn: () => void) => {
			this.app.workspace.revealLeaf(view.leaf).then(() => {
				if (view === this.source && bar.isConnected) fn();
			}).catch((error: unknown) => console.error("Could not reveal the book", error));
		};
		submit.onclick = () => reveal(() => view.startSearch());
		clear.onclick = () => view.clearSearch();
		prev.onclick = () => reveal(() => void view.search?.move(-1));
		next.onclick = () => reveal(() => void view.search?.move(1));
		back.onclick = () => reveal(() => view.clearSearch(true));
		update();
	}

	private render() {
		this.updateSearch = undefined;
		const el = this.contentEl;
		el.empty();
		el.addClass("fb2-toc");

		if (!this.source) {
			el.createEl("p", { cls: "fb2-toc-empty", text: "Open an FB2 file to see its table of contents." });
			return;
		}

		el.createDiv({ cls: "fb2-toc-book", text: this.source.getDisplayText() });
		if (!this.source.tocLoading) this.renderSearch(this.source);
		if (this.source.tocLoading || !this.source.tocItems.length) {
			el.createEl("p", {
				cls: "fb2-toc-empty",
				text: this.source.tocLoading ? "Loading book..." : "This book has no chapter headings.",
			});
			return;
		}
		for (const item of this.source.tocItems) {
			// The row is a button in everything but tag name, so it says so and
			// takes focus: a bare div with a click handler cannot be reached by
			// keyboard and is announced as nothing at all.
			const row = el.createDiv({
				cls: "fb2-toc-item",
				text: item.text || "(untitled)",
				attr: { role: "button", tabindex: "0" },
			});
			// Indentation grows with depth to show chapter nesting.
			row.setCssStyles({ paddingLeft: `min(45%, ${(item.depth - 1) * 14 + 6}px)` });
			// Reveal the book tab and scroll to the chapter.
			const open = () => {
				const src = this.source;
				if (!src) return;
				this.app.workspace.revealLeaf(src.leaf)
					.then(() => {
						if (src === this.source && item.el.isConnected) src.revealElement(item.el);
					})
					.catch((error: unknown) => console.error("FB2 Reader could not open the chapter", error));
			};
			row.addEventListener("click", open);
			row.addEventListener("keydown", (e) => {
				if (e.key !== "Enter" && e.key !== " ") return;
				e.preventDefault(); // Space would scroll the panel
				open();
			});
		}
	}
}

// ---------------------------------------------------------------------------
// Fb2ReaderPlugin — the main plugin class
//
// Ties everything together: registers the views, stores and persists
// settings and reading positions, and manages the TOC panel.
// ---------------------------------------------------------------------------

export default class Fb2ReaderPlugin extends Plugin {
	// Settings, persisted to data.json.
	private data: Fb2Data = { settings: { ...DEFAULT_SETTINGS } };
	// Reading positions (file path → position), held in memory and mirrored to
	// localStorage. Never written to data.json — see POSITIONS_KEY.
	private positions: Record<string, ReadingPosition> = {};
	// Deferred saving: write to disk at most once per 2 seconds.
	private saveDataDebounced = debounce(() => this.saveData(this.data), 2000, true);

	async onload() {
		// Load persisted data (data.json). Object.assign layers the stored
		// settings over the defaults, so fields added in a plugin update
		// still get values.
		const previous: unknown = await this.loadData();
		const stored = (previous ?? {}) as LegacyFb2Data;
		// Older installations with no explicit preference used continuous scroll.
		const defaults = previous == null ? DEFAULT_SETTINGS : { ...DEFAULT_SETTINGS, readingMode: "scroll" as const };
		this.data = {
			settings: Object.assign({}, defaults, stored.settings),
			tocPanelCreated: stored.tocPanelCreated === true,
		};
		this.loadPositions(stored);
		this.applySettings();

		// Tell Obsidian how to create our views...
		this.registerView(VIEW_TYPE_FB2, (leaf) => new Fb2View(leaf, this));
		this.registerView(VIEW_TYPE_TOC, (leaf) => new Fb2TocView(leaf, this));
		// ...and that .fb2 files open in the reader.
		this.registerExtensions(["fb2"], VIEW_TYPE_FB2);
		this.addSettingTab(new Fb2SettingTab(this.app, this));

		// Ribbon button that opens the plugin settings.
		this.addRibbonIcon("book-open-text", "FB2 Reader settings", () => {
			// app.setting is an undocumented part of the Obsidian API,
			// so its type has to be spelled out manually.
			const appSetting = (
				this.app as App & {
					setting: { open(): void; openTabById(id: string): void };
				}
			).setting;
			appSetting.open();
			appSetting.openTabById(this.manifest.id);
		});

		// Command palette entry: open the table of contents.
		this.addCommand({
			id: "open-toc",
			name: "Open table of contents",
			callback: () => this.openToc(true),
		});

		// When the active tab changes to a reader, show its TOC in the panel.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf?.view instanceof Fb2View) this.selectReader(leaf.view);
			})
		);

		this.app.workspace.onLayoutReady(() => this.selectReader());

		// A popout window starts with a fresh <body> that has none of our CSS
		// variables or theme classes; re-apply the settings when a window opens
		// and when leaves move between windows. applySettings is idempotent
		// and cheap, so firing it on every layout change costs nothing.
		this.registerEvent(
			this.app.workspace.on("window-open", () => this.applySettings())
		);
		this.registerEvent(
			this.app.workspace.on("layout-change", () => this.applySettings())
		);

		this.registerEvent(this.app.workspace.on("css-change", () => {
			for (const reader of this.tocReaders) reader.paintMatches();
		}));

		// Positions are keyed by file path, so a renamed or moved book has to take
		// its entry along or it reopens at page one.
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) =>
				this.movePositions(file.path, oldPath)
			)
		);
	}

	// Called when the plugin is disabled: save data and remove every trace
	// of our settings from <body> (CSS variables and theme classes).
	onunload() {
		this.tocReaders = [];
		// Cancel before saving by hand: a debounced write landing after the plugin
		// is gone would overwrite what we are about to put on disk.
		this.saveDataDebounced.cancel();
		void this.saveData(this.data);
		this.savePositions();
		for (const body of this.readerBodies()) {
			body.style.removeProperty("--fb2-font-family");
			body.style.removeProperty("--fb2-font-size");
			body.style.removeProperty("--fb2-line-height");
			body.style.removeProperty("--fb2-text-color");
			body.removeClass(
				"fb2-theme-dark",
				"fb2-theme-light",
				"fb2-theme-sepia",
				"fb2-theme-solarized-dark"
			);
		}
	}

	// --- Settings ---

	get fb2Settings(): Fb2Settings {
		return this.data.settings;
	}

	// Applies the settings to the page by writing them into CSS variables
	// on <body>; styles.css reads them and styles the book. This keeps the
	// code and the styling decoupled. A reader may live in a popout window,
	// whose document has its own <body> — write to every one of them.
	applySettings() {
		for (const body of this.readerBodies()) this.applySettingsTo(body);
	}

	// The <body> of the main window plus of every window holding a reader.
	private readerBodies(): HTMLElement[] {
		const bodies = new Set<HTMLElement>([document.body]);
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_FB2)) {
			bodies.add(leaf.view.containerEl.doc.body);
		}
		return Array.from(bodies);
	}

	private applySettingsTo(body: HTMLElement) {
		const s = this.data.settings;
		if (s.fontFamily) body.style.setProperty("--fb2-font-family", s.fontFamily);
		else body.style.removeProperty("--fb2-font-family");
		body.style.setProperty("--fb2-font-size", `${s.fontSize}px`);
		body.style.setProperty("--fb2-line-height", `${s.lineHeight}`);
		body.toggleClass("fb2-theme-dark", s.theme === "dark");
		body.toggleClass("fb2-theme-light", s.theme === "light");
		body.toggleClass("fb2-theme-sepia", s.theme === "sepia");
		body.toggleClass("fb2-theme-solarized-dark", s.theme === "solarized-dark");
		if (s.textColor) body.style.setProperty("--fb2-text-color", s.textColor);
		else body.style.removeProperty("--fb2-text-color");
	}

	// Apply and (deferred) save — called from the settings tab.
	saveSettings() {
		// Readers capture their current block synchronously and measure the
		// replacement layout on the next frame, after the new CSS is applied.
		this.refreshReaders();
		this.applySettings();
		this.saveDataDebounced();
	}

	// Let every open reader react to a settings change: the reading mode may
	// have flipped, or a metric (font, size, line height, theme) that affects
	// where pages break may have changed.
	private refreshReaders() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_FB2)) {
			if (leaf.view instanceof Fb2View) leaf.view.onSettingsChanged();
		}
	}

	// --- Reading positions ---

	getPosition(path: string): ReadingPosition | undefined {
		return this.positions[path];
	}

	// Records where the reader is in a book and writes it out at once if they
	// moved. The write is a synchronous localStorage call — cheap, and every
	// caller is already paced (a page turn, a scroll settling) — and it must
	// not wait: on a phone or tablet the app can be suspended and dropped at
	// any moment, and a deferred write was a reading session's last position
	// simply never landing.
	setPosition(path: string, index: number, sub = 0, fraction?: number) {
		const prev = this.positions[path];
		this.positions[path] = { index, sub, fraction, ts: Date.now() };
		// Same place; only the time moved.
		if (prev?.index === index && (prev.sub ?? 0) === sub && prev.fraction === fraction) return;
		this.prunePositions();
		this.savePositions();
	}

	// Follows a rename: moves the entry of the file itself, and — since a folder
	// rename is reported as one event for the folder — the entries of every book
	// underneath it, which are matched by path prefix.
	private movePositions(path: string, oldPath: string) {
		const prefix = `${oldPath}/`;
		const moved: Record<string, ReadingPosition> = {};
		let changed = false;
		for (const [key, pos] of Object.entries(this.positions)) {
			if (key === oldPath) {
				moved[path] = pos;
				changed = true;
			} else if (key.startsWith(prefix)) {
				moved[path + key.slice(oldPath.length)] = pos;
				changed = true;
			} else {
				moved[key] = pos;
			}
		}
		if (!changed) return;
		this.positions = moved;
		this.savePositions();
	}

	// Reads the positions saved on this device. Versions up to 0.2.0 kept them
	// in data.json; if such entries are still there they are moved over once
	// and stripped from the file, so an update does not lose reading progress.
	private loadPositions(stored: LegacyFb2Data) {
		const local = this.app.loadLocalStorage(POSITIONS_KEY) as
			| Record<string, ReadingPosition>
			| null;
		this.positions = local ?? {};
		if (!stored.positions) return;
		// Local entries win: they are this device's own, newer history.
		this.positions = Object.assign({}, stored.positions, this.positions);
		this.prunePositions();
		this.savePositions();
		void this.saveData(this.data); // rewrites data.json without positions
	}

	private savePositions() {
		this.app.saveLocalStorage(POSITIONS_KEY, this.positions);
	}

	// Keep positions for the 300 most recent books only, so the stored table
	// does not grow forever; the oldest entries are dropped.
	private prunePositions() {
		const entries = Object.entries(this.positions);
		if (entries.length <= 300) return;
		entries.sort((a, b) => b[1].ts - a[1].ts); // newest first
		this.positions = Object.fromEntries(entries.slice(0, 300));
	}

	// --- TOC panel ---

	// Most recently focused first. Sidebar focus must not displace a book,
	// and a background render finishing must not change the selection.
	private tocReaders: Fb2View[] = [];
	private creatingToc?: Promise<WorkspaceLeaf>;

	get tocSource(): Fb2View | null {
		return this.tocReaders[0] ?? null;
	}

	trackReader(view: Fb2View) {
		if (!this.tocReaders.includes(view)) this.tocReaders.push(view);
		if (view === this.tocSource) this.refreshTocFor(view);
		else this.selectReader();
	}

	private selectReader(view?: Fb2View) {
		const workspace = this.app.workspace;
		const reader = view ?? workspace.getActiveViewOfType(Fb2View) ?? workspace.getMostRecentLeaf()?.view;
		if (!(reader instanceof Fb2View)) return;
		const index = this.tocReaders.indexOf(reader);
		if (index <= 0) return;
		this.tocReaders.splice(index, 1);
		this.tocReaders.unshift(reader);
		this.refreshTocFor(reader);
	}

	refreshSearchFor(view: Fb2View) {
		if (view !== this.tocSource) return;
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TOC)) {
			if (leaf.view instanceof Fb2TocView) leaf.view.refreshSearch(view);
		}
	}

	refreshTocFor(view: Fb2View | null) {
		if (view !== this.tocSource) return;
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TOC)) {
			if (leaf.view instanceof Fb2TocView) leaf.view.setSource(view);
		}
	}

	clearTocFor(view: Fb2View) {
		const index = this.tocReaders.indexOf(view);
		if (index < 0) return;
		this.tocReaders.splice(index, 1);
		if (index === 0) this.refreshTocFor(this.tocSource);
	}

	// Only add a sidebar tab automatically once. Never reveal it on startup.
	ensureTocPanel() {
		if (this.data.tocPanelCreated) return;
		this.app.workspace.onLayoutReady(() => {
			if (this.tocSource && !this.data.tocPanelCreated) void this.openToc(false);
		});
	}

	// Share creation between simultaneous book opens and the command.
	private getTocLeaf() {
		if (this.creatingToc) return this.creatingToc;
		const workspace = this.app.workspace;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_TOC)[0];
		if (existing) return existing;
		const leaf = workspace.getRightLeaf(false);
		if (!leaf) return null;
		this.creatingToc = leaf.setViewState({ type: VIEW_TYPE_TOC, active: false })
			.then(() => leaf)
			.finally(() => { this.creatingToc = undefined; });
		return this.creatingToc;
	}

	private async openToc(reveal: boolean) {
		const workspace = this.app.workspace;
		if (reveal) this.selectReader();
		try {
			const leaf = await this.getTocLeaf();
			if (!leaf) return;
			if (!this.data.tocPanelCreated) {
				this.data.tocPanelCreated = true;
				this.saveDataDebounced();
			}
			if (reveal) await workspace.revealLeaf(leaf);
			// A different reader may have become active during the await.
			if (leaf.view instanceof Fb2TocView) leaf.view.setSource(this.tocSource);
		} catch (error) {
			console.error("FB2 Reader could not open the table of contents", error);
		}
	}
}

// ---------------------------------------------------------------------------
// Fb2SettingTab — the settings tab
//
// On Obsidian 1.13+ the tab is rendered declaratively from
// getSettingDefinitions(), which also feeds the settings search. The
// imperative display()/render() pair below is the fallback for older
// versions and is not called when definitions are provided.
// ---------------------------------------------------------------------------

class Fb2SettingTab extends PluginSettingTab {
	private plugin: Fb2ReaderPlugin;
	// Render counter — guards against a race (see the comment in render).
	private renderToken = 0;
	// The system font list is fetched once, asynchronously; the tab
	// re-renders when it arrives (see fontDefinition).
	private fontsRequested = false;

	constructor(app: App, plugin: Fb2ReaderPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	// --- Declarative settings (Obsidian 1.13+) ---

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: "Theme",
				desc: "Color scheme for the reading area.",
				control: {
					type: "dropdown",
					key: "theme",
					defaultValue: "",
					options: {
						"": "Same as Obsidian",
						light: "Light",
						dark: "Dark",
						sepia: "Sepia",
						"solarized-dark": "Solarized dark",
					},
				},
			},
			{
				name: "Reading mode",
				desc: "Continuous scroll, or turn one page at a time.",
				control: {
					type: "dropdown",
					key: "readingMode",
					defaultValue: "scroll",
					options: {
						scroll: "Scroll (infinite page)",
						paged: "Paged",
					},
				},
			},
			{
				name: "Text color",
				desc: "Color of the main book text. Default follows the theme.",
				control: {
					type: "dropdown",
					key: "textColor",
					defaultValue: "",
					options: this.textColorOptions(),
				},
			},
			this.fontDefinition(),
			{
				name: "Font size",
				desc: "Book text size in pixels (8–72).",
				control: {
					type: "number",
					key: "fontSize",
					defaultValue: DEFAULT_SETTINGS.fontSize,
					min: 8,
					max: 72,
					step: 1,
					validate: (v) =>
						Number.isFinite(v) && v >= 8 && v <= 72
							? undefined
							: "Enter a number between 8 and 72.",
				},
			},
			{
				name: "Line height",
				desc: "Line spacing multiplier (1–3), e.g. 1.5.",
				control: {
					type: "number",
					key: "lineHeight",
					defaultValue: DEFAULT_SETTINGS.lineHeight,
					min: 1,
					max: 3,
					step: 0.05,
					validate: (v) =>
						Number.isFinite(v) && v >= 1 && v <= 3
							? undefined
							: "Enter a number between 1 and 3.",
				},
			},
			{
				name: "Reset to defaults",
				action: () => {
					Object.assign(this.plugin.fb2Settings, DEFAULT_SETTINGS);
					this.plugin.saveSettings();
					this.refreshTab(); // re-render with the restored values
				},
			},
		];
	}

	// Re-render the tab. SettingTab.update() exists only on Obsidian 1.13+
	// (above our minAppVersion), so it is looked up at runtime; older
	// versions use the imperative renderer directly.
	private refreshTab(): void {
		const tab = this as unknown as { update?: () => void };
		if (typeof tab.update === "function") tab.update();
		else void this.render();
	}

	getControlValue(key: string): unknown {
		return this.plugin.fb2Settings[key as keyof Fb2Settings];
	}

	setControlValue(key: string, value: unknown): void {
		if (typeof value === "string") value = value.trim();
		(this.plugin.fb2Settings as unknown as Record<string, unknown>)[key] =
			value;
		this.plugin.saveSettings();
	}

	// Text color presets, plus the saved color as an extra option when it is
	// not in the list (e.g. hand-edited in data.json), so the selection
	// doesn't get lost.
	private textColorOptions(): Record<string, string> {
		const options: Record<string, string> = {};
		const current = this.plugin.fb2Settings.textColor;
		if (current && !(current in TEXT_COLORS)) options[current] = current;
		return Object.assign(options, TEXT_COLORS);
	}

	// Font: a dropdown when the system font list is available, otherwise
	// (no permission, unsupported platform) a plain text field.
	// getSettingDefinitions is synchronous, so the first call kicks off the
	// async font query and re-renders the tab once the list arrives.
	private fontDefinition(): SettingDefinitionItem {
		const fonts = cachedSystemFonts;
		if (!fonts) {
			// iOS/iPadOS can't enumerate fonts: offer the standard system
			// fonts as suggestions while still allowing a custom name.
			if (Platform.isIosApp) {
				return {
					name: "Font",
					desc: IOS_FONT_DESC,
					render: (setting) =>
						this.addFontSuggestInput(setting, IOS_SYSTEM_FONTS),
				};
			}
			if (!this.fontsRequested) {
				this.fontsRequested = true;
				void getSystemFonts().then((families) => {
					if (families.length) this.refreshTab();
				});
			}
			return {
				name: "Font",
				desc:
					"Font family for book text. " +
					"Leave empty to use the Obsidian theme font.",
				control: {
					type: "text",
					key: "fontFamily",
					placeholder: "Same as Obsidian",
				},
			};
		}
		const options: Record<string, string> = { "": "Same as Obsidian" };
		const current = this.plugin.fb2Settings.fontFamily;
		if (current && !fonts.includes(current)) options[current] = current;
		for (const family of fonts) options[family] = family;
		return {
			name: "Font",
			desc: "Font used for book text.",
			control: {
				type: "dropdown",
				key: "fontFamily",
				defaultValue: "",
				options,
			},
		};
	}

	// Font input backed by a <datalist>: a dropdown of the given suggestions
	// that still accepts any typed value. Used on iOS/iPadOS, where the
	// installed fonts can't be queried.
	private addFontSuggestInput(setting: Setting, suggestions: string[]): void {
		setting.addText((text) => {
			text
				.setPlaceholder("Same as Obsidian")
				.setValue(this.plugin.fb2Settings.fontFamily)
				.onChange((value) => {
					this.plugin.fb2Settings.fontFamily = value.trim();
					this.plugin.saveSettings();
				});
			const input = text.inputEl;
			const host = input.parentElement;
			if (!host) return;
			const datalist = host.createEl("datalist", {
				attr: { id: "fb2-font-suggestions" },
			});
			for (const family of suggestions) {
				datalist.createEl("option").value = family;
			}
			input.setAttribute("list", datalist.id);
		});
	}

	// --- Imperative fallback for Obsidian older than 1.13 ---

	display(): void {
		// render is async (it awaits the font list); fire and forget.
		void this.render();
	}

	// Helper: a numeric field accepting only values within [min, max].
	// Used twice — for font size and line height.
	private addNumberSetting(
		name: string,
		desc: string,
		min: number,
		max: number,
		step: string,
		getValue: () => number,
		setValue: (n: number) => void
	) {
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = String(min);
				text.inputEl.max = String(max);
				text.inputEl.step = step;
				text.setValue(String(getValue())).onChange((value) => {
					const n = Number(value);
					// Not a number or out of range — simply don't save.
					if (!Number.isFinite(n) || n < min || n > max) return;
					setValue(n);
					this.plugin.saveSettings();
				});
			});
	}

	private async render(): Promise<void> {
		const token = ++this.renderToken;
		const fonts = await getSystemFonts();
		// While we were awaiting the font list the user may have closed and
		// reopened the settings, starting a newer render. If our token is
		// no longer the latest, quietly yield to the newer one.
		if (token !== this.renderToken) return;

		const { containerEl } = this;
		containerEl.empty();

		// Reader color theme.
		new Setting(containerEl)
			.setName("Theme")
			.setDesc("Color scheme for the reading area.")
			.addDropdown((dd) =>
				dd
					.addOption("", "Same as Obsidian")
					.addOption("light", "Light")
					.addOption("dark", "Dark")
					.addOption("sepia", "Sepia")
					.addOption("solarized-dark", "Solarized dark")
					.setValue(this.plugin.fb2Settings.theme)
					.onChange((value) => {
						this.plugin.fb2Settings.theme = value as Fb2Theme;
						this.plugin.saveSettings();
					})
			);

		// Reading layout: continuous scroll or page-by-page.
		new Setting(containerEl)
			.setName("Reading mode")
			.setDesc("Continuous scroll, or turn one page at a time.")
			.addDropdown((dd) =>
				dd
					.addOption("scroll", "Scroll (infinite page)")
					.addOption("paged", "Paged")
					.setValue(this.plugin.fb2Settings.readingMode)
					.onChange((value) => {
						this.plugin.fb2Settings.readingMode = value as ReadingMode;
						this.plugin.saveSettings();
					})
			);

		// Text color: presets from TEXT_COLORS. If the saved color is not in
		// the list (e.g. hand-edited in data.json), add it as an extra option
		// so the selection doesn't get lost.
		new Setting(containerEl)
			.setName("Text color")
			.setDesc("Color of the main book text. Default follows the theme.")
			.addDropdown((dd) => {
				const current = this.plugin.fb2Settings.textColor;
				if (current && !(current in TEXT_COLORS)) {
					dd.addOption(current, current);
				}
				for (const [value, label] of Object.entries(TEXT_COLORS)) {
					dd.addOption(value, label);
				}
				dd.setValue(current).onChange((value) => {
					this.plugin.fb2Settings.textColor = value;
					this.plugin.saveSettings();
				});
			});

		// Font: a dropdown when the system font list is available; on
		// iOS/iPadOS a text field with a datalist of standard system fonts;
		// otherwise (no permission, unsupported platform) a plain text field.
		const fontSetting = new Setting(containerEl).setName("Font");
		if (fonts.length) {
			fontSetting.setDesc("Font used for book text.").addDropdown((dd) => {
				dd.addOption("", "Same as Obsidian");
				const current = this.plugin.fb2Settings.fontFamily;
				if (current && !fonts.includes(current)) {
					dd.addOption(current, current);
				}
				for (const family of fonts) dd.addOption(family, family);
				dd.setValue(current).onChange((value) => {
					this.plugin.fb2Settings.fontFamily = value;
					this.plugin.saveSettings();
				});
			});
		} else if (Platform.isIosApp) {
			// iOS/iPadOS can't enumerate fonts: offer the standard system
			// fonts as suggestions while still allowing a custom name.
			fontSetting.setDesc(IOS_FONT_DESC);
			this.addFontSuggestInput(fontSetting, IOS_SYSTEM_FONTS);
		} else {
			fontSetting
				.setDesc(
					"System font list is unavailable; type a font family name. " +
						"Leave empty to use the Obsidian theme font."
				)
				.addText((text) =>
					text
						.setPlaceholder("Same as Obsidian")
						.setValue(this.plugin.fb2Settings.fontFamily)
						.onChange((value) => {
							this.plugin.fb2Settings.fontFamily = value.trim();
							this.plugin.saveSettings();
						})
				);
		}

		this.addNumberSetting(
			"Font size",
			"Book text size in pixels (8–72).",
			8,
			72,
			"1",
			() => this.plugin.fb2Settings.fontSize,
			(n) => (this.plugin.fb2Settings.fontSize = n)
		);

		this.addNumberSetting(
			"Line height",
			"Line spacing multiplier (1–3), e.g. 1.5.",
			1,
			3,
			"0.05",
			() => this.plugin.fb2Settings.lineHeight,
			(n) => (this.plugin.fb2Settings.lineHeight = n)
		);

		// Reset button: restore defaults and re-render the tab so the
		// controls show the new values.
		new Setting(containerEl).addButton((btn) =>
			btn.setButtonText("Reset to defaults").onClick(() => {
				Object.assign(this.plugin.fb2Settings, DEFAULT_SETTINGS);
				this.plugin.saveSettings();
				this.refreshTab();
			})
		);
	}
}
