import {
	ActionBarMorePrimitive,
	ActionBarPrimitive,
	AuiIf,
	ComposerPrimitive,
	ErrorPrimitive,
	MessagePrimitive,
	ThreadPrimitive,
	useAui,
	useAuiState,
} from "@assistant-ui/react";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	CheckIcon,
	CopyIcon,
	DownloadIcon,
	MoreHorizontalIcon,
	PencilIcon,
	RefreshCwIcon,
	SquareIcon,
} from "lucide-react";
import { type FC, type ReactNode, useEffect, useMemo, useState } from "react";
import { UserMessageAttachments } from "@/components/assistant-ui/attachment";
import { MarkdownText } from "@/components/assistant-ui/markdown-text";
import { Reasoning } from "@/components/assistant-ui/reasoning";
import { ToolFallback } from "@/components/assistant-ui/tool-fallback";
import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import {
	CitationSourcesProvider,
	type CitationSourcesValue,
} from "@/components/knowledge-hub/citation-sources";
import { ReferenceLinks } from "@/components/knowledge-hub/ReferenceLinks";
import {
	SourcesPanel,
	type SourcesPanelProps,
} from "@/components/knowledge-hub/SourcesPanel";
import { BrandMark } from "@/components/site/BrandMark";
import { Button } from "@/components/ui/button";
import type { CollectionId } from "@/lib/sources/catalog";
import {
	isSourcesPayloadV2,
	type ScopeNoticePayload,
} from "@/lib/sources/payload";
import type { ScopeOptions } from "@/lib/sources/scope-options";
import { useSourceScope } from "@/lib/sources/scope-store";

// `composerHeader` is an additive slot rendered immediately above the
// composer (item-1 slice 1.2 — the Knowledge Hub mode toggle). Default
// undefined renders markup identical to the prop-less Thread.
// `sourceOptions` (Phase 12) is non-null only on the multi-source corpus; it
// switches the welcome copy and starters to the source-neutral versions.
//
// Layout (2026-11-27 redesign, Grok / Meta AI style): an empty thread shows
// a greeting with the composer in the middle of the screen (desktop) or at
// the bottom (phones), with suggestion chips. There is ONE composer, always
// in the footer: on desktop a spacer under it holds it mid-screen while the
// thread is empty and shrinks on the first send, so the composer slides down
// instead of jumping — and a phone keeps its keyboard because the focused
// input never remounts. Assistant replies are plain text (no bubble), user
// turns are right-aligned bubbles. `composerHeader` (Chat/Artifact toggle +
// source picker) renders inside the composer's tool row.
export const Thread: FC<{
	composerHeader?: ReactNode;
	sourceOptions?: ScopeOptions | null;
}> = ({ composerHeader, sourceOptions = null }) => (
	<ThreadPrimitive.Root
		className="aui-root aui-thread-root @container flex h-full flex-col bg-bg"
		style={{
			["--thread-max-width" as string]: "48rem",
		}}
	>
		<ThreadPrimitive.Viewport
			turnAnchor="top"
			role="log"
			aria-live="polite"
			aria-label="Conversation transcript"
			className="aui-thread-viewport relative flex flex-1 flex-col overflow-x-hidden overflow-y-scroll scroll-smooth px-3 pt-4 sm:px-4 md:pt-8"
		>
			<AuiIf condition={(s) => s.thread.isEmpty}>
				<ThreadWelcome sourceOptions={sourceOptions} />
			</AuiIf>

			<ThreadPrimitive.Messages>
				{() => <ThreadMessage />}
			</ThreadPrimitive.Messages>

			<ThreadPrimitive.ViewportFooter className="aui-thread-viewport-footer sticky bottom-0 mx-auto mt-auto flex w-full max-w-(--thread-max-width) flex-col overflow-visible bg-bg pb-[max(env(safe-area-inset-bottom),0.75rem)]">
				<AuiIf condition={(s) => !s.thread.isEmpty}>
					{/* Soft fade so messages scroll "under" the docked composer. */}
					<div
						aria-hidden="true"
						className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-linear-to-t from-bg to-transparent"
					/>
				</AuiIf>
				<ThreadScrollToBottom />
				<FooterStarters starters={startersFor(sourceOptions)} />
				<div className="fade-in slide-in-from-bottom-3 order-2 animate-in fill-mode-both delay-200 duration-500 md:order-1">
					<Composer tools={composerHeader} />
				</div>
				<p className="order-3 mt-2 px-2 text-center text-[11px] text-fg-muted">
					Answers can be wrong. Check the cited source before relying on it.
				</p>
				<ComposerSpacer />
			</ThreadPrimitive.ViewportFooter>
		</ThreadPrimitive.Viewport>
	</ThreadPrimitive.Root>
);

