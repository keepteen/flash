# Keepteen Official Online Firmware Flasher

官方在线固件烧录站仓库，托管于 GitHub Pages，自定义域名：`https://flash.keepteen.com`。

## 目录说明

- `index.html`：在线烧录站主页（面向海外客户，支持浏览器 WebSerial 检测）
- `CNAME`：GitHub Pages 自定义域名配置（`flash.keepteen.com`）
- `firmware/`（后续新增）：存放编译好的 `.hex` / `.bin` 成品固件（请勿上传单片机源代码）

## DNS 解析配置（阿里云）

在主域名 `keepteen.com` 的阿里云云解析 DNS 后台添加：

| 记录类型 | 主机记录 | 记录值 |
| --- | --- | --- |
| `CNAME` | `flash` | `keepteen.github.io` |
