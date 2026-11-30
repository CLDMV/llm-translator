/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/fixtures/driver/declines/detect.mjs
 *	@Date: 2026-11-17T14:23:32+00:00 (1794925412)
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
 * @fileoverview Test driver that names a host in `info().hosts` but whose `detect` declines it.
 * @module @cldmv/llm-translator/test/driver/declines
 */

/**
 * Decline every endpoint.
 * @returns {null} Always null.
 */
export function detect() {
	return null;
}
