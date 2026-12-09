import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { LtiPlatform } from "@portikus/auth";
import type { Database } from "@portikus/db";
import { insertTestLtiMembership, insertTestLtiUser } from "@portikus/db/testing";
import type { Kysely } from "kysely";

/**
 * A stand-in for an LMS's token and memberships endpoints, for roster sync
 * tests (ADR 0058). Each test sets what it answers; the next memberships
 * answer can be held, with the roster as it was on arrival, until released.
 */

export const LMS_ISSUER = "https://lms.test.invalid";
const LMS_CLIENT_ID = "client-1";
const LMS_CONTEXT_ID = "cs101";
export const LEARNER = "http://purl.imsglobal.org/vocab/lis/v2/membership#Learner";
export const INSTRUCTOR =
	"http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor";

export const toolKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();

export interface RosterEntry {
	user_id: string;
	name?: string;
	roles: string[];
	status?: "Active" | "Inactive" | "Deleted";
}

export interface RosterLms {
	url: string;
	tokenStatus: number;
	membersStatus: number;
	/** The course id each page names; another value plays a wrong-course answer. */
	contextId: string | null;
	members: RosterEntry[];
	/** A Link header for the memberships answer, or none. */
	link: string | null;
	tokenHits: number;
	memberHits: number;
	/** Hold the next memberships answer; `reached` resolves once that request arrives. */
	hold(): { reached: Promise<void>; release: () => void };
	reset(): void;
	platform(overrides?: Partial<LtiPlatform>): LtiPlatform;
	close(): Promise<void>;
}

export async function startRosterLms(): Promise<RosterLms> {
	let held: { arrived: () => void; gate: Promise<void> } | null = null;
	const opens: (() => void)[] = [];
	const lms: RosterLms = {
		url: "",
		tokenStatus: 200,
		membersStatus: 200,
		contextId: LMS_CONTEXT_ID,
		members: [],
		link: null,
		tokenHits: 0,
		memberHits: 0,
		hold() {
			let arrived = () => {};
			const reached = new Promise<void>((resolve) => {
				arrived = resolve;
			});
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			opens.push(release);
			held = { arrived, gate };
			return { reached, release };
		},
		reset() {
			for (const open of opens.splice(0)) open();
			held = null;
			Object.assign(lms, {
				tokenStatus: 200,
				membersStatus: 200,
				contextId: LMS_CONTEXT_ID,
				members: [],
				link: null,
				tokenHits: 0,
				memberHits: 0,
			});
		},
		platform(overrides = {}) {
			return {
				name: "Test LMS",
				issuer: LMS_ISSUER,
				clientId: LMS_CLIENT_ID,
				authLoginUrl: `${LMS_ISSUER}/authorize`,
				keysetUrl: `${LMS_ISSUER}/jwks`,
				authTokenUrl: `${lms.url}/token`,
				deploymentIds: ["dep-1"],
				mock: true,
				...overrides,
			};
		},
		close: async () => {
			for (const open of opens.splice(0)) open();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};

	async function answerMembers(res: ServerResponse) {
		lms.memberHits += 1;
		const status = lms.membersStatus;
		const body = JSON.stringify({
			...(lms.contextId === null ? {} : { context: { id: lms.contextId } }),
			members: lms.members,
		});
		const pending = held;
		held = null;
		if (pending) {
			pending.arrived();
			await pending.gate;
		}
		res.writeHead(status, {
			"content-type": "application/json",
			...(lms.link === null ? {} : { link: lms.link }),
		});
		res.end(body);
	}

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		req.on("end", () => {
			if (req.method === "POST" && req.url === "/token") {
				lms.tokenHits += 1;
				res.writeHead(lms.tokenStatus, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: "lms-access-token" }));
				return;
			}
			if (req.method === "GET" && req.url?.split("?")[0] === "/members") {
				void answerMembers(res);
				return;
			}
			res.writeHead(404).end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	lms.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return lms;
}

/**
 * Ivy teaches CS 101, where Sam is a student. The course has the client id
 * and memberships URL a launch stores.
 */
export async function seedRosterCourse(db: Kysely<Database>, lms: RosterLms) {
	const user = (subject: string, role: "student" | "instructor" = "student") =>
		insertTestLtiUser(db, LMS_ISSUER, { oidc_subject: subject, role });
	const ivy = await user("sub-ivy", "instructor");
	const sam = await user("sub-sam");
	const courseId = await insertTestLtiMembership(db, ivy, {
		issuer: LMS_ISSUER,
		contextId: LMS_CONTEXT_ID,
		title: "CS 101",
		role: "instructor",
	});
	await insertTestLtiMembership(db, sam, {
		issuer: LMS_ISSUER,
		contextId: LMS_CONTEXT_ID,
	});
	await db
		.updateTable("lti_contexts")
		.set({ platform_client_id: LMS_CLIENT_ID, nrps_url: `${lms.url}/members` })
		.where("id", "=", courseId)
		.execute();
	return { ivy, sam, courseId };
}

export const ivyOnRoster: RosterEntry = { user_id: "sub-ivy", roles: [INSTRUCTOR] };
export const samOnRoster: RosterEntry = { user_id: "sub-sam", roles: [LEARNER] };

/** Each membership of the course as user id to role. */
export async function courseMemberships(
	db: Kysely<Database>,
	courseId: string,
): Promise<Record<string, string>> {
	const rows = await db
		.selectFrom("lti_memberships")
		.select(["user_id", "role"])
		.where("context_id", "=", courseId)
		.execute();
	return Object.fromEntries(rows.map((row) => [row.user_id, row.role]));
}
