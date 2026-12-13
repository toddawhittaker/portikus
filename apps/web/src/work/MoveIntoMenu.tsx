import { MenuItem, MenuSub } from "@portikus/ui";

/** Another tab a pane can join, named as the tab strip names it. */
export interface MoveTarget {
	tabId: string;
	label: string;
}

/**
 * A pane menu's "Move into" submenu. It lives inside the menu, which mounts
 * only while open, so `targets` is worked out then and not on every render
 * of every pane.
 */
export function MoveIntoMenu({
	targets,
	testId,
	onMoveInto,
}: {
	targets: () => MoveTarget[];
	/** Roots the test ids: the submenu's, then `${testId}-${tabId}` for each target. */
	testId: string;
	onMoveInto: (tabId: string) => void;
}) {
	const shown = targets();
	return (
		<MenuSub label="Move into" disabled={shown.length === 0} testId={testId}>
			{shown.map((target) => (
				<MenuItem
					key={target.tabId}
					testId={`${testId}-${target.tabId}`}
					onSelect={() => onMoveInto(target.tabId)}
				>
					{target.label}
				</MenuItem>
			))}
		</MenuSub>
	);
}
