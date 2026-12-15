import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { editorSettingsKey } from "../editor/settingsQueries";
import {
	MESSAGE_MS,
	type Recognizer,
	resetSpeechSupport,
	sanitizeTranscript,
	useSpeechInput,
	voiceSupported,
} from "./useSpeechInput";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	resetSpeechSupport();
});

/** A provider whose cached settings carry the site's voice switch. */
function settings(voiceInputEnabled = true) {
	const client = new QueryClient();
	client.setQueryData(editorSettingsKey, { voiceInputEnabled });
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
}

/** A recognizer the test drives by hand. */
class FakeRecognition implements Recognizer {
	static last: FakeRecognition | null = null;
	continuous = false;
	interimResults = false;
	lang = "";
	onresult: Recognizer["onresult"] = null;
	onerror: Recognizer["onerror"] = null;
	onend: Recognizer["onend"] = null;
	started = false;
	stopped = false;
	aborted = false;
	constructor() {
		FakeRecognition.last = this;
	}
	start() {
		this.started = true;
	}
	stop() {
		this.stopped = true;
	}
	abort() {
		this.aborted = true;
	}
	say(text: string, isFinal: boolean) {
		const result = Object.assign([{ transcript: text }], { isFinal });
		this.onresult?.({ resultIndex: 0, results: [result] });
	}
}

function fake() {
	const recognizer = FakeRecognition.last;
	if (!recognizer) throw new Error("no recognizer was made");
	return recognizer;
}

test("a browser without the API is unsupported", () => {
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	expect(result.current.state).toBe("unsupported");
});

test("the webkit-prefixed API counts as support", () => {
	vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	expect(result.current.state).toBe("idle");
});

test("holding listens, shows interim words, and types only final ones", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const onFinal = vi.fn();
	const { result } = renderHook(() => useSpeechInput(onFinal), { wrapper: settings() });

	act(() => result.current.start());
	expect(result.current.state).toBe("listening");
	expect(result.current.message).toBe("Listening…");
	expect(fake().started).toBe(true);
	expect(fake().interimResults).toBe(true);

	act(() => fake().say("git sta", false));
	expect(result.current.interim).toBe("git sta");
	expect(onFinal).not.toHaveBeenCalled();

	act(() => fake().say("git status", true));
	expect(onFinal).toHaveBeenCalledWith("git status");
	expect(result.current.interim).toBe("");

	act(() => result.current.stop());
	expect(fake().stopped).toBe(true);
	expect(result.current.state).toBe("idle");
	expect(result.current.message).toBe("");
});

test("a final phrase loses every control character, so it never presses Enter", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const onFinal = vi.fn();
	const { result } = renderHook(() => useSpeechInput(onFinal), { wrapper: settings() });
	act(() => result.current.start());
	act(() => fake().say("ls\r\n-la\u001b[201~\n", true));
	expect(onFinal).toHaveBeenCalledWith("ls-la[201~");
});

test("sanitizeTranscript strips C0, DEL and C1 characters", () => {
	expect(sanitizeTranscript("a\u0000b\tc\rd\ne\u007ff\u0085g")).toBe("abcdefg");
});

test("a network error makes the browser unsupported", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.start());
	act(() => fake().onerror?.({ error: "network" }));
	expect(result.current.state).toBe("unsupported");
	// Other panes made afterwards agree.
	const other = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	expect(other.result.current.state).toBe("unsupported");
});

test("a blocked microphone is an error with a message", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.start());
	act(() => fake().onerror?.({ error: "not-allowed" }));
	act(() => fake().onend?.());
	expect(result.current.state).toBe("error");
	expect(result.current.message).toMatch(/Microphone access is blocked/);
	// Trying again listens again.
	act(() => result.current.start());
	expect(result.current.state).toBe("listening");
});

test("a network error says why and keeps saying it", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.start());
	act(() => fake().onerror?.({ error: "network" }));
	expect(result.current.state).toBe("unsupported");
	expect(result.current.message).toBe("Voice input is not available in this browser.");
});

