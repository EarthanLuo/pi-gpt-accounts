// Resolve Pi's peer types from the directory containing the tested release, not a second SDK.
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";

if (!process.argv[2]) throw new Error("Pass pi-coding-agent/dist/index.js");
const peers = resolve(dirname(process.argv[2]), "../..").replaceAll("\\", "/");
const program = ts.createProgram(["index.ts", ...readdirSync("test").filter(name => name.endsWith(".ts")).map(name => `test/${name}`)], {
	strict: true, skipLibCheck: true, noEmit: true, allowImportingTsExtensions: true,
	target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
	paths: { "@earendil-works/*": [`${peers}/*/dist/index.d.ts`] },
});
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
	console.error(ts.formatDiagnostics(diagnostics, { getCurrentDirectory: process.cwd, getNewLine: () => "\n", getCanonicalFileName: name => name }));
	process.exitCode = 1;
} else console.log("Strict type check passed.");
