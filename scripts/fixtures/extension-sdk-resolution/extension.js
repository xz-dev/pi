import assert from "node:assert/strict";
import { sdkFromChunk } from "./chunk.js";

export default function (pi) {
	pi.on("session_start", async ({ reason }) => {
		const expected = globalThis[Symbol.for("pi-smoke.host-create-agent-session")];
		assert.equal(typeof expected, "function");
		const { createAgentSession } = await import("@earendil-works/pi-coding-agent");
		assert.equal(createAgentSession, expected);
		assert.equal((await sdkFromChunk()).createAgentSession, expected);
		assert.equal((await import("pi-smoke-dependency")).default, "local dependency");
		await assert.rejects(import("@earendil-works/pi-coding-agent/__pi_smoke_unmapped__"));
		console.log(`pi-smoke: dynamic SDK loaded (${reason})`);
	});
	pi.registerCommand("smoke-sdk-reload", {
		description: "Reload the extension SDK smoke fixture",
		handler: async (_args, ctx) => ctx.reload(),
	});
}
