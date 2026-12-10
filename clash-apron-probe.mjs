// 另起一个 mihomo，不连接、不重载正在运行的 Clash。
// 配置里的每个节点各测一条：本机 -> 该节点 -> 停机坪。
// 临时路由把这些节点 IP 从物理网卡送出去，避免被主进程 Tun 吃掉。
// 正常退出、Ctrl+C、未捕获异常都会停内核、删路由、删临时目录。

import crypto from "node:crypto";
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const TIMEOUT_MS = 8000;
const BATCH = 8;
const TEST_URL = "http://www.gstatic.com/generate_204";

const CONFIG_PATH = path.join(
  process.env.APPDATA || "",
  "io.github.clash-verge-rev.clash-verge-rev",
  "clash-verge.yaml",
);
const MANIFEST = path.join(os.tmpdir(), "clash-apron-manifest.json");
const SKIP_TYPE = new Set([
  "direct",
  "reject",
  "reject-drop",
  "pass",
  "dns",
  "compatible",
  "selector",
  "urltest",
  "fallback",
  "loadbalance",
  "relay",
]);

const live = { pid: 0, token: "", dir: "", routes: [], child: null, armed: false };
const coreLogs = [];

function formatLine(nodeLabel, apronLabel, delay) {
  const value = delay == null ? "timeout" : delay + " ms";
  return nodeLabel + "\t->\t" + apronLabel + "\t延迟:" + value;
}

function unquote(value) {
  const text = String(value ?? "").trim();
  if (
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2) ||
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2)
  ) {
    return text.slice(1, -1);
  }
  return text;
}

function itemIndent(lines) {
  const match = lines[0].match(/^(\s*)-\s+/);
  return match ? match[1].length : 0;
}

function fieldRaw(line, indent, key) {
  const dash = " ".repeat(indent) + "- " + key + ":";
  const nested = " ".repeat(indent + 2) + key + ":";
  if (line.startsWith(dash)) return line.slice(dash.length);
  if (line.startsWith(nested)) return line.slice(nested.length);
  return null;
}

function getField(lines, key) {
  const indent = itemIndent(lines);
  for (const line of lines) {
    const raw = fieldRaw(line, indent, key);
    if (raw != null) return unquote(raw);
  }
  return "";
}

function yamlScalar(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_.:-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

function setField(lines, key, value) {
  const indent = itemIndent(lines);
  const body = key + ": " + yamlScalar(value);
  let found = false;
  const next = lines.map((line, index) => {
    if (fieldRaw(line, indent, key) == null) return line;
    found = true;
    const lead = index === 0 ? " ".repeat(indent) + "- " : " ".repeat(indent + 2);
    return lead + body;
  });
  if (!found) next.push(" ".repeat(indent + 2) + body);
  return next;
}

function dropField(lines, key) {
  const indent = itemIndent(lines);
  return lines.filter((line) => fieldRaw(line, indent, key) == null);
}

function dedent(lines) {
  const indent = itemIndent(lines);
  if (!indent) return lines.slice();
  const prefix = " ".repeat(indent);
  return lines.map((line) => (line.startsWith(prefix) ? line.slice(indent) : line));
}

function sectionBody(text, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line === key || line.startsWith(key + " "));
  if (start < 0) return [];
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z0-9-]+:/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body;
}

function splitList(lines) {
  const items = [];
  let current = [];
  let base = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = line.match(/^(\s*)-\s+/);
    if (match && (base == null || match[1].length === base)) {
      if (current.length) items.push(current);
      base = match[1].length;
      current = [line];
    } else if (current.length) {
      current.push(line);
    }
  }
  if (current.length) items.push(current);
  return items;
}

function payloadLines(providerBody) {
  const chunks = [];
  let current = null;
  for (const line of providerBody) {
    if (/^\s+payload:\s*$/.test(line)) {
      if (current) chunks.push(current);
      current = [];
      continue;
    }
    if (current && /^ {0,2}[A-Za-z0-9-]+:/.test(line)) {
      chunks.push(current);
      current = null;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) chunks.push(current);
  return chunks;
}

function isIp(host) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  return host.split(".").every((part) => Number(part) <= 255);
}

