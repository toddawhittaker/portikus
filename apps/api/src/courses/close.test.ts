import {
	dbDescribe,
	insertTestLtiMembership,
	insertTestUser,
} from "@portikus/db/testing";
import { expect, test } from "vitest";
import type { BridgeForwards } from "../preview/bridge.js";
import { useApiWorld } from "../testing/test-support.js";
import { setCourseClosed } from "./close.js";

/** Closing and reopening a course (SPEC.md section 5.2). */

const bridge: BridgeForwards = {
	ensure: async () => {},
	relay: async () => "",
	full: () => false,
	closeForSession: async () => {},
	closeForWorkspace: async () => {},
	close: async () => {},
};

dbDescribe("setCourseClosed", () => {
	const world = useApiWorld({ mock: false, server: false });

	async function failedDays(courseId: string, days: number) {
		await world.db
			.updateTable("lti_contexts")
			.set({ roster_failed_days: days })
			.where("id", "=", courseId)
			.execute();
	}

	async function failedDaysOf(courseId: string) {
		const row = await world.db
			.selectFrom("lti_contexts")
			.select("roster_failed_days")
			.where("id", "=", courseId)
			.executeTakeFirstOrThrow();
		return row.roster_failed_days;
	}

	test("closing and reopening both clear the failed-day count, so a reopened course alerts afresh", async () => {
		const actor = await insertTestUser(world.db, { role: "administrator" });
		const courseId = await insertTestLtiMembership(world.db, actor);
		await failedDays(courseId, 1);

		const closed = await setCourseClosed(
			world.db,
			{ courseId, closed: true, actorUserId: actor },
			bridge,
		);
		expect(closed?.closedAt).not.toBeNull();
		expect(await failedDaysOf(courseId)).toBe(0);

		await failedDays(courseId, 3);
		const reopened = await setCourseClosed(
			world.db,
			{ courseId, closed: false, actorUserId: actor },
			bridge,
		);
		expect(reopened).toEqual({ id: courseId, closedAt: null });
		expect(await failedDaysOf(courseId)).toBe(0);
	});

	test("a course that does not exist is null", async () => {
		const actor = await insertTestUser(world.db, { role: "administrator" });
		expect(
			await setCourseClosed(
				world.db,
				{
					courseId: "00000000-0000-0000-0000-000000000000",
					closed: true,
					actorUserId: actor,
				},
				bridge,
			),
		).toBeNull();
	});
});
