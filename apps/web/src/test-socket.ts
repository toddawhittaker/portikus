/**
 * A WebSocket for tests. It stays closed until a test calls `open`, keeps what
 * the app sends, and lists every socket made, so a test reads the newest from
 * `last` or `all`. Apart from test-utils so a test that mocks the router can
 * use it without loading it. Call `FakeWebSocket.reset()` where the test
 * installs it, since the lists belong to the class.
 */
export class FakeWebSocket {
	static readonly OPEN = 1;
	static last: FakeWebSocket | null = null;
	/** Every socket made since the last reset, oldest first. */
	static all: FakeWebSocket[] = [];

	readyState = 0;
	binaryType = "blob";
	/** What the app sent, as the strings it sent. */
	sent: string[] = [];
	closed = false;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;

	constructor(public url: string) {
		FakeWebSocket.last = this;
		FakeWebSocket.all.push(this);
	}

	static reset() {
		FakeWebSocket.last = null;
		FakeWebSocket.all = [];
	}

	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.closed = true;
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	drop(code: number) {
		this.readyState = 3;
		this.onclose?.({ code });
	}
	/** Delivers one JSON frame to the app. */
	text(frame: unknown) {
		this.onmessage?.({ data: JSON.stringify(frame) });
	}
	/** What the app sent, parsed, for a socket that speaks JSON. */
	sentJson(): Array<{ type: string } & Record<string, unknown>> {
		return this.sent.map((data) => JSON.parse(data));
	}
}