function isPrivate(ip) {
  if (ip.startsWith("10.") || ip.startsWith("127.") || ip.startsWith("192.168.")) return true;
  const second = Number(ip.split(".")[1]);
  return ip.startsWith("172.") && second >= 16 && second <= 31;
}

function isFake(ip) {
  return ip.startsWith("198.18.") || ip.startsWith("198.19.");
}

function readClash(text) {
  const nodes = [];
  for (const lines of splitList(sectionBody(text, "proxies:"))) {
    const name = getField(lines, "name");
    const type = getField(lines, "type").toLowerCase();
    const server = getField(lines, "server");
    const port = getField(lines, "port");
    if (!name || !server || !port || SKIP_TYPE.has(type)) continue;
    nodes.push({ name, server, port, lines });
  }
  const aprons = [];
  for (const chunk of payloadLines(sectionBody(text, "proxy-providers:"))) {
    for (const lines of splitList(chunk)) {
      const name = getField(lines, "name");
      const server = getField(lines, "server");
      const port = getField(lines, "port");
      if (!name || !server || !port) continue;
      aprons.push({ name, server, port, lines });
    }
  }
  const apronKey = new Set(aprons.map((item) => item.name + "\n" + item.server + "\n" + item.port));
  return {
    nodes: nodes.filter((item) => !apronKey.has(item.name + "\n" + item.server + "\n" + item.port)),
    aprons,
  };
}

function rewriteServer(lines, ip) {
  const server = getField(lines, "server");
  if (!ip || !server || server === ip || !isIp(ip)) return lines;
  let next = lines;
  if (!getField(next, "sni") && !isIp(server)) next = setField(next, "sni", server);
  return setField(next, "server", ip);
}

function entryBlock(lines, name, ip) {
  return dedent(dropField(rewriteServer(setField(lines, "name", name), ip), "dialer-proxy"));
}

function apronBlock(lines, name, dialer, ip) {
  return dedent(setField(rewriteServer(setField(lines, "name", name), ip), "dialer-proxy", dialer));
}

function findCore() {
  const guesses = [
    process.env.CLASH_CORE || "",
    "D:\\Program Files\\Clash Verge\\verge-mihomo.exe",
    path.join(process.env.ProgramFiles || "", "Clash Verge", "verge-mihomo.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "", "Clash Verge", "verge-mihomo.exe"),
  ].filter(Boolean);
  for (const guess of guesses) {
    if (fs.existsSync(guess)) return guess;
  }
  const found = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Clash Verge' } | Select-Object -First 1 -ExpandProperty InstallLocation)",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 8000 },
  );
  const dir = String(found.stdout || "").trim().replace(/^"|"$/g, "");
  const core = dir ? path.join(dir, "verge-mihomo.exe") : "";
  return core && fs.existsSync(core) ? core : "";
}

function isAdmin() {
  return spawnSync("net", ["session"], { windowsHide: true, stdio: "ignore" }).status === 0;
}

function tunIsUp() {
  const found = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "$hit = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -like '198.18.*' -or $_.InterfaceAlias -match '^(Mihomo|Meta)$' }; if ($hit) { 'yes' } else { 'no' }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 8000 },
  );
  return String(found.stdout || "").includes("yes");
}

function lowestFive(rows) {
  const best = new Map();
  for (const row of rows) {
    if (typeof row.delay !== "number") continue;
    const prev = best.get(row.node.name);
    if (!prev || row.delay < prev.delay) best.set(row.node.name, row);
  }
  return [...best.values()].sort((a, b) => a.delay - b.delay).slice(0, 5);
}

function physicalRoute() {
  const found = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Where-Object { $_.NextHop -and $_.NextHop -ne '0.0.0.0' -and $_.NextHop -notlike '198.18.*' -and $_.InterfaceAlias -notmatch 'Mihomo|Meta|tun|clash|vEthernet|WSL|Loopback' } | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1 | ForEach-Object { $_.ifIndex.ToString() + '|' + $_.NextHop }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 8000 },
  );
  const [ifIndex, gateway] = String(found.stdout || "").trim().split("|");
  if (!ifIndex || !gateway) throw new Error("找不到物理网卡，测速无法避开 Tun");
  return { ifIndex, gateway };
}

