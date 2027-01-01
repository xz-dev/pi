import type { AgentToolResult } from "./types.ts";

const MAX_WAIT_SECONDS = 1800;
const DEFAULT_LEASE_SECONDS = 600;
const MAX_LEASE_SECONDS = 3600;
const BACKGROUND_PROCESS_LEASE_SECONDS = 1800;
export const MAX_RENEWAL_SECONDS = 21_600;
const LEASE_RENEWAL_TURNS = 10;

const managedExecutionReplays = new WeakMap<object, boolean>();
const managedExecutionCleanups = new WeakMap<AbortSignal, Map<string, Promise<ManagedExecutionCleanup>>>();

/** Attach the native cleanup result to the exact invocation that owns it. */
export function registerManagedExecutionCleanup(
	signal: AbortSignal,
	toolCallId: string,
	cleanup: Promise<ManagedExecutionCleanup>,
): void {
	let invocations = managedExecutionCleanups.get(signal);
	if (!invocations) {
		invocations = new Map();
		managedExecutionCleanups.set(signal, invocations);
	}
	invocations.set(toolCallId, cleanup);
}

export type BackgroundToolCallRule = {
	detachAfterSeconds?: number;
	shouldDetach?: (argumentsValue: unknown) => boolean;
};

export type BackgroundToolCalls = Record<string, BackgroundToolCallRule>;

export type ManagedExecutionStatus = "running" | "awaiting_renewal" | "completed" | "error" | "cancel_requested";

/** Whether a managed execution is still running, waiting for renewal, or stopping. */
export function isManagedExecutionActive({ status }: Pick<ManagedExecutionInfo, "status">): boolean {
	return status === "running" || status === "awaiting_renewal" || status === "cancel_requested";
}

export type ManagedExecutionCancelDisposition = "requested" | "already_requested" | "already_terminal";

export interface ManagedExecutionCancelResult {
	disposition: ManagedExecutionCancelDisposition;
	status: ManagedExecutionStatus;
	cleanup?: ManagedExecutionCleanup;
}

export type ManagedExecutionOutcome = AgentToolResult<unknown> & {
	isError: boolean;
};

export function createManagedExecutionOutcome(
	result: AgentToolResult<unknown>,
	isError: boolean,
): ManagedExecutionOutcome {
	return { ...result, isError };
}

export function createManagedExecutionReplay(outcome: ManagedExecutionOutcome): AgentToolResult<unknown> {
	const { isError, ...result } = outcome;
	managedExecutionReplays.set(result, isError);
	return result;
}

export function getManagedExecutionReplayError(result: AgentToolResult<unknown>): boolean | undefined {
	return managedExecutionReplays.get(result);
}

export type ManagedExecutionCancelReason = "cancelled" | "lease_expired";

export interface ManagedExecutionCleanup {
	readonly exitCode: number | undefined;
	readonly scope: "kernel" | "best-effort" | undefined;
	readonly unconfirmed: boolean;
}

export interface ManagedExecutionInfo {
	id: string;
	kind: ManagedExecutionKind;
	remainingSeconds: number;
	toolCallId: string;
	toolName: string;
	startedAt: number;
	detachedAt: number;
	completedAt?: number;
	status: ManagedExecutionStatus;
	cancelRequestedAt?: number;
	cancelReason?: ManagedExecutionCancelReason;
	cleanup?: ManagedExecutionCleanup;
}

export interface ManagedExecutionRegistration {
	toolCallId: string;
	toolName: string;
	arguments: unknown;
	startedAt: number;
	controller: AbortController;
	completion: Promise<ManagedExecutionOutcome>;
}

export interface ManagedExecutionNotification {
	id: string;
	toolCallId: string;
	toolName: string;
	status: "completed" | "error";
}

export interface ManagedExecutionLeaseExpiration {
	id: string;
	toolName: string;
	leaseSequence: number;
}

type ManagedExecutionKind = "ordinary" | "long_turn" | "background_process";

type ManagedExecutionLease = {
	sequence: number;
	remainingSeconds: number;
	completedTurns?: number;
	timer?: ReturnType<typeof setTimeout>;
};

type ManagedExecutionRecord = Omit<ManagedExecutionInfo, "kind" | "remainingSeconds"> & {
	kind: ManagedExecutionKind;
	lease: ManagedExecutionLease;
	arguments: unknown;
	controller: AbortController;
	completion: Promise<ManagedExecutionOutcome>;
	outcome?: ManagedExecutionOutcome;
	renewalWaiters?: Set<() => void>;
};

