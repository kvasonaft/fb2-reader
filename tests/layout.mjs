// Bundle into a standalone browser regression test with npm run test:layout.
import {buildSync} from "esbuild";
import {readFileSync} from "node:fs";
const script = buildSync({entryPoints:["tests/layout-browser.ts"],bundle:true,write:false}).outputFiles[0].text;
console.log(`<!doctype html><meta charset="utf-8">
<style>*{box-sizing:border-box} body{--fb2-font-size:16px;--text-muted:#555}
${readFileSync("styles.css","utf8")}</style>
<body><div class="fb2-reader fb2-paged" style="width:340px;height:370px"><div class="fb2-book"></div></div>
<script>window.onerror=(msg,url,line)=>document.title=msg+' at '+line;
window.onunhandledrejection=e=>document.title=String(e.reason);
// The standalone page runs without Obsidian's DOM extensions.
Object.assign(HTMLElement.prototype, {
	createEl(tag, { cls, text }) {
		const child = this.ownerDocument.createElement(tag);
		child.className = cls;
		if (text) child.textContent = text;
		this.appendChild(child);
		return child;
	},
	createDiv(options) { return this.createEl("div", options); },
	setCssStyles(styles) { Object.assign(this.style, styles); },
	setCssProps(props) {
		for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
	}
});
${script}</script>`);
