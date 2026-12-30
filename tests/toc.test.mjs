import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

// Exercise the registered views and command without a running Obsidian vault.
class View {
	constructor(leaf) {
		this.leaf = leaf;
		this.app = leaf.app;
		const rows = [];
		this.contentEl = {
			rows, clientWidth: 400, clientHeight: 600,
			empty() { rows.length = 0; },
			addClass() {},
			createEl(tag, options) { return this.createDiv(options); },
			createDiv(options) {
				if (options.cls === "fb2-search") {
					return { createDiv() { return this; }, createEl() { return {}; } };
				}
				const row = { ...options, setCssStyles() {}, addEventListener(key, fn) { this[key] = fn; } };
				rows.push(row);
				return row;
			},
		};
	}
}
const obsidian = {
	FileView: View, ItemView: View, Plugin: class {}, PluginSettingTab: class {},
	debounce: () => Object.assign(() => {}, { cancel() {} }),
};
const bundle = buildSync({
	entryPoints: ["src/main.ts"], bundle: true, write: false, format: "cjs", external: ["obsidian"],
});
const mod = {};
new Function("module", "require", bundle.outputFiles[0].text)(mod, () => obsidian);
const ReaderPlugin = mod.exports.default;

async function setup(tocPanelCreated = false) {
	const plugin = new ReaderPlugin();
	const views = {}, events = {}, ready = [];
	const panels = [];
	let active, recent, command;
	const workspace = {
		on(name, fn) { events[name] = fn; },
		onLayoutReady(fn) { if (this.layoutReady) fn(); else ready.push(fn); },
		restore() { this.layoutReady = true; for (const fn of ready.splice(0)) fn(); },
		getActiveViewOfType(Type) { return active?.view instanceof Type ? active.view : null; },
		getMostRecentLeaf() { return recent; },
		focus(leaf) {
			active = leaf;
			if (!panels.includes(leaf)) recent = leaf;
			events["active-leaf-change"](leaf);
		},
		getLeavesOfType(type) { return type === "fb2-reader-toc" ? panels : []; },
		getRightLeaf() {
			return {
				app: plugin.app,
				async setViewState(state) {
					await Promise.resolve(); // concurrent opens can race before registration
					this.state = state;
					panels.push(this);
				},
			};
		},
		async revealLeaf(leaf) {
			this.focus(leaf);
			if (!leaf.view) {
				leaf.view = views[leaf.state.type](leaf);
				await leaf.view.onOpen();
			}
		},
	};
	Object.assign(plugin, {
		app: { workspace, vault: { on() {} }, loadLocalStorage() {} },
		loadData: async () => ({ tocPanelCreated }), applySettings() {},
		registerView(type, factory) { views[type] = factory; },
		addCommand(cmd) { command = cmd.callback; },
		registerExtensions() {}, addSettingTab() {}, addRibbonIcon() {}, registerEvent() {},
	});
	await plugin.onload();
	function start(name, focus = true) {
		const leaf = { app: plugin.app };
		const reader = leaf.view = views["fb2-reader-view"](leaf);
		reader.file = { basename: name };
		if (focus) workspace.focus(leaf);
		reader.tocLoading = true;
		plugin.trackReader(reader);
		return reader;
	}
	function finish(reader, titles = [reader.file.basename]) {
		reader.tocItems = titles.map(text => ({ text, depth: 1, el: { isConnected: true } }));
		reader.tocLoading = false;
		plugin.refreshTocFor(reader);
		plugin.ensureTocPanel();
	}
	const rows = () => panels[0].view.contentEl.rows;
	const text = () => rows().map(row => row.text);
	return { plugin, workspace, panels, command, start, finish, rows, text };
}

