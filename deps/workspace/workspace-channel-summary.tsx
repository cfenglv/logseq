import { useEffect, useRef, useState } from "react";
import { IconButton } from "./src/shared/design-system/ui/IconButton";
import { Button } from "./src/shared/design-system/ui/Button";
import {
	MenuRoot,
	MenuTrigger,
	MenuPopup,
	MenuItem,
} from "./src/shared/design-system/ui/Menu";
import { SparklesIcon, XIcon } from "./src/shared/design-system/icons";
import { foldMessages } from "./src/features/relay/fold";
import type { RelayEvent } from "./src/features/relay/events";
import type { Community } from "./workspace-connection";
import type { Source } from "./workspace-sources";

type Mode = "unread" | "today" | "thread";
type Ref = Source & { stamp: number };
type Entry = { ids: string[]; partial: boolean };
type Item = { text: string; sources: Ref[] };
export type SummaryActions = {
	generateSummary(mode: Mode, channel: string, rows: Ref[]): Promise<Item[]>;
	openSource(source: Source): void;
	assistantSettings(): void;
	askSources(sources: Ref[]): Promise<unknown>;
};
export type SummaryLabels = {
	menu: string;
	unread: string;
	today: string;
	thread: string;
	working: string;
	empty: string;
	partial: string;
	unavailable: string;
	assistant: string;
	settings: string;
	noHighlights: string;
	discuss: string;
	close: string;
};

async function collect(
	room: Community,
	channel: string,
	mode: Mode,
	entry: Entry,
	root: string | undefined,
	at: number,
) {
	const from = new Date(at);
	from.setHours(0, 0, 0, 0);
	const events = new Map<string, RelayEvent>();
	const base = { kinds: [9, 40002], "#h": [channel] };
	let partial = false;
	if (mode === "unread") {
		partial = entry.partial;
		for (let start = 0; start < entry.ids.length; start += 50) {
			const ids = entry.ids.slice(start, start + 50);
			for (const e of await room.transport.query([
				{ ...base, ids, limit: ids.length },
			]))
				events.set(e.id, e);
		}
		if (events.size < entry.ids.length) partial = true;
	} else {
		const size = 50;
		let until = Math.floor(at / 1000),
			before: string | undefined;
		if (mode === "thread" && root) {
			const [event] = await room.transport.query([
				{ ...base, ids: [root], limit: 1 },
			]);
			if (!event) throw Error("Thread unavailable");
			events.set(event.id, event);
		}
		for (;;) {
			const page = await room.transport.query([
				{
					...base,
					limit: size,
					until,
					...(before && { before_id: before }),
					...(mode === "today"
						? { since: from.getTime() / 1000 }
						: { "#e": [root!] }),
				},
			]);
			for (const event of page) events.set(event.id, event);
			if (page.length < size) break;
			const last = [...page]
				.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
				.at(-1)!;
			if (
				(last.created_at === until && before && last.id <= before) ||
				events.size >= 200
			) {
				partial = true;
				break;
			}
			until = last.created_at;
			before = last.id;
		}
	}
	const rows = foldMessages(
		channel,
		room.transport.relayAuthor,
		[...events.values()],
		{
			includeReplies: true,
			signingAuthority: room.transport.archiveAuthority,
			agentOwner: (key) =>
				room.members.find((m) => m.pubkey === key)?.agentOwner,
		},
	)
		.map((row) => ({ ...row, stamp: row.createdAtMs ?? row.createdAt * 1000 }))
		.filter(
			(row) =>
				row.content.trim() &&
				!row.membership &&
				!row.huddle &&
				row.stamp <= at &&
				(mode !== "today" || row.stamp >= from.getTime()) &&
				(mode !== "thread" || row.id === root || row.threadRootId === root),
		);
	return {
		partial,
		refs: rows.map((row) => ({
			kind: "channel" as const,
			id: row.id,
			repo: room.repo,
			scope: room.scope,
			channel,
			stamp: row.stamp,
			label: row.content,
			...(row.threadRootId && { thread: row.threadRootId }),
		})),
	};
}

