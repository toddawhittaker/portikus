/** Monaco's language registrations are imported for their side effects only. */
declare module "monaco-editor/basic-languages/monaco.contribution.js";

/**
 * The JSON contribution also carries the handle for its diagnostics; the
 * editor API typings do not expose it, so only what is used is declared.
 */
declare module "monaco-editor/language/json/monaco.contribution.js" {
	export const jsonDefaults: {
		setDiagnosticsOptions(options: {
			validate: boolean;
			allowComments: boolean;
			comments: "ignore";
			trailingCommas: "ignore";
			schemas: readonly unknown[];
			enableSchemaRequest: boolean;
			schemaRequest: "ignore";
			schemaValidation: "ignore";
		}): void;
	};
}

/** The CSS and HTML services register on import; nothing of theirs is used. */
declare module "monaco-editor/language/css/monaco.contribution.js";
declare module "monaco-editor/language/html/monaco.contribution.js";

/** Monaco's editing features; imported for their side effects only. */
declare module "monaco-editor/features/find/register.js";
declare module "monaco-editor/editor/contrib/folding/browser/folding.js";
declare module "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js";
declare module "monaco-editor/editor/contrib/multicursor/browser/multicursor.js";
declare module "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js";
declare module "monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js";
declare module "monaco-editor/editor/contrib/linesOperations/browser/linesOperations.js";
declare module "monaco-editor/editor/contrib/comment/browser/comment.js";
declare module "monaco-editor/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode.js";
declare module "monaco-editor/editor/standalone/browser/quickAccess/standaloneCommandsQuickAccess.js";
declare module "monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js";
declare module "monaco-editor/editor/contrib/suggest/browser/suggestController.js";
declare module "monaco-editor/editor/contrib/hover/browser/hoverContribution.js";
declare module "monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js";
declare module "monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js";
declare module "monaco-editor/editor/contrib/rename/browser/rename.js";
declare module "monaco-editor/editor/contrib/format/browser/formatActions.js";
declare module "monaco-editor/editor/contrib/gotoError/browser/gotoError.js";
declare module "monaco-editor/editor/contrib/message/browser/messageController.js";

/**
 * The Markdown parser Monaco draws hovers and suggestion details with, used
 * to check which links it would make (SPEC.md §24.3). Only what is used is
 * declared.
 */
declare module "monaco-editor/base/common/marked/marked.js" {
	export interface Token {
		type: string;
		raw: string;
		text?: string;
		href?: string;
		/** Inline children, list items, and a table's header and row cells. */
		tokens?: Token[];
		items?: Token[];
		header?: { tokens: Token[] }[];
		rows?: { tokens: Token[] }[][];
	}
	export class Marked {
		defaults: object;
		lexer(markdown: string, options?: object): Token[];
		parse(markdown: string): string;
		walkTokens(tokens: Token[], callback: (token: Token) => void): unknown;
	}
}
