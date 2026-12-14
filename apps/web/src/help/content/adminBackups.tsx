import type { HelpPart } from "./part.js";

/** The administrator topic on backups and restores. */
export const BACKUPS_TOPIC: HelpPart["topics"][number] = {
	id: "admin-backups",
	title: "Backups and restores",
	body: (
		<>
			<p>
				Each night the platform database and every workspace's home and recovery points
				are copied and encrypted, either by the server itself (a server installed with
				apt) or by a separate backup host that runs the platform's virtual machine.
				Docker data is not backed up, because Reset Docker and Rebuild recreate it.
				Until backups report to this platform, the tab says backups are not connected.
			</p>
			<p>
				A restore needs the <strong>restore key</strong>, the private key that decrypts
				backups, installed on the server or the backup host. The status at the top of
				the tab says whether it is.
			</p>
			<p>
				On a server that backs itself up, the <strong>Backup key</strong> section lets
				you download that key. Do it once and keep the file off the server: copies of
				the backups kept elsewhere cannot be restored without it. To rebuild a lost
				server, install a new one, choose <strong>Upload backup key</strong>, copy the
				backups onto it, and restore them as the install guide describes. Replacing the
				key asks for your second-factor code first if you sign in with a Portikus
				password, and an upload waits while a backup is running. The server keeps the
				key it replaced and never deletes it, so older backups can still be restored.
			</p>
			<p>
				A whole-server restore is a step the operator takes on the server. It revokes
				every API key and cancels every pending invitation, password-reset and
				invitation email link, account-link request and assistant approval, and everyone
				signs in again. Make fresh API keys afterwards. Changes made after the backup
				are not in it: if the old server still exists, read its Audit tab from the
				backup's date and re-apply them. Review the API keys, invitations and staff
				roles after any restore, and after a rollback from a hypervisor backup.
			</p>
			<p>
				After a whole-server restore, a notice at the top of every administration tab
				names the backup's date and lists every staff account and every disabled account
				as they are now, behind two disclosures. Re-check them, re-apply anything the
				old server's audit log shows after that date, then choose{" "}
				<strong>Dismiss</strong>. It goes for every administrator, the dismissal is
				written to the audit log, and it stays until someone dismisses it. A later
				restore shows a new one, and sends every administrator one alert, "Server
				restored from a backup". An MCP client can read the same notice as{" "}
				<code>restore.notice</code>, using a fresh key.
			</p>
			<p>
				On a server that backs itself up, the status card shows{" "}
				<strong>Sets kept</strong>, for example "The newest 30 complete sets". It is
				read-only: the operator changes it with{" "}
				<code>sudo dpkg-reconfigure portikus</code>. The nightly backup keeps that many
				complete sets (14 unless the operator chose another), and never removes a set
				younger than 14 days or one of the newest 3 complete sets. When a nightly run is
				short of space it removes this server's old sets that could be removed anyway,
				incomplete ones first and then the oldest complete ones, and tries once more
				instead of failing; if that would not be enough it removes none and fails. Back
				up now never removes anything.
			</p>
			<p>
				A server that backs itself up can also copy its newest set to another machine
				every hour; whoever runs the server sets that up (install guide, "Backups:
				copying them off the server"). Under <strong>Recovery readiness</strong>,{" "}
				<strong>Off-site copy</strong> reads <strong>Not set up</strong>, last copy
				succeeded (when, the target's host name and the newest set it holds), or last
				copy failed (when and the host name). Right after setup it reads "Set up; no
				copy sent yet". If the last copy failed, ask whoever runs the server to read{" "}
				<code>sudo journalctl -u portikus-backup-offsite</code>. The row turns back to
				succeeded after the next hourly run that works. You cannot change the off-site
				copy from this page.
			</p>
			<p>
				To restore someone's files, choose <strong>Restore from backup</strong> on the{" "}
				<strong>Overview</strong> tab of their panel, or <strong>Restore…</strong>{" "}
				beside a set on <strong>Backups</strong>. A set's <strong>Delete set…</strong>{" "}
				is in the menu at the end of its row. Their workspace must be running. The files
				arrive in a new folder in their home, next to their current files; nothing is
				overwritten. If they need their whole home back, choose{" "}
				<strong>Replace home</strong> beside that restored copy. It swaps their whole
				home folder for the one in the same backup set, and you confirm by typing their
				workspace label. The workspace stops during the swap and starts again
				afterwards. Their previous home is kept, and listed under{" "}
				<strong>Clean up</strong> until you delete it.
			</p>
			<p>
				<strong>Clean up</strong> also lists pre-change snapshots, which the operator
				takes by hand before a risky change such as a rebuild on a new image, and
				pre-change database dumps, which the operator saves on the backup host before
				each deploy. Nothing deletes them on its own; delete them once the change checks
				out.
			</p>
			<p>
				To delete several at once, tick their rows, in one list or across lists, or tick
				the box at the top of a list to select all of it, then choose{" "}
				<strong>Delete N selected</strong> beside any list with ticked rows. One
				confirmation covers them all. If some cannot be deleted, the confirmation says
				which and why, and they stay ticked. The server always keeps its newest complete
				nightly backup sets (three unless the operator set another number), so those
				cannot be ticked, and each says why. Sets taken with Back up now do not count
				toward them and can be deleted, except when no nightly set is complete: then the
				newest complete Back up now set is kept instead.
			</p>
		</>
	),
};
