import type { FastifyRequest } from "fastify";

/**
 * The request came from Caddy on this machine: the socket's own peer is
 * loopback, which no header can influence. Every request Caddy proxies
 * passes too, so a route only Caddy itself may call is also refused on the
 * public site (docs/SPEC.md sections 24.7 and 24.10).
 */
export function fromCaddy(request: FastifyRequest): boolean {
	const address = request.raw.socket.remoteAddress ?? "";
	return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
