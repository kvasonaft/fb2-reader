import { Footnotes } from "../src/footnotes";
import { PageRenderer } from "../src/page-renderer";

function check(ok: boolean, message: string) {
	if (!ok) throw new Error(message);
}

async function run() {
	const book = document.querySelector<HTMLElement>(".fb2-book")!;
	const host = book.parentElement!;
	const paragraph = "Шторм начался ночью, а на рассвете корабль скрылся в тумане. ";
	const ids = Array.from({ length: 300 }, (_, i) => i);
	book.innerHTML = ids.map(i =>
		`<p class="fb2-p">${paragraph.repeat(3)}<sup><a data-note="${i}">${i}</a></sup> ${paragraph}</p>`
	).join("") + '<div class="fb2-notes">' + ids.map(i =>
		`<div class="fb2-section" data-fb2-id="${i}"><p class="fb2-p"><em>${paragraph.repeat(i % 7 + 1)}</em></p></div>`
	).join("") + "</div>";

	const notes = new Footnotes(book);
	const renderer = new PageRenderer(book, notes);
	const refs = Array.from(book.querySelectorAll<HTMLElement>("[data-note]"));
	const totals: number[] = [];
	for (const width of [288, 510, 288]) {
		document.body.style.setProperty("--fb2-line-height", width === 288 ? "1" : "1.5");
		host.style.width = width + 52 + "px";
		renderer.invalidate();
		const count = await new Promise<number>(resolve => renderer.layoutFor(width, resolve));
		totals.push(count);
		check(count > 1, "no pages");
		const seen = new Set<string>();
		for (let i = 0; i < count; i++) {
			renderer.show(i);
			const footer = host.querySelector<HTMLElement>(".fb2-footer")!;
			const box = host.querySelector(".fb2-clip")!.getBoundingClientRect();
			if (!footer.hidden) check(box.bottom <= footer.getBoundingClientRect().top + 0.1, "overlap on " + i);
			for (const label of footer.querySelectorAll(".fb2-note-number")) {
				const text = label.textContent!;
				if (text.includes("↳")) continue;
				check(!seen.has(text), "repeated note " + text);
				seen.add(text);
				const marker = refs[+text].getBoundingClientRect();
				check(marker.top >= box.top - 0.1 && marker.bottom <= box.bottom + 0.1, "missing marker " + text);
				check(renderer.pageOf(refs[+text]) === i, "incorrect destination " + text);
			}
		}
		check(seen.size === ids.length, "dropped notes");
	}
	check(totals[0] === totals[2], "unstable page count");
	renderer.destroy();
	host.classList.remove("fb2-paged");
	refs[80].dataset.note = refs[10].dataset.note;
	notes.setLinks(true);
	for (const marker of [refs[10], refs[80]]) {
		marker.scrollIntoView({ block: "center" });
		const before = marker.getBoundingClientRect().top;
		notes.open(marker, host);
		const button = notes.sources.get("10")!.querySelector<HTMLButtonElement>(".fb2-return");
		check(notes.visiting && !!button, "missing return button");
		button!.click();
		check(Math.abs(marker.getBoundingClientRect().top - before) <= 1, "wrong return position");
		check(!notes.visiting && !button!.isConnected, "stale note state");
	}
	document.title = "OK " + totals;
	document.body.prepend(document.title);
}
void run();
