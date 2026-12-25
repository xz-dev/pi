/** Babel rewrite that directs explicit child_process imports in transformed extension code to the scoped binding. */

import type { Jiti } from "jiti";
import { countJitiTransform } from "./extension-startup-diagnostics.ts";
import { extensionNodeFallbackChildProcess } from "./node-fallback-child-process.ts";
import { extensionNodeFallbackModule } from "./node-fallback-module.ts";

export const EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE = "pi-internal-extension-node-fallback-child-process";
export const EXTENSION_NODE_FALLBACK_MODULE_MODULE = "pi-internal-extension-node-fallback-module";

interface StringLiteralNode {
	type?: string;
	value?: unknown;
	start?: number;
	end?: number;
}

interface NodePath<TNode> {
	node: TNode;
	scope: { getBinding(name: string): unknown };
}

/** Virtual module replacing the given import specifier, or undefined when the host module must be kept. */
function specifierReplacement(value: unknown): string | undefined {
	if (value === "child_process" || value === "node:child_process") return EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE;
	if (value === "module" || value === "node:module") return EXTENSION_NODE_FALLBACK_MODULE_MODULE;
	return undefined;
}

function replacementSpecifier(node: StringLiteralNode | null | undefined): string | undefined {
	return node?.type === "StringLiteral" ? specifierReplacement(node.value) : undefined;
}

function specifierVisitor(visit: (node: StringLiteralNode | null | undefined) => void) {
	return {
		ImportDeclaration({ node }: NodePath<{ source: StringLiteralNode }>) {
			visit(node.source);
		},
		ExportNamedDeclaration({ node }: NodePath<{ source?: StringLiteralNode }>) {
			visit(node.source);
		},
		ExportAllDeclaration({ node }: NodePath<{ source: StringLiteralNode }>) {
			visit(node.source);
		},
		ImportExpression({ node }: NodePath<{ source: StringLiteralNode }>) {
			visit(node.source);
		},
		CallExpression(path: NodePath<{ callee: { type: string; name?: string }; arguments: StringLiteralNode[] }>) {
			const { callee } = path.node;
			if (
				callee.type === "Import" ||
				(callee.type === "Identifier" &&
					(callee.name === "require" || callee.name === "jitiImport") &&
					!path.scope.getBinding(callee.name))
			)
				visit(path.node.arguments[0]);
		},
	};
}

function rewriteChildProcessSpecifier() {
	return {
		visitor: specifierVisitor((node) => {
			const replacement = replacementSpecifier(node);
			if (replacement !== undefined && node) node.value = replacement;
		}),
	};
}

/** Counts one jiti transform. A filesystem-cache hit does not construct this visitor. */
function countExtensionJitiTransform() {
	return {
		visitor: {
			Program() {
				countJitiTransform();
			},
		},
	};
}

/** Retain the original module text except for actual imports of the scoped process binding. */
export function nativeExtensionModuleSource(jiti: Jiti, filename: string, source: string): string {
	const ranges: Array<{ start: number; end: number; replacement: string }> = [];
	const visitor = specifierVisitor((node) => {
		const replacement = replacementSpecifier(node);
		if (replacement !== undefined && node?.start !== undefined && node.end !== undefined)
			ranges.push({ start: node.start, end: node.end, replacement });
	});
	// Use the parser already bundled with jiti, before its CommonJS transform. Bun evaluates the original ESM.
	jiti.transform({
		filename,
		source,
		babel: {
			plugins: [
				() => ({
					pre(file: { path: { traverse(visitors: typeof visitor): void } }) {
						file.path.traverse(visitor);
					},
				}),
			],
		},
	});
	let start = 0;
	const parts: string[] = [];
	for (const range of ranges) {
		parts.push(source.slice(start, range.start), `"${range.replacement}"`);
		start = range.end;
	}
	return parts.length ? parts.join("") + source.slice(start) : source;
}

/** jiti options fragment plus the virtual module object for one extension loader. */
export function extensionNodeFallbackLoaderOptions(): {
	transformOptions: {
		babel: { plugins: [typeof rewriteChildProcessSpecifier, typeof countExtensionJitiTransform] };
	};
	virtualModule: Record<string, unknown>;
} {
	return {
		transformOptions: { babel: { plugins: [rewriteChildProcessSpecifier, countExtensionJitiTransform] } },
		virtualModule: {
			[EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE]: extensionNodeFallbackChildProcess,
			[EXTENSION_NODE_FALLBACK_MODULE_MODULE]: extensionNodeFallbackModule,
		},
	};
}
