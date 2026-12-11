import { Navigate, useLocation, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AssistantProvider } from "../assistant/AssistantContext.js";
import { AssistantButton, AssistantPanel } from "../assistant/AssistantPanel.js";
import { useMediaQuery } from "../common/useMediaQuery.js";
import { AdminHelp } from "../help/AdminHelp.js";
import { ADMIN_HELP_TITLE } from "../help/titles.js";
import { usePageTitle } from "../pageTitle.js";
import { AppHeader } from "../shell/AppHeader.js";
import { gatePath, useMe } from "../useMe.js";
import { AdminNav } from "./AdminNav.js";
import { AdminStatusBar } from "./AdminStatusBar.js";
import "./admin-frame.css";
import { focusAdminHeading } from "./AdminSection.js";
import { AddressTab } from "./address/AddressTab.js";
import { AgentUsageTab } from "./agent-usage/AgentUsageTab.js";
import { AiTab } from "./ai/AiTab.js";
import { ApiKeysTab } from "./api-keys/ApiKeysTab.js";
import { AuditTab } from "./audit/AuditTab.js";
import { BackupsTab } from "./backups/BackupsTab.js";
import { CertificateTab } from "./certificate/CertificateTab.js";
import { DockerTab } from "./docker/DockerTab.js";
import { HealthTab } from "./health/HealthTab.js";
import { ImageTab } from "./image/ImageTab.js";
import { LogsTab } from "./logs/LogsTab.js";
import { NetworkTab } from "./network/NetworkTab.js";
import { PricingTab } from "./pricing/PricingTab.js";
import { RestoreNotice } from "./RestoreNotice.js";
import { RootShellTab } from "./root-shell/RootShellTab.js";
import { useRootShellStatus } from "./root-shell/status.js";
import { SettingsTab } from "./SettingsTab.js";
import { AdminSearch, PHONE } from "./search/AdminSearch.js";
import { isIndexId } from "./search/adminIndex.js";
import { jumpToSection } from "./search/jump.js";
import { carryOverShown } from "./signin/LdapCarryOver.js";
import { useAdminSignin } from "./signin/queries.js";
import { SignInTab } from "./signin/SignInTab.js";
import {
	ADMIN_HELP_TAB,
	type AdminTab,
	DEFAULT_ADMIN_TAB,
	isAdminTab,
	ADMIN_TAB_LABEL as TAB_LABEL,
} from "./tabs.js";
import { OperationEndToasts } from "./users/operationEnd.js";
import { WorkspacesTab } from "./WorkspacesTab.js";

/** The open tab's content; the Root shell tab stays mounted on its own. */
function tabContent(view: AdminTab | null, currentUserId: string) {
	switch (view) {
		case "users":
			return <WorkspacesTab currentUserId={currentUserId} />;
		case "keys":
			return <ApiKeysTab />;
		case "health":
			return <HealthTab />;
		case "logs":
			return <LogsTab />;
		case "audit":
			return <AuditTab />;
		case "agents":
			return <AgentUsageTab />;
		case "network":
			return <NetworkTab />;
		case "backups":
			return <BackupsTab />;
		case "image":
			return <ImageTab />;
		case "certificate":
			return <CertificateTab />;
		case "docker":
			return <DockerTab />;
		case "signin":
			return <SignInTab />;
		case "address":
			return <AddressTab />;
		case "ai":
			return <AiTab />;
		case "pricing":
			return <PricingTab />;
		case "settings":
			return <SettingsTab />;
		default:
			return null;
	}
}

