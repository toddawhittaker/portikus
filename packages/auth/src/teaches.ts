import type { Database } from "@portikus/db";
import type { ExpressionBuilder } from "kysely";

/**
 * Whether the row's user holds an instructor membership in any course,
 * closed ones included (SPEC.md section 5.2). Memberships always live on the
 * account a session belongs to after linking (ADR 0026).
 */
export function teachesAnyCourse(eb: ExpressionBuilder<Database, "users">) {
	return eb
		.exists(
			eb
				.selectFrom("lti_memberships")
				.select("lti_memberships.user_id")
				.whereRef("lti_memberships.user_id", "=", "users.id")
				.where("lti_memberships.role", "=", "instructor"),
		)
		.$castTo<boolean>();
}