// Desktop only: holds the composer mid-screen on an empty thread, then
// collapses on the first send so the composer glides to the bottom.
const ComposerSpacer: FC = () => {
	const isEmpty = useAuiState((s) => s.thread.isEmpty);
	return (
		<div
			aria-hidden="true"
			className={`order-4 hidden shrink-0 transition-[height] duration-500 ease-out motion-reduce:transition-none md:block ${
				isEmpty ? "h-[24vh]" : "h-0"
			}`}
		/>
	);
};

const ThreadMessage: FC = () => {
	const role = useAuiState((s) => s.message.role);
	const isEditing = useAuiState((s) => s.message.composer.isEditing);
	if (isEditing) return <EditComposer />;
	if (role === "user") return <UserMessage />;
	return <AssistantMessage />;
};

const ThreadScrollToBottom: FC = () => (
	<ThreadPrimitive.ScrollToBottom asChild>
		<TooltipIconButton
			tooltip="Scroll to bottom"
			variant="outline"
			className="aui-thread-scroll-to-bottom absolute -top-12 z-10 size-9 self-center rounded-full border-border bg-surface text-fg shadow-md transition-[opacity,translate] duration-200 hover:bg-surface-2 disabled:pointer-events-none disabled:translate-y-2 disabled:opacity-0"
		>
			<ArrowDownIcon />
		</TooltipIconButton>
	</ThreadPrimitive.ScrollToBottom>
);

// Appendix E Q1–5 — canonical starter questions (see PLAN.md Appendix E.1).
// Surfaced on the empty state so first-time visitors (including the NPX
// evaluators) have a clear demonstration of the Knowledge Hub's capability
// without thinking of a regulatory question on the spot.
const STARTER_QUESTIONS: Array<{ title: string; prompt: string }> = [
	{
		title: "Shift turnover requirements",
		prompt:
			"What are the CNSC requirements for shift turnover at a reactor facility?",
	},
	{
		title: "Minimum staff complement",
		prompt: "What is the minimum staff complement for a nuclear power plant?",
	},
	{
		title: "Personnel training (REGDOC-2.2.2)",
		prompt: "What does REGDOC-2.2.2 say about personnel training programs?",
	},
	{
		title: "Aging management (REGDOC-2.6.3)",
		prompt:
			"What does REGDOC-2.6.3 require for aging management of structures, systems and components?",
	},
	{
		title: "Accident management",
		prompt:
			"How should an accident management program be structured at a nuclear facility?",
	},
];

// Phase 12 starters: one per enabled collection beyond CNSC, plus a
// comparison when two or more regimes are on (Auto routes each by what it
// names — they double as a demonstration of the source selector).
const MULTI_SOURCE_STARTERS: Partial<
	Record<CollectionId, { title: string; prompt: string }>
> = {
	nrc: {
		title: "US occupational dose limits (10 CFR 20.1201)",
		prompt:
			"What are the annual occupational dose limits for adults under 10 CFR 20.1201?",
	},
	onr: {
		title: "UK ALARP guidance (ONR)",
		prompt:
			"How does the ONR technical assessment guide define demonstrating that risks are ALARP?",
	},
	eu: {
		title: "Euratom periodic safety review",
		prompt:
			"How often does the Euratom nuclear safety directive require a periodic safety review?",
	},
};

