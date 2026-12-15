/**
 * Pinned provenance for the upstream interoperability baseline.
 *
 * The upstream reference is unmodified Pi at upstream/main commit
 * 90c03134a165b76223ac17848734022777f2aea9 (Pi 1.10.0), as locked in
 * openspec/changes/support-concurrent-session-branches/design.md.
 * Every vendored blob in vendor-blobs/ is the byte-exact upstream file at that
 * commit; the sha256 values below are the test's proof that the upstream entry
 * point has not been replaced by downstream code (or silently drifted).
 *
 * Regeneration (only when the pinned upstream baseline intentionally moves):
 *   git show <commit>:packages/coding-agent/src/core/session-manager.ts \
 *     > packages/coding-agent/test/session-manager/upstream-baseline/vendor-blobs/session-manager.ts.upstream
 *   (same for core/messages.ts, utils/paths.ts, utils/child-process.ts)
 * then update the hashes below and this commit pin together.
 */
export const UPSTREAM_BASELINE_COMMIT = "90c03134a165b76223ac17848734022777f2aea9";

export const VENDOR_BLOB_SHA256 = {
	"session-manager.ts.upstream": "18793b5463b045bebfb6af03a5426c964911ca20490e04f6105366ef15928708",
	"messages.ts.upstream": "eaac9278be6dc849585a3f87394d337e65675e9860257c1f297e459e86374416",
	"paths.ts.upstream": "9158c0cd9c809da53d15e4008414614a99da8ee80e48c84fb61888ef874565aa",
	"child-process.ts.upstream": "cd324f5b9a1abadd85ab5a331750d475c8bd51ec65cae091ad9b416245ec85d4",
} as const;

/**
 * The session-manager implementations delegate uuid generation and system
 * message extraction to pi-ai. These three files are byte-identical between
 * upstream and this commit, so the drivers may resolve them from local source
 * without fidelity loss. The test enforces that identity: if a downstream
 * patch ever changes one of them, the harness must vendor the upstream copy
 * instead of silently testing divergent behavior.
 */
export const PI_AI_UTIL_SHA256 = {
	"packages/ai/src/utils/uuid.ts": "234a48d4b999e69188fdfa49173ccfa7887d947e443ef206cc30219515105a1f",
	"packages/ai/src/utils/transcript.ts": "1a99597907e03b3716de601e3beff5b97698f8b1d5ba67f71f37eeea57b92218",
	"packages/ai/src/utils/text.ts": "afd14685bef440b184b32c2ddb8bc5c751c542e5114d4384b66befbc6af0cec3",
} as const;
