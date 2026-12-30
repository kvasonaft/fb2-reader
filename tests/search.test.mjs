import test from "node:test";
import assert from "node:assert/strict";
import { BookSearch, normalizeQuery } from "../src/search.ts";

// Model inline runs and paragraphs. The browser suite uses real DOM nodes.
globalThis.Node = { TEXT_NODE: 3 };
globalThis.NodeFilter = {};
function book(...paragraphs) {
	const nodes = paragraphs.flatMap(runs => {
		const block = {};
		return runs.map(text => ({
			nodeType:3, length:text.length, parentElement:{closest:()=>block},
			substringData:(start,size)=>text.slice(start,start+size),
		}));
	});
	return {ownerDocument:{createTreeWalker:()=>({
		currentNode:null,
		nextNode(){ return this.currentNode = nodes[nodes.indexOf(this.currentNode)+1] ?? null; },
	})}};
}
function find(query, ...paragraphs) {
	return new BookSearch(book(...paragraphs),normalizeQuery(query),()=>{});
}

test("case, punctuation, whitespace, distinct Cyrillic letters and formatted words", async () => {
	assert.equal(normalizeQuery("  Сен— ЛАЗАР... "),"сен лазар");
	assert.equal(normalizeQuery("...! ?\n"),"");
	const search = find("Сен Лазар",["Се","Н—лазар, сенлазар. Сен"],["Лазар"]);
	await search.move(1);
	assert.equal(search.total,2);
	assert.equal(search.current.start.offset,0);
	await search.move(1);
	assert.equal(search.current.end.offset,5);
	const yo = find("ёж",["Еж, ЁЖ"]);
	await yo.move(1);
	assert.equal(yo.total,1);
	assert.equal(yo.current.start.offset,4);
});

test("a phrase spanning both a window and an inline boundary appears once",async()=>{
	const search = find("a b",["x".repeat(32767)+"A","—","B"]);
	await search.move(1);
	assert.equal(search.total,1);
	assert.equal(search.current.start.offset,32767);
	assert.equal(search.current.end.offset,1);
	assert.ok(search.done);
});

test("navigation is lazy, reversible after eviction and stops at both ends",async()=>{
	const search = find("foo", [("foo"+".".repeat(32765)).repeat(6)+"end"]);
	await search.move(1);
	assert.equal(search.total,1);
	assert.equal(search.done,false);
	for(let i=1;i<6;i++) {
		await search.move(1);
		assert.equal(search.number,i+1);
		assert.equal(search.current.start.offset,i*32768);
	}
	await search.move(1);
	assert.equal(search.done,true);
	assert.equal(search.total,6);
	for(let i=4;i>=0;i--) {
		await search.move(-1);
		assert.equal(search.current.start.offset,i*32768);
	}
	await search.move(-1);
	assert.equal(search.number,1);
	assert.equal(search.total,6);
});

test("absent, rare and dense queries",async()=>{
	const text = "a".repeat(100000)+"z";
	const missing = find("x",[text]);
	await missing.move(1);
	assert.ok(missing.done && !missing.total);
	const rare = find("z",[text]);
	await rare.move(1);
	assert.equal(rare.current.start.offset,100000);
	const frequent = find("a",[text]);
	await frequent.move(1);
	assert.equal(frequent.total,32768);
	assert.equal(frequent.done,false);
});

test("an abandoned scan cannot jump or update after cancellation",async()=>{
	const events = [];
	const search = new BookSearch(book(["a".repeat(1000000)+"z"]),"z",jump=>events.push(jump));
	const pending = search.move(1);
	search.cancel();
	await pending;
	assert.deepEqual(events,[false]);
});