function startersFor(options: ScopeOptions | null) {
	if (!options) return STARTER_QUESTIONS;
	const ids = options.collections.map((c) => c.id);
	const extra = ids
		.map((id) => MULTI_SOURCE_STARTERS[id])
		.filter((x): x is { title: string; prompt: string } => Boolean(x));
	if (ids.includes("cnsc") && ids.includes("nrc")) {
		extra.push({
			title: "Compare CNSC and NRC",
			prompt:
				"Compare the CNSC and NRC occupational dose limits for nuclear energy workers.",
		});
	}
	return [
		...STARTER_QUESTIONS.slice(0, 6 - Math.min(extra.length, 4)),
		...extra.slice(0, 4),
	];
}

// Greeting for an empty thread. It fills the space above the footer: on
// desktop it sits just above the centred composer, on phones it is centred
// in the screen with the chips and composer at the bottom (Grok / Meta AI
// apps). The chips and composer live in the footer (see Thread).
const ThreadWelcome: FC<{ sourceOptions: ScopeOptions | null }> = ({
	sourceOptions,
}) => (
	<div className="aui-thread-welcome-root mx-auto flex w-full max-w-(--thread-max-width) grow flex-col items-center justify-center px-2 pb-6 text-center md:justify-end md:pb-8">
		<BrandMark className="fade-in zoom-in-90 mb-4 size-10 animate-in fill-mode-both duration-500" />
		<h1 className="fade-in slide-in-from-bottom-2 animate-in fill-mode-both text-balance font-semibold text-2xl tracking-tight delay-75 duration-500 sm:text-3xl">
			What do you want to know?
		</h1>
		<p className="fade-in slide-in-from-bottom-2 mt-2 max-w-md animate-in fill-mode-both text-balance text-fg-muted text-sm delay-150 duration-500 sm:text-base">
			{sourceOptions
				? `Ask a regulatory question. Answers cite the exact document, edition and section from ${sourceOptions.collections.map((c) => c.label).join(", ")}.`
				: "Ask a regulatory question. Answers cite the CNSC REGDOC and section."}
		</p>
	</div>
);

// The chips stay mounted and collapse (0fr grid row) on the first send, in
// step with ComposerSpacer, so the composer makes one smooth move instead of
// jumping when the chips vanish. Collapsed chips are `inert`. On phones the
// wrapper bleeds to the screen edges so the chip row scrolls edge to edge.
const FooterStarters: FC<{
	starters: Array<{ title: string; prompt: string }>;
}> = ({ starters }) => {
	const isEmpty = useAuiState((s) => s.thread.isEmpty);
	return (
		<div
			inert={!isEmpty}
			className={`order-1 grid transition-[grid-template-rows,opacity] duration-500 ease-out motion-reduce:transition-none md:order-2 ${
				isEmpty ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
			}`}
		>
			<div className="-mx-3 min-h-0 overflow-hidden sm:-mx-4 md:mx-0">
				<StarterQuestions starters={starters} />
			</div>
		</div>
	);
};

const StarterQuestions: FC<{
	starters: Array<{ title: string; prompt: string }>;
}> = ({ starters }) => (
	// ThreadPrimitive.Suggestion handles the race guard internally: its trigger
	// checks `thread.isRunning` at click time and no-ops if a run is in flight,
	// replacing our old launchedRef + setLaunched state. It also calls
	// `thread.append()` directly instead of stuffing the composer and calling
	// send, so the text never flashes in the input box.
	<div className="aui-thread-welcome-suggestions flex gap-2 overflow-x-auto px-3 pt-1 pb-3 [scrollbar-width:none] sm:px-4 md:mt-4 md:flex-wrap md:justify-center md:overflow-visible md:px-1 md:pt-0 md:pb-1 [&::-webkit-scrollbar]:hidden">
		{starters.map((s, i) => (
			<ThreadPrimitive.Suggestion key={s.prompt} prompt={s.prompt} send asChild>
				<button
					type="button"
					title={s.prompt}
					style={{ animationDelay: `${300 + i * 60}ms` }}
					className="fade-in slide-in-from-bottom-2 shrink-0 animate-in fill-mode-both whitespace-nowrap rounded-full border border-border bg-surface px-3.5 py-2 text-fg-muted text-sm transition-[color,background-color,border-color,transform] duration-200 hover:-translate-y-px hover:border-border-strong hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand active:translate-y-0 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transform-none"
				>
					{s.title}
				</button>
			</ThreadPrimitive.Suggestion>
		))}
	</div>
);

