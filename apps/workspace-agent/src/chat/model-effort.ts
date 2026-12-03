import type { ChatModelInfo } from "@portikus/contracts";

/**
 * The effort a chat runs at after its model changes: the current one when
 * the new model offers it (or lists no efforts), else that model's default.
 */
export function effortForModel(
	effort: string,
	info: ChatModelInfo | undefined,
): string {
	if (!info?.efforts || info.efforts.includes(effort)) return effort;
	return info.defaultEffort ?? info.efforts[0] ?? effort;
}
