# 金价执行助手

给黄金现货商的每日执行提示：今天要买/要卖怎么做、价格区间、事件日历与美联储定价、库存水位、机构观点、今日归因。手机网页，可在微信内打开、可添加到桌面。

研究用途，不构成投资建议。

## 结构
```
core/gold_core.js        核心计算（Node 与浏览器通用），参数与回测一致
pipeline/build.mjs       取数 → 计算 → site/data/latest.json → 按状态变化推送（零依赖，Node 20）
config/manual.json       人工维护：投行观点、FOMC 日期与当前利率区间、额外事件、会员与价格
site/                    网页（index.html、manifest、sw.js、icon.svg）
data/                    缓存（上金所、财政部、情绪存档）与推送状态 state.json
.github/workflows/build.yml  定时运行并发布到 GitHub Pages
```

## 数据源
| 数据 | 来源 | 频率 |
|---|---|---|
| Au99.99 日线（元/克） | 上海黄金交易所 /graph/Dailyhq | 日 |
| 盘中估算 | 期金 GC=F × USD/CNY ÷ 31.1035 + 最近一日溢价（Yahoo，延迟约 10 分钟） | 每次运行 |
| 美联储会议定价 | CBOT 联邦基金期货 ZQ（Yahoo）+ 纽约联储 EFFR，按 CME FedWatch 方法 | 每次运行 |
| 2 年 / 3 个月 / 10 年、10 年实际利率 | 美国财政部 | 日 |
| 期货公司观点 | 交易可查 AI 研报（沪金） | 日，自动存档 |
| 投行观点 | config/manual.json 人工维护 | 周 |

## 运行时间（北京时间）
- 07:30：美盘收盘后（周一至周六）
- 15:45：上金所日盘收盘后
- 21:15–05:15 每小时：美盘时段利率预期监测（偏鹰/偏鸽提示）

GitHub 自带定时常延迟数小时。建议在 cron-job.org 建任务，按上面时间调用：
`POST https://api.github.com/repos/<用户>/<仓库>/dispatches`，Header `Authorization: Bearer <细粒度令牌，仅本仓库 Contents 读写>`，Body `{"event_type":"refresh"}`。

## 推送
仓库 Settings → Secrets 设置任意几个即可：`SERVERCHAN_KEY`、`PUSHPLUS_TOKEN`（可加 `PUSHPLUS_TOPIC` 做群组推送给会员）、`WECOM_WEBHOOK`（企业微信群机器人，适合客户群）、`FEISHU_WEBHOOK`。
只在需要动作时推送：执行规则切换（上/下穿 50 日线）、库存信号状态变化、事件前 2 个交易日拆单提醒、事件结果、挂单价触及、利率预期偏鹰/偏鸽。手动运行选 `test` 发测试消息，选 `brief` 发日报。

## 会员与支付（接口已预留，待接入微信支付 / 支付宝）
`config/manual.json` → `paywall`：`enabled` 打开后，`freeSections` 以外的卡片显示为会员内容；`endpoint` 填后台地址。前端约定的后台接口：

| 接口 | 请求 | 返回 |
|---|---|---|
| `POST {endpoint}/order` | `{plan, channel: "wechat" \| "alipay"}` | `{orderId, qrUrl}`（微信 Native 扫码）或 `{orderId, payUrl}`（支付宝网页 / H5） |
| `GET {endpoint}/order/{orderId}` | — | `{paid, token, expires}`，前端每 3 秒轮询，支付成功后保存 token |
| `POST {endpoint}/verify` | `{token}` | `{valid, expires}` |

接入要点：
- 微信支付商户号、支付宝商户（营业执照，个体户可）；后台负责签名、下单、回调验签、发放 token。
- 静态网页上的会员遮罩只是界面层；真正的付费内容应由后台按 token 返回（例如把会员数据从 `site/data` 移到后台接口），否则懂技术的人能直接读取 JSON。
- 国内访问：GitHub Pages 在国内部分地区较慢或不稳定。正式收费前建议迁到国内服务器或对象存储（需要已备案域名），后台与支付回调也放在国内。

## 本地测试
```
node pipeline/build.mjs          # 联网取数
OFFLINE=1 node pipeline/build.mjs # 只用缓存
```