test("an error clears itself after a while", () => {
	vi.useFakeTimers();
	try {
		vi.stubGlobal("SpeechRecognition", FakeRecognition);
		const { result } = renderHook(() => useSpeechInput(vi.fn()), {
			wrapper: settings(),
		});
		act(() => result.current.start());
		act(() => fake().onerror?.({ error: "audio-capture" }));
		expect(result.current.message).toBe("No microphone was found.");
		act(() => vi.advanceTimersByTime(MESSAGE_MS));
		expect(result.current.message).toBe("");
	} finally {
		vi.useRealTimers();
	}
});

test("a quick second press starts a new recognizer while the first finishes", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.start());
	const first = fake();
	act(() => result.current.stop());
	expect(first.stopped).toBe(true);
	act(() => result.current.start());
	expect(fake()).not.toBe(first);
	expect(fake().started).toBe(true);
	expect(result.current.state).toBe("listening");
	// The first one ending late does not end the second.
	act(() => first.onend?.());
	expect(result.current.state).toBe("listening");
});

test("an error from a replaced recognizer does not stop the one listening now", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.start());
	const first = fake();
	act(() => result.current.stop());
	act(() => result.current.start());
	act(() => first.onerror?.({ error: "no-speech" }));
	expect(result.current.state).toBe("listening");
	expect(result.current.message).toBe("Listening…");
});

test("explain puts a hint in the message", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const { result } = renderHook(() => useSpeechInput(vi.fn()), { wrapper: settings() });
	act(() => result.current.explain("Hold Space to talk."));
	expect(result.current.message).toBe("Hold Space to talk.");
});

test("a site with voice input off is unsupported, says nothing, and never listens", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	FakeRecognition.last = null;
	const { result } = renderHook(() => useSpeechInput(vi.fn()), {
		wrapper: settings(false),
	});
	expect(result.current.state).toBe("unsupported");
	expect(result.current.message).toBe("");
	act(() => result.current.start());
	expect(FakeRecognition.last).toBeNull();
});

test("before the site's settings load, voice reads as off, so the microphone never flashes", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	vi.stubGlobal("fetch", () => new Promise(() => {}));
	const client = new QueryClient();
	const { result } = renderHook(() => useSpeechInput(vi.fn()), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	expect(result.current.state).toBe("unsupported");
});

/** Renders the hook with a settings request that fails, and waits for the failure. */
async function failedLoad() {
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	const hook = renderHook(() => useSpeechInput(vi.fn()), { wrapper });
	await waitFor(() =>
		expect(client.getQueryState(editorSettingsKey)?.status).toBe("error"),
	);
	return hook.result;
}

test("a failed settings load reads as off, since the site's switch is not known", async () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	FakeRecognition.last = null;
	const result = await failedLoad();
	expect(result.current.state).toBe("unsupported");
	expect(result.current.message).toBe("");
	act(() => result.current.start());
	expect(FakeRecognition.last).toBeNull();
});

test("voice turned off while dictating aborts the recognizer and types nothing more", async () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const onFinal = vi.fn();
	const client = new QueryClient();
	client.setQueryData(editorSettingsKey, { voiceInputEnabled: true });
	const { result } = renderHook(() => useSpeechInput(onFinal), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	act(() => result.current.start());
	act(() => fake().say("git sta", false));
	const listening = fake();
	expect(result.current.state).toBe("listening");

	// A refetch reports the switch off.
	act(() => client.setQueryData(editorSettingsKey, { voiceInputEnabled: false }));

	await waitFor(() => expect(result.current.state).toBe("unsupported"));
	expect(listening.aborted).toBe(true);
	expect(result.current.interim).toBe("");
	expect(result.current.message).toBe("");
	// A phrase already on its way is dropped, not typed.
	act(() => listening.say("rm -rf", true));
	expect(onFinal).not.toHaveBeenCalled();
	expect(result.current.interim).toBe("");

	// Turned back on, the next press listens again.
	act(() => client.setQueryData(editorSettingsKey, { voiceInputEnabled: true }));
	await waitFor(() => expect(result.current.state).toBe("idle"));
	act(() => result.current.start());
	expect(result.current.state).toBe("listening");
});

test("settings loaded without the voice field read as on, the default", () => {
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	const client = new QueryClient();
	client.setQueryData(editorSettingsKey, {});
	const { result } = renderHook(() => useSpeechInput(vi.fn()), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	expect(result.current.state).toBe("idle");
});

test("voiceSupported follows the API", () => {
	expect(voiceSupported()).toBe(false);
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	expect(voiceSupported()).toBe(true);
});
