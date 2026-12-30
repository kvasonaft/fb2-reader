// Minimal Obsidian APIs used by the browser integration test.
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export const Platform = {};
export class ItemView {
	constructor(public leaf) {
		this.contentEl = leaf.el;
		this.containerEl = {doc:document};
		this.app = leaf.app;
	}
	register() {}
	onload() {}
	registerDomEvent(el, name, fn) { el.addEventListener(name,fn); }
}
export class FileView extends ItemView {}
export function debounce(fn, ms) {
	let id;
	const cancel = () => clearTimeout(id);
	return Object.assign(() => { cancel(); id = setTimeout(fn,ms); }, {cancel,run:fn});
}
export function base64ToArrayBuffer(data) {
	return Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
}
Object.assign(HTMLElement.prototype, {
	createEl(name, options = {}) {
		const el = document.createElement(name);
		if (options.text) el.textContent = options.text;
		if (options.cls) el.className = options.cls;
		for (const k in options.attr) el.setAttribute(k,options.attr[k]);
		this.appendChild(el);
		return el;
	},
	createDiv(options) { return this.createEl("div",options); },
	empty() { this.replaceChildren(); },
	appendText(text) { this.append(text); },
	setText(text) { this.textContent = text; },
	addClass(...names) { this.classList.add(...names); },
	removeClass(...names) { this.classList.remove(...names); },
	toggleClass(name,on) { this.classList.toggle(name,on); },
	hasClass(name) { return this.classList.contains(name); },
	setCssStyles(styles) { Object.assign(this.style,styles); },
	setCssProps(props) { for (const [k,v] of Object.entries(props)) this.style.setProperty(k,v); },
});
Object.defineProperty(HTMLElement.prototype,"win",{get:()=>window});