/** The section an address names, or null: an address that does not decode names nothing. */
function sectionOf(hash: string): string | null {
	try {
		return decodeURIComponent(hash.replace(/^#/, "")) || null;
	} catch {
		return null;
	}
}

/** The administration screen. Students never get here (SPEC.md §5.2, §6.4). */
export function AdminPage() {
	const me = useMe();
	const isAdmin = me.status === "authenticated" && me.user.role === "administrator";
	const rootShell = useRootShellStatus(isAdmin);
	const rootShellOn = rootShell.data?.enabled === true;
	const ldap = carryOverShown(useAdminSignin(isAdmin).data);
	const params = useParams({ from: "/admin/$tab" });
	// The administrator help is not a tab, so no tab is current while it shows.
	const help = params.tab === ADMIN_HELP_TAB;
	const view = help ? null : isAdminTab(params.tab) ? params.tab : DEFAULT_ADMIN_TAB;
	const label = view ? TAB_LABEL[view] : ADMIN_HELP_TITLE;
	usePageTitle(`${label}, Administration`);
	const shownTab = useRef(view);
	const [tabAnnouncement, setTabAnnouncement] = useState("");
	// A link inside one tab that opens another (a chart bar, "View logs") is
	// gone once the tab switches; put focus on the new tab's heading.
	useEffect(() => {
		if (shownTab.current === view) return;
		shownTab.current = view;
		// The back button changes the tab without moving focus; say which tab is now open (SPEC.md section 25.8).
		setTabAnnouncement(view ? `${label} tab` : label);
		const lost = !document.activeElement || document.activeElement === document.body;
		if (lost) focusAdminHeading();
	}, [view, label]);
	const shellTab = view === "shell";
	const phone = useMediaQuery(PHONE);
	// The page is drawn for an administrator; before that the tab has no content to look in.
	const ready = isAdmin && gatePath(me) === null && !rootShell.isPending;
	const hash = useLocation({ select: (location) => location.hash });
	// An address with a section of the open tab in it, such as the search makes, lands on that
	// section when the page opens and when Back or Forward comes to one. The wait for the section
	// starts once the page is drawn, not while the account is still loading.
	useEffect(() => {
		const id = sectionOf(hash);
		if (!ready || view === null || id === null || !isIndexId(view, id)) return;
		return jumpToSection(id, false);
	}, [ready, view, hash]);

	// A gated account is on its way to the gate's page; a second redirect would fight it.
	if (me.status === "loading" || gatePath(me) !== null) {
		return <div className="pk-root" aria-busy="true" />;
	}
	if (me.status === "anonymous") return <Navigate to="/" />;
	if (me.status === "forbidden") return <Navigate to="/not-authorized" />;
	if (me.user.role !== "administrator") return <Navigate to="/for-administrators" />;
	// The Root shell tab adds an entry to the rail; wait for it so the rail does not shift once shown.
	if (rootShell.isPending) return <div className="pk-root" aria-busy="true" />;

	return (
		<AssistantProvider>
			<div className="pk-root">
				<AppHeader
					user={me.user}
					workspace={null}
					project={undefined}
					actions={
						<>
							{phone ? null : (
								<AdminSearch
									tab={view}
									rootShell={rootShellOn}
									ldap={ldap}
									placement="header"
								/>
							)}
							<AssistantButton />
						</>
					}
				/>
				{/* The frame stays still under the header: the section rail beside it, and only
			    the content scrolls, as a workspace pane does (SPEC.md section 20.1). */}
				<div className="pk-adminframe-row">
					<div className="pk-adminframe" data-testid="admin-frame">
						<AdminNav tab={view} rootShell={rootShellOn} ldap={ldap} />
						<main
							className="pk-adminframe-scroll scroll-pt-16"
							data-testid="page-admin"
							data-admin-scope=""
							data-density="compact"
							data-controls="console"
							aria-labelledby="admin-title"
						>
							{/* scroll-pt-16 keeps a focused row clear of the sticky table header.
						    The root shells fill the frame instead of scrolling in it. */}
							<div
								className={
									shellTab ? "flex h-full flex-col" : "pk-admin-content px-4 py-6"
								}
								data-testid="admin-content"
							>
								<p
									aria-live="polite"
									className="sr-only"
									data-testid="admin-tab-announce"
								>
									{tabAnnouncement}
								</p>
								{/* Here, above the tabs, so an operation's end is announced on any tab (SPEC.md section 20.1). */}
								<OperationEndToasts />
								<RestoreNotice />
								{help ? <AdminHelp titleId="admin-title" /> : null}
								{/* The header shows "Administration"; the h1 keeps the outline. */}
								{view ? (
									<h1 className="sr-only" id="admin-title">
										Administration
									</h1>
								) : null}
								{tabContent(view, me.user.id)}
								<RootShellTab shown={shellTab} status={rootShell} />
							</div>
						</main>
						<AssistantPanel />
					</div>
				</div>
				<AdminStatusBar />
			</div>
		</AssistantProvider>
	);
}
