# Clash Apron

[English](README.en.md)

给 Clash Verge 用的全局扩展脚本。流量先从你的机场订阅出去，再接到你自己的一台美国静态家宽机器上。出口是固定的美国住宅 IP，调用 AI 服务时更稳。

脚本会在代理页加上两个策略组：

| 名字 | 含义 |
| --- | --- |
| 🛫 登机口 | 订阅里的机场节点。在这里选从哪条机场线路进入。 |
| 🛬 停机坪 | 你的美国静态家宽。一台已经开好 SOCKS5 的机器，流量从这里离开。 |

停机坪是另外一台机器，地址、端口、账号都要换成你自己的。脚本里的 `6.6.6.6` 只是占位。

接流量的策略组选中「🛬 停机坪」之后，路径是：

```mermaid
flowchart LR
  device[本机] --> node[登机口里选中的机场节点]
  node --> apron[停机坪]
  apron --> site[网站]
```

## 目录

- [开始之前](#开始之前)
- [装上脚本](#装上脚本)
- [在 Clash Verge 里怎么选](#在-clash-verge-里怎么选)
- [让 DNS 不泄露](#让-dns-不泄露)
- [检查从本机->机场节点->落地出口->网站 全链路延迟时间](#检查从本机-机场节点-落地出口-网站-全链路延迟时间)
- [导出到 iPhone](#导出到-iphone)
- [仓库里的文件](#仓库里的文件)

## 开始之前

1. 电脑上已安装 Clash Verge，并且有一份可用的机场订阅。
2. 一台有美国静态家宽 IP 的机器，SOCKS5 已经开好。记下地址、端口、用户名和密码。
3. 测延迟、导出 iPhone 配置这两步只支持 Windows，并且本机要有 Node.js。日常使用脚本本身不需要 Node.js。

## 装上脚本

下面这一整段和 `verge-global-script.js` 相同。先改开头的落地地址，再整段复制。

- `LANDING_NODES`：一台落地机器写一条，多一台就再追加一条。`name` 是它在「停机坪」里显示的名字。`server`、`port`、`username`、`password` 换成你的 SOCKS5。
- `AUTO_GROUP`：改成订阅里自动测速组的名字。很多订阅叫「自动选择」。名字对不上时，登机口里就不会出现这个组。
- `DNS_OVERRIDE`：保持 `false` 时，沿用订阅里的 DNS。要改成 `DNS_NAMESERVERS` 那一组地址时，设为 `true`。后面的 [让 DNS 不泄露](#让-dns-不泄露) 会用到。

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

1. 复制上面整段，贴进 Clash Verge：**订阅 → 全局扩展脚本**。
2. 保存，刷新订阅，然后完全退出 Clash Verge，再重新打开。

订阅里如果还有一份「扩展配置」，它会在全局脚本之后执行。那边也写了 `dns.nameserver` 的话，会盖掉脚本里的 DNS。

## 在 Clash Verge 里怎么选

```mermaid
flowchart TD
  app[本机流量] --> pick{接流量的策略组选了谁}
  pick -->|停机坪| gate[登机口]
  gate --> air[登机口里选中的机场节点]
  air --> land[停机坪]
  land --> site[网站]
  pick -->|某个机场节点| only[那个机场节点]
  only --> site
```

1. 打开「🛫 登机口」。选「自动选择」时，用当时最快的机场节点。选一个具体节点时，就固定走那一条。
2. 打开「🛬 停机坪」，选你的美国静态家宽。示例名字是「洛杉矶」。
3. 回到真正接流量的策略组，选「🛬 停机坪」。这一步选中之后，这组流量才会从美国静态 IP 出去。
4. 把同一组改回某个机场节点，这组就停在机场，不再经过停机坪。其他仍选着停机坪的组保持原样。

停机坪上的节点带有 `dialer-proxy`，指向「🛫 登机口」。连停机坪之前，会先从登机口里当前选中的机场节点出去。这一条由脚本写上，不用在界面里再配一次。

刷新订阅后，「🛬 停机坪」会出现在各个手动选择组里，排在第 2 或第 3 位。第 1 位仍是订阅原来的默认项，所以刷新不会把所有组突然改走美国静态家宽。组里原来只有 1 个节点时，停机坪在第 2 位；原来有 2 个或更多时，在第 3 位。名字里带「直连」「广告」或「REJECT」的组会跳过。

选好之后，代理页应是这样：登机口是机场节点，停机坪是美国静态家宽，接流量的策略组选着停机坪。

![代理页：登机口、停机坪，接流量的组选着停机坪](agent.png)

首页「当前节点」也停在停机坪：

![首页当前节点是停机坪](current.png)

不要点代理页上的「链式代理」。那个按钮可能清掉 `dialer-proxy`，链式就断了。

## 让 DNS 不泄露

只改 `nameserver`，挡不住系统自己发到 53 端口的查询。下面四项一起开：

- 脚本里 `DNS_OVERRIDE` 设为 `true`，用 `DNS_NAMESERVERS` 替换 `dns.nameserver`
- `tun.enable: true`
- `tun.strict-route: true`（严格路由）
- `tun.dns-hijack` 包含 `any:53` 和 `tcp://any:53`，并设置 `tun.dns-mode: hijack`

TUN 这几项在 Clash Verge 的 TUN 设置里保存。不要写进扩展脚本。脚本跑完后，软件会把自己的 `tun.enable`、`auto-route`、`strict-route`、`dns-hijack` 写回去。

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

`auto-route` 把系统路由交给 TUN。`strict-route` 让流量留在这条路由里。`dns-hijack` 把本机 53 端口的查询交给 Clash。

少了劫持或严格路由时，泄露检测里会同时出现运营商 DNS、Cloudflare 和 Google：

![DNS 泄露](dns1.png)

四项都开时，检测结果里只剩 Cloudflare：

![DNS 未泄露](dns2.png)

## 检查从本机->机场节点->落地出口->网站 全链路延迟时间

仅 Windows。本机需要 Node.js，并且 Clash Verge 自带的 `verge-mihomo.exe` 还在。

探测只读取当前配置，另外启动一个内核。它不连接、也不重载你正在用的 Clash。解析不出 IP 的节点会跳过。其余每个节点测一次：本机连到该节点，再连到停机坪，请求 `http://www.gstatic.com/generate_204`。数字是这一次建连花了多久。全部测完后，再列出最快的 5 个。

先关掉 TUN 再测，这时不需要管理员权限。在仓库目录双击 `运行探测.cmd`，或执行：

```text
node clash-apron-probe.mjs
```

TUN 还开着时，脚本会停下来。关掉后再测，或者用管理员身份运行。管理员模式下，脚本会给节点 IP 加临时路由，让测速从物理网卡出去，测完再删掉。测速期间，这几个 IP 上的其他程序也会绕开 Clash。

上次留下的临时路由或临时目录会先清掉。清不掉就停下来，不会接着测。`运行探测.cmd` 后面的参数会原样传给脚本，结束后再清理一次。

| 参数 | 作用 |
| --- | --- |
| （无） | 测当前配置里所有能解析出 IP 的节点 |
| `--cleanup` | 只清理，不测速。删掉上次留下的临时路由、临时目录，并停掉脚本自己拉起的内核。路由删不掉时，用管理员再运行一次 |
| `--help` | 打印用法，不测速 |
| `--self-check` | 检查配置能不能解析、输出格式对不对，不测速。改探测脚本时用 |

超时、同时测几条、测速网址写在 `clash-apron-probe.mjs` 顶部，改完保存再运行。

| 常量 | 默认 | 作用 |
| --- | --- | --- |
| `TIMEOUT_MS` | `8000` | 单条建连超时，单位毫秒。超时记为 `timeout` |
| `BATCH` | `8` | 同时测几条 |
| `TEST_URL` | `http://www.gstatic.com/generate_204` | 建连后请求的地址。内核把 HTTP 200 或 204 当成成功 |

正常退出、Ctrl+C 或脚本报错时，会停掉这个内核，并删掉临时路由和临时目录。

每行一条结果，节点、停机坪、延迟之间用 Tab 分开。全部打完后空一行，再打「延迟最低」和最快的 5 条：

```text
代理节点名[ip]	->	停机坪名[ip]	延迟:186 ms

延迟最低
代理节点名[ip]	->	停机坪名[ip]	延迟:186 ms
```

## 导出到 iPhone

仅 Windows。电脑上的 Clash Verge 要已经按上面选好登机口和停机坪。在仓库目录执行：

```text
node export-clash-ios.mjs
```

脚本读取正在运行的 `clash-verge.yaml`，在仓库目录写出 `clash-ios.yml`。用 Clash Mi 或 Stash 导入。停机坪使用 `dialer-proxy`，手机端需要 Meta 内核。导出时去掉了 Windows 的 TUN、命名管道和外部控制接口，虚拟网卡由 Clash Mi 自己管。

「洛杉矶」会从 inline 节点拆成普通节点，「🛬 停机坪」直接选它。名字来自你在 `LANDING_NODES` 里填的 `name`。导出脚本按「洛杉矶」这个名字查找，改过落地节点的名字时，要一起改 `export-clash-ios.mjs`。

## 仓库里的文件

- `verge-global-script.js`：贴进 Clash Verge 的全局扩展脚本
- `clash-apron-probe.mjs`：延迟探测，仅 Windows
- `运行探测.cmd`：双击运行探测，结束后再清理一次
- `export-clash-ios.mjs`：把当前配置导出成手机用的 yml
- `agent.png`、`current.png`：选好之后，代理页和首页的样子
- `dns1.png`、`dns2.png`：DNS 泄露和未泄露的检测结果
