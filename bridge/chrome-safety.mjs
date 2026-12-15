import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync, statSync } from "node:fs";

const REQUIRED_FLAG = "--silent-debugger-extension-api";
const ERROR = `Chrome Bridge cannot verify that this Chrome was launched with ${REQUIRED_FLAG}. Restart Chrome using the configured launcher; browser commands are blocked until then.`;

// Resolve the extension's TCP peer to Chrome's network-service process, then
// inspect its browser parent. Profile email alone cannot distinguish two Chrome
// processes using the same profile. Any ambiguity or inspection failure blocks.
export function createChromeVerifier({ exec = execFileSync, read = readFileSync, readlink = readlinkSync, stat = statSync, platform = process.platform, uid = process.getuid?.() } = {}) {
  return function requireSilentChrome(socket) {
    try {
      if (platform !== "linux" || uid == null) throw new Error("unsupported_platform");
      const peer = socket._socket;
      const remotePort = peer?.remotePort;
      const localPort = peer?.localPort;
      if (!Number.isInteger(remotePort) || !Number.isInteger(localPort)) throw new Error("missing_ports");
      const output = exec("ss", ["-H", "-tnp", "state", "established", `( sport = :${remotePort} and dport = :${localPort} )`], { encoding: "utf8", timeout: 3000 });
      const lines = output.trim().split("\n").filter(Boolean);
      if (lines.length !== 1 || !/\b127\.0\.0\.1:|\[::1\]:/.test(lines[0])) throw new Error("ambiguous_connection");
      const pids = [...lines[0].matchAll(/\bpid=(\d+)/g)].map(m => Number(m[1]));
      if (pids.length !== 1) throw new Error("unknown_peer");
      const networkPid = pids[0];
      if (stat(`/proc/${networkPid}`).uid !== uid) throw new Error("wrong_user");
      // Chrome rewrites its process title into a space-separated cmdline on Linux.
      const networkArgs = read(`/proc/${networkPid}/cmdline`, "utf8").split(/[\0\s]+/).filter(Boolean);
      const networkExe = readlink(`/proc/${networkPid}/exe`);
      if (!networkArgs.includes("--type=utility") || !networkArgs.includes("--utility-sub-type=network.mojom.NetworkService")) throw new Error("not_chrome_network_service");
      const processStat = read(`/proc/${networkPid}/stat`, "utf8");
      const match = processStat.match(/^\d+ \(.*\) \S (\d+) /);
      if (!match) throw new Error("unknown_parent");
      const parent = Number(match[1]);
      if (stat(`/proc/${parent}`).uid !== uid || readlink(`/proc/${parent}/exe`) !== networkExe) throw new Error("unknown_browser");
      const args = read(`/proc/${parent}/cmdline`, "utf8").split(/[\0\s]+/).filter(Boolean);
      if (args.some(arg => arg.startsWith("--type=")) || !args.includes(REQUIRED_FLAG)) throw new Error("flag_missing");
    } catch {
      throw new Error(ERROR);
    }
  };
}

export const requireSilentChrome = createChromeVerifier();
