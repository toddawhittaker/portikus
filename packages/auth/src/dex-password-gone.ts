/**
 * Dex dropped a local password between the lookup and the update, so the
 * update changed nothing (SPEC.md section 5.3). Thrown inside the
 * transaction so what was written with it rolls back.
 */
export class DexPasswordGone extends Error {
	constructor() {
		super("the Dex password disappeared during the change; nothing changed, try again");
	}
}