function validateLeaseSeconds(seconds: number, maximum: number): void {
	if (!Number.isInteger(seconds) || seconds < 1 || seconds > maximum) {
		throw new Error(`running_time_sec must be an integer between 1 and ${maximum}`);
	}
}

function renewalRequired(id: string): Error {
	return new Error(`Task ID: "${id}"\nThis task requires immediate renewal or cancellation.`);
}

export class ManagedExecutionRegistry {
	private readonly records = new Map<string, ManagedExecutionRecord>();
	private readonly activeTaskListeners = new Set<() => void>();
	private onCompletion?: (notification: ManagedExecutionNotification) => void | Promise<void>;
	private onLeaseExpiration?: (notification: ManagedExecutionLeaseExpiration) => void | Promise<void>;
	private disposed = false;
	private nextTaskId = 1;
	private allocateTaskId?: (minimum: number) => number;

	/** Reserve IDs across a stored session tree. Standalone agents own their sequence. */
	setTaskIdAllocator(allocate: ((minimum: number) => number) | undefined): void {
		this.allocateTaskId = allocate;
	}

	/** Include retained results, which still need tool_task even when nothing is running. */
	hasTasks(): boolean {
		return this.records.size !== 0;
	}

	setCompletionHandler(
		handler: ((notification: ManagedExecutionNotification) => void | Promise<void>) | undefined,
	): void {
		this.onCompletion = handler;
	}

	/** Set the handler that receives one expiration event per lease. */
	setLeaseExpirationHandler(
		handler: ((notification: ManagedExecutionLeaseExpiration) => void | Promise<void>) | undefined,
	): void {
		this.onLeaseExpiration = handler;
	}

	/** Count active work without copying retained task details into the session or TUI. */
	getActiveTaskCounts(): { ordinaryTasks: number; longTurnTasks: number; backgroundProcesses: number } {
		let ordinaryTasks = 0;
		let longTurnTasks = 0;
		let backgroundProcesses = 0;
		for (const task of this.records.values()) {
			if (!isManagedExecutionActive(task)) continue;
			if (task.kind === "ordinary") ordinaryTasks++;
			else if (task.kind === "long_turn") longTurnTasks++;
			else backgroundProcesses++;
		}
		return { ordinaryTasks, longTurnTasks, backgroundProcesses };
	}

	/** Observe additions and removals from the active set, independently of model notices. */
	subscribeToActiveTasks(listener: () => void): () => void {
		this.activeTaskListeners.add(listener);
		return () => this.activeTaskListeners.delete(listener);
	}

	register(registration: ManagedExecutionRegistration): string {
		return this.addRecord(registration, "ordinary", DEFAULT_LEASE_SECONDS);
	}

	/** Register a session-owned execution with a renewable running budget. */
	registerLongTurn(registration: ManagedExecutionRegistration, seconds = DEFAULT_LEASE_SECONDS): string {
		validateLeaseSeconds(seconds, MAX_LEASE_SECONDS);
		return this.addRecord(registration, "long_turn", seconds);
	}

	/** Adopt one running process, not the tool call that returned its launch receipt. */
	registerBackgroundProcess(
		origin: { toolName: string; toolCallId: string },
		child: { completion: Promise<ManagedExecutionCleanup>; cancel(): Promise<ManagedExecutionCleanup> },
	): string | undefined {
		if (this.disposed) return undefined;
		const controller = new AbortController();
		const cancel = () => void child.cancel();
		controller.signal.addEventListener("abort", cancel, { once: true });
		registerManagedExecutionCleanup(controller.signal, origin.toolCallId, child.completion);
		const completion = child.completion.then((cleanup) => {
			controller.signal.removeEventListener("abort", cancel);
			const text = cleanup.unconfirmed
				? "Background process cleanup unconfirmed."
				: `Background process exited with code ${cleanup.exitCode}.`;
			return createManagedExecutionOutcome(
				{ content: [{ type: "text", text }], details: { cleanup } },
				cleanup.unconfirmed || cleanup.exitCode !== 0,
			);
		});
		return this.addRecord(
			{ ...origin, arguments: undefined, startedAt: Date.now(), controller, completion },
			"background_process",
			BACKGROUND_PROCESS_LEASE_SECONDS,
		);
	}

