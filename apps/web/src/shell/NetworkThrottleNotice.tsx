import type { NetworkThrottle } from "@portikus/contracts";
import { Button, Icon, IconButton } from "@portikus/ui";
import { type RefObject, useEffect, useRef, useState } from "react";
import { directionAt, networkThrottleSummary } from "../monitor/networkThrottle.js";
import { useFocusFallback } from "./useFocusFallback.js";

const NETWORK_TITLE = "Your workspace's network has been slowed down";

function networkBody(throttle: NetworkThrottle): string {
	const only = throttle.up && !throttle.down ? " Downloads are not affected." : "";
	const onlyDown = throttle.down && !throttle.up ? " Uploads are not affected." : "";
	return `${networkThrottleSummary(throttle)}.${only}${onlyDown} It returns to full speed on its own once the workspace has been quiet for a while, when it stops, or when an administrator lifts it.`;
}

/** One key per direction slowed and when it was, so a dismissed notice stays dismissed. */
function directionKeys(throttle: NetworkThrottle): string[] {
	return [
		throttle.up ? `up ${directionAt(throttle, throttle.up)}` : null,
		throttle.down ? `down ${directionAt(throttle, throttle.down)}` : null,
	].filter((key) => key !== null);
}

/** The words for the page's always-mounted status region, as for the CPU throttle. */
function networkThrottleAnnouncement(throttle: NetworkThrottle): string {
	return `${NETWORK_TITLE}. ${networkBody(throttle)}`;
}

/**
 * Shown while the network guard has slowed the workspace (ADR 0089;
 * SPEC.md section 19.4). Dismissing it lasts for the page's life.
 */
function NetworkThrottleNotice({
	throttle,
	onDismiss,
	onShowMonitor,
	fallbackFocus,
}: {
	throttle: NetworkThrottle;
	onDismiss: () => void;
	/** Opens Monitor, which says the same under Network. */
	onShowMonitor: () => void;
	/** Takes focus if the notice goes away on its own while holding it. */
	fallbackFocus?: RefObject<HTMLElement | null>;
}) {
	const ref = useFocusFallback<HTMLDivElement>(fallbackFocus);
	return (
		<div
			ref={ref}
			className="pk-notice pk-notice--warning"
			data-testid="network-throttle-notice"
		>
			<span className="pk-notice-icon">
				<Icon name="alert" size="md" />
			</span>
			<div className="pk-notice-main">
				<p className="pk-notice-title">{NETWORK_TITLE}</p>
				<p className="pk-notice-body">{networkBody(throttle)}</p>
			</div>
			<div className="pk-notice-actions">
				<Button
					size="sm"
					data-testid="network-throttle-show-monitor"
					onClick={onShowMonitor}
				>
					Open Monitor
				</Button>
				<IconButton
					icon="x"
					size="sm"
					label="Dismiss the network slowed-down notice"
					data-testid="network-throttle-dismiss"
					onClick={onDismiss}
				/>
			</div>
		</div>
	);
}

/**
 * The words for the status region. They are set when a direction appears that
 * was not announced before, and stay as they were while directions lift, so
 * the shrinking sentence is not read out again. They clear when the notice goes.
 */
function useAnnouncement(throttle: NetworkThrottle | null, shown: boolean): string {
	const announcedKeys = useRef<string[]>([]);
	const [text, setText] = useState("");
	useEffect(() => {
		if (throttle === null || !shown) {
			setText("");
			return;
		}
		const fresh = directionKeys(throttle).filter(
			(key) => !announcedKeys.current.includes(key),
		);
		if (fresh.length === 0) return;
		announcedKeys.current = [...announcedKeys.current, ...fresh];
		setText(networkThrottleAnnouncement(throttle));
	}, [throttle, shown]);
	return text;
}

/**
 * The status region, always mounted so a new slowdown is announced (SPEC.md
 * section 25.8), and the notice while one is on. A new slowdown shows again
 * after the last one was dismissed, and so does one more direction slowed
 * while the other already was; a direction lifting does not bring it back.
 */
export function NetworkThrottleSlot({
	throttle,
	onShowMonitor,
	fallbackFocus,
}: {
	throttle: NetworkThrottle | null;
	onShowMonitor: () => void;
	fallbackFocus?: RefObject<HTMLElement | null>;
}) {
	const [dismissed, setDismissed] = useState<string[]>([]);
	const shown =
		throttle !== null &&
		directionKeys(throttle).some((key) => !dismissed.includes(key));
	const announcement = useAnnouncement(throttle, shown);
	return (
		<>
			<span
				role="status"
				aria-live="polite"
				className="sr-only"
				data-testid="network-throttle-announce"
			>
				{announcement}
			</span>
			{shown && (
				<NetworkThrottleNotice
					throttle={throttle}
					onShowMonitor={onShowMonitor}
					fallbackFocus={fallbackFocus}
					onDismiss={() => {
						setDismissed(directionKeys(throttle));
						fallbackFocus?.current?.focus();
					}}
				/>
			)}
		</>
	);
}
