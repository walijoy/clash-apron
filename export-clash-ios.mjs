import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.join(
  process.env.APPDATA || "",
  "io.github.clash-verge-rev.clash-verge-rev",
);
const srcPath = path.join(appDir, "clash-verge.yaml");
const lines = fs.readFileSync(srcPath, "utf8").split(/\r?\n/);
while (lines.length && lines[lines.length - 1] === "") lines.pop();

function topIndex(key) {
  const index = lines.findIndex((line) => line === key + ":" || line.startsWith(key + ":"));
  if (index < 0) throw new Error("missing section " + key);
  return index;
}

function unquote(value) {
  const text = String(value).trim();
  if (
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2) ||
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2)
  ) {
    return text.slice(1, -1);
  }
  return text;
}

const snifferAt = topIndex("sniffer");
const proxiesAt = topIndex("proxies");
const providersAt = topIndex("proxy-providers");
const groupsAt = topIndex("proxy-groups");
const rulesAt = topIndex("rules");

const header = [
  "# Clash Mi（iOS）",
  "# 从本机 Clash Verge 正在使用的配置导出。",
  "# 「洛杉矶」是停机坪，dialer-proxy 指向「🛫 登机口」。",
  "# 已去掉 Windows 的 tun、命名管道和外部控制接口。到手机上用 Clash Mi 导入后打开 VPN。",
  "mixed-port: 7890",
  "allow-lan: false",
  "mode: rule",
  "log-level: warning",
  "ipv6: true",
  "find-process-mode: off",
  "unified-delay: true",
  "tcp-concurrent: true",
];

const dnsAndSniffer = lines
  .slice(snifferAt, proxiesAt)
  .filter((line) => !line.startsWith("bind-address:"));

const proxyItems = lines.slice(proxiesAt + 1, providersAt);
const providerLines = lines.slice(providersAt + 1, groupsAt);
const landStart = providerLines.findIndex((line) => line.trimStart().startsWith("- name:"));
if (landStart < 0) throw new Error("landing proxy missing");
const landing = providerLines
  .slice(landStart)
  .map((line) => (line.startsWith("    ") ? line.slice(4) : line))
  .filter((line) => line.trim() !== "");
if (!landing.some((line) => line.includes("dialer-proxy:"))) {
  throw new Error("landing proxy has no dialer-proxy");
}
if (proxyItems.some((line) => line.startsWith("- name: 洛杉矶"))) {
  throw new Error("洛杉矶 already in proxies");
}

const groups = lines.slice(groupsAt + 1, rulesAt);
const landGroupAt = groups.findIndex((line) => line === "- name: 🛬 停机坪");
if (landGroupAt < 0) throw new Error("停机坪 group missing");
const landGroupEnd = groups.findIndex((line, index) => index > landGroupAt && line.startsWith("- name:"));
groups.splice(landGroupAt, landGroupEnd - landGroupAt, "- name: 🛬 停机坪", "  type: select", "  proxies:", "  - 洛杉矶");

const want = new Map([
  ["🛫 登机口", "🇺🇸 美国 01 [A]"],
  ["📲 Telegram", "🇭🇰 香港 03 [A]"],
  ["🎶 AI平台", "🇯🇵 日本 02 [A]"],
]);
const applied = [];
const missing = [];
const firstOf = [];

const outGroups = [];
for (let index = 0; index < groups.length; ) {
  if (!groups[index].startsWith("- name:")) {
    outGroups.push(groups[index]);
    index += 1;
    continue;
  }
  let end = index + 1;
  while (end < groups.length && !groups[end].startsWith("- name:")) end += 1;
  const block = groups.slice(index, end);
  const name = unquote(block[0].slice("- name: ".length));
  const proxiesKey = block.findIndex((line) => line === "  proxies:");
  const isSelect = block.some((line) => line === "  type: select");
  if (proxiesKey >= 0) {
    let cursor = proxiesKey + 1;
    const items = [];
    while (cursor < block.length && block[cursor].startsWith("  - ")) {
      items.push(block[cursor]);
      cursor += 1;
    }
    const selected = want.get(name);
    if (selected) {
      const hit = items.findIndex((line) => unquote(line.replace(/^\s*-\s+/, "")) === selected);
      if (hit < 0) missing.push(name + " -> " + selected);
      else {
        if (hit > 0) {
          const [line] = items.splice(hit, 1);
          items.unshift(line);
        }
        applied.push(name + " -> " + selected);
      }
    }
    block.splice(proxiesKey + 1, cursor - (proxiesKey + 1), ...items);
    if (isSelect) firstOf.push(name + " => " + unquote((items[0] || "").replace(/^\s*-\s+/, "")));
  }
  outGroups.push(...block);
  index = end;
}

if (missing.length) throw new Error("selection missing:\n" + missing.join("\n"));

const output = [
  ...header,
  ...dnsAndSniffer,
  "proxies:",
  ...proxyItems,
  ...landing,
  "proxy-groups:",
  ...outGroups,
  ...lines.slice(rulesAt),
].join("\n") + "\n";

if (output.includes("external-controller") || output.includes("device: Mihomo") || output.includes("type: inline")) {
  throw new Error("desktop-only fields still present");
}

const dest = path.join(path.dirname(fileURLToPath(import.meta.url)), "clash-ios.yml");
fs.writeFileSync(dest, output);

const proxyCount = proxyItems.filter((line) => line.startsWith("- name:")).length + 1;
const groupCount = outGroups.filter((line) => line.startsWith("- name:")).length;
const ruleCount = lines.slice(rulesAt + 1).filter((line) => line.startsWith("- ")).length;
console.log(JSON.stringify({
  dest,
  bytes: Buffer.byteLength(output),
  proxyCount,
  groupCount,
  ruleCount,
  applied,
  firstOf,
}, null, 2));
