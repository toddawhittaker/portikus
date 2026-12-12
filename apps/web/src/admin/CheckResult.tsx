import { Badge, Icon } from "@portikus/ui";

/**
 * A preflight or DNS check's result: a passed check is a quiet tick and word,
 * only a warning or a failure gets a badge. One width for all three words,
 * so the check names beside them line up.
 */
export function CheckResult({ result }: { result: string }) {
	if (result === "failed")
		return (
			<Badge tone="danger" className="w-18">
				Failed
			</Badge>
		);
	if (result === "warning")
		return (
			<Badge tone="warning" className="w-18">
				Warning
			</Badge>
		);
	return (
		<Badge tone="success" plain className="w-18">
			<Icon name="check" size="sm" />
			Passed
		</Badge>
	);
}
