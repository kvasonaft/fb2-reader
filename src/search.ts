// Positions refer to the original DOM, including offsets inside long paragraphs.
// No concatenated copy of the book or live Range per search result is needed.
export interface Point { node: Text; offset: number }
export interface Match { start: Point; end: Point }
interface Batch extends Match { before: number; count: number }

const WINDOW = 32768;
const separator = /[\p{P}\s]/u;
function fold(c: string) {
	return separator.test(c) ? " " : c.toLowerCase().replace("ς", "σ");
}

export function normalizeQuery(value: string) {
	return Array.from(value, fold).join("").replace(/ +/g, " ").trim();
}

// A streaming prefix matcher. Keep only the origins of the last query-length
// characters. Inline formatting and chunk boundaries do not end a word.
class Matcher {
	private readonly pattern: string[];
	private prefix: number[] = [0];
	private origins: Point[] = [];
	private index = 0;
	private matched = 0;
	private space = false;

	constructor(query: string) {
		const p = Array.from(query);
		this.pattern = p;
		for (let i = 1, n = 0; i < p.length; i++) {
			while (n && p[i] !== p[n]) n = this.prefix[n - 1];
			if (p[i] === p[n]) n++;
			this.prefix.push(n);
		}
	}

	push(c: string, node: Text, offset: number): Match | undefined {
		const token = fold(c);
		if (token === " " && this.space) return;
		this.space = token === " ";
		const p = this.pattern;
		for (const char of token) {
			while (this.matched && p[this.matched] !== char) this.matched = this.prefix[this.matched - 1];
			if (p[this.matched] === char) this.matched++;
			if (char === p[0]) this.origins[this.index] = { node, offset };
			this.index = (this.index + 1) % p.length;
			if (this.matched === p.length) {
				this.matched = 0;
				return { start: this.origins[this.index], end: { node, offset: offset + c.length } };
			}
		}
	}
}

function walkerFor(root: HTMLElement) {
	return root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
			const el = node as HTMLElement;
			if (el.matches(".fb2-notes, .fb2-note-ref")) return NodeFilter.FILTER_REJECT;
			return el.tagName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
		},
	});
}

// Yield matches immediately, and yield control regularly even without hits.
// A new batch begins every WINDOW UTF-16 units. The matcher spans batches.
function* scan(root: HTMLElement, query: string, from?: Point) {
	const walker = walkerFor(root);
	const matcher = new Matcher(query);
	let node: Node | null = from?.node ?? walker.nextNode();
	if (from) walker.currentNode = from.node;
	let offset = from?.offset ?? 0;
	let block: Element | null = null;
	let consumed = 0;
	while (node) {
		if (node.nodeType === Node.TEXT_NODE) {
			const text = node as Text;
			const parent = text.parentElement!.closest("p,h1,h2,h3,h4,h5,h6,td,th");
			if (parent !== block) matcher.push(" ", text, offset);
			block = parent;
			while (offset < text.length) {
				const size = Math.min(512, WINDOW - consumed);
				let chunk = text.substringData(offset, size);
				if (/[\uD800-\uDBFF]$/.test(chunk)) chunk += text.substringData(offset + size, 1);
				for (const c of chunk) {
					const hit = matcher.push(c, text, offset);
					offset += c.length;
					if (hit) yield hit;
				}
				consumed += chunk.length;
				if (consumed >= WINDOW) {
					consumed = 0;
					yield "boundary" as const;
				} else yield null;
			}
		} else block = null;
		offset = 0;
		node = walker.nextNode();
	}
}

export class BookSearch {
	readonly batches: Batch[] = [];
	private cache = new Map<number, Match[]>();
	private stream: ReturnType<typeof scan>;
	private cancelled = false;
	private batch = -1;
	private offset = 0;
	current?: Match;
	total = 0;
	done = false;
	busy = false;

	private readonly root: HTMLElement;
	private readonly query: string;
	private readonly notify: (jump: boolean) => void;

