// Coordinates are relative to the top of the continuous, unfragmented flow.
export interface Line {
	top: number;
	bottom: number;
	refs?: string[];
	keepNext?: boolean;
}

export interface Fragment {
	id: string;
	start: number;
	end: number; // exclusive
	height: number;
}

export interface Page {
	start: number;
	end: number;
	top: number;
	bottom: number;
	notes: Fragment[];
}

interface Cursor {
	id: string;
	start: number;
}

// All but the last note must finish here. The budget is a preference:
// return the minimum required height even if it exceeds that budget.
function allocate(queue: Cursor[], notes: Map<string, Line[]>, budget: number, gap: number) {
	let height = 0;
	const parts = queue.map(({ id, start }, i) => {
		const rows = notes.get(id)!;
		if (i) height += gap;
		let end = rows.length;
		if (i === queue.length - 1) {
			end = start + 1;
			while (end < rows.length && height + rows[end].bottom - rows[start].top <= budget) end++;
		}
		const size = rows[end - 1].bottom - rows[start].top;
		height += size;
		return { id, start, end, height: size };
	});
	return { parts, height };
}

// A forward-only pass. Once a page is emitted no later placement can move
// its markers. Null means the viewport cannot fit even the minimum unit.
// The caller can then use the ordinary book layout with endnotes.
export function paginate(lines: Line[], notes: Map<string, Line[]>, height: number,
	rule: number, gap: number, lineHeight = 0): Page[] | null {
	const pages: Page[] = [];
	let pending: Cursor | undefined;
	let at = 0;
	while (at < lines.length || pending) {
		const start = at;
		const top = lines[start]?.top ?? 0;
		const queue: Cursor[] = pending ? [pending] : [];
		const seen = new Set(queue.map(item => item.id));
		const target = height * 0.4 - rule;
		let reserved = 0;
		while (at < lines.length) {
			// A continuation can fill a page on its own, so the heading can
			// wait for its first paragraph. On a fresh page allow oversized
			// headings to split so the body always makes progress.
			let end = at;
			const canDefer = at === start ? !!pending : !lines[at - 1].keepNext;
			if (canDefer) {
				while (lines[end].keepNext && lines[end + 1]) end++;
			}
			const body = lines[end].bottom - top;
			if (body > height) break;
			const before = queue.length;
			for (let i = at; i <= end; i++) {
				for (const id of lines[i].refs ?? []) {
					if (!seen.has(id) && notes.get(id)?.length) {
						seen.add(id);
						queue.push({ id, start: 0 });
					}
				}
			}
			if (queue.length) {
				const room = height - body - lineHeight - rule;
				// A late marker can use less than the target. A new marker
				// can exceed it if that finishes the previous note.
				if (at === start || queue.length !== before) {
					reserved = allocate(queue, notes, Math.min(target, room), gap).height;
				}
				if (reserved > room) {
					queue.length = before;
					break;
				}
			}
			at = end + 1;
		}
		if (at === start && !pending) return null;
		const bottom = at === start ? top : lines[at - 1].bottom;
		// Use spare space for the last note, including when the next
		// marker was rejected. Note-only pages need no body spacing.
		const room = height - (bottom - top) - rule - (at === start ? 0 : lineHeight);
		const allocation = allocate(queue, notes, room, gap);
		if (queue.length && allocation.height > room) return null;
		pages.push({ start, end: at, top, bottom, notes: allocation.parts });
		const last = allocation.parts[allocation.parts.length - 1];
		pending = last && last.end < notes.get(last.id)!.length
			? { id: last.id, start: last.end } : undefined;
	}
	return pages;
}
