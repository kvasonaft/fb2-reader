import { paginate, type Line, type Page } from "./pagination";
import type { Footnotes } from "./footnotes";

const RULE = 9; // border and padding in .fb2-footer
const GAP = 6;

// Read actual text runs, not block rectangles. A paragraph can occupy many
// pages. Superscripts and emphasis produce extra rectangles on the same line.
function* measure(root: HTMLElement): Generator<void, Line[]> {
	const doc = root.ownerDocument;
	const origin = root.getBoundingClientRect().top;
	const range = doc.createRange();
	const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			if (node.parentElement?.tagName === "TR") return NodeFilter.FILTER_REJECT;
			if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
			const el = node as HTMLElement;
			if (el.classList.contains("fb2-notes")) return NodeFilter.FILTER_REJECT;
			return el.tagName === "IMG" || el.tagName === "TR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
		}
	});
	const lines: Line[] = [];
	while (walker.nextNode()) {
		const node = walker.currentNode;
		const parent = node.parentElement!;
		const id = parent.dataset.note;
		const heading = !!parent.closest(".fb2-title, .fb2-subtitle");
		range.selectNodeContents(node);
		const rects = node.nodeType === Node.TEXT_NODE ? range.getClientRects()
			: (node as HTMLElement).getClientRects();
		for (const rect of Array.from(rects)) {
			if (!rect.width || !rect.height) continue;
			const top = rect.top - origin;
			const bottom = rect.bottom - origin;
			let line = lines[lines.length - 1];
			// At tight line spacing the font boxes of adjacent baselines
			// overlap a little. Only a substantial overlap is an inline run.
			if (!line || line.bottom - top < Math.min(rect.height, line.bottom - line.top) * 0.25) {
				line = { top, bottom, keepNext: heading };
				lines.push(line);
			} else {
				line.top = Math.min(line.top, top);
				line.bottom = Math.max(line.bottom, bottom);
			}
			if (id) (line.refs ??= []).push(id);
			if (node.nodeName === "TR") {
				for (const ref of (node as HTMLElement).querySelectorAll<HTMLElement>("[data-note]")) {
					(line.refs ??= []).push(ref.dataset.note!);
				}
			}
		}
		yield;
	}
	// Leave a little room for glyphs extending beyond their nominal bounds,
	// without counting the same space twice at a page break.
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const pad = i ? Math.min(2, (line.top - lines[i - 1].bottom) / 2) : 2;
		if (i) lines[i - 1].bottom += pad;
		line.top -= pad;
	}
	if (lines.length) lines[lines.length - 1].bottom += 2;
	return lines;
}

interface Layout {
	lineHeight: number;
	pages: Page[];
	bodyPages: number[];
	sources: Map<string, HTMLElement>;
	rows: Map<string, Line[]>;
}

// The book stays intact. A clipped window reveals exactly one run of lines.
// Note fragments are independent clips, so a split never rewraps a word.
export class PageRenderer {
	private book: HTMLElement;
	private notes: Footnotes;
	private frame: HTMLElement;
	private sheet: HTMLElement;
	private clip: HTMLElement;
	private footer: HTMLElement;
	private layout?: Layout;
	private staging?: HTMLElement;
	private cached?: { width: number; body: Line[]; sources: Map<string, HTMLElement>; rows: Map<string, Line[]> };
	private task = 0;
	private version = 0;

	constructor(book: HTMLElement, notes: Footnotes) {
		this.book = book;
		this.notes = notes;
		this.frame = book.parentElement!.createDiv({ cls: "fb2-paper" });
		this.sheet = this.frame.createDiv({ cls: "fb2-sheet" });
		this.clip = this.sheet.createDiv({ cls: "fb2-clip" });
		this.clip.appendChild(book);
		this.footer = this.sheet.createDiv({ cls: "fb2-footer" });
		this.footer.hidden = true;
	}

	cancel() {
		this.version++;
		this.frame.ownerDocument.defaultView!.cancelAnimationFrame(this.task);
		this.staging?.remove();
		this.staging = undefined;
	}

	destroy() {
		this.cancel();
		this.frame.before(this.book);
		this.frame.remove();
		this.book.setCssStyles({ transform: "" });
	}

	invalidate() {
		this.cached = undefined;
		this.cancel();
	}

