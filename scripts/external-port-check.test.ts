import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const script = new URL("./external-port-check.sh", import.meta.url).pathname;

// A stub nmap answers from files in its folder: "tcp-<address>" or
// "udp-<address>" holds the grepable output, and "<same>.exit" the exit
// status.  Stub getent and id stand in for name lookup and root.
const nmapStub = `#!/usr/bin/env bash
dir="$(dirname "$0")"
echo "$*" >>"$dir/calls"
scan=tcp; [[ " $* " == *" -sU "* ]] && scan=udp
addr="\${!#}"
[ -f "$dir/$scan-$addr" ] && cat "$dir/$scan-$addr"
[ -f "$dir/$scan-$addr.exit" ] && exit "$(cat "$dir/$scan-$addr.exit")"
exit 0
`;
const getentStub = `#!/usr/bin/env bash
f="$(dirname "$0")/getent-$1-$2"
[ -f "$f" ] || exit 2
cat "$f"
`;

type Setup = {
	root?: boolean;
	files?: Record<string, string>;
	allowed?: string;
};

function run(args: string[], setup: Setup = {}) {
	const dir = mkdtempSync(join(tmpdir(), "external-port-check-"));
	writeFileSync(join(dir, "nmap"), nmapStub);
	writeFileSync(join(dir, "getent"), getentStub);
	writeFileSync(
		join(dir, "id"),
		`#!/usr/bin/env bash\necho ${setup.root === false ? 1000 : 0}\n`,
	);
	for (const name of ["nmap", "getent", "id"]) chmodSync(join(dir, name), 0o755);
	for (const [name, body] of Object.entries(setup.files ?? {})) {
		writeFileSync(join(dir, name), body);
	}
	const result = spawnSync("bash", [script, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			ALLOWED_PORTS: setup.allowed ?? "",
		},
	});
	const callsFile = join(dir, "calls");
	const calls = existsSync(callsFile)
		? readFileSync(callsFile, "utf8").trim().split("\n")
		: [];
	return { out: result.stdout, err: result.stderr, status: result.status, calls };
}

function ports(address: string, list: string) {
	return `# Nmap 7.95 scan\nHost: ${address} ()\tPorts: ${list}\n# Nmap done\n`;
}
const web = "22/open/tcp//ssh///, 80/open/tcp//http///, 443/open/tcp//https///";
const quietUdp = "53/open|filtered/udp//domain///";

