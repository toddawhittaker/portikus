import { Icon, ShortcutHint } from "@portikus/ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AdminTab } from "../tabs.js";
import { type AdminIndexEntry, reachableEntries, whereOf } from "./adminIndex.js";
import { jumpToSection } from "./jump.js";
import { matchAdmin } from "./match.js";
import "./search.css";

/** Narrower than this the rail folds into one control (admin-frame.css), and the search box moves into it. */
export const PHONE = "(width < 35rem)";

/**
 * The parts of the admin page whose own keyboard `/` belongs to (WCAG 2.1.4):
 * the content and the rail. It is a single character, so it works only with
 * focus in one of them, never from the page behind or the browser's own
 * controls, where a person's dictation or Quick Find may mean it as a
 * character (SPEC.md section 25.8).
 */
const SHORTCUT_SCOPE = "[data-admin-scope]";

/** Input types a person does not type text into, so `/` is still a shortcut there. */
const NOT_TEXT = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

/** True where `/` is a character to type: a text box, a select, an editor or a terminal's input. */
export function isEditable(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable) return true;
	if (target instanceof HTMLInputElement) return !NOT_TEXT.has(target.type);
	if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
		return true;
	}
	const role = target.getAttribute("role");
	return role === "textbox" || role === "combobox" || role === "searchbox";
}

/**
 * A modal dialog or an open menu is up: the page behind it is not the
 * keyboard's to take. The app's dialogs (Radix) carry a role and no
 * aria-modal, and an open menu is mounted only while it is open.
 */
function modalOpen(): boolean {
	return (
		document.querySelector(
			'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"]',
		) !== null
	);
}

function resultCount(count: number): string {
	return count === 1 ? "1 result" : `${count} results`;
}

/**
 * The admin search box (SPEC.md section 20.1), in the page header, or at the
 * top of the rail on a phone, which has no room for it in the header: type a
 * setting's name or what it does ("smtp", "idle") and jump to its tab and
 * section. An ARIA 1.2 combobox: focus stays in the input, the results are a
 * listbox the input names with aria-activedescendant, and a polite status
 * says how many matched (section 25.8). `/` focuses it from the page's
 * content or rail, but not from a text field. The index is fixed in the
 * browser; nothing is sent to a server.
 */
export function AdminSearch({
	tab,
	rootShell,
	ldap,
	placement,
}: {
	/** The tab shown now; null on the help page, which is not a tab. */
	tab: AdminTab | null;
	rootShell: boolean;
	/** LDAP is the sign-in provider in force, so its carry-over section is drawn. */
	ldap: boolean;
	/**
	 * Where it sits: "header", with the results in a list below the box, or
	 * "rail", on a phone, where they take the place of the section control.
	 */
	placement: "header" | "rail";
}) {
	const navigate = useNavigate();
	const listId = useId();
	const input = useRef<HTMLInputElement>(null);
	// Where focus was before `/` took it, so Escape can give it back.
	const returnTo = useRef<Element | null>(null);
	const stopWaiting = useRef<() => void>(() => {});
	const [query, setQuery] = useState("");
	const [focused, setFocused] = useState(false);
	const [active, setActive] = useState(0);

	const entries = useMemo(() => reachableEntries(rootShell, ldap), [rootShell, ldap]);
	const results = useMemo(() => matchAdmin(query, entries), [query, entries]);
	const typed = query.trim() !== "";
	const open = focused && typed;
	const showList = open && results.length > 0;
	const current = Math.min(active, Math.max(results.length - 1, 0));

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
			if (event.defaultPrevented || event.isComposing || event.repeat) return;
			if (isEditable(event.target) || modalOpen()) return;
			if (!(event.target instanceof Element) || !event.target.closest(SHORTCUT_SCOPE)) {
				return;
			}
			event.preventDefault();
			returnTo.current = document.activeElement;
			input.current?.focus();
			input.current?.select();
		};
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("keydown", onKey);
			stopWaiting.current();
		};
	}, []);

	function choose(entry: AdminIndexEntry) {
		const opening = entry.tab !== tab;
		setQuery("");
		setActive(0);
		stopWaiting.current();
		void navigate({
			to: "/admin/$tab",
			params: { tab: entry.tab },
			// The address names the section, so the jump can be shared and reloaded.
			hash: entry.id ?? undefined,
		});
		// Started now, not when the route has changed: it notes the old tab's heading
		// first, then waits for the new tab to draw the section.
		stopWaiting.current = jumpToSection(entry.id, opening);
	}

	/** Gives focus back to where `/` found it; a box reached by Tab or a click keeps it. */
	function leave() {
		const back = returnTo.current;
		returnTo.current = null;
		if (back instanceof HTMLElement && back.isConnected) back.focus();
	}

	function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (results.length === 0) return;
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			setActive((current + step + results.length) % results.length);
		} else if (event.key === "Enter") {
			const entry = results[current];
			if (!entry) return;
			event.preventDefault();
			choose(entry);
		} else if (event.key === "Escape") {
			// The rail's own Escape closes the phone menu; this one is the box's.
			event.stopPropagation();
			if (query !== "") setQuery("");
			else leave();
		}
	}

	return (
		<search
			className="pk-adminsearch"
			data-placement={placement}
			data-open={open ? "" : undefined}
		>
			<div className="pk-adminsearch-field">
				<Icon name="search" className="pk-adminsearch-icon" />
				<input
					ref={input}
					id={`${listId}-input`}
					type="text"
					role="combobox"
					className="pk-adminsearch-input pk-input"
					aria-label="Search settings"
					aria-autocomplete="list"
					aria-expanded={showList}
					aria-controls={`${listId}-list`}
					aria-activedescendant={showList ? `${listId}-${current}` : undefined}
					aria-keyshortcuts="/"
					autoComplete="off"
					spellCheck={false}
					placeholder="Search settings"
					data-testid="admin-search"
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
					onKeyDown={onKeyDown}
				/>
				{typed ? null : (
					<span className="pk-adminsearch-hint" aria-hidden={true}>
						<ShortcutHint keys={["/"]} />
					</span>
				)}
			</div>
			{/* Always mounted, so a change of count is read out when it comes (SPEC.md section 25.8). */}
			<p
				className="sr-only"
				role="status"
				aria-live="polite"
				data-testid="admin-search-status"
			>
				{open ? (results.length > 0 ? resultCount(results.length) : "No results") : ""}
			</p>
			{showList ? (
				<div
					className="pk-adminsearch-list"
					id={`${listId}-list`}
					role="listbox"
					aria-label="Search results"
					data-testid="admin-search-results"
				>
					{results.map((entry, index) => (
						// biome-ignore lint/a11y/useFocusableInteractive: the input holds focus for the list
						// biome-ignore lint/a11y/useKeyWithClickEvents: the keys reach the list through the input
						<div
							key={`${entry.tab}/${entry.id ?? ""}`}
							id={`${listId}-${index}`}
							role="option"
							aria-selected={index === current}
							className="pk-adminsearch-option"
							data-testid="admin-search-option"
							// The input keeps focus, so a click never takes it.
							onMouseDown={(event) => event.preventDefault()}
							onMouseMove={() => {
								if (index !== current) setActive(index);
							}}
							onClick={() => choose(entry)}
						>
							<span className="pk-adminsearch-label">{entry.label}</span>
							<span className="pk-adminsearch-where">{whereOf(entry)}</span>
						</div>
					))}
				</div>
			) : open ? (
				<p
					className="pk-adminsearch-none"
					aria-hidden={true}
					data-testid="admin-search-none"
				>
					Nothing matches “{query.trim()}”.
				</p>
			) : null}
		</search>
	);
}
