/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/fixtures/driver/hooks/error.mjs
 *	@Date: 2026-10-25T12:19:29-07:00 (1792955969)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:53:07-08:00 (1796021587)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @param {number} status - HTTP status.
 * @returns {Promise<object>} Normalized body.
 */
export async function error(status) {
	return { error: { message: `hooked ${status}`, type: "HookedError" } };
}
