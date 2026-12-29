// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/tls.js and lib/internal/tls get from C++, on the guest:
// the platform's own TLS engine, which reads and writes native streams, over
// the guest's sockets (netbinding.ts nativeStream()), and with the
// certificates the guest trusts besides those Node has built in, where the
// program's options and environment ask for them (src/crypto/crypto_context.cc
// reads files for that, which here would be the platform's).

import type { ModuleDeps } from "./nodemods.ts";
import type { NetBinding } from "./netbinding.ts";

/** internalBinding 'tls_wrap'. */
export function createTlsBinding(d: ModuleDeps, net: NetBinding) {
	const native = d.lib.internalBinding("tls_wrap") as any;
	return {
		...native,
		wrap(handle: unknown, ...rest: unknown[]) {
			if (!(handle instanceof net.LibuvStreamWrap)) return native.wrap(handle, ...rest);
			// (What cannot be read ends the encrypted stream above too, whose reader finds the status where it looks for it.)
			const tls = native.wrap(net.nativeStream(handle, () => tls.onread()), ...rest);
			return tls;
		},
	};
}

/** Where OpenSSL as Node builds it looks. */
const CERT_FILE = "/etc/ssl/cert.pem", CERT_DIR = "/etc/ssl/certs";

/** internalBinding 'crypto', for lib/tls.js and lib/internal/tls. */
export function createTlsCryptoBinding(d: ModuleDeps) {
	const native = d.lib.internalBinding("crypto") as any;
	const { env } = d.process as NodeJS.Process;
	/** The certificates of a file, as Node gives them. */
	const read = (file: string): string[] => {
		const { X509Certificate } = d.builtin("crypto") as typeof import("node:crypto");
		const text: string = d.builtin("fs").readFileSync(file, "latin1");
		return (text.match(/-----BEGIN (?:X509 |TRUSTED )?CERTIFICATE-----[^]*?-----END (?:X509 |TRUSTED )?CERTIFICATE-----/g) ?? []).map((pem) => new X509Certificate(pem).toString());
	};
	let extra: string[] | undefined, system: string[] | undefined;
	const extraCerts = (): string[] => {
		if (extra) return extra;
		const file = env.NODE_EXTRA_CA_CERTS;
		if (!file) return (extra = []);
		try {
			return (extra = read(file));
		} catch (e) {
			const { errno, message } = e as NodeJS.ErrnoException;
			const why = errno ? (d.builtin("util") as typeof import("node:util")).getSystemErrorMessage(errno) : message;
			d.process.emitWarning(`Ignoring extra certs from \`${file}\`, load failed: ${errno ? `error:${(0x80000000 - errno).toString(16).toUpperCase()}:system library::` : ""}${why[0]!.toUpperCase()}${why.slice(1)}`);
			return (extra = []);
		}
	};
	const systemCerts = (): string[] => {
		if (system) return system;
		const all = new Set<string>();
		const add = (file: string) => {
			try {
				for (const cert of read(file)) all.add(cert);
			} catch { /* not there, or not a certificate */ }
		};
		add(env.SSL_CERT_FILE ?? CERT_FILE);
		const dir = env.SSL_CERT_DIR ?? CERT_DIR;
		let names: string[] = [];
		try {
			names = d.builtin("fs").readdirSync(dir);
		} catch { /* none */ }
		// OpenSSL finds one by the hash of its name.
		for (const name of names) if (/^[0-9a-f]{8}\.\d+$/.test(name)) add(`${dir}/${name}`);
		return (system = [...all]);
	};
	/** The program has said itself what to trust (tls.setDefaultCACertificates()). */
	let set = false;
	class SecureContext extends native.SecureContext {
		addRootCerts(): void {
			if (set) return super.addRootCerts();
			const openssl = d.option("--use-openssl-ca");
			if (!openssl) super.addRootCerts();
			for (const cert of [...(openssl || d.option("--use-system-ca") ? systemCerts() : []), ...extraCerts()]) (this as any).addCACert(d.builtin("buffer").Buffer.from(cert));
		}
	}
	return Object.create(native, Object.getOwnPropertyDescriptors({
		SecureContext,
		getExtraCACertificates: extraCerts,
		getSystemCACertificates: systemCerts,
		resetRootCertStore(certs: unknown) {
			native.resetRootCertStore(certs);
			set = true;
		},
	}));
}
