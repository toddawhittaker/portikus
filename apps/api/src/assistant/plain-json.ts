/**
 * A copy of `value` as plain JSON: what a card, a stored event and the
 * browser all see, with no class instances, undefined fields or shared
 * references left in it. Throws on a value JSON cannot hold.
 */
export function plainJson<T>(value: unknown): T {
	return JSON.parse(JSON.stringify(value));
}
