/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/helpers/dist-guard.mjs
 *	@Date: 2026-11-08T22:13:35+00:00 (1794176015)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:53:09-08:00 (1796021589)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Setup file loaded only in dist mode (`node tests/run-vitest.mjs --dist`). It fails the run when the
 * src -> dist redirect in .configs/vitest.config.mjs isn't active, so a dist run can't quietly test src/.
 */
import { TranslatorError as fromSrcId } from "../../src/lib/errors.mjs";
import { TranslatorError as fromDistId } from "../../dist/lib/errors.mjs";

// Both ids must be the very same module instance: a module imported from ../../src/ is the one under dist/.
if (fromSrcId !== fromDistId) {
	throw new Error("dist guard: ../../src/lib/errors.mjs did not resolve to dist/lib/errors.mjs, this run would test src/");
}