	/** Replace the budget of a running managed execution without restarting it. */
	renew(id: string, seconds: number): ManagedExecutionInfo {
		validateLeaseSeconds(seconds, MAX_RENEWAL_SECONDS);
		const record = this.require(id);
		if (record.status !== "running" && record.status !== "awaiting_renewal") {
			throw new Error(`Task ID: "${id}"\nThis task is not a renewable task`);
		}
		this.disarmLease(record);
		record.status = "running";
		record.lease = { sequence: record.lease.sequence + 1, remainingSeconds: seconds };
		this.armLease(record);
		return this.toInfo(record);
	}

	private addRecord(
		registration: ManagedExecutionRegistration,
		kind: ManagedExecutionKind,
		leaseSeconds: number,
	): string {
		let taskNumber: number;
		try {
			if (this.disposed) throw new Error("Managed tool execution registry is disposed");
			taskNumber = this.allocateTaskId?.(this.nextTaskId) ?? this.nextTaskId;
			if (!Number.isSafeInteger(taskNumber) || taskNumber < this.nextTaskId) {
				throw new Error("Invalid managed task ID");
			}
		} catch (error) {
			// An auto-detached call is already running and no longer follows the foreground signal.
			if (kind === "ordinary") {
				registration.controller.abort();
				void registration.completion.catch(() => {});
			}
			throw error;
		}
		this.nextTaskId = taskNumber + 1;
		const id = String(taskNumber);
		const detachedAt = Date.now();
		const record: ManagedExecutionRecord = {
			kind,
			lease: { sequence: 1, remainingSeconds: leaseSeconds },
			id,
			toolCallId: registration.toolCallId,
			toolName: registration.toolName,
			arguments: registration.arguments,
			startedAt: registration.startedAt,
			detachedAt,
			status: "running",
			controller: registration.controller,
			completion: registration.completion,
		};
		this.records.set(id, record);
		this.armLease(record);
		void registration.completion.then((outcome) => {
			if (this.records.get(id) !== record) return;
			this.disarmLease(record);
			record.outcome = outcome;
			record.completedAt = Date.now();
			record.status = outcome.isError ? "error" : "completed";
			const cleanup = managedExecutionCleanups.get(record.controller.signal)?.get(record.toolCallId);
			if (cleanup && !record.cleanup) {
				void cleanup.then((result) => {
					record.cleanup = result;
				});
			}
			for (const listener of this.activeTaskListeners) listener();
			// The plugin owns its result and wake-up. A process exit is not a second tool result.
			if (
				record.kind === "background_process" ||
				this.disposed ||
				record.cancelReason === "lease_expired" ||
				!this.onCompletion
			)
				return;
			void Promise.resolve(
				this.onCompletion({
					id,
					toolCallId: record.toolCallId,
					toolName: record.toolName,
					status: record.status,
				}),
			).catch(() => {});
		});
		for (const listener of this.activeTaskListeners) listener();
		return id;
	}

	/** Whether a queued notice still belongs to a task awaiting renewal for this lease. */
	isCurrentLeaseNotice(id: string, sequence: number): boolean {
		const record = this.records.get(id);
		return record?.status === "awaiting_renewal" && record.lease.sequence === sequence;
	}

	/** Observe the first actual delivery and silently cancel on entry to the eleventh model turn. */
	beginModelTurn(getVisibleLeaseNotices: () => ReadonlyMap<string, number>): void {
		let notices: ReadonlyMap<string, number> | undefined;
		for (const record of this.records.values()) {
			if (record.status !== "awaiting_renewal") continue;
			const { lease } = record;
			if (lease.completedTurns === LEASE_RENEWAL_TURNS) {
				this.cancel(record.id, "lease_expired");
			} else if (lease.completedTurns === undefined) {
				notices ??= getVisibleLeaseNotices();
				if (notices.get(record.id) === lease.sequence) lease.completedTurns = 0;
			}
		}
	}

	/** Debit each notified lease once after a model response and its entire tool batch finish. */
	finishModelTurn(): void {
		for (const record of this.records.values()) {
			if (record.status === "awaiting_renewal" && record.lease.completedTurns !== undefined) {
				record.lease.completedTurns++;
			}
		}
	}

	list(): ManagedExecutionInfo[] {
		return [...this.records.values()].map((record) => this.toInfo(record));
	}

	info(id: string): ManagedExecutionInfo | undefined {
		const record = this.records.get(id);
		return record ? this.toInfo(record) : undefined;
	}