	private *build(stage: HTMLElement, width: number, height: number): Generator<void, Layout | null> {
		if (this.cached?.width === width) {
			const { body, sources, rows } = this.cached;
			return this.compose(body, sources, rows, height);
		}
		const sources = new Map<string, HTMLElement>();
		const rows = new Map<string, Line[]>();
		// Batch DOM writes before the geometry reads. On resize, the current
		// page stays in place until its replacement is completely measured.
		const flow = this.layout ? this.book.cloneNode(true) as HTMLElement : this.book;
		if (flow !== this.book) {
			flow.setCssStyles({ transform: "" });
			stage.appendChild(flow);
		}
		const bank = stage.createDiv({ cls: "fb2-note-bank" });
		for (const id of this.notes.labels.keys()) {
			const el = this.notes.copy(id);
			bank.appendChild(el);
			sources.set(id, el);
			yield;
		}
		const body = yield* measure(flow);
		for (const [id, source] of sources) {
			const lines = yield* measure(source);
			if (!lines.length) return null;
			rows.set(id, lines);
		}
		bank.remove();
		if (!flow.querySelector("img")) {
			this.cached = { width, body, sources, rows };
		}
		return this.compose(body, sources, rows, height);
	}

	private compose(body: Line[], sources: Map<string, HTMLElement>, rows: Map<string, Line[]>, height: number) {
		const lineHeight = parseFloat(this.book.ownerDocument.defaultView!.getComputedStyle(this.book).lineHeight);
		const pages = paginate(body, rows, height, RULE, GAP, lineHeight);
		if (!pages?.length) return null;
		const bodyPages = pages.flatMap((p, i) => p.start < p.end ? [i] : []);
		return { pages, bodyPages, sources, rows, lineHeight };
	}

	layoutFor(width: number, done: (count: number) => void) {
		this.cancel();
		const version = this.version;
		const win = this.frame.ownerDocument.defaultView!;
		const stage = this.staging = this.frame.createDiv({ cls: "fb2-stage" });
		const height = this.frame.clientHeight;
		const sizePage = (el: HTMLElement) => {
			el.setCssStyles({ width: `${width}px` });
			el.setCssProps({ "--fb2-paper-height": `${height}px` });
		};
		sizePage(stage);
		if (!this.layout) sizePage(this.frame);
		const work = this.build(stage, width, height);
		const step = () => {
			if (version !== this.version) return;
			const deadline = win.performance.now() + 9;
			for (;;) {
				const next = work.next();
				if (next.done) {
					stage.remove();
					this.staging = undefined;
					if (next.value) {
						this.layout = next.value;
						this.sheet.setCssStyles({ height: `${height}px` });
						sizePage(this.frame);
					}
					done(next.value?.pages.length ?? 0);
					return;
				}
				if (win.performance.now() >= deadline) {
					this.task = win.requestAnimationFrame(step);
					return;
				}
			}
		};
		step();
	}

	pageOf(el: HTMLElement | Range, last = false) {
		if (!this.layout) return 0;
		const { pages, bodyPages } = this.layout;
		const rect = el.getBoundingClientRect();
		const y = (last ? rect.bottom - 2 : rect.top + 2) - this.book.getBoundingClientRect().top;
		// Continuation-only pages have no body coordinates. Associate them
		// with the preceding block so a saved subpage can still reach them.
		let lo = 0, hi = bodyPages.length - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			const before = last ? pages[bodyPages[mid + 1]].top > y : pages[bodyPages[mid]].bottom > y;
			if (before) hi = mid;
			else lo = mid + 1;
		}
		return last ? (bodyPages[lo + 1] ?? pages.length) - 1 : bodyPages[lo];
	}

	show(index: number) {
		if (!this.layout) return;
		const { pages, sources, rows } = this.layout;
		const page = pages[index];
		this.clip.setCssStyles({ height: `${page.bottom - page.top}px` });
		this.book.setCssStyles({ transform: `translateY(${-page.top}px)` });
		this.footer.replaceChildren();
		this.footer.hidden = !page.notes.length;
		this.footer.setCssStyles({ marginTop: page.start < page.end ? `${this.layout.lineHeight}px` : "0" });
		for (const part of page.notes) {
			const box = this.footer.createDiv({ cls: "fb2-note-part" });
			const label = box.createDiv({ cls: "fb2-note-number" });
			label.textContent = this.notes.labels.get(part.id)!;
			if (part.start) box.dataset.continuation = "true";
			const clip = box.createDiv({ cls: "fb2-clip" });
			clip.setCssStyles({ height: `${part.height}px` });
			const text = sources.get(part.id)!.cloneNode(true) as HTMLElement;
			const top = rows.get(part.id)![part.start].top;
			text.setCssStyles({ transform: `translateY(${-top}px)` });
			clip.appendChild(text);
		}
	}
}
