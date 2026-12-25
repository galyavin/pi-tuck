// Test 6 (DESIGN-NOTE): reportsSection with answer lines removed is byte-identical
// to 032dde2e's section, for every recorded trim.  jiti reports6.ts BUILD_DIR RECORDING.jsonl
import { readFileSync } from "node:fs";
import { createJiti } from "jiti";
import { join, resolve } from "node:path";
const [buildDirArg, recPath] = process.argv.slice(2);
const jiti = createJiti(import.meta.url, { moduleCache: false });
const { reportsSection } = await jiti.import(join(resolve(buildDirArg), "src/reports.ts")) as any;
const lines = readFileSync(recPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
const byId = new Map(lines.slice(1).map((e: any) => [e.id, e]));
let ti = 0;
for (const target of lines) {
	if (target.type !== "compaction") continue;
	ti++;
	const chain: any[] = [];
	for (let e: any = target; e; e = byId.get(e.parentId)) chain.push(e);
	chain.reverse();
	const branch = chain.slice(0, -1);
	const section = reportsSection(branch as any, branch.length, new Set(), 230_000);
	console.log(JSON.stringify({ file: recPath.split("/").pop(), trim: ti, section }));
}