function saveManifest() {
  if (!live.armed) return;
  fs.writeFileSync(
    MANIFEST,
    JSON.stringify({ pid: live.pid || 0, token: live.token, dir: live.dir, routes: live.routes }),
  );
}

function addRoute(ip, gateway, ifIndex) {
  const args = ["add", ip, "mask", "255.255.255.255", gateway, "metric", "1", "if", String(ifIndex)];
  let result = spawnSync("route", args, { windowsHide: true, stdio: "ignore" });
  if (result.status !== 0 && hostRouteExists(ip)) {
    spawnSync("route", ["delete", ip, "mask", "255.255.255.255"], { windowsHide: true, stdio: "ignore" });
    result = spawnSync("route", args, { windowsHide: true, stdio: "ignore" });
  }
  if (result.status !== 0) return false;
  live.routes.push(ip);
  saveManifest();
  return true;
}

function hostRouteExists(ip) {
  if (!isIp(ip)) return false;
  const result = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "if (Get-NetRoute -DestinationPrefix '" + ip + "/32' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 8000 },
  );
  return String(result.stdout || "").includes("yes");
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      sleepSync(200);
    }
  }
  return false;
}

function killIfOurs(pid, token) {
  if (!pid || !token) return;
  const id = Number(pid);
  if (!id) return;
  spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "$p=Get-CimInstance Win32_Process -Filter \"ProcessId=" +
        id +
        "\"; if ($p -and $p.Name -like '*mihomo*' -and $p.CommandLine -like '*" +
        token +
        "*') { Stop-Process -Id $p.ProcessId -Force }",
    ],
    { windowsHide: true, timeout: 8000 },
  );
}

function cleanupSync() {
  try {
    if (live.child) {
      const pid = live.pid;
      try { live.child.stdout.destroy(); } catch { /* pipe already closed */ }
      try { live.child.stderr.destroy(); } catch { /* pipe already closed */ }
      try { live.child.unref(); } catch { /* already dead */ }
      try { live.child.kill(); } catch { /* already dead */ }
      const killed = pid
        ? spawnSync("taskkill", ["/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" })
        : null;
      live.child = null;
      if (!killed || killed.status === 0 || killed.status === 128) live.pid = 0;
    } else if (live.pid) {
      killIfOurs(live.pid, live.token);
      live.pid = 0;
    }
    const left = [];
    for (const ip of live.routes) {
      const removed = spawnSync("route", ["delete", ip, "mask", "255.255.255.255"], {
        windowsHide: true,
        stdio: "ignore",
      });
      if (removed.status !== 0 && hostRouteExists(ip)) left.push(ip);
    }
    live.routes = left;
    if (live.dir && removeDir(live.dir)) live.dir = "";
    if (!live.dir && live.routes.length === 0) {
      try {
        fs.rmSync(MANIFEST, { force: true });
      } catch {
        // ignore
      }
    } else {
      saveManifest();
    }
  } catch {
    // 退出阶段不再抛
  }
}

function cleanupFromDisk() {
  let disk = null;
  try {
    disk = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  } catch {
    return { routes: [], dir: "", removed: [], removedDir: false };
  }
  const hadRoutes = Array.isArray(disk.routes) ? disk.routes.slice() : [];
  const hadDir = disk.dir || "";
  live.pid = disk.pid || 0;
  live.token = disk.token || "";
  live.dir = hadDir;
  live.routes = hadRoutes.slice();
  live.child = null;
  live.armed = true;
  cleanupSync();
  const left = {
    routes: live.routes.slice(),
    dir: live.dir,
    removed: hadRoutes.filter((ip) => !live.routes.includes(ip)),
    removedDir: Boolean(hadDir) && !live.dir,
  };
  live.armed = false;
  live.pid = 0;
  live.child = null;
  if (!left.routes.length && !left.dir) {
    live.token = "";
    live.dir = "";
    live.routes = [];
  }
  return left;
}

