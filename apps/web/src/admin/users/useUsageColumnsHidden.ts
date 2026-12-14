import { type RefObject, useEffect, useState } from "react";

/** The table width, in rem, below which the usage columns are hidden; the same value as the container query in admin-frame.css. */
export const USAGE_HIDDEN_BELOW_REM = 56;

/**
 * Whether the Users table is too narrow to draw CPU, Network and Storage
 * (SPEC.md section 20.1). A sort on a hidden column would reorder the rows
 * by figures nobody can see, so the tab resets it.
 */
export function useUsageColumnsHidden(box: RefObject<HTMLElement | null>): boolean {
	const [hidden, setHidden] = useState(false);
	useEffect(() => {
		const element = box.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (!entry) return;
			const rem = Number.parseFloat(
				getComputedStyle(document.documentElement).fontSize,
			);
			setHidden(entry.contentRect.width < USAGE_HIDDEN_BELOW_REM * (rem || 16));
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [box]);
	return hidden;
}
