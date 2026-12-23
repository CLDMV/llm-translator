/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/interactive-script.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The scripted interactive Claude Code session shared by `interactive.mjs` (which types the prompts) and `fake-vllm.mjs`
 * (which answers them). Every prompt starts with a tag such as `[t03]`. A real model ignores the tag; the fake upstream uses it to pick the
 * tool calls to make. The checks never depend on the model's wording, only on what the session did (tool calls, files, requests).
 */
import fs from "node:fs";
import path from "node:path";

const lines = (name, count) =>
	Array.from(
		{ length: count },
		(_, at) => `${name} line ${String(at + 1).padStart(4, "0")}: tea crate number ${String(at + 1).padStart(4, "0")} is packed`
	).join("\n") + "\n";

/** Files the scratch project starts with, relative to the project folder. */
export const seedFiles = {
	"notes.txt": "Project Falcon\nThe falcon project tracks tea shipments between three warehouses.\n",
	"TODO.md": "# Tasks\n\n- TODO: label the crates\n- TODO: weigh the tea\n",
	"src/counter.mjs": "export let start = 0;\n\nexport function next() {\n\tstart += 1;\n\treturn start;\n}\n",
	"src/util.mjs": "export function double(value) {\n\treturn value * 2;\n}\n",
	"src/readme.txt": "Helpers for the counter.\n",
	".claude/commands/summarize.md": "Summarize $ARGUMENTS in one sentence. Read the file first.\n"
};
/** Large files that grow the context. 800 lines of about 50 characters are 10 to 14 thousand tokens under a real tokenizer, well within the Read tool's limit. */
export const bigFiles = 10;
for (let at = 1; at <= bigFiles; at += 1) seedFiles[`big-${at}.txt`] = lines(`big-${at}`, 800);

/**
 * Write the scratch project.
 * @param {string} dir - Project folder.
 * @returns {void}
 */
