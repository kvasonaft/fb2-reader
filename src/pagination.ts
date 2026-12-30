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

// Allocate one line per note before distributing the remaining space. An
// earlier, very long note must never displace the start of a later one.
function allocate(queue: Cursor[], notes: Map<string, Line[]>, budget: number, gap: number) {
	const parts = queue.map(({ id, start }) => {
		const line = notes.get(id)![start];
		return { id, start, end: start + 1, height: line.bottom - line.top };
	});
	let left = budget - gap * (parts.length - 1);
	for (const part of parts) left -= part.height;
	for (const part of parts) {
		const rows = notes.get(part.id)!;
		while (part.end < rows.length) {
			const extra = rows[part.end].bottom - rows[part.end - 1].bottom;
			if (extra > left) break;
			left -= extra;
			part.height += extra;
			part.end++;
		}
	}
	return { parts, height: budget - left };
}

// A forward-only pass. Once a page is emitted no later placement can move
// its markers. Null means the viewport cannot fit even the minimum unit.
// The caller can then use the ordinary book layout with endnotes.
export function paginate(lines: Line[], notes: Map<string, Line[]>, height: number,
	rule: number, gap: number): Page[] | null {
	const pages: Page[] = [];
	let pending: Cursor[] = [];
	let at = 0;
	while (at < lines.length || pending.length) {
		const start = at;
		const top = lines[start]?.top ?? 0;
		const queue = pending.slice();
		const seen = new Set(queue.map(item => item.id));
		const target = Math.max(0, height * 0.4 - rule);
		let allocation = queue.length ? allocate(queue, notes, target, gap) : null;
		let parts = allocation?.parts ?? [];
		while (at < lines.length) {
			const line = lines[at];
			const body = line.bottom - top;
			if (body > height) break;
			const before = queue.length;
			for (const id of line.refs ?? []) {
				if (!seen.has(id) && notes.get(id)?.length) {
					seen.add(id);
					queue.push({ id, start: 0 });
				}
			}
			if (queue.length !== before) allocation = allocate(queue, notes, target, gap);
			const room = height - body - rule;
			if (allocation && allocation.height > room) {
				if (at > start || pending.length) break;
				allocation = allocate(queue, notes, room, gap);
				if (allocation.height > room) return null;
			}
			if (line.keepNext && at > start && !lines[at - 1].keepNext) {
				// Look ahead through the heading and the first following line.
				// Include any notes they introduce before committing the heading.
				let end = at;
				const future = queue.slice();
				const ids = new Set(seen);
				while (lines[end].keepNext && lines[end + 1]) {
					end++;
					for (const id of lines[end].refs ?? []) {
						if (!ids.has(id) && notes.get(id)?.length) {
							ids.add(id);
							future.push({ id, start: 0 });
						}
					}
				}
				const extra = future.length ? allocate(future, notes, target, gap).height + rule : 0;
				if (lines[end].bottom - top + extra > height) break;
			}
			parts = allocation?.parts ?? [];
			at++;
		}
		if (at === start) {
			if (!pending.length) return null;
			const full = allocate(pending, notes, height - rule, gap);
			if (full.height > height - rule) return null;
			parts = full.parts;
		}
		pages.push({ start, end: at, top, bottom: at === start ? top : lines[at - 1].bottom, notes: parts });
		pending = parts.filter(p => p.end < notes.get(p.id)!.length)
			.map(p => ({ id: p.id, start: p.end }));
	}
	return pages;
}