// One composer, used both centred (empty thread) and docked (conversation).
// `tools` sits on the left of the bottom row, the send / stop button on the
// right. The input is 16px on phones so iOS Safari doesn't zoom on focus.
// (No attachment button: the runtime has no attachment adapter, so the old
// "+" button did nothing.)
const Composer: FC<{ tools?: ReactNode }> = ({ tools }) => (
	<ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
		<div
			data-slot="composer-shell"
			className="flex w-full flex-col gap-1 rounded-[28px] border border-border bg-surface p-2 shadow-sm transition-[border-color,box-shadow] focus-within:border-border-strong focus-within:shadow-md"
		>
			<ComposerPrimitive.Input
				placeholder="Ask anything about nuclear regulation…"
				className="aui-composer-input max-h-48 min-h-11 w-full resize-none bg-transparent px-3 pt-2 pb-1 text-base text-fg leading-6 outline-none placeholder:text-fg-muted md:text-[15px]"
				rows={1}
				autoFocus
				aria-label="Message input"
			/>
			<div className="aui-composer-action-wrapper flex items-end justify-between gap-2">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 pl-1">
					{tools}
				</div>
				<ComposerAction />
			</div>
		</div>
	</ComposerPrimitive.Root>
);

const ComposerAction: FC = () => (
	<>
		<AuiIf condition={(s) => !s.thread.isRunning}>
			<ComposerPrimitive.Send asChild>
				<TooltipIconButton
					tooltip="Send"
					side="top"
					type="button"
					variant="ghost"
					size="icon"
					className="aui-composer-send zoom-in-75 fade-in size-9 shrink-0 animate-in rounded-full bg-fg text-bg transition-[background-color,color,scale] duration-150 hover:bg-fg/85 hover:text-bg active:scale-90 disabled:bg-fg/15 disabled:text-fg-muted disabled:opacity-100"
					aria-label="Send message"
				>
					<ArrowUpIcon className="aui-composer-send-icon size-[18px]" />
				</TooltipIconButton>
			</ComposerPrimitive.Send>
		</AuiIf>
		<AuiIf condition={(s) => s.thread.isRunning}>
			<ComposerPrimitive.Cancel asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="aui-composer-cancel zoom-in-75 fade-in size-9 shrink-0 animate-in rounded-full bg-fg text-bg transition-[background-color,scale] duration-150 hover:bg-fg/85 hover:text-bg active:scale-90"
					aria-label="Stop generating"
				>
					<SquareIcon className="aui-composer-cancel-icon size-3 fill-current" />
				</Button>
			</ComposerPrimitive.Cancel>
		</AuiIf>
	</>
);

const MessageError: FC = () => (
	<MessagePrimitive.Error>
		<ErrorPrimitive.Root className="aui-message-error-root mt-3 rounded-2xl border border-danger/40 bg-danger/10 px-4 py-3 text-danger text-sm">
			<ErrorPrimitive.Message className="aui-message-error-message line-clamp-2" />
		</ErrorPrimitive.Root>
	</MessagePrimitive.Error>
);

const EMPTY_CITATION_SOURCES: CitationSourcesValue = { legacy: [], v2: null };

type DataPartLike = {
	type?: string;
	name?: string;
	data?: unknown;
};

// assistant-ui converts an AI SDK `data-<name>` part into
// { type: "data", name, data }; tolerate the raw `data-<name>` shape too
// (older persisted messages) so neither form loses its sources.
function findDataPart(parts: unknown, name: string): unknown {
	const ps = parts as DataPartLike[] | undefined;
	return ps?.find(
		(p) =>
			(p?.type === "data" && p.name === name) || p?.type === `data-${name}`,
	)?.data;
}