describe("external-port-check", () => {
	test("passes when only the allowed ports answer on a single address", () => {
		const { out, status } = run(["192.0.2.10"], {
			files: {
				"tcp-192.0.2.10": ports("192.0.2.10", web),
				"udp-192.0.2.10": ports("192.0.2.10", quietUdp),
			},
		});
		expect(out).toContain("PASS");
		expect(status).toBe(0);
	});

	test("fails when a port outside the allowed list answers", () => {
		const { out, status } = run(["192.0.2.10"], {
			files: {
				"tcp-192.0.2.10": ports("192.0.2.10", `${web}, 8443/open/tcp//https-alt///`),
				"udp-192.0.2.10": ports("192.0.2.10", "161/open/udp//snmp///"),
			},
		});
		expect(out).toContain("FAIL  tcp/8443 answers on 192.0.2.10");
		expect(out).toContain("FAIL  udp/161 answers on 192.0.2.10");
		expect(out).not.toContain("PASS");
		expect(status).toBe(1);
	});

	test("does not pass when the UDP scan fails after a clean TCP scan", () => {
		const { out, status } = run(["192.0.2.10"], {
			files: {
				"tcp-192.0.2.10": ports("192.0.2.10", web),
				"udp-192.0.2.10.exit": "1",
			},
		});
		expect(out).not.toContain("PASS");
		expect(out).toContain("udp scan of 192.0.2.10 did not finish");
		expect(status).toBe(4);
	});

	test("does not pass when the TCP scan fails partway", () => {
		const { out, status } = run(["192.0.2.10"], {
			files: {
				"tcp-192.0.2.10": ports("192.0.2.10", "22/open/tcp//ssh///"),
				"tcp-192.0.2.10.exit": "1",
				"udp-192.0.2.10": ports("192.0.2.10", quietUdp),
			},
		});
		expect(out).not.toContain("PASS");
		expect(status).toBe(4);
	});

	test("scans every IPv4 and IPv6 address a name resolves to", () => {
		const { out, status, calls } = run(["portikus.example.org"], {
			files: {
				"getent-ahostsv4-portikus.example.org":
					"192.0.2.10 STREAM portikus.example.org\n192.0.2.10 DGRAM\n192.0.2.11 STREAM\n",
				"getent-ahostsv6-portikus.example.org":
					"2001:db8::10 STREAM portikus.example.org\n::ffff:192.0.2.10 STREAM\n",
				"tcp-192.0.2.10": ports("192.0.2.10", web),
				"udp-192.0.2.10": ports("192.0.2.10", quietUdp),
				"tcp-192.0.2.11": ports("192.0.2.11", web),
				"udp-192.0.2.11": ports("192.0.2.11", quietUdp),
				"tcp-2001:db8::10": ports(
					"2001:db8::10",
					`${web}, 9090/open/tcp//zeus-admin///`,
				),
				"udp-2001:db8::10": ports("2001:db8::10", quietUdp),
			},
		});
		const tcp = calls.filter((line) => line.includes("-sT"));
		expect(tcp.map((line) => line.split(" ").at(-1))).toEqual([
			"192.0.2.10",
			"192.0.2.11",
			"2001:db8::10",
		]);
		expect(tcp[2]).toMatch(/^-6 /);
		expect(tcp[0]).not.toMatch(/(^| )-6 /);
		expect(out).toContain("FAIL  tcp/9090 answers on 2001:db8::10");
		expect(out).not.toContain("PASS");
		expect(status).toBe(1);
	});

	test("fails when one resolved address answers nothing, since it proves nothing", () => {
		const { out, status } = run(["portikus.example.org"], {
			files: {
				"getent-ahostsv4-portikus.example.org": "192.0.2.10 STREAM\n",
				"getent-ahostsv6-portikus.example.org": "2001:db8::10 STREAM\n",
				"tcp-192.0.2.10": ports("192.0.2.10", web),
				"udp-192.0.2.10": ports("192.0.2.10", quietUdp),
			},
		});
		expect(out).toContain("nothing answered on 2001:db8::10");
		expect(out).not.toContain("PASS");
		expect(status).toBe(3);
	});

	test("fails with a usage error when the name does not resolve", () => {
		const { err, status, calls } = run(["nowhere.invalid"]);
		expect(err).toContain("nowhere.invalid");
		expect(status).toBe(2);
		expect(calls).toEqual([]);
	});

	test("says which UDP ports were checked and that the rest were not", () => {
		const { out } = run(["192.0.2.10"], {
			files: {
				"tcp-192.0.2.10": ports("192.0.2.10", web),
				"udp-192.0.2.10": ports("192.0.2.10", quietUdp),
			},
		});
		expect(out).toMatch(/note {2}UDP checked only ports 53,/);
	});

	test("says UDP was not checked when not run as root", () => {
		const { out, status, calls } = run(["192.0.2.10"], {
			root: false,
			files: { "tcp-192.0.2.10": ports("192.0.2.10", web) },
		});
		expect(calls.some((line) => line.includes("-sU"))).toBe(false);
		expect(out).toContain("UDP was not checked");
		expect(status).toBe(0);
	});

	test("without nmap, a clean TCP probe reports partial coverage, not a pass", async () => {
		// /dev/tcp cannot tell a closed port from a filtered one.
		const server = createServer().listen(0, "127.0.0.1");
		await new Promise((resolve) => server.once("listening", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		try {
			const { out, status, calls } = run(
				["--no-nmap", "--ports", `${port}-${port}`, "127.0.0.1"],
				{ allowed: String(port) },
			);
			expect(calls).toEqual([]);
			expect(out).toContain(`ok    tcp/${port} answers on 127.0.0.1 (allowed)`);
			expect(out).toMatch(/INCOMPLETE .*partial/);
			expect(out).not.toContain("PASS");
			expect(status).toBe(4);
		} finally {
			server.close();
		}
	});
});