function printCleanup(left, standalone) {
  if (left.removed.length) console.log("已清掉临时路由: " + left.removed.join("、"));
  if (left.removedDir) console.log("已删掉临时目录");
  if (!left.routes.length && !left.dir) {
    if (standalone && !left.removed.length && !left.removedDir) console.log("没有残留");
    return true;
  }
  const stuck = [];
  if (left.routes.length) stuck.push("临时路由 " + left.routes.join("、"));
  if (left.dir) stuck.push("目录 " + left.dir);
  console.log("清不掉: " + stuck.join("；"));
  if (!isAdmin()) console.log("请用管理员运行: node clash-apron-probe.mjs --cleanup");
  return false;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// shortcut: 只取 A 记录。没有 IPv4 的节点记 timeout，要测 IPv6 再补 AAAA 和对应路由。
function firstReal(ips) {
  return (ips || []).find((ip) => isIp(ip) && !isFake(ip)) || "";
}

function proxyDnsUrls(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "proxy-server-nameserver:");
  if (start < 0) return [];
  const urls = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("- ")) break;
    const url = trimmed.slice(2).trim();
    if (url.startsWith("https://")) urls.push(url);
  }
  return urls.sort((left, right) => {
    const leftIp = isIp(new URL(left).hostname) ? 0 : 1;
    const rightIp = isIp(new URL(right).hostname) ? 0 : 1;
    return leftIp - rightIp;
  });
}

function dnsWireQuery(host) {
  const parts = [Buffer.from([0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])];
  host.split(".").forEach((label) => {
    parts.push(Buffer.from([label.length]), Buffer.from(label));
  });
  parts.push(Buffer.from([0, 0, 1, 0, 1]));
  return Buffer.concat(parts).toString("base64url");
}

function parseDnsA(buf) {
  let offset = 12;
  const skipName = () => {
    while (offset < buf.length) {
      const len = buf[offset];
      if ((len & 0xc0) === 0xc0) {
        offset += 2;
        return;
      }
      if (len === 0) {
        offset += 1;
        return;
      }
      offset += len + 1;
    }
  };
  const questions = buf.readUInt16BE(4);
  const answers = buf.readUInt16BE(6);
  for (let index = 0; index < questions; index += 1) {
    skipName();
    offset += 4;
  }
  const ips = [];
  for (let index = 0; index < answers; index += 1) {
    skipName();
    const type = buf.readUInt16BE(offset);
    const length = buf.readUInt16BE(offset + 8);
    if (type === 1 && length === 4) {
      ips.push(Array.from(buf.subarray(offset + 10, offset + 14)).join("."));
    }
    offset += 10 + length;
  }
  return ips;
}

function dohA(url, host) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve("");
      return;
    }
    target.searchParams.set("dns", dnsWireQuery(host));
    // 配置里的解析地址是 IP，证书对不上这个 IP。
    const req = https.get(
      target,
      { rejectUnauthorized: false, headers: { accept: "application/dns-message" }, timeout: 8000 },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve("");
            return;
          }
          try {
            resolve(firstReal(parseDnsA(Buffer.concat(chunks))));
          } catch {
            resolve("");
          }
        });
      },
    );
    req.on("error", () => resolve(""));
    req.on("timeout", () => {
      req.destroy();
      resolve("");
    });
  });
}

async function resolve4(host, dnsUrls) {
  if (isIp(host)) return isFake(host) ? "" : host;
  for (const url of dnsUrls || []) {
    const ip = await dohA(url, host);
    if (ip) return ip;
  }
  const resolver = new Resolver();
  resolver.setServers(["223.5.5.5", "119.29.29.29"]);
  try {
    const ips = await Promise.race([
      resolver.resolve4(host),
      new Promise((resolve) => setTimeout(() => resolve([]), 4000)),
    ]);
    return firstReal(ips);
  } catch {
    return "";
  }
}