// Thinking verbs shown while the model is processing but before the first
// token arrives. Regulatory-flavored to match the Knowledge Hub tone —
// matches what the pipeline is actually doing in each phase.
const THINKING_VERBS = [
	"Searching REGDOCs",
	"Retrieving citations",
	"Cross-referencing sections",
	"Grounding answer",
	"Drafting",
	"Synthesizing",
];

const ThinkingPill: FC = () => {
	const status = useAuiState((s) => s.message.status);
	const parts = useAuiState((s) => s.message.parts);
	const [idx, setIdx] = useState(0);

	const isRunning = status?.type === "running";
	const hasText = useMemo(() => {
		const ps = parts as unknown as Array<{ type?: string; text?: string }>;
		return Boolean(
			ps?.some((p) => p?.type === "text" && p.text && p.text.length > 0),
		);
	}, [parts]);

	useEffect(() => {
		if (!isRunning || hasText) return;
		const id = setInterval(
			() => setIdx((i) => (i + 1) % THINKING_VERBS.length),
			2000,
		);
		return () => clearInterval(id);
	}, [isRunning, hasText]);

	if (!isRunning || hasText) return null;

	return (
		<div
			role="status"
			aria-live="polite"
			className="flex items-center gap-2.5 py-1 text-fg-muted text-sm"
		>
			<span
				aria-hidden="true"
				className="size-2 animate-breathe rounded-full bg-fg-muted motion-reduce:animate-none"
			/>
			<span className="bg-[linear-gradient(90deg,var(--text-muted)_0%,var(--text-muted)_35%,var(--text)_50%,var(--text-muted)_65%,var(--text-muted)_100%)] bg-size-[250%_100%] bg-clip-text text-transparent [--shimmer-duration:1800ms] motion-safe:animate-shimmer">
				{THINKING_VERBS[idx]}…
			</span>
		</div>
	);
};

// The streaming cursor is assistant-ui's inline tail dot
// (@assistant-ui/react-markdown/styles/dot.css, imported by markdown-text),
// which sits at the end of the last line as tokens arrive. app/globals.css
// hides it on an empty message, where the thinking line above shows instead.

const AssistantMessage: FC = () => {
	// Subscribe to the stable `parts` reference only; deriving citationSources
	// inside a selector closure returns a new [] literal on every call and
	// throws `getSnapshot should be cached` → maximum update depth exceeded.
	// Derive in useMemo instead so the memoized array identity is stable.
	const messageParts = useAuiState((s) => s.message.parts);
	const sourcesData = useMemo(
		() => findDataPart(messageParts, "sources"),
		[messageParts],
	);
	const notice = useMemo(
		() =>
			findDataPart(messageParts, "scope-notice") as
				| ScopeNoticePayload
				| undefined,
		[messageParts],
	);
	const citationSources = useMemo<CitationSourcesValue>(() => {
		if (isSourcesPayloadV2(sourcesData)) {
			return { legacy: [], v2: sourcesData.sources };
		}
		const chunks = (sourcesData as { chunks?: unknown } | undefined)?.chunks;
		return Array.isArray(chunks)
			? { legacy: chunks as CitationSourcesValue["legacy"], v2: null }
			: EMPTY_CITATION_SOURCES;
	}, [sourcesData]);

	return (
		<CitationSourcesProvider value={citationSources}>
			<MessagePrimitive.Root
				className="aui-assistant-message-root fade-in group/msg relative mx-auto w-full max-w-(--thread-max-width) animate-in pt-1 pb-4 duration-200"
				data-role="assistant"
			>
				<div className="aui-assistant-message-content wrap-break-word px-1 text-[15px] text-fg leading-7 sm:px-2">
					<ThinkingPill />
					<MessagePrimitive.Parts>
						{({ part }) => {
							if (part.type === "text") return <MarkdownText />;
							if (part.type === "reasoning") return <Reasoning {...part} />;
							if (part.type === "tool-call")
								return part.toolUI ?? <ToolFallback {...part} />;
							// Data parts (sources, scope notice) render below, after the
							// text, whatever order they arrived in: v2 sends its sources
							// FIRST so citation chips resolve while the answer streams.
							return null;
						}}
					</MessagePrimitive.Parts>
					{notice ? <ScopeNoticeActions notice={notice} /> : null}
					{sourcesData ? (
						<SourcesPanel data={sourcesData as SourcesPanelProps["data"]} />
					) : null}
					<MessageError />
				</div>

				<div className="aui-assistant-message-footer mt-2 flex min-h-8 px-0 sm:px-1">
					<AssistantActionBar />
				</div>
			</MessagePrimitive.Root>
		</CitationSourcesProvider>
	);
};

