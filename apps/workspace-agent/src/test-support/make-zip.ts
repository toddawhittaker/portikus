/** A hand-written zip, for extraction tests that need entries no zip tool would store. */
import { crc32, deflateRawSync } from "node:zlib";

export interface Member {
	name: string;
	data?: string;
	/** A Unix mode, file type included; set means "made on Unix". */
	mode?: number;
	/** A size to claim in the central directory instead of the real one. */
	declaredSize?: number;
	flags?: number;
	/** The made-by host; defaults to Unix (3) when a mode is set, else DOS. */
	host?: number;
	/** Raw extra-field bytes for the central directory entry. */
	extra?: Buffer;
	/** Real bytes of zeros to deflate instead of `data`. */
	zeros?: number;
}

/** A zip holding exactly the given members. */
export function makeZip(members: Member[], storedCount = members.length): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const member of members) {
		const name = Buffer.from(member.name, "utf8");
		const plain =
			member.zeros === undefined
				? Buffer.from(member.data ?? "", "utf8")
				: Buffer.alloc(member.zeros);
		const method = member.zeros === undefined ? 0 : 8;
		const data = method === 8 ? deflateRawSync(plain) : plain;
		const sum = crc32(plain);
		const size = member.declaredSize ?? plain.length;
		const extra = member.extra ?? Buffer.alloc(0);
		const host = member.host ?? (member.mode === undefined ? 0 : 3);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(member.flags ?? 0, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(extra.length, 28);
		locals.push(local, name, extra, data);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((host << 8) | 20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(member.flags ?? 0, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(sum, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(size, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt16LE(extra.length, 30);
		central.writeUInt32LE(((member.mode ?? 0) << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name, extra);
		offset += local.length + name.length + extra.length + data.length;
	}
	const centralBytes = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(storedCount, 8);
	end.writeUInt16LE(storedCount, 10);
	end.writeUInt32LE(centralBytes.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, centralBytes, end]);
}
