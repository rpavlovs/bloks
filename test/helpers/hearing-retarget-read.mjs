// Test child only: retarget the synthetic proposal during its first read.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { BLOKS_TEST_HEARING_ARM: arm, BLOKS_TEST_HEARING_WATCH: source,
  BLOKS_TEST_HEARING_LINK: link, BLOKS_TEST_HEARING_OTHER: other } = process.env;
if (arm && source && link && other) {
  const read = fs.readSync;
  fs.readSync = function (fd, ...args) {
    const n = read.call(fs, fd, ...args);
    if (!fs.existsSync(arm)) return n;
    let opened;
    try { opened = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { return n; }
    if (opened === source) {
      fs.unlinkSync(arm);
      fs.unlinkSync(link);
      fs.symlinkSync(other, link);
    }
    return n;
  };
  syncBuiltinESMExports();
}