// One-click recovery from a scope notice: switch the source selector (a
// lasting choice — the labels say so) and re-ask the same question. The
// transport reads the new scope at send time; markScopeSwitch tells the
// server this regenerate is a scope change, so it may serve a cached answer.
const ScopeNoticeActions: FC<{ notice: ScopeNoticePayload }> = ({ notice }) => {
	const aui = useAui();
	const pin = useSourceScope((s) => s.pin);
	const setAuto = useSourceScope((s) => s.setAuto);
	const mode = useSourceScope((s) => s.scope.mode);
	const isRunning = useAuiState((s) => s.thread.isRunning);
	const markScopeSwitch = useSourceScope((s) => s.markScopeSwitch);
	const retry = (apply: () => void) => {
		apply();
		markScopeSwitch();
		aui.message().reload();
	};
	const hasRefs = (notice.references?.length ?? 0) > 0;
	if (notice.suggestions.length === 0 && mode === "auto" && !hasRefs)
		return null;
	return (
		<>
			<ReferenceLinks references={notice.references} />
			<div className="mt-2 flex flex-wrap gap-2">
				{notice.suggestions.map((s) => (
					<button
						key={s.id}
						type="button"
						disabled={isRunning}
						onClick={() => retry(() => pin(s.id))}
						className="rounded-full border border-border bg-surface-2 px-3 py-1 text-fg text-xs transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-60"
					>
						Switch to {s.label} and retry
					</button>
				))}
				{mode === "pinned" ? (
					<button
						type="button"
						disabled={isRunning}
						onClick={() => retry(setAuto)}
						className="rounded-full border border-border bg-surface-2 px-3 py-1 text-fg text-xs transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-60"
					>
						Switch to Auto and retry
					</button>
				) : null}
			</div>
		</>
	);
};

// Always mounted (autohide="never") so it can fade: the latest answer shows
// its actions; older answers reveal them on hover / keyboard focus, and
// always on touch screens, where there is no hover to reveal them.
const AssistantActionBar: FC = () => {
	const isLast = useAuiState((s) => s.message.isLast);
	return (
		<ActionBarPrimitive.Root
			hideWhenRunning
			autohide="never"
			className={`aui-assistant-action-bar-root fade-in flex animate-in gap-0.5 text-fg-muted transition-opacity duration-200 [&_button:hover]:bg-surface-2 [&_button:hover]:text-fg [&_button]:size-8 [&_button]:rounded-full ${
				isLast
					? ""
					: "opacity-0 focus-within:opacity-100 group-hover/msg:opacity-100 [@media(hover:none)]:opacity-100"
			}`}
		>
			<ActionBarPrimitive.Copy asChild>
				<TooltipIconButton tooltip="Copy">
					<AuiIf condition={(s) => s.message.isCopied}>
						<CheckIcon />
					</AuiIf>
					<AuiIf condition={(s) => !s.message.isCopied}>
						<CopyIcon />
					</AuiIf>
				</TooltipIconButton>
			</ActionBarPrimitive.Copy>
			<ActionBarPrimitive.Reload asChild>
				<TooltipIconButton tooltip="Regenerate">
					<RefreshCwIcon />
				</TooltipIconButton>
			</ActionBarPrimitive.Reload>
			<ActionBarMorePrimitive.Root>
				<ActionBarMorePrimitive.Trigger asChild>
					<TooltipIconButton
						tooltip="More"
						className="data-[state=open]:bg-accent"
					>
						<MoreHorizontalIcon />
					</TooltipIconButton>
				</ActionBarMorePrimitive.Trigger>
				<ActionBarMorePrimitive.Content
					side="bottom"
					align="start"
					className="aui-action-bar-more-content z-50 min-w-40 overflow-hidden rounded-xl border border-border bg-surface p-1 text-fg shadow-lg"
				>
					<ActionBarPrimitive.ExportMarkdown asChild>
						<ActionBarMorePrimitive.Item className="aui-action-bar-more-item flex cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-2 text-sm outline-none hover:bg-surface-2 focus:bg-surface-2">
							<DownloadIcon className="size-4" />
							Export as Markdown
						</ActionBarMorePrimitive.Item>
					</ActionBarPrimitive.ExportMarkdown>
				</ActionBarMorePrimitive.Content>
			</ActionBarMorePrimitive.Root>
		</ActionBarPrimitive.Root>
	);
};

