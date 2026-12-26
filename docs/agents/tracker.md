# 跨仓联调

- **视频限制**：同步 TranAPI 的可选 `options.rules`、`adaptive` 和按秒或按条的分辨率售价。未设置规则的模型继续使用原参数。计价提示与素材预检见[管理指南](../admin-guide.md)。

- **生成积分预估**。TranAPI 运行时目录通过 `options.image_prices` 下发图片生成和编辑售价。视频沿用 `options.sale_prices`。旧服务端或缺价时保留操作文字。

- **视频中转**：FluxPort 和 ZNT 共用现有 `relay_video` 客户端契约。每家单独配置供应商、模型、授权与价格。音视频临时托管只用于 FluxPort，输入签名链接不下发客户端。 见[管理指南](../admin-guide.md)。
