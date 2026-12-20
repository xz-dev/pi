/**
 * Execution ancestry used to keep foreground-only tools foreground.
 *
 * The coordinator is synchronous at every admission and detach decision: a nested call is
 * registered before it can start, and an ancestor is marked background in the same synchronous
 * check that finds no foreground-only descendant. That ordering closes the race between a nested
 * dispatch and an automatic detach timer without parsing tool inputs.
 */

export type BackgroundToolEligibility = (toolName: string) => boolean;

export type BackgroundExecutionAdmission = { allowed: true } | { allowed: false; reason: string };

export interface BackgroundDetachRequest {
	/** Whether the execution was already marked background when the request was made. */
	detached: boolean;
	/** Resolves once the execution is marked background. It does not resolve if the execution finishes first. */
	completion: Promise<void>;
	/** Abandon a wait started by this request. Cancellation never unmarks a completed detach. */
	cancel(): void;
}

type ExecutionNode = {
	id: string;
	toolName: string;
	parent?: ExecutionNode;
	children: Set<ExecutionNode>;
	active: boolean;
	background: boolean;
};

type PendingDetach = {
	node: ExecutionNode;
	resolve: () => void;
};

function immediateDetachRequest(detached: boolean): BackgroundDetachRequest {
	return {
		detached,
		completion: detached ? Promise.resolve() : new Promise(() => {}),
		cancel: () => {},
	};
}

/** Tracks foreground/background execution ancestry for one Agent. */
export class BackgroundExecutionCoordinator {
	private readonly nodes = new Map<string, ExecutionNode>();
	private readonly pendingDetaches = new Map<string, Set<PendingDetach>>();
	private isEligible: BackgroundToolEligibility = () => true;

	/** Set the session predicate deciding whether a registered tool may enter the background. */
	setToolEligibility(isEligible: BackgroundToolEligibility): void {
		this.isEligible = isEligible;
	}

	/** A process may outlive its call only if the entire dispatch path permits background work. */
	allowsBackgroundProcess(toolCallId: string, toolName: string): boolean {
		if (!this.isEligible(toolName)) return false;
		const call = this.nodes.get(toolCallId);
		if (call && (!call.active || call.toolName !== toolName)) return false;
		for (let parent = call?.parent; parent; parent = parent.parent) {
			if (!parent.active || !this.isEligible(parent.toolName)) return false;
		}
		return true;
	}

	/** Register a root execution that starts in the foreground. */
	startForeground(toolCallId: string, toolName: string): void {
		this.addNode(toolCallId, toolName, undefined, false);
	}

	/** Register a root execution that is background from the start, such as a long-turn target. */
	startBackground(toolCallId: string, toolName: string): void {
		this.addNode(toolCallId, toolName, undefined, true);
	}

	/**
	 * Admit and register a nested execution. A foreground-only target may run while every ancestor
	 * is still foreground; once any ancestor is background or its foreground state can no longer be
	 * proven, the target is refused before execution.
	 */
	startNested(toolCallId: string, toolName: string, parentToolCallId: string): BackgroundExecutionAdmission {
		const parent = this.nodes.get(parentToolCallId);
		const eligible = this.isEligible(toolName);
		if (!eligible && (!parent || this.isBackgroundOrDetached(parent))) {
			const reason = parent
				? `Tool "${toolName}" is restricted to foreground execution and cannot be nested below background tool call "${parentToolCallId}".`
				: `Tool "${toolName}" is restricted to foreground execution and its calling tool "${parentToolCallId}" is not tracked; refusing to dispatch it.`;
			return { allowed: false, reason };
		}
		this.addNode(toolCallId, toolName, parent, false);
		return { allowed: true };
	}

	/**
	 * Ask to move a root execution to the background. The move happens immediately when no active
	 * descendant is foreground-only; otherwise it waits and is re-evaluated synchronously as
	 * descendants finish. New foreground-only descendants cannot slip in between evaluation and the
	 * state change because both happen in one synchronous turn.
	 */
	requestDetach(toolCallId: string): BackgroundDetachRequest {
		const node = this.nodes.get(toolCallId);
		if (!node || !node.active) return immediateDetachRequest(false);
		if (node.background) return immediateDetachRequest(true);
		if (!this.hasForegroundOnlyDescendant(node)) {
			node.background = true;
			return immediateDetachRequest(true);
		}

		let resolvePromise!: () => void;
		const completion = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		const pending: PendingDetach = { node, resolve: resolvePromise };
		let waiters = this.pendingDetaches.get(toolCallId);
		if (!waiters) {
			waiters = new Set();
			this.pendingDetaches.set(toolCallId, waiters);
		}
		waiters.add(pending);
		return {
			detached: false,
			completion,
			cancel: () => {
				const current = this.pendingDetaches.get(toolCallId);
				if (!current?.delete(pending)) return;
				if (current.size === 0) this.pendingDetaches.delete(toolCallId);
			},
		};
	}

	/** Mark an execution finished and wake detach requests whose last foreground-only descendant finished. */
	finish(toolCallId: string): void {
		const node = this.nodes.get(toolCallId);
		if (!node) return;
		node.active = false;
		// A finished execution can no longer be detached; completion won the race. Its waiter does
		// not resolve, but must be dropped so it cannot retain the graph or fire later.
		this.pendingDetaches.delete(toolCallId);
		this.settlePendingDetaches();
		this.prune(node);
	}

	private addNode(toolCallId: string, toolName: string, parent: ExecutionNode | undefined, background: boolean): void {
		const node: ExecutionNode = {
			id: toolCallId,
			toolName,
			parent,
			children: new Set(),
			active: true,
			background,
		};
		this.nodes.set(toolCallId, node);
		parent?.children.add(node);
	}

	private isBackgroundOrDetached(node: ExecutionNode): boolean {
		for (let current: ExecutionNode | undefined = node; current; current = current.parent) {
			if (current.background || !current.active) return true;
		}
		return false;
	}

	private hasForegroundOnlyDescendant(node: ExecutionNode): boolean {
		for (const candidate of this.nodes.values()) {
			if (!candidate.active) continue;
			for (let ancestor = candidate.parent; ancestor; ancestor = ancestor.parent) {
				if (ancestor !== node) continue;
				if (!this.isEligible(candidate.toolName)) return true;
				break;
			}
		}
		return false;
	}

	private settlePendingDetaches(): void {
		for (const [toolCallId, waiters] of [...this.pendingDetaches]) {
			for (const pending of [...waiters]) {
				if (!pending.node.active) {
					waiters.delete(pending);
					continue;
				}
				if (this.hasForegroundOnlyDescendant(pending.node)) continue;
				pending.node.background = true;
				waiters.delete(pending);
				pending.resolve();
			}
			if (waiters.size === 0) this.pendingDetaches.delete(toolCallId);
		}
	}

	private prune(node: ExecutionNode): void {
		let current: ExecutionNode | undefined = node;
		while (current && !current.active && current.children.size === 0) {
			const parent: ExecutionNode | undefined = current.parent;
			this.nodes.delete(current.id);
			parent?.children.delete(current);
			current = parent;
		}
	}
}