function buildConfig(blocks, controller, secret, mixed) {
  return [
    "bind-address: 127.0.0.1",
    "mixed-port: " + mixed,
    "allow-lan: false",
    "mode: direct",
    "log-level: error",
    "ipv6: false",
    "find-process-mode: off",
    "geo-auto-update: false",
    "external-controller: 127.0.0.1:" + controller,
    "secret: " + yamlScalar(secret),
    "dns:",
    "  enable: true",
    "  ipv6: false",
    "  enhanced-mode: normal",
    "  nameserver:",
    "    - 223.5.5.5",
    "proxies:",
    blocks.map((block) => block.join("\n")).join("\n"),
    "",
  ].join("\n");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function coreLogTail() {
  return coreLogs
    .join("")
    .replace(/(password|username|uuid|private-key)(:\s*)\S+/gi, "$1$2*")
    .slice(-600);
}

async function waitReady(port, secret, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("测速内核退出了\n" + coreLogTail());
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/version", {
        headers: { Authorization: "Bearer " + secret },
      });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await sleep(200);
  }
  throw new Error("测速内核没有就绪\n" + coreLogTail());
}

async function delayOf(port, secret, name) {
  const url =
    "http://127.0.0.1:" +
    port +
    "/proxies/" +
    encodeURIComponent(name) +
    "/delay?timeout=" +
    TIMEOUT_MS +
    "&url=" +
    encodeURIComponent(TEST_URL);
  try {
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + secret },
      signal: AbortSignal.timeout(TIMEOUT_MS + 3000),
    });
    const body = await response.json().catch(() => ({}));
    return response.ok && typeof body.delay === "number" ? body.delay : null;
  } catch {
    return null;
  }
}

async function selfCheck() {
  if (formatLine("香港[1.2.3.4]", "洛杉矶[9.9.9.9]", 186) !== "香港[1.2.3.4]\t->\t洛杉矶[9.9.9.9]\t延迟:186 ms") {
    throw new Error("延迟格式不对");
  }
  if (!formatLine("A[1.1.1.1]", "洛杉矶[9.9.9.9]", null).endsWith("\t延迟:timeout")) {
    throw new Error("超时格式不对");
  }
  const ranked = lowestFive([
    { node: { name: "慢" }, delay: 300 },
    { node: { name: "慢" }, delay: 50 },
    { node: { name: "快" }, delay: 10 },
    { node: { name: "无" }, delay: null },
  ]);
  if (ranked.map((row) => row.node.name + row.delay).join(",") !== "快10,慢50") {
    throw new Error("最低延迟排错了");
  }

  const fixture = [
    "proxies:",
    "- name: '发布页: a'",
    "  type: anytls",
    "  server: a.example",
    "  port: 1",
    "  alpn:",
    "  - h2",
    "  sni: example.com",
    "proxy-providers:",
    "  landing:",
    "    payload:",
    "    - name: 洛杉矶",
    "      type: socks5",
    "      server: 9.9.9.9",
    "      port: 1080",
    "      dialer-proxy: 登机口",
    "proxy-groups:",
  ].join("\n");
  const parsed = readClash(fixture);
  if (parsed.nodes.length !== 1 || parsed.aprons.length !== 1) throw new Error("样例解析失败");
  const entry = entryBlock(parsed.nodes[0].lines, "n0", "1.2.3.4");
  if (getField(entry, "name") !== "n0" || getField(entry, "server") !== "1.2.3.4") {
    throw new Error("节点改写失败");
  }
  if (getField(entry, "sni") !== "example.com" || !entry.some((line) => line.trim() === "- h2")) {
    throw new Error("改写弄丢了字段");
  }
  const apron = apronBlock(parsed.aprons[0].lines, "c0", "n0", "9.9.9.9");
  if (getField(apron, "dialer-proxy") !== "n0" || getField(apron, "server") !== "9.9.9.9") {
    throw new Error("停机坪改写失败");
  }

  if (fs.existsSync(CONFIG_PATH)) {
    const real = readClash(fs.readFileSync(CONFIG_PATH, "utf8"));
    if (!real.nodes.length || !real.aprons.length) throw new Error("当前配置里没有节点或停机坪");
    const kept = (lines, indent) =>
      lines
        .filter((line) =>
          ["name", "server", "sni", "dialer-proxy"].every((key) => fieldRaw(line, indent, key) == null),
        )
        .map((line) => line.trim())
        .join("\n");
    real.nodes.forEach((node, index) => {
      const indent = itemIndent(node.lines);
      const server = getField(node.lines, "server");
      const ip = isIp(server) ? server : "1.2.3.4";
      const hadSni = getField(node.lines, "sni");
      const block = entryBlock(node.lines, "n" + index, ip);
      if (getField(block, "name") !== "n" + index || getField(block, "server") !== ip) {
        throw new Error("节点改写失败");
      }
      if (hadSni && getField(block, "sni") !== hadSni) throw new Error("sni 被改了");
      if (kept(node.lines, indent) !== kept(block, 0)) throw new Error("节点字段被改动了");
    });
    const sampleHost = real.nodes.map((node) => node.server).find((server) => server && !isIp(server));
    if (sampleHost) {
      const ip = await resolve4(sampleHost, proxyDnsUrls(fs.readFileSync(CONFIG_PATH, "utf8")));
      if (!ip) throw new Error("节点域名没有解析到 IP: " + sampleHost);
    }
    console.log("self-check ok nodes=" + real.nodes.length + " aprons=" + real.aprons.length);
    return;
  }
  console.log("self-check ok");
}

