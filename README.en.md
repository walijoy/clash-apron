# Clash Apron

[中文](README.md)

A global script for Clash Verge. Traffic leaves through a node from your airport subscription, then through a machine you run on a US static residential IP. The exit is a fixed US home address, which is steadier for AI services.

The script adds two policy groups:

| Name | What it is |
| --- | --- |
| 🛫 登机口 (gate) | Nodes from your subscription. Pick which airport node to enter through. |
| 🛬 停机坪 (apron) | Your US static residential exit: a machine already running SOCKS5. Traffic leaves from here. |

The apron is a separate machine. Replace the address, port, and account with your own. `6.6.6.6` in the script is a placeholder.

When the policy group that carries traffic selects 「🛬 停机坪」, the path is:

```mermaid
flowchart LR
  device[This device] --> node[Airport node selected in the gate]
  node --> apron[Apron]
  apron --> site[Site]
```

## Contents

- [Before you start](#before-you-start)
- [Install the script](#install-the-script)
- [What to select in Clash Verge](#what-to-select-in-clash-verge)
- [Keep DNS from leaking](#keep-dns-from-leaking)
- [Check latency for this device -> airport node -> landing exit -> site](#check-latency-for-this-device---airport-node---landing-exit---site)
- [Export for iPhone](#export-for-iphone)
- [Files](#files)

## Before you start

1. Clash Verge is installed, with a working airport subscription.
2. You have a machine on a US static residential IP, with SOCKS5 already running. Keep its address, port, username, and password.
3. The latency probe and the iPhone export run on Windows and need Node.js. Day-to-day use of the script does not.

## Install the script

The block below is the same text as `verge-global-script.js`. Edit the landing address at the top, then copy the whole block.

- `LANDING_NODES`: one object per landing machine. Append another object for a second exit. `name` is the label shown in the apron group. Replace `server`, `port`, `username`, and `password` with your SOCKS5.
- `AUTO_GROUP`: the url-test group name in your subscription. Many subscriptions call it 「自动选择」. If the name does not match, that group will not appear in the gate.
- `DNS_OVERRIDE`: leave it `false` to keep the subscription DNS. Set it to `true` to replace that list with `DNS_NAMESERVERS`. [Keep DNS from leaking](#keep-dns-from-leaking) uses this.

```javascript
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
```

1. Copy the whole block above into Clash Verge: **Profiles → Global Extend Script**.
2. Save, refresh the profile, quit Clash Verge completely, and open it again.

A profile merge, if you have one, runs after the global script. If that merge also sets `dns.nameserver`, it overwrites the DNS from this script.

## What to select in Clash Verge

```mermaid
flowchart TD
  app[This device] --> pick{What the carrying group selects}
  pick -->|Apron| gate[Gate]
  gate --> air[Airport node selected in the gate]
  air --> land[Apron]
  land --> site[Site]
  pick -->|One airport node| only[That airport node]
  only --> site
```

1. Open 「🛫 登机口」. 「自动选择」 uses whichever airport node is fastest at the time. A specific node stays fixed.
2. Open 「🛬 停机坪」 and select your US static residential exit. The sample name is 「洛杉矶」.
3. In the policy group that actually carries traffic, select 「🛬 停机坪」. That group's traffic then leaves from the US static IP.
4. Switch that same group back to an airport node and it stops at the airport. Other groups that still select the apron stay as they are.

The apron node has `dialer-proxy` set to 「🛫 登机口」. Before it connects to the apron, it goes out through whichever airport node the gate currently has selected. The script writes this. You do not set it again in the UI.

After a refresh, 「🛬 停机坪」 shows up in each manual select group, in position 2 or 3. Position 1 stays the subscription's original default, so a refresh does not send every group out through the US static IP. A group with one existing node gets the apron in position 2. A group with two or more gets it in position 3. Groups whose names contain 「直连」, 「广告」, or `REJECT` are skipped.

The Proxies page should then look like this: the gate is an airport node, the apron is the US static residential IP, and the group that carries traffic selects the apron.

![Proxies: gate, apron, and the carrying group on the apron](agent.png)

The home page current node should also be the apron:

![Home page current node is the apron](current.png)

Do not use the Chain Proxy button on the Proxies page. It can clear `dialer-proxy` and break the chain.

## Keep DNS from leaking

Changing `nameserver` does not catch DNS the computer sends to port 53 on its own. Turn on all four:

- `DNS_OVERRIDE` set to `true`, so `DNS_NAMESERVERS` replaces `dns.nameserver`
- `tun.enable: true`
- `tun.strict-route: true`
- `tun.dns-hijack` includes `any:53` and `tcp://any:53`, with `tun.dns-mode: hijack`

Save the TUN fields in Clash Verge's TUN settings. Leave them out of the extension script. After the script runs, the app writes `tun.enable`, `auto-route`, `strict-route`, and `dns-hijack` back.

```yaml
tun:
  enable: true
  auto-route: true
  strict-route: true
  dns-hijack:
    - any:53
    - tcp://any:53
  dns-mode: hijack
dns:
  enable: true
  nameserver:
    - https://dns.google/dns-query
    - https://cloudflare-dns.com/dns-query
    - 8.8.8.8
    - 4.4.4.4
```

`auto-route` hands system routes to TUN. `strict-route` keeps traffic on that route. `dns-hijack` hands port 53 on this machine to Clash.

With hijack or strict routing missing, a leak test shows your ISP's DNS together with Cloudflare and Google:

![DNS leak](dns1.png)

With all four on, the test shows only Cloudflare:

![No DNS leak](dns2.png)

## Check latency for this device -> airport node -> landing exit -> site

Windows only. You need Node.js, and Clash Verge's `verge-mihomo.exe` must still be on disk.

The probe reads the current config and starts a separate core. It does not connect to or reload the Clash you are using. Nodes that do not resolve to an IP are skipped. Each remaining node is tested once: this device to that node, then to the apron, requesting `http://www.gstatic.com/generate_204`. The number is how long that connection took. When the run finishes, the five fastest results are listed again.

Turn TUN off first. You do not need administrator rights for that. From this directory, double-click `运行探测.cmd`, or run:

```text
node clash-apron-probe.mjs
```

If TUN is still on, the probe stops. Turn it off and run again, or run as administrator. As administrator, the probe adds temporary routes for the node IPs so the test leaves through the physical network card, then deletes those routes. While the test runs, other programs also bypass Clash for those IPs.

Routes or a temp directory left from the last run are removed first. If they cannot be removed, the probe stops and does not test. Arguments after `运行探测.cmd` are passed through. The batch file cleans up once more when it finishes.

| Argument | Effect |
| --- | --- |
| (none) | Test every node in the current config that resolves to an IP |
| `--cleanup` | Clean up only. Delete leftover routes and the temp directory, and stop a core this script started. If a route will not delete, run it again as administrator |
| `--help` | Print usage and do not test |
| `--self-check` | Check that the config parses and the output format is right. Does not test. Use this after editing the probe |

Timeout, batch size, and the test URL are constants at the top of `clash-apron-probe.mjs`. Save the file, then run it again.

| Constant | Default | Effect |
| --- | --- | --- |
| `TIMEOUT_MS` | `8000` | Per-connection timeout in milliseconds. A timeout is recorded as `timeout` |
| `BATCH` | `8` | How many tests run at once |
| `TEST_URL` | `http://www.gstatic.com/generate_204` | Request after connect. The core treats HTTP 200 or 204 as success |

On a normal exit, Ctrl+C, or an error, the probe stops its core and deletes the temporary routes and directory.

Each result is one line. The node, the apron, and the latency are separated by tabs. After the full list, a blank line, then `延迟最低` and the five fastest lines:

```text
node[ip]	->	apron[ip]	延迟:186 ms

延迟最低
node[ip]	->	apron[ip]	延迟:186 ms
```

The labels `延迟` and `延迟最低` are printed in Chinese by the probe.

## Export for iPhone

Windows only. Clash Verge on this PC must already be using the gate and apron as described above. From this directory:

```text
node export-clash-ios.mjs
```

The script reads the running `clash-verge.yaml` and writes `clash-ios.yml` next to itself. Import that file with Clash Mi or Stash. The apron uses `dialer-proxy`, so the phone app needs a Meta core. The export drops the Windows TUN block, the named pipe, and the external controller. Clash Mi owns the VPN interface.

「洛杉矶」 is copied out of the inline provider and becomes a normal proxy. 「🛬 停机坪」 selects it directly. That name comes from `name` in `LANDING_NODES`. The exporter looks for 「洛杉矶」. If you rename the landing node, update `export-clash-ios.mjs` to match.

## Files

- `verge-global-script.js`: paste this into Clash Verge's global extension script
- `clash-apron-probe.mjs`: latency probe, Windows only
- `运行探测.cmd`: double-click to run the probe; it cleans up again when finished
- `export-clash-ios.mjs`: export the current config to a phone yml
- `agent.png`, `current.png`: Proxies page and home page after the groups are selected
- `dns1.png`, `dns2.png`: leak-test results with DNS leaking, and with the four settings on