type View = {
	mode: Mode;
	pending?: boolean;
	missingAssistant?: boolean;
	error?: string;
	items?: Item[];
	partial?: boolean;
	start?: number;
	end?: number;
};
export function useChannelSummary(
	room: Community,
	channel: string,
	thread: string | undefined,
	labels: SummaryLabels,
	actions: SummaryActions,
) {
	// The native timeline advances its visit in an effect. Take the read snapshot before its first mount.
	const [entry] = useState(() => room.session.unread.unreadAtEntry(channel));
	const [view, setView] = useState<View>();
	const generation = useRef(0);
	const currentMode = useRef<Mode | undefined>(undefined);
	const close = () => {
		generation.current++;
		setView(undefined);
	};
	useEffect(
		() => () => {
			generation.current++;
		},
		[],
	);
	useEffect(() => {
		if (currentMode.current === "thread") close();
	}, [thread]);
	async function open(mode: Mode) {
		const current = ++generation.current,
			at = Date.now();
		currentMode.current = mode;
		setView({ mode, pending: true });
		try {
			const { refs, partial } = await collect(
				room,
				channel,
				mode,
				entry,
				thread,
				at,
			);
			if (generation.current !== current) return;
			const items = refs.length
				? await actions.generateSummary(mode, channel, refs)
				: [];
			if (generation.current === current)
				setView({
					mode,
					items,
					partial,
					...(refs.length
						? { start: refs[0]!.stamp, end: refs.at(-1)!.stamp }
						: {}),
				});
		} catch (err) {
			const missingAssistant = String(err).includes("assistant-required");
			if (generation.current === current)
				setView({
					mode,
					missingAssistant,
					error: missingAssistant ? labels.assistant : labels.unavailable,
				});
		}
	}
	const menu = (
		<MenuRoot>
			<MenuTrigger
				render={
					<IconButton
						icon={<SparklesIcon />}
						aria-label={labels.menu}
						title={labels.menu}
					/>
				}
			/>
			<MenuPopup align="end" size="compact">
				<MenuItem onClick={() => void open("unread")}>{labels.unread}</MenuItem>
				<MenuItem onClick={() => void open("today")}>{labels.today}</MenuItem>
			</MenuPopup>
		</MenuRoot>
	);
	const threadButton = (
		<Button variant="ghost" size="sm" onClick={() => void open("thread")}>
			{labels.thread}
		</Button>
	);
	const panel = view && (
		<section
			className="ls-buzz-summary"
			aria-label={labels[view.mode]}
			data-summary-kind={view.mode}
		>
			<div className="ls-buzz-summary-heading">
				<strong>{labels[view.mode]}</strong>
				<IconButton
					icon={<XIcon />}
					aria-label={labels.close}
					title={labels.close}
					onClick={close}
				/>
			</div>
			{view.pending ? (
				<p role="status">{labels.working}</p>
			) : view.error ? (
				<div role="alert">
					{view.error}{" "}
					{view.missingAssistant && (
						<Button
							variant="ghost"
							size="sm"
							onClick={actions.assistantSettings}
						>
							{labels.settings}
						</Button>
					)}
				</div>
			) : (
				<>
					{view.start != null && (
						<small>
							{new Date(view.start).toLocaleString()} –{" "}
							{new Date(view.end!).toLocaleString()}
						</small>
					)}
					{view.partial && <p role="status">{labels.partial}</p>}
					{!view.items?.length && !view.partial && (
						<p role="status">
							{view.start == null ? labels.empty : labels.noHighlights}
						</p>
					)}
					{view.items?.map((item, i) => (
						<div className="ls-buzz-summary-item" key={i}>
							<p>{item.text}</p>
							{item.sources.map((s) => (
								<button
									key={s.id}
									type="button"
									data-source-id={s.id}
									title={s.label}
									onClick={() => actions.openSource(s)}
								>
									{s.label}
								</button>
							))}
						</div>
					))}
					{!!view.items?.length && (
						<Button
							variant="ghost"
							size="sm"
							onClick={() =>
								void actions.askSources(view.items!.flatMap((r) => r.sources))
							}
						>
							{labels.discuss}
						</Button>
					)}
				</>
			)}
		</section>
	);
	return {
		menu,
		threadButton,
		roomPanel: view?.mode !== "thread" ? panel : null,
		threadPanel: view?.mode === "thread" ? panel : null,
	};
}
