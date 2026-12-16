// Test child only: process.platform reads as BLOKS_TEST_AS_PLATFORM, so a
// Linux runner can stand in for a server that cannot read a key file
// (server/keys-file.ts, keysFileSupported).
const as = process.env.BLOKS_TEST_AS_PLATFORM;
if (as) Object.defineProperty(process, "platform", { value: as, writable: false, enumerable: true, configurable: true });
