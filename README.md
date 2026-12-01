# 共用光谱仪工位的盲样曝光与独立验证

fixtures/program.txt 保存现场规程或设备约定。fixtures/records.json 保存与之对应的合成设备记录。

## 交换约定

photons 为三个波长通道的原始计数。tray 的 alias 可重复，material 为物理身份。install 是装载读回，prepare 只表示拟装载。role 为 tune 时，端上有本地读能力，view 才是确知已读。sealed 通道仅封存端有读能力。lock 与 unseal 使用 desk 的本地水位确定先后。槽位抗重放所需的实测安装轮次由仪器提供。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存现场规程和记录原件的 SHA-256。

## 双工位采样与开盲工具

本机模拟两类工位 A/B、调参终端 desk 与封存端 sealer，全部设备交互经回环 TCP 传送换行分隔 JSON（见 `lib/wire.mjs`），不做进程内函数直调。

- `lib/journal.mjs`：每台设备的只增回执日志，哈希链 + HMAC 签名，断链或改字节即报错；写入幂等。
- `lib/devices.mjs`：`Station`（boot 启动编号、断网 outbox 缓存、离线配额、授权状态）、`Desk`（单调 mark 水位、锁定/开盲）、`Sealer`（sealed 通道唯一读取方，开盲前拒绝其它读取）。
- `lib/engine.mjs`：保盲判定核心。以物理 `material` 为准（alias 换号无效）；tune 角色有本地读能力即按可能已读处理；授权在装载读回到达前保持 `awaiting-readback`；锁定后才允许开盲；区分跨轮永久污染与同轮锁定后调参。
- `lib/lab.mjs`：门面。帧经回环总线落引擎/金库并写独立 bus 归档；可从归档完整 `resume`。
- `lib/spectrum.mjs`：只用封存 photons 与锁定参数倍率独立重算光谱并按容差判定。

### 关键规则如何落地

- 断网完成先前获准曝光：曝光依据 `backing` 记为生效授权或离线配额；结果进工位 outbox，重连 `flush` 重发，接收端按幂等键去重。
- 授权不凭“收到”生效：联机授权先 `awaiting-readback`，只有匹配的 `install` 读回到达才转 `effective`；重启清空装载，授权重新挂起。
- 物理批收束：每个 sealed 证据靠 `device:boot` 绑定装载读回，`reconcile` 核对材料与试验代号一致。
- 开盲闸门：未锁定拒绝开盲；跨轮进过调参渠道、或同轮锁定前 desk 有读取机会的材料被 `blocked`。
- 签发分区：`independent` 为可独立比较并定稿，`pending` 区分污染 `blocked` 与缺同步证明 `pending-sync-attestation`；实时帧按送达序号与工位同步水位比较。
- 晚到污染：`review` 输出先前哪些结论撤回独立性、哪些不受影响。
- 追溯：`trace` 给出结论依赖的真实曝光、同材料全部装载读回与光谱独立重算。

### 命令行

`node cli.mjs help` 列出全部命令，数据目录由 `LAB_DATA` 覆盖（默认 `data/lab`）。典型流程：

```
node cli.mjs init --fixtures=fixtures     # 建班并回放合成记录（也可空班 init）
node cli.mjs round --round=1 --tray=red --station=A --materials=X7,X8
node cli.mjs install --station=A --material=X7 --alias=red/1 --role=blind --round=1
node cli.mjs offline --station=A
node cli.mjs expose  --station=A --id=a1 --photons=102,94,120
node cli.mjs online  --station=A && node cli.mjs flush --station=A
node cli.mjs lock --params=p3
node cli.mjs unseal --capture=a1
node cli.mjs attest --station=A
node cli.mjs issue            # 独立可比较 / 待核查 / 未开盲
node cli.mjs review           # 晚到污染后的结论重审
node cli.mjs next --station=B --round=2
node cli.mjs trace --exposure=a1
node cli.mjs reconcile
```

测试：`node --test`（输入校验、回环分片、引擎判定、设备端到端共 30 项）。
