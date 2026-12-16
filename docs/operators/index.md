# Operator documentation

Placeholder. Operator documentation lives in the EVtivity website docs once the Local Controller is released. This folder will hold what ships with the source:

- The bootstrap file reference (`LC_BOOTSTRAP_FILE`): `identity`, `csmsUrl` (`wss://` only), `csmsRootCaFile`, `security` (profile 2 with the commissioning `password`, or profile 3 with `clientCertificateFile` and `clientKeyFile`), `stationListen` (`host`, `port`, `path` default `/ocpp`, optional `publicUrl`), `stationTls` (`certificateFile`, `keyFile`, optional `clientCaFile`) `storeFile` (default `/data/lc.db`), `firmwareDir` (published firmware files, default `firmware` next to the store file), `updates` (`spoolDir`, the folder shared with the host updater, and `imageRepository`, default `ghcr.io/evtivity/evtivity-local-controller`; without it every update is refused) and `keys` (`provider: "file"` with `passphraseFile`, a container runtime secret, and `storeKeyFile`, an encrypted PKCS#8 key; every key file must be encrypted PKCS#8 under that passphrase).
- The updater install (`docker/updater/`), controller software updates and station firmware publishing: [updates.md](updates.md).
- Hardware guidance: industrial-grade eMMC or SSD storage, no SD cards, a TPM 2.0 or secure element when available.