export function seed(dir) {
	for (const [name, content] of Object.entries(seedFiles)) {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
}

const read = (file_path) => ({ tool: "Read", args: { file_path } });
const essay = { slow: { chunks: 80, ms: 400 } };

/**
 * What the fake upstream does for each tag: tool-call rounds (one request each), then a final answer (`final`, text or a slow stream).
 * `steps` entries are `{ tool, args }`, `{ tools: [...] }` (parallel calls in one answer) or `{ agents: [{ description, prompt }] }`.
 */
export const plans = {
	t01: { steps: [read("notes.txt")], final: "The project is called Falcon." },
	t02: { steps: [{ tool: "Write", args: { file_path: "greeting.txt", content: "hello\n" } }], final: "Created greeting.txt." },
	t03: {
		steps: [
			read("src/counter.mjs"),
			{ tool: "Edit", args: { file_path: "src/counter.mjs", old_string: "start = 0", new_string: "start = 10" } }
		],
		final: "The start value is now 10."
	},
	t04: {
		steps: [{ tool: "Bash", args: { command: "ls src", description: "List src" } }],
		final: "src holds counter.mjs, readme.txt and util.mjs."
	},
	t05: { steps: [{ tool: "Bash", args: { command: "grep -rl TODO .", description: "Find TODO" } }], final: "TODO.md contains the word." },
	t06: { steps: [{ tools: [read("src/util.mjs"), read("src/counter.mjs")] }], final: "Both export functions." },
	t07: {
		steps: [
			read("greeting.txt"),
			{ tool: "Edit", args: { file_path: "greeting.txt", old_string: "hello", new_string: "hello\nsecond line" } }
		],
		final: "Added the second line."
	},
	t08: { steps: [], final: "OK" },
	t09: { steps: [read("notes.txt")], final: "Falcon tracks tea shipments between three warehouses." },
	t11: {
		steps: [
			{
				agents: [
					{
						description: "Count mjs files",
						prompt: "[sub-a] Count the .mjs files in the src folder with a shell command and report the number."
					},
					{ description: "First line of notes", prompt: "[sub-b] Read notes.txt and report its first line." }
				]
			}
		],
		final: "Subagent one found two .mjs files and subagent two read the first line, Project Falcon."
	},
	"sub-a": {
		steps: [{ tool: "Bash", args: { command: "ls src/*.mjs | wc -l", description: "Count mjs files" } }],
		final: { slow: { chunks: 12, ms: 500, text: "There are 2 .mjs files in src." } }
	},
	"sub-b": { steps: [read("notes.txt")], final: { slow: { chunks: 12, ms: 500, text: "The first line is Project Falcon." } } },
	t13: { steps: [], final: "You asked me to change the start value in src/counter.mjs from 0 to 10." },
	t20: { steps: [], final: "OK" },
	t21: { steps: [], final: essay },
	t22: { steps: [], final: "OK" },
	t23: {
		steps: [{ agents: [{ description: "Count notes lines", prompt: "[sub-c] Count the lines in notes.txt and report the number." }] }],
		final: "The subagent counted the lines."
	},
	"sub-c": { steps: [read("notes.txt")], final: "notes.txt has 2 lines." },
	t30: { steps: [], final: "Earlier I changed the start value in src/counter.mjs." },
	t31: { steps: [], final: "OK" }
};
for (let at = 1; at <= bigFiles; at += 1) plans[`g${at}`] = { steps: [read(`big-${at}.txt`)], final: `big-${at}.txt has 800 lines.` };
for (let at = 1; at <= 12; at += 1) {
	const id = String(at).padStart(2, "0");
	plans[`f${id}`] = {
		steps: [{ tool: "Write", args: { file_path: `scratch-${id}.txt`, content: `scratch ${id}\n` } }],
		final: `Wrote scratch-${id}.txt.`
	};
}

/** The prompt texts for tags typed as normal prompts. */
export const prompts = {
	t01: "[t01] Read notes.txt and tell me what the project is called.",
	t02: "[t02] Create a file named greeting.txt that contains the single word hello.",
	t03: "[t03] In src/counter.mjs the exported start value is 0. Change it to 10.",
	t04: "[t04] Run `ls src` in the shell and tell me which files are in it.",
	t05: "[t05] Run `grep -rl TODO .` in the shell and list the files that contain the word TODO.",
	t06: "[t06] Read src/util.mjs and src/counter.mjs at the same time and tell me which of them exports a function that doubles a value.",
	t07: "[t07] Add a second line that says: second line, to greeting.txt.",
	t08: "[t08] Reply with just the word OK.",
	t09: "/summarize [t09] notes.txt",
	t11: "[t11] Use the Agent tool to start two subagents at the same time. Subagent one has the label [sub-a] and counts the .mjs files in src with a shell command. Subagent two has the label [sub-b] and reads notes.txt and reports its first line. Then combine both answers.",
	t13: "[t13] What did I ask you to change in src/counter.mjs earlier? Answer in one sentence.",
	t20: "[t20] Reply with just the word OK.",
	t21: "[t21] Write a very long and detailed essay of at least forty paragraphs about the history of tea trade, one paragraph at a time, without using any tools.",
	t22: "[t22] Reply with just the word OK.",
	t23: "[t23] Use the Agent tool to start one subagent labelled [sub-c] that counts the lines in notes.txt, and tell me the number.",
	t30: "[t30] What did we change in src/counter.mjs? Answer in one sentence.",
	t31: "[t31] Reply with just the word OK."
};
for (let at = 1; at <= bigFiles; at += 1)
	prompts[`g${at}`] = `[g${at}] Read big-${at}.txt and quote its first line and its last line exactly, and tell me how many lines it has.`;
for (let at = 1; at <= 12; at += 1) {
	const id = String(at).padStart(2, "0");
	prompts[`f${id}`] = `[f${id}] Create a file named scratch-${id}.txt that contains the text: scratch ${id}`;
}
