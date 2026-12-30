import ReaderPlugin from "../src/main";
import { BookSearch } from "../src/search";

const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
const check = (ok,msg) => { if (!ok) throw Error(msg); };
async function ready(view) {
	for (let i=0; i<300; i++) {
		await wait(20);
		if (view.positionRestored && !view.measuring && !view.resizing && !view.search?.busy) {
			await wait(40);
			return;
		}
	}
	throw Error("reader timed out");
}

async function run() {
	const plugin = new ReaderPlugin();
	const leaves = [], events = {}, views = {};
	let active;
	const focus = leaf => { active = leaf; events["active-leaf-change"](leaf); };
	const workspace = {
		getLeavesOfType: type => leaves.filter(l => l.type === type),
		getActiveViewOfType: type => active?.view instanceof type ? active.view : null,
		getMostRecentLeaf: () => active,
		onLayoutReady: fn => fn(),
		on: (name,fn) => events[name] = fn,
		getRightLeaf: () => ({
			app, el:document.querySelector("aside"),
			async setViewState({type}) { this.type = type; leaves.push(this); },
		}),
		async revealLeaf(leaf) {
			focus(leaf);
			if (!leaf.view) {
				leaf.view = views[leaf.type](leaf);
				await leaf.view.onOpen();
			}
		},
	};
	const app = {workspace, vault:{on(){}, readBinary:async file=>new TextEncoder().encode(file.xml).buffer},
		loadLocalStorage(){},saveLocalStorage(){}};
	Object.assign(plugin,{app,loadData:async()=>null,saveData(){},registerView:(type,fn)=>views[type]=fn,
		addCommand(){},registerEvent(){},registerExtensions(){},addRibbonIcon(){},addSettingTab(){}});
	await plugin.onload();
	async function open(name,xml) {
		const el = document.body.createDiv();
		el.style.cssText = "width:350px;height:370px";
		const leaf = {type:"fb2-reader-view",el,app};
		leaves.push(leaf);
		const view = leaf.view = views[leaf.type](leaf);
		view.onload();
		view.file = {basename:name,path:name+".fb2",xml};
		focus(leaf);
		await view.onLoadFile(view.file);
		await ready(view);
		return view;
	}
	const input = () => document.querySelector("aside input");
	function type(value) {
		input().value = value;
		input().dispatchEvent(new Event("input"));
	}
	async function click(view,name) {
		const button = [...document.querySelectorAll("aside button")].find(el=>el.textContent===name);
		check(button && !button.hidden && !button.disabled,"unavailable "+name);
		button.click();
		await ready(view);
	}
	const visible = view => {
		const box = view.contentEl.getBoundingClientRect();
		const r = [...CSS.highlights.get("fb2-current")??[]].find(r=>view.contentEl.contains(r.startContainer));
		check(r,"missing highlight");
		const rect = r.getClientRects()[0];
		check(rect.top>=box.top && rect.bottom<=box.bottom && rect.left>=box.left && rect.right<=box.right,"offscreen");
	};
	const a = await open("notes",notesXML);
	await workspace.revealLeaf(workspace.getLeavesOfType("fb2-reader-toc")[0]);
	const pages = a.pageCount;
	type("...—  !");
	check(document.querySelector(".fb2-search button").disabled,"punctuation-only search");
	type("ГЛАВА");
	check(!a.search,"search on input");
	await click(a,"Search");
	check(a.search.total===2,"chapter count");
	await click(a,"Next");
	check(a.pageIndex>0 && a.pageCount===pages,"page or reflow");
	visible(a);
	await click(a,"Previous");
	type("тетрадь");
	await click(a,"Search");
	check(!a.search.total,"endnotes included");
	await click(a,"Return to reading");
	check(a.pageIndex===0 && !input().value,"origin");
	type("гавани на воде");
	await click(a,"Search");
	check(a.search.total===1,"superscript split phrase");
	visible(a);
	const text = "Пример текста. ".repeat(600);
	const b = await open("long",`<FictionBook><body><section><title><p>Оченьдлинныйзаголовокбезпробелов</p></title><p>${text}Сен—<emphasis>Лазар</emphasis> Сен Лазар ${text}</p></section></body></FictionBook>`);
	check(!input().value,"draft inherited");
	type("сен лазар");
	await click(b,"Search");
	check(b.pageIndex>5 && b.search.total===2,"long paragraph");
	visible(b);
	const panel = document.querySelector("aside");
	for (const width of [160,220,350]) {
		panel.style.width=width+"px";
		check(panel.scrollWidth===panel.clientWidth,"sidebar overflow at "+width);
	}
	check(parseFloat(getComputedStyle(panel.querySelector(".fb2-toc-item")).fontSize)>17,"font size");
	for (const theme of ["dark","light","sepia","solarized-dark"]) {
		plugin.fb2Settings.theme=theme;
		plugin.applySettings();
		events["css-change"]();
		await ready(b);
		const book=b.contentEl.querySelector(".fb2-book");
		check(book.style.getPropertyValue("--fb2-search-ink")===getComputedStyle(book).color,"ink "+theme);
		check(book.style.getPropertyValue("--fb2-search-paper")===getComputedStyle(b.contentEl).backgroundColor,"paper "+theme);
	}
	b.contentEl.style.width="300px";
	await wait(250);
	await ready(b);
	visible(b);
	plugin.fb2Settings.fontSize = 20;
	plugin.applySettings();
	b.onSettingsChanged();
	await ready(b);
	visible(b);
	await click(b,"Return to reading");
	check(b.pageIndex===0,"paged return");
	plugin.fb2Settings.readingMode="scroll";
	b.onSettingsChanged();
	await ready(b);
	b.contentEl.scrollTop=100;
	await wait(50);
	type("сен лазар");
	await click(b,"Search");
	check(b.contentEl.scrollTop>100,"scroll position");
	visible(b);
	focus(a.leaf);
	check(input().value==="гавани на воде","lost state");
	focus(b.leaf);
	await click(b,"Return to reading");
	check(b.contentEl.scrollTop===100,"scroll return");
	type("сен лазар");
	await click(b,"Search");
	const scroll=b.contentEl.scrollTop;
	await click(b,"Clear");
	check(!b.search && scroll===b.contentEl.scrollTop,"clear moved");
	await b.onUnloadFile(b.file);
	await b.onLoadFile(b.file);
	await ready(b);
	check(Math.abs(b.contentEl.scrollTop-scroll)<2,"long paragraph on reopen");
	const savedHighlight = window.Highlight;
	Object.defineProperty(window, "Highlight", {value:undefined,configurable:true});
	type("сен лазар");
	await click(b,"Search");
	check(b.contentEl.querySelector(".fb2-search-overlay > div"),"legacy highlights");
	await click(b,"Clear");
	check(!b.contentEl.querySelector(".fb2-search-overlay"),"stale overlay");
	Object.defineProperty(window, "Highlight", {value:savedHighlight,configurable:true});
	const timings=[];
	for (const size of [1e6,5e6,1e7]) {
		const root=document.createElement("div");
		root.textContent="т".repeat(size)+"финиш";
		const start=performance.now();
		const search=new BookSearch(root,"финиш",()=>{});
		await search.move(1);
		check(search.current?.start.offset===size && search.batches.length===1,"stress "+size);
		timings.push(Math.round(performance.now()-start));
	}
	document.title="OK search, ms "+timings;
}
void run();
