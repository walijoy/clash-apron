// Define main function (script entry)
//
// 落地节点写在 LANDING_NODES。它们经 proxy-provider 挂上 dialer-proxy: 登机口。
// 登机口 = 自动选择 + 全部机场节点。选中谁，落地就从谁上车。
// 策略组里选「停机坪」才下车；选同名机场节点则停在机场。
// DNS_OVERRIDE 默认 false，不改订阅的 nameserver。
// 改成 true 时，用 DNS_NAMESERVERS 整表替换 dns.nameserver。
// 订阅扩展配置在本脚本之后执行，那边若写了 dns.nameserver，会盖掉这里。

var DNS_OVERRIDE = false;
var DNS_NAMESERVERS = [
  "https://dns.google/dns-query",
  "https://cloudflare-dns.com/dns-query",
  "8.8.8.8",
  "4.4.4.4"
];

var LANDING_NODES = [
  {
    name: "洛杉矶",
    type: "socks5",
    server: "6.6.6.6",
    port: 6666,
    username: "username if u have",
    password: "password if u have",
    udp: true
  }
];

var GATE_GROUP = "🛫 登机口";
var LAND_GROUP = "🛬 停机坪";
var PROVIDER = "landing";
var AUTO_GROUP = "自动选择";
var CHAIN_SEP = " ➔ ";
var SKIP_GROUP = /直连|广告|REJECT/i;

function isChainName(name) {
  return String(name || "").indexOf(CHAIN_SEP) !== -1;
}

function main(config, profileName) {
  if (DNS_OVERRIDE) {
    config.dns = config.dns || {};
    config.dns.nameserver = DNS_NAMESERVERS.slice();
  }

  config.proxies = config.proxies || [];
  config["proxy-groups"] = config["proxy-groups"] || [];
  config["proxy-providers"] = config["proxy-providers"] || {};

  var landingServers = {};
  var payload = [];
  LANDING_NODES.forEach(function (item) {
    if (!item || !item.name || !item.server || !item.port) return;
    var proxy = {};
    for (var k in item) {
      if (Object.prototype.hasOwnProperty.call(item, k)) proxy[k] = item[k];
    }
    proxy.type = proxy.type || "socks5";
    if (proxy.udp === undefined) proxy.udp = true;
    proxy["dialer-proxy"] = GATE_GROUP;
    payload.push(proxy);
    landingServers[String(item.server)] = true;
  });

  if (payload.length === 0) return config;

  config.proxies = config.proxies.filter(function (p) {
    if (!p || !p.name || isChainName(p.name)) return false;
    if (String(p.name).indexOf("SOCKS5 ") === 0) return false;
    if (landingServers[String(p.server || "")]) return false;
    return true;
  });

  config["proxy-groups"] = config["proxy-groups"].filter(function (g) {
    return g && g.name !== GATE_GROUP && g.name !== LAND_GROUP;
  });
  config["proxy-groups"].forEach(function (g) {
    if (!Array.isArray(g.proxies)) return;
    g.proxies = g.proxies.filter(function (name) {
      return name !== GATE_GROUP && name !== LAND_GROUP && !isChainName(name);
    });
  });

  config["proxy-providers"][PROVIDER] = {
    type: "inline",
    override: { "dialer-proxy": GATE_GROUP },
    payload: payload
  };

  var entries = [];
  var hasAuto = config["proxy-groups"].some(function (g) {
    return g && g.name === AUTO_GROUP;
  });
  if (hasAuto) entries.push(AUTO_GROUP);
  config.proxies.forEach(function (p) {
    if (p && p.name) entries.push(p.name);
  });

  config["proxy-groups"].unshift({
    name: LAND_GROUP,
    type: "select",
    use: [PROVIDER]
  });
  config["proxy-groups"].unshift({
    name: GATE_GROUP,
    type: "select",
    proxies: entries
  });

  config["proxy-groups"].forEach(function (g) {
    if (!g || g.type !== "select" || !Array.isArray(g.proxies)) return;
    if (g.name === GATE_GROUP || g.name === LAND_GROUP) return;
    if (SKIP_GROUP.test(g.name || "")) return;
    // 第 1 位是默认项，停机坪放第 2 或第 3 位。空数组 splice(1) 会落到下标 0。
    if (g.proxies.length === 0) return;
    var at = g.proxies.length === 1 ? 1 : 2;
    g.proxies.splice(at, 0, LAND_GROUP);
  });

  return config;
}
