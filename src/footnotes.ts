// Use the already sanitised HTML produced by the FB2 renderer. The same
// sections serve as scroll destinations and as sources for printed notes.
export class Footnotes {
	readonly sources = new Map<string, HTMLElement>();
	readonly labels = new Map<string, string>();
	private origin?: { marker: HTMLElement; offset: number; button: HTMLButtonElement };
	private book: HTMLElement;

	constructor(book: HTMLElement) {
		this.book = book;
		for (const section of book.querySelectorAll<HTMLElement>(".fb2-notes .fb2-section[data-fb2-id]")) {
			const hasContent = Array.from(section.children).some(child =>
				!child.classList.contains("fb2-title") &&
				(child.textContent?.trim() || child.matches("img") || child.querySelector("img"))
			);
			if (hasContent) this.sources.set(section.dataset.fb2Id!, section);
		}
		for (const marker of book.querySelectorAll<HTMLElement>("[data-note]")) {
			const id = marker.dataset.note!;
			if (marker.closest(".fb2-notes") || !this.sources.has(id)) {
				marker.removeAttribute("data-note");
				continue;
			}
			this.labels.set(id, marker.textContent ?? "");
		}
	}

	setLinks(enabled: boolean) {
		for (const marker of this.book.querySelectorAll<HTMLElement>("[data-note]")) {
			if (enabled) marker.setAttribute("href", "#");
			else marker.removeAttribute("href");
		}
	}

	get visiting() { return !!this.origin; }

	open(marker: HTMLElement, viewport: HTMLElement) {
		const section = this.sources.get(marker.dataset.note!);
		if (!section) return;
		this.clear();
		const offset = marker.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
		const button = section.ownerDocument.createElement("button");
		button.className = "fb2-return";
		button.textContent = "↩ Вернуться к тексту";
		this.origin = { marker, offset, button };
		section.appendChild(button);
		button.onclick = () => this.back(viewport);
		button.focus({ preventScroll: true });
		section.scrollIntoView({ block: "start" });
	}

	back(viewport: HTMLElement) {
		if (!this.origin) return;
		const { marker, offset } = this.origin;
		this.clear();
		marker.focus({ preventScroll: true });
		viewport.scrollTop += marker.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
	}

	clear() {
		this.origin?.button.remove();
		this.origin = undefined;
	}

	// Keep inline formatting and paragraph boundaries. Section titles are
	// usually just a duplicate of the marker printed in the left margin.
	copy(id: string) {
		const copy = this.sources.get(id)!.cloneNode(true) as HTMLElement;
		copy.className = "fb2-note-text";
		copy.removeAttribute("data-fb2-id");
		for (const title of copy.querySelectorAll(".fb2-title, .fb2-return")) title.remove();
		for (const child of copy.querySelectorAll("[data-fb2-id]")) child.removeAttribute("data-fb2-id");
		return copy;
	}
}
