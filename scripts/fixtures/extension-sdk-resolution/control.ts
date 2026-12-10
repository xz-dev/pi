import { createAgentSession } from "@earendil-works/pi-coding-agent";

export default function () {
	if (typeof createAgentSession !== "function") throw new Error("Missing host SDK export");
	globalThis[Symbol.for("pi-smoke.host-create-agent-session")] = createAgentSession;
	console.log("pi-smoke: static SDK loaded");
}
