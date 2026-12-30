import { textRanges, type BookSearch, type Match, type Point } from "./search";

// Locate a single character, not the bounding box of a multi-page paragraph.
export function character(point: Point, end = false) {
	const range = point.node.ownerDocument.createRange();
	const offset = point.offset - (end ? 1 : 0);
	range.setStart(point.node, offset);
	range.setEnd(point.node, offset + 1);
	return range;
}

function lowerBound(items: Match[], before: (item: Match) => boolean) {
	let lo = 0, hi = items.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (before(items[mid])) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

export class SearchHighlights {
	private registered: [Highlight, Range][] = [];
	private overlay?: HTMLElement;
	private frame = 0;
	private revision = 0;
	private win: Window;

	constructor(private book: HTMLElement, private host: HTMLElement) {
		this.win = book.ownerDocument.defaultView!;
	}

	clear() {
		this.revision++;
		this.win.cancelAnimationFrame(this.frame);
		this.removeRanges();
	}

	private removeRanges() {
		// Registries are shared by all reader panes in the same document.
		for (const [group, range] of this.registered) group.delete(range);
		this.registered = [];
		this.overlay?.remove();
		this.overlay = undefined;
	}

	update(search: BookSearch, columns: boolean) {
		const revision = ++this.revision;
		this.win.cancelAnimationFrame(this.frame);
		this.win = this.book.ownerDocument.defaultView!;
		this.frame = this.win.requestAnimationFrame(() => void this.paint(search, columns, revision));
	}

	private async paint(search: BookSearch, columns: boolean, revision: number) {
		const stale = () => revision !== this.revision;
		const { book, host } = this;
		const viewport = (book.closest(".fb2-clip") ?? host).getBoundingClientRect();
		if (!viewport.width || !viewport.height) { this.removeRanges(); return; }
		const before = (hit: Match) => {
			const rect = character(hit.end, true).getBoundingClientRect();
			return columns ? rect.right <= viewport.left : rect.bottom <= viewport.top;
		};
		const inside = (hit: Match) => {
			const rect = character(hit.start).getBoundingClientRect();
			return columns ? rect.left < viewport.right : rect.top < viewport.bottom;
		};
		const visible: [Range, boolean][] = [];
		const batches = search.batches;
		for (let i = lowerBound(batches, before); i < batches.length && inside(batches[i]); i++) {
			const hits = await search.results(i, stale);
			if (stale()) return;
			const end = lowerBound(hits, inside);
			for (let j = lowerBound(hits, before); j < end; j++) {
				const active = batches[i].before + j + 1 === search.number;
				for (const range of textRanges(book, hits[j])) visible.push([range, active]);
			}
		}
		this.removeRanges();
		if (!visible.length) return;
		const win = book.ownerDocument.defaultView!;
		const ink = win.getComputedStyle(book).color;
		let paper = "transparent";
		for (let el: HTMLElement | null = host; el; el = el.parentElement) {
			paper = win.getComputedStyle(el).backgroundColor;
			if (paper !== "rgba(0, 0, 0, 0)" && paper !== "transparent") break;
		}
		if (paper === "transparent" || paper === "rgba(0, 0, 0, 0)") paper = "var(--background-primary, white)";
		book.setCssProps({ "--fb2-search-ink": ink, "--fb2-search-paper": paper });
		if (win.CSS?.highlights && win.Highlight) {
			for (const [range, active] of visible) {
				const name = active ? "fb2-current" : "fb2-found";
				let group = win.CSS.highlights.get(name);
				if (!group) {
					group = new win.Highlight();
					win.CSS.highlights.set(name, group);
				}
				group.add(range);
				this.registered.push([group, range]);
			}
			return;
		}

		// Older webviews: paint separate, clipped text runs over the reader.
		// Nothing is inserted into the measured book or its text nodes.
		const layer = this.overlay = host.createDiv({ cls: "fb2-search-overlay" });
		layer.setAttribute("aria-hidden", "true");
		const bounds = host.getBoundingClientRect();
		layer.setCssStyles({
			left: viewport.left - bounds.left + "px", top: viewport.top - bounds.top + host.scrollTop + "px",
			width: viewport.width + "px", height: viewport.height + "px", color: paper,
		});
		for (const [range, active] of visible) this.draw(layer, range, viewport, ink, active);
	}

	private draw(layer: HTMLElement, range: Range, bounds: DOMRect, ink: string, active: boolean) {
		const rects = range.getClientRects();
		if (!rects.length) return;
		if (rects.length > 1 && range.endOffset - range.startOffset > 1) {
			const mid = (range.startOffset + range.endOffset) >> 1;
			const left = range.cloneRange();
			left.setEnd(range.startContainer, mid);
			range.setStart(range.startContainer, mid);
			this.draw(layer, left, bounds, ink, active);
			this.draw(layer, range, bounds, ink, active);
			return;
		}
		const rect = rects[0];
		const style = this.win.getComputedStyle(range.startContainer.parentElement!);
		layer.createDiv({ text: range.toString() }).setCssStyles({
			top: rect.top - bounds.top + "px", left: rect.left - bounds.left + "px",
			font: style.font, lineHeight: rect.height + "px", backgroundColor: ink,
			textDecoration: active ? "underline" : "none",
		});
	}
}
