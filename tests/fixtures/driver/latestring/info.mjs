/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/fixtures/driver/latestring/info.mjs
 *	@Date: 2026-10-25T22:46:04-07:00 (1792993564)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:53:08-08:00 (1796021588)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

export function info() {
	return { name: "latestring", protocol: "openai.chat", order: 1, auth: "bearer", paths: { chat: "/v1/chat/completions" } };
}
