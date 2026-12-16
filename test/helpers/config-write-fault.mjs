// Test child only: while the file BLOKS_TEST_CONFIG_FAULT names exists,
// the next write of settings whose text holds BLOKS_TEST_CONFIG_FAULT_MARKER
// fails the way a full or failing disk would, once. The arm file is
// removed as it fails, so everything after it writes normally.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const arm = process.env.BLOKS_TEST_CONFIG_FAULT;
const marker = process.env.BLOKS_TEST_CONFIG_FAULT_MARKER;
if (arm && marker) {
  const write = fs.writeFileSync;
  fs.writeFileSync = function writeFileSync(file, data, ...rest) {
    // server/atomic-write.ts writes the text to the temp file's descriptor
    if (typeof file === "number" && typeof data === "string" && data.includes(marker) && fs.existsSync(arm)) {
      fs.rmSync(arm, { force: true });
      throw Object.assign(new Error("synthetic write failure"), { code: "EIO" });
    }
    return write.call(this, file, data, ...rest);
  };
  syncBuiltinESMExports();
}
