import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/pagination.ts";

const rows = n => Array.from({length:n}, (_, i) => ({top:i*10, bottom:i*10+10}));
const range = (start, end) => Array.from({length:end-start}, (_, i) => start+i);

test("full text pages, boundary marker follows its note, missing notes reserve nothing", () => {
	const lines = rows(20);
	lines[9].refs = ["a"];
	lines[1].refs = ["missing"];
	const pages = paginate(lines, new Map([["a",rows(1)]]),100,5,2);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes.length]), [[0,9,0],[9,17,1],[17,20,0]]);
	assert.equal(paginate(rows(20),new Map(),100,5,2).length,2);
});

test("repeated notes are grouped per page, separate markers get starts", () => {
	const lines = rows(18);
	lines[0].refs = ["a","b","a"];
	lines[14].refs = ["b"];
	const pages = paginate(lines,new Map([["a",rows(20)],["b",rows(1)]]),100,5,2);
	assert.deepEqual(pages[0].notes.map(n => n.id), ["a","b"]);
	assert.equal(pages.flatMap(p => p.notes).filter(n => n.id==="b").length,2);
});

test("a heading stays with the following line", () => {
	const lines = rows(12);
	lines[9].keepNext = true;
	assert.equal(paginate(lines,new Map(),100,5,2)[0].end,9);
});

test("no omissions, overlaps or unbounded retries with hundreds of notes", () => {
	for (const h of [89,150,630]) {
		const lines = rows(5000);
		const notes = new Map();
		for(let i=0;i<lines.length;i+=7) {
			lines[i].refs = [String(i)];
			notes.set(String(i),rows(1+i%21));
		}
		const pages = paginate(lines,notes,h,6,3);
		assert.deepEqual(pages.flatMap(p=>range(p.start,p.end)),range(0,lines.length));
		const actual = new Map();
		for (const p of pages) {
			const used = p.bottom-p.top + (p.notes.length ? 6+(p.notes.length-1)*3 : 0)
				+ p.notes.reduce((a,n)=>a+n.height,0);
			assert.ok(used<=h);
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
	assert.equal(paginate(lines,new Map([["a",rows(2)]]),18,5,2),null);
});

test("multiline heading stays with a first line introducing a footnote", () => {
	const lines = rows(12);
	lines[6].keepNext = lines[7].keepNext = true;
	lines[8].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(2)]]),100,5,2);
	assert.equal(pages[0].end,6);
	assert.equal(pages[1].notes[0].id,"a");
});

test("a final long note continues without phantom body lines", () => {
	const lines = rows(1);
	lines[0].refs = ["a"];
	const pages = paginate(lines,new Map([["a",rows(24)]]),100,5,2);
	assert.deepEqual(pages.map(p => [p.start,p.end,p.notes[0].start,p.notes[0].end]),
		[[0,1,0,3],[1,1,3,12],[1,1,12,21],[1,1,21,24]]);
});
