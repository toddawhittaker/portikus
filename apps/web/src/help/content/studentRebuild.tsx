import type { HelpPart } from "./part.js";

/** The student topic on packages to reinstall after a rebuild (SPEC.md 22.3). */
export const REBUILD_TOPIC: HelpPart["topics"][number] = {
	id: "student-rebuild",
	title: "After your workspace is rebuilt",
	body: (
		<>
			<p>
				An administrator can rebuild your workspace from a newer system. Your home
				folder and projects are kept, but programs you installed with{" "}
				<code className="pk-mono-body">sudo apt</code> are not. Portikus tells you which
				ones, with the command to put them back.
			</p>
			<p>
				The notice goes away when you dismiss it, but the list does not. Open{" "}
				<strong>Your workspace</strong> from the status bar and look under{" "}
				<strong>Rebuilds</strong>, at <strong>Packages to reinstall</strong>. It shows
				each package, the command with a copy button, and <strong>Run now</strong>,
				which opens a new terminal named "Reinstall packages" in your open project,
				types the command and runs it, so you can watch it and read any error. The
				notice has <strong>Run now</strong> too. The list empties once the packages are
				installed again.
			</p>
		</>
	),
};