	constructor(root: HTMLElement, query: string, notify: (jump: boolean) => void) {
		this.root = root;
		this.query = query;
		this.notify = notify;
		this.stream = scan(root, query);
	}

	get number() {
		return this.current ? this.batches[this.batch].before + this.offset + 1 : 0;
	}

	cancel() {
		this.cancelled = true;
		this.cache.clear();
		this.batches.length = 0;
		this.current = undefined;
	}

	// Reconstruct an evicted batch at its first match. This never advances
	// the forward scan or changes the running count.
	async results(index: number, stale = () => false) {
		const cached = this.cache.get(index);
		if (cached) return cached;
		const batch = this.batches[index];
		const hits: Match[] = [];
		let deadline = performance.now() + 4;
		for (const hit of scan(this.root, this.query, batch.start)) {
			if (hit && hit !== "boundary") hits.push(hit);
			if (hits.length === batch.count) break;
			if (performance.now() >= deadline) {
				await new Promise(resolve => setTimeout(resolve, 0));
				if (this.cancelled || stale()) return [];
				deadline = performance.now() + 4;
			}
		}
		this.remember(index, hits);
		return hits;
	}

	private remember(index: number, hits: Match[]) {
		this.cache.set(index, hits);
		while (this.cache.size > 3) {
			for (const key of this.cache.keys()) {
				if (key !== this.batch) { this.cache.delete(key); break; }
			}
		}
	}

	private async advance() {
		const hits: Match[] = [];
		let deadline = performance.now() + 4;
		while (!this.cancelled) {
			const next = this.stream.next();
			if (next.done) { this.done = true; return; }
			const hit = next.value;
			if (hit === "boundary") {
				if (hits.length) return;
			} else if (hit) {
				if (!hits.length) {
					this.batch = this.batches.length;
					this.offset = 0;
					this.batches.push({ ...hit, before: this.total, count: 0 });
					this.remember(this.batch, hits);
				}
				hits.push(hit);
				this.total++;
				this.batches[this.batch].end = hit.end;
				this.batches[this.batch].count++;
				if (hits.length === 1) {
					this.current = hit;
					this.notify(true);
				}
			}
			if (performance.now() >= deadline) {
				await new Promise(resolve => setTimeout(resolve, 0));
				deadline = performance.now() + 4;
			}
		}
	}

	async move(step: 1 | -1) {
		if (this.busy || this.cancelled) return;
		const target = this.number + step;
		if (target < 1 || (target > this.total && this.done)) return;
		this.busy = true;
		this.notify(false);
		try {
			if (target > this.total) await this.advance();
			else {
				let index = this.batch;
				const batch = this.batches[index];
				if (target <= batch.before || target > batch.before + batch.count) index += step;
				const hits = await this.results(index);
				if (this.cancelled) return;
				this.batch = index;
				this.offset = target - this.batches[index].before - 1;
				this.current = hits[this.offset];
				this.notify(true);
			}
		} finally {
			this.busy = false;
			if (!this.cancelled) this.notify(false);
		}
	}
}

// Split at DOM boundaries so superscript note numbers between words keep
// their styling and are never part of the highlight.
export function* textRanges(root: HTMLElement, hit: Match) {
	if (hit.start.node === hit.end.node) {
		const range = root.ownerDocument.createRange();
		range.setStart(hit.start.node, hit.start.offset);
		range.setEnd(hit.end.node, hit.end.offset);
		yield range;
		return;
	}
	const walker = walkerFor(root);
	walker.currentNode = hit.start.node;
	do {
		const node = walker.currentNode;
		if (node.nodeType !== Node.TEXT_NODE) continue;
		const range = root.ownerDocument.createRange();
		range.setStart(node, node === hit.start.node ? hit.start.offset : 0);
		range.setEnd(node, node === hit.end.node ? hit.end.offset : (node as Text).length);
		if (!range.collapsed) yield range;
		if (node === hit.end.node) break;
	} while (walker.nextNode());
}
