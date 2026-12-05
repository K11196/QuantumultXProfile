# Quantumult X 自动合并配置（Node.js）

## 方案 B：双上游、按 section 选择性合并

- 老友：`[dns]`、`[policy]`、`[filter]`。
- 墨鱼：其他普通 section 的默认来源；若墨鱼没有某个 section，则回退到老友。
- `[rewrite_remote]`：完全读取仓库根目录的 `rewrite_remote.conf`。
- `[mitm]`：合并两份上游配置中明确声明的 hostname、启用的远程重写模块中明确声明的 hostname，以及 `mitm_extra.conf` 中的手动补充。
- `[server_remote]`：默认清空，避免将私人节点订阅地址或凭据提交到仓库。

## 日常维护

1. 修改 `rewrite_remote.conf` 增删改重写项目。
2. 必要时在 `mitm_extra.conf` 添加你确认需要的域名。
3. 如果上游地址变化，只修改 `config.json` 中对应 URL。
4. 推送到 GitHub，或在 Actions 中手动运行；每天也会自动构建一次。

## 重要说明

- 构建时会实时下载上游，不会把上游配置正文写死在脚本中。
- GitHub Actions 的定时任务可能延迟执行。
- `mitm` 自动提取只识别远程模块中明确写出的 `[mitm]` / `hostname =`。无法读取或未声明的模块会给出警告；不要把模块托管站点域名误当成 App 的 MITM 域名。
- 脚本会过滤 `[mitm]` 中的 `p12` 和 `passphrase` 行。证书文件、密码、节点订阅等私密信息不要提交到公开仓库。请在 Quantumult X 客户端本地完成证书安装与私密设置。
- `policy`、`filter` 等 section 名称按 Quantumult X 配置文件中的 section 名匹配；上游若更名，需在 `config.json` 的 `sectionSources` 中调整。
- 首次启用前建议检查生成的 `dist/QuantumultX.conf`，确认上游 section 结构与本地 QX 版本兼容。
