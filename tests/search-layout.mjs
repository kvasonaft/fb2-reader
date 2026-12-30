// Standalone browser test of the actual plugin views with an in-memory vault.
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
const script = buildSync({
	entryPoints: ["tests/search-browser.ts"], bundle: true, write: false,
	alias: { obsidian: "./tests/obsidian-browser.ts" },
	define: { notesXML: JSON.stringify(readFileSync("tests/fixtures/notes.fb2","utf8")) },
}).outputFiles[0].text;
console.log(`<!doctype html><meta charset="utf-8"><style>
* { box-sizing: border-box }
body { --font-ui-medium: 16px; --background-secondary: white; --text-muted: #555; }
aside { position:fixed; left:400px; width:220px; height:390px; }
${readFileSync("styles.css","utf8")}</style><body><aside></aside>
<script>window.onerror=(msg,url,line)=>document.title=msg+' at '+line;
window.onunhandledrejection=e=>document.title=String(e.reason);
${script}</script>`);