test("a deferred sidebar opened manually gets the finished book on first open", async () => {
	const { workspace, start, finish, panels, text } = await setup();
	workspace.restore();
	finish(start("A"), ["First", "Second"]);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(panels.length, 1);
	assert.equal(panels[0].state.active, false);
	assert.equal(panels[0].view, undefined);
	await workspace.revealLeaf(panels[0]);
	assert.deepEqual(text(), ["A", "First", "Second"]);
});

test("command before loading, background completion, focus and closing readers", async () => {
	const { workspace, command, start, finish, text, plugin } = await setup();
	workspace.restore();
	await command();
	assert.match(text()[0], /Open an FB2/);
	const a = start("A");
	await command();
	assert.deepEqual(text(), ["A", "Loading book..."]);
	const b = start("B");
	finish(b, []);
	finish(a);
	assert.deepEqual(text(), ["B", "This book has no chapter headings."]);
	workspace.focus(a.leaf);
	await command();
	assert.deepEqual(text(), ["A", "A"]);
	plugin.clearTocFor(a);
	assert.equal(text()[0], "B");
	plugin.clearTocFor(b);
	assert.match(text()[0], /Open an FB2/);
});

test("restoring a workspace selects the active book even with an existing panel", async () => {
	const { workspace, start, finish, text, panels } = await setup(true);
	const panel = workspace.getRightLeaf();
	await panel.setViewState({ type: "fb2-reader-toc" });
	await workspace.revealLeaf(panel);
	finish(start("A", false));
	const b = start("B", false);
	finish(b);
	workspace.getActiveViewOfType = () => b;
	workspace.restore();
	assert.equal(panels.length, 1);
	assert.deepEqual(text(), ["B", "B"]);
});

test("simultaneous opens share a panel, and manual close lasts until the next command", async () => {
	const { workspace, start, finish, command, panels, text } = await setup();
	finish(start("A"));
	finish(start("B"));
	workspace.restore();
	await command();
	assert.equal(panels.length, 1);
	assert.equal(text()[0], "B");
	panels.pop();
	finish(start("C"));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(panels.length, 0);
	await command();
	assert.equal(text()[0], "C");
});

test("chapter activation works with click and keyboard and ignores a stale reveal", async () => {
	const { workspace, start, finish, command, plugin, rows } = await setup();
	workspace.restore();
	const a = start("A");
	finish(a);
	await command();
	const row = rows()[1];
	const visits = [];
	a.tocItems[0].el.scrollIntoView = () => visits.push("scroll");
	row.click();
	await Promise.resolve();
	plugin.fb2Settings.readingMode = "paged";
	a.positionRestored = true;
	a.pageOfElement = () => 3;
	a.turnToPage = index => visits.push(index);
	for (const key of ["Enter", " "]) {
		row.keydown({ key, preventDefault() {} });
		await Promise.resolve();
	}
	row.click();
	finish(start("B"));
	await Promise.resolve();
	assert.deepEqual(visits, ["scroll", 3, 3]);
});

test("a focus change during reveal wins over the reader captured before the command", async () => {
	const { workspace, start, finish, command, text } = await setup(true);
	workspace.restore();
	finish(start("A"));
	const b = start("B", false);
	finish(b);
	const { promise, resolve } = Promise.withResolvers();
	const reveal = workspace.revealLeaf.bind(workspace);
	workspace.revealLeaf = async leaf => {
		await reveal(leaf);
		resolve();
		await new Promise(done => setImmediate(done));
	};
	const opening = command();
	await promise;
	assert.equal(text()[0], "A");
	workspace.focus(b.leaf);
	await opening;
	assert.equal(text()[0], "B");
});

test("a failed read clears loading and returns to the previous book", async () => {
	const { workspace, start, finish, command, text, plugin } = await setup(true);
	workspace.restore();
	finish(start("A"));
	await command();
	const b = start("B");
	plugin.app.vault.readBinary = async () => { throw new Error("read failed"); };
	await assert.rejects(b.onLoadFile(b.file), /read failed/);
	assert.equal(text()[0], "A");
});