async function main() {
  spawnSync("chcp.com", ["65001"], { stdio: "ignore", windowsHide: true });
  if (process.argv.includes("--cleanup")) {
    const left = cleanupFromDisk();
    if (!printCleanup(left, true)) process.exitCode = 1;
    return;
  }
  if (process.argv.includes("--self-check")) {
    await selfCheck();
    return;
  }
  if (process.argv.includes("--help")) {
    console.log("仅支持 Windows。Tun 关掉再运行，或用管理员运行。");
    console.log("node clash-apron-probe.mjs              测全部能解析的节点");
    console.log("node clash-apron-probe.mjs --cleanup    只清临时路由、目录和脚本拉起的内核");
    console.log("node clash-apron-probe.mjs --self-check 只检查解析和输出格式");
    console.log("超时、并发、测速网址改脚本顶部 TIMEOUT_MS、BATCH、TEST_URL");
    console.log("输出: 代理节点名[ip] -> 停机坪名[ip]  延迟:timeout/123 ms");
    return;
  }

  const leftover = cleanupFromDisk();
  if (!printCleanup(leftover, false)) {
    process.exitCode = 1;
    return;
  }
  let text = "";
  try {
    text = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch {
    throw new Error("读不到 Clash 配置: " + CONFIG_PATH);
  }
  const { nodes, aprons } = readClash(text);
  if (!nodes.length) throw new Error("配置里没有代理节点");
  if (!aprons.length) throw new Error("配置里没有停机坪");
  const core = findCore();
  if (!core) throw new Error("找不到 verge-mihomo.exe");
  const tun = tunIsUp();
  if (tun && !isAdmin()) {
    console.log("Tun 开着，二选一：");
    console.log("1. 关掉 Tun 后再运行，不需要管理员权限");
    console.log("2. 用管理员身份运行");
    process.exitCode = 1;
    return;
  }

  const dnsUrls = proxyDnsUrls(text);
  const hosts = new Set();
  nodes.forEach((node) => hosts.add(node.server));
  aprons.forEach((apron) => hosts.add(apron.server));
  const ipOf = new Map();
  await Promise.all(
    [...hosts].map(async (host) => {
      ipOf.set(host, await resolve4(host, dnsUrls));
    }),
  );

  nodes.forEach((node, index) => {
    node.key = "n" + index;
    node.ip = ipOf.get(node.server) || "";
  });
  aprons.forEach((apron) => {
    apron.ip = ipOf.get(apron.server) || "";
  });
  const skipped = nodes.filter((node) => !node.ip);
  const usableNodes = nodes.filter((node) => node.ip);
  const usableAprons = aprons.filter((apron) => apron.ip);
  if (skipped.length) console.log("跳过没有 IP 的节点: " + skipped.map((node) => node.name).join("、"));
  if (!usableAprons.length) throw new Error("停机坪没有可用 IP");
  if (!usableNodes.length) throw new Error("没有能解析出 IP 的节点");

  const rows = [];
  for (const node of usableNodes) {
    for (const apron of usableAprons) {
      rows.push({
        node,
        apron,
        label: node.name + "[" + node.ip + "]",
        apronLabel: apron.name + "[" + apron.ip + "]",
        proxy: "",
        delay: null,
      });
    }
  }
  const blocks = [];
  const used = new Set();
  let chain = 0;
  for (const row of rows) {
    if (!used.has(row.node)) {
      used.add(row.node);
      blocks.push(entryBlock(row.node.lines, row.node.key, row.node.ip));
    }
    row.proxy = "c" + chain;
    chain += 1;
    blocks.push(apronBlock(row.apron.lines, row.proxy, row.node.key, row.apron.ip));
  }

  if (!blocks.length) throw new Error("没有能测的节点");
  const gateway = tun ? physicalRoute() : null;
  live.token = "clash-apron-" + crypto.randomBytes(6).toString("hex");
  live.dir = path.join(os.tmpdir(), live.token);
  fs.mkdirSync(live.dir, { recursive: true });
  live.armed = true;
  saveManifest();

  if (tun) {
    const routed = new Set();
    for (const node of usableNodes) {
      if (isPrivate(node.ip) || routed.has(node.ip)) continue;
      routed.add(node.ip);
      if (!addRoute(node.ip, gateway.gateway, gateway.ifIndex)) {
        throw new Error("加临时路由失败: " + node.ip);
      }
    }
  }

  const controller = await freePort();
  const mixed = await freePort();
  const secret = crypto.randomBytes(8).toString("hex");
  const configFile = path.join(live.dir, "config.yaml");
  fs.writeFileSync(configFile, buildConfig(blocks, controller, secret, mixed), "utf8");

  const child = spawn(core, ["-d", live.dir, "-f", configFile], {
    cwd: live.dir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.child = child;
  live.pid = child.pid || 0;
  saveManifest();
  const pushLog = (chunk) => {
    coreLogs.push(String(chunk));
    if (coreLogs.length > 40) coreLogs.shift();
  };
  child.stdout.on("data", pushLog);
  child.stderr.on("data", pushLog);
  child.on("error", () => {});

  await waitReady(controller, secret, child);
  const pending = new Map();
  let next = 0;
  function emit(index, delay) {
    const row = rows[index];
    row.delay = delay;
    pending.set(index, formatLine(row.label, row.apronLabel, delay));
    while (pending.has(next)) {
      process.stdout.write(pending.get(next) + "\n");
      pending.delete(next);
      next += 1;
    }
  }

  let cursor = 0;
  async function worker() {
    while (cursor < rows.length) {
      const index = cursor;
      cursor += 1;
      const row = rows[index];
      if (!row.proxy || child.exitCode != null) {
        emit(index, null);
        continue;
      }
      emit(index, await delayOf(controller, secret, row.proxy));
    }
  }
  const workers = Math.max(1, Math.min(BATCH, rows.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const top = lowestFive(rows);
  process.stdout.write("\n延迟最低\n");
  if (!top.length) {
    process.stdout.write("没有成功的节点\n");
    return;
  }
  top.forEach((row) => process.stdout.write(formatLine(row.label, row.apronLabel, row.delay) + "\n"));
}

process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
process.on("SIGHUP", () => process.exit(129));
process.on("exit", () => {
  if (live.armed) cleanupSync();
});
process.on("uncaughtException", (err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  const message = err && err.message ? err.message : err;
  console.error(message || err);
  process.exit(1);
});

main()
  .catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (live.armed) cleanupSync();
  });
