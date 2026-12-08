import { PREVIEW_API_HELP_TOPIC } from "@portikus/contracts";
import type { HelpPart } from "./part.js";

/** Testing an API from a preview; the no-cookie preview page links here (SPEC.md §14.6). */
export const PREVIEW_API_TOPIC: HelpPart["topics"][number] = {
	id: PREVIEW_API_HELP_TOPIC,
	title: "Testing an API from a preview",
	body: (
		<>
			<p>
				A preview opens only for you, signed in to Portikus. A tool that is not your
				browser, such as Postman or curl on your own computer, is not signed in, so the
				preview answers <strong>Preview needs a Portikus sign-in</strong>.
			</p>
			<ul>
				<li>
					Best: test from inside your workspace. In a terminal, run{" "}
					<code className="pk-mono-body">curl http://localhost:3000/api/users</code>,
					with your app's port and path, or use another command-line client. No cookie
					is needed and nothing is exposed.
				</li>
				<li>
					From Postman on your own computer: open the preview in your browser, copy the
					value of its <code className="pk-mono-body">__Host-portikus-preview</code>{" "}
					cookie from the browser's developer tools, and add that cookie to your
					requests. It is your own sign-in, so do not share it. It lasts only as long as
					your Portikus session: after you sign in again, copy it again.
				</li>
				<li>
					<strong>Preview session ended</strong> means the cookie you sent has ended.
					Open the preview again from Portikus and copy the new one.
				</li>
			</ul>
		</>
	),
};
