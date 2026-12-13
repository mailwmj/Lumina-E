---
status: accepted
---

# 桌面端通过 VPS 更新清单分发签名更新

GitHub Release 仍是 Windows NSIS 和 macOS universal 产物的来源；客户端只访问 `https://luminae.wmj.lol/updates/latest.json`，由 VPS 静态分发清单与签名包。Rust 更新器下载并验签，WebView 只接收版本、说明、进度和错误码。

发现新版后先征得下载同意，验签下载完成后再由用户选择何时重启安装。本轮不做最低版本或强制更新；将来如需最低版本，由 tranapi 下发 `min_version`，不在静态清单预留字段。

已安装客户端内置 minisign 公钥。签名私钥和密码仅用于发布流水线，并需离线备份；私钥丢失后，信任旧公钥的已安装客户端将无法再通过更新器升级。没有更新器的旧版本需先手工安装第一个带更新器的版本。