const UserMessage: FC = () => (
	<MessagePrimitive.Root
		className="aui-user-message-root fade-in slide-in-from-bottom-1 group mx-auto flex w-full max-w-(--thread-max-width) animate-in flex-col items-end gap-1 px-1 pt-3 pb-0 duration-200 sm:px-2"
		data-role="user"
	>
		<UserMessageAttachments />
		<div className="aui-user-message-content wrap-break-word max-w-[85%] whitespace-pre-wrap rounded-3xl rounded-br-lg bg-surface-2 px-4 py-2.5 text-[15px] text-fg leading-6 empty:hidden sm:max-w-[75%]">
			<MessagePrimitive.Parts />
		</div>
		<UserActionBar />
	</MessagePrimitive.Root>
);

// Copy + edit under the bubble: shown on hover / keyboard focus on desktop,
// always on touch screens (no hover there).
const UserActionBar: FC = () => (
	<ActionBarPrimitive.Root
		hideWhenRunning
		className="aui-user-action-bar-root flex gap-0.5 text-fg-muted opacity-0 transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 [&_button]:size-8 [&_button]:rounded-full [&_button:hover]:bg-surface-2 [&_button:hover]:text-fg"
	>
		<ActionBarPrimitive.Copy asChild>
			<TooltipIconButton tooltip="Copy">
				<AuiIf condition={(s) => s.message.isCopied}>
					<CheckIcon />
				</AuiIf>
				<AuiIf condition={(s) => !s.message.isCopied}>
					<CopyIcon />
				</AuiIf>
			</TooltipIconButton>
		</ActionBarPrimitive.Copy>
		<ActionBarPrimitive.Edit asChild>
			<TooltipIconButton tooltip="Edit" className="aui-user-action-edit">
				<PencilIcon />
			</TooltipIconButton>
		</ActionBarPrimitive.Edit>
	</ActionBarPrimitive.Root>
);

const EditComposer: FC = () => (
	<MessagePrimitive.Root className="aui-edit-composer-wrapper mx-auto flex w-full max-w-(--thread-max-width) flex-col px-1 py-3 sm:px-2">
		<ComposerPrimitive.Root className="aui-edit-composer-root ml-auto flex w-full max-w-[85%] flex-col rounded-3xl border border-border-strong bg-surface-2">
			<ComposerPrimitive.Input
				className="aui-edit-composer-input min-h-14 w-full resize-none bg-transparent p-4 text-base text-fg outline-none md:text-[15px]"
				autoFocus
			/>
			<div className="aui-edit-composer-footer mx-3 mb-3 flex items-center gap-2 self-end">
				<ComposerPrimitive.Cancel asChild>
					<Button variant="ghost" size="sm">
						Cancel
					</Button>
				</ComposerPrimitive.Cancel>
				<ComposerPrimitive.Send asChild>
					<Button
						size="sm"
						className="rounded-full bg-fg text-bg hover:bg-fg/85"
					>
						Send
					</Button>
				</ComposerPrimitive.Send>
			</div>
		</ComposerPrimitive.Root>
	</MessagePrimitive.Root>
);
