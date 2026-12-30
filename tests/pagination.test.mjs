import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/pagination.ts";

const rows = n => Array.from({length:n}, (_, i) => ({top:i*10, bottom:i*10+10}));
const range = (start, end) => Array.from({length:end-start}, (_, i) => start+i);

test("full text pages, boundary marker follows its note, missing notes reserve nothing", () => {
	const lines = rows(20);
	lines[9].refs = ["a"];
	lines[1].refs = ["missing"];
	const pages = paginate(lines, new Map([["a",rows(1)]]),100,5,2,10);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes.length]), [[0,9,0],[9,16,1],[16,20,0]]);
	assert.equal(paginate(rows(20),new Map(),100,5,2,10).length,2);
});

test("repeated notes are grouped per page, separate markers get starts", () => {
	const lines = rows(18);
	lines[0].refs = ["a","b","a"];
	lines[14].refs = ["b"];
	const pages = paginate(lines,new Map([["a",rows(6)],["b",rows(1)]]),100,5,2,10);
	assert.deepEqual(pages[0].notes.map(n => n.id), ["a","b"]);
	assert.equal(pages.flatMap(p => p.notes).filter(n => n.id==="b").length,2);
});

test("a heading stays with the following line", () => {
	const lines = rows(12);
	lines[9].keepNext = true;
	assert.equal(paginate(lines,new Map(),100,5,2,10)[0].end,9);
});

test("a continuation gets its own page instead of stranding the next chapter heading", () => {
	const lines = rows(3);
	lines[0].refs = ["a"];
	lines[1].keepNext = true;
	lines[2].refs = ["b"];
	const notes = new Map([["a",rows(15)],["b",rows(1)]]);
	const pages = paginate(lines,notes,100,5,2,10);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes.map(n => [n.id,n.start,n.end])]), [
		[0,1,[["a",0,7]]],
		[1,1,[["a",7,15]]],
		[1,3,[["b",0,1]]],
	]);
});

test("a continuation shares the page when a multiline heading and its paragraph fit", () => {
	const lines = rows(4);
	lines[0].refs = ["a"];
	lines[1].keepNext = lines[2].keepNext = true;
	lines[3].refs = ["b"];
	const notes = new Map([["a",rows(11)],["b",rows(1)]]);
	const pages = paginate(lines,notes,100,5,2,10);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes.map(n => n.id)]),
		[[0,1,["a"]],[1,4,["a","b"]]]);
});

test("an oversized heading can still split on a fresh page after a continuation", () => {
	const lines = rows(13);
	lines[0].refs = ["a"];
	for (let i = 1; i < 12; i++) lines[i].keepNext = true;
	const pages = paginate(lines,new Map([["a",rows(15)]]),100,5,2,10);
	assert.deepEqual(pages.map(p => [p.start,p.end]), [[0,1],[1,1],[1,11],[11,13]]);
});

test("no omissions, overlaps or unbounded retries with hundreds of notes", () => {
	for (const h of [89,150,630]) {
		const lines = rows(5000);
		const notes = new Map();
		for(let i=0;i<lines.length;i+=7) {
			lines[i].refs = [String(i)];
			notes.set(String(i),rows(1+i%21));
		}
		const pages = paginate(lines,notes,h,6,3,10);
		assert.deepEqual(pages.flatMap(p=>range(p.start,p.end)),range(0,lines.length));
		const actual = new Map();
		for (const p of pages) {
			const used = p.bottom-p.top + (p.notes.length ? 6+(p.start<p.end ? 10 : 0)+(p.notes.length-1)*3 : 0)
				+ p.notes.reduce((a,n)=>a+n.height,0);
			assert.ok(used<=h);
			assert.ok(p.notes.slice(0,-1).every(n => n.end === notes.get(n.id).length));
			assert.ok(p.notes.slice(1).every(n => n.start === 0));
			for (const n of p.notes) {
				if (!n.start) assert.ok(+n.id>=p.start && +n.id<p.end);
				actual.set(n.id,[...(actual.get(n.id)??[]),...range(n.start,n.end)]);
			}
		}
		for(const [id, rows] of notes) assert.deepEqual(actual.get(id),range(0,rows.length));
	}
});

test("impossible viewport requests fallback", () => {
	const lines = rows(1);
	lines[0].refs = ["a"];
	assert.equal(paginate(lines,new Map([["a",rows(2)]]),18,5,2,10),null);
});

test("multiline heading stays with a first line introducing a footnote", () => {
	const lines = rows(12);
	lines[6].keepNext = lines[7].keepNext = true;
	lines[8].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(2)]]),100,5,2,10);
	assert.equal(pages[0].end,6);
	assert.equal(pages[1].notes[0].id,"a");
});

test("a final long note continues without phantom body lines", () => {
	const lines = rows(1);
	lines[0].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(24)]]),100,5,2,10);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes[0].start,p.notes[0].end]),
		[[0,1,0,7],[1,1,7,16],[1,1,16,24]]);
});

test("pages before and after a note use the full body height", () => {
	const lines = rows(27);
	lines[10].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(1)]]),100,5,2,10);
	assert.deepEqual(pages.map(p => [p.end-p.start,p.notes.length]), [[10,0],[7,1],[10,0]]);
});

test("a late marker stays when just one note row fits below the separator", () => {
	const lines = rows(20);
	lines[6].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(5)]]),95,5,2,10);
	assert.equal(pages[0].end,7);
	assert.equal(pages[0].notes[0].end,1);
	assert.equal(pages[1].notes[0].start,1);
});

test("earlier notes finish even when the footer exceeds 40 percent", () => {
	const lines = rows(15);
	lines[0].refs = ["a"];
	lines[1].refs = ["b"];
	lines[2].refs = ["c"];
	const notes = new Map([["a",rows(3)],["b",rows(1)],["c",rows(8)]]);
	const pages = paginate(lines,notes,100,5,2,10);
	assert.deepEqual(pages[0].notes.map(n => [n.id,n.end]), [["a",3],["b",1],["c",1]]);
	assert.deepEqual(pages[1].notes.map(n => [n.id,n.start]), [["c",1]]);
});

test("a new marker waits until the preceding continuation can finish", () => {
	const lines = rows(10);
	lines[0].refs = ["a"];
	lines[1].refs = ["b"];
	const pages = paginate(lines,new Map([["a",rows(20)],["b",rows(1)]]),100,5,2,10);
	assert.deepEqual(pages.slice(0,3).map(p => [p.start,p.end,p.notes.map(n => n.id)]),
		[[0,1,["a"]],[1,1,["a"]],[1,4,["a","b"]]]);
	assert.equal(pages[2].notes[0].end,20);
});

test("inseparable markers that would require two continuations request endnotes", () => {
	const lines = rows(1);
	lines[0].refs = ["a","b"];
	assert.equal(paginate(lines,new Map([["a",rows(20)],["b",rows(1)]]),100,5,2,10),null);
});
