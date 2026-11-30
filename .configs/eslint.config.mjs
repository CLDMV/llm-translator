/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: .configs/eslint.config.mjs
 *	@Date: 2026-10-24T20:19:53-07:00 (1792898393)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:52:36-08:00 (1796021556)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import js from "@eslint/js";
import globals from "globals";
import json from "@eslint/json";
import jsonvPlugin from "@cldmv/eslint-plugin-jsonv";
import markdown from "@eslint/markdown";
import css from "@eslint/css";
import { defineConfig } from "eslint/config";

// vitest 5.1's toMatchObject accepts a RegExp in the expected value as matching anything: as a property value
// ({ message: /x/ }), as an array element ([/x/]) or as the whole expected value, whether it is a literal or built with
// new RegExp() / RegExp(). Such an assertion checks nothing. Asymmetric matchers (expect.stringMatching,
// expect.objectContaining, expect.arrayContaining) compare correctly, so the walk stops at any call.
function isRegExp(node) {
	if (node.type === "Literal") return Boolean(node.regex);
	if (node.type === "NewExpression" || node.type === "CallExpression")
		return node.callee.type === "Identifier" && node.callee.name === "RegExp";
	return false;
}

const noRegexInToMatchObject = {
	meta: {
		type: "problem",
		docs: { description: "Disallow a RegExp inside a toMatchObject expected value, which matches anything" },
		messages: { vacuous: "toMatchObject treats a RegExp here as matching anything. Use expect.stringMatching(/…/) instead." },
		schema: []
	},
	create(context) {
		const visit = (node) => {
			if (!node) return;
			if (isRegExp(node)) return context.report({ node, messageId: "vacuous" });
			if (node.type === "ObjectExpression")
				for (const prop of node.properties) visit(prop.type === "Property" ? prop.value : prop.argument);
			else if (node.type === "ArrayExpression")
				for (const element of node.elements) visit(element?.type === "SpreadElement" ? element.argument : element);
		};
		return {
			CallExpression(node) {
				if (node.callee.type === "MemberExpression" && node.callee.property.name === "toMatchObject") node.arguments.forEach(visit);
			}
		};
	}
};

export default defineConfig([
	{
		ignores: [
			"tmp/**",
			"trash/**",
			"node_modules/**",
			"dist/**",
			"build/**",
			".git/**",
			".configs/**",
			".vscode/**",
			"coverage/**",
			"reference/**",
			"*.min.*",
			"**/package-lock.json",
			// Copy file patterns
			"*copy/",
			"*copy (*)/",
			"*copy */",
			"*copy.*",
			"*copy (*).*",
			"*copy *.*",
			"**/*copy/",
			"**/*copy (*)/",
			"**/*copy */",
			"**/*copy.*",
			"**/*copy (*).*",
			"**/*copy *.*"
		]
	},
	{
		files: ["**/*.{js,mjs,cjs}"],
		plugins: { js },
		extends: ["js/recommended"],
		rules: {
			"no-unused-vars": [
				"error",
				{
					argsIgnorePattern: "^(_|___.*)$",
					caughtErrorsIgnorePattern: "^(_|___.*)$",
					destructuredArrayIgnorePattern: "^(_|___.*)$",
					varsIgnorePattern: "^(_|___.*)$"
				}
			]
		}
	},
	{ files: ["**/*.js"], languageOptions: { sourceType: "commonjs" } },
	{ files: ["**/*.{js,mjs,cjs}"], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
	{
		files: ["tests/**/*.test.vitest.mjs"],
		languageOptions: {
			globals: {
				beforeAll: true,
				beforeEach: true,
				afterAll: true,
				afterEach: true,
				describe: true,
				it: true,
				expect: true,
				test: true,
				vi: true
			}
		},
		plugins: { local: { rules: { "no-regex-in-to-match-object": noRegexInToMatchObject } } },
		rules: { "local/no-regex-in-to-match-object": "error" }
	},
	{ files: ["**/*.json"], plugins: { json }, language: "json/json", extends: ["json/recommended"] },
	{ files: ["**/*.jsonc"], plugins: { json }, language: "json/jsonc", extends: ["json/recommended"] },
	{ files: ["**/*.json5"], plugins: { json }, language: "json/json5", extends: ["json/recommended"] },
	{ files: ["**/*.jsonv"], plugins: { jsonv: jsonvPlugin }, language: "jsonv/jsonv", ...jsonvPlugin.configs.recommended },
	{
		files: ["**/*.md"],
		plugins: { markdown },
		language: "markdown/gfm",
		extends: ["markdown/recommended"],
		rules: {
			// GitHub alerts like [!NOTE]/[!WARNING] are valid but trip this rule.
			"markdown/no-missing-label-refs": "off"
		}
	},
	{ files: ["**/*.css"], plugins: { css }, language: "css/css", extends: ["css/recommended"] }
]);