	async wait(id: string, timeoutSeconds: number): Promise<ManagedExecutionOutcome> {
		if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > MAX_WAIT_SECONDS) {
			throw new Error(`timeoutSeconds must be a positive finite number no greater than ${MAX_WAIT_SECONDS}`);
		}
		const record = this.require(id);
		if (record.outcome) return record.outcome;

		if (record.status === "awaiting_renewal") throw renewalRequired(id);
		const { promise, reject } = Promise.withResolvers<never>();
		const requireRenewal = () => reject(renewalRequired(id));
		record.renewalWaiters ??= new Set();
		record.renewalWaiters.add(requireRenewal);
		const timeout = setTimeout(
			() => reject(new Error(`Task ID: "${id}"\nThis task did not complete within ${timeoutSeconds} seconds`)),
			timeoutSeconds * 1000,
		);
		try {
			return await Promise.race([record.completion, promise]);
		} finally {
			clearTimeout(timeout);
			record.renewalWaiters?.delete(requireRenewal);
		}
	}

	cancel(id: string, reason: ManagedExecutionCancelReason = "cancelled"): ManagedExecutionCancelResult {
		const record = this.require(id);
		if (record.outcome) return { disposition: "already_terminal", status: record.status };
		if (record.status === "cancel_requested") {
			return { disposition: "already_requested", status: record.status };
		}
		record.status = "cancel_requested";
		record.cancelRequestedAt = Date.now();
		record.cancelReason = reason;
		this.disarmLease(record);
		record.controller.abort();
		return { disposition: "requested", status: record.status };
	}

	/** Wait for the native cleanup evidence, not for tool hooks or other result processing. */
	async cancelAndWait(id: string): Promise<ManagedExecutionCancelResult> {
		const record = this.require(id);
		const cancellation = this.cancel(id);
		const completion = managedExecutionCleanups.get(record.controller.signal)?.get(record.toolCallId);
		if (!completion) return cancellation;
		const cleanup = await completion;
		record.cleanup = cleanup;
		return { ...cancellation, status: record.status, cleanup };
	}

	clear(): void {
		let hadActiveTasks = false;
		for (const record of this.records.values()) {
			this.disarmLease(record);
			if (!record.outcome) {
				hadActiveTasks = true;
				record.controller.abort();
			}
		}
		this.records.clear();
		if (hadActiveTasks) {
			for (const listener of this.activeTaskListeners) listener();
		}
	}

	dispose(): void {
		this.disposed = true;
		this.onCompletion = undefined;
		this.onLeaseExpiration = undefined;
		this.clear();
		this.activeTaskListeners.clear();
	}

	private armLease(record: ManagedExecutionRecord): void {
		const { lease } = record;
		// Debit one tick, not elapsed wall time, when the host wakes up or resumes its event loop.
		lease.timer = setTimeout(() => {
			lease.timer = undefined;
			if (this.records.get(record.id) !== record || record.lease !== lease || record.status !== "running") return;
			if (--lease.remainingSeconds > 0) {
				this.armLease(record);
				return;
			}
			record.status = "awaiting_renewal";
			for (const wake of record.renewalWaiters ?? []) wake();
			const notify = this.onLeaseExpiration;
			if (!notify) return;
			void Promise.resolve()
				.then(() => {
					if (
						this.records.get(record.id) !== record ||
						record.lease !== lease ||
						record.status !== "awaiting_renewal"
					)
						return;
					return notify({ id: record.id, toolName: record.toolName, leaseSequence: lease.sequence });
				})
				.catch(() => {});
		}, 1000);
	}

	private disarmLease(record: ManagedExecutionRecord): void {
		if (record.lease.timer === undefined) return;
		clearTimeout(record.lease.timer);
		record.lease.timer = undefined;
	}

	private require(id: string): ManagedExecutionRecord {
		const record = this.records.get(id);
		if (!record) throw new Error(`Task ID: ${JSON.stringify(id)}\nUnknown managed tool execution.`);
		return record;
	}

	private toInfo(record: ManagedExecutionRecord): ManagedExecutionInfo {
		return {
			id: record.id,
			kind: record.kind,
			remainingSeconds: record.lease.remainingSeconds,
			toolCallId: record.toolCallId,
			toolName: record.toolName,
			startedAt: record.startedAt,
			detachedAt: record.detachedAt,
			completedAt: record.completedAt,
			status: record.status,
			cancelRequestedAt: record.cancelRequestedAt,
			cancelReason: record.cancelReason,
			cleanup: record.cleanup,
		};
	}
}
