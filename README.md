# 共用光谱仪工位的盲样曝光与独立验证

fixtures/program.txt 保存现场规程或设备约定。fixtures/records.json 保存与之对应的合成设备记录。

## 交换约定

photons 为三个波长通道的原始计数。tray 的 alias 可重复，material 为物理身份。install 是装载读回，prepare 只表示拟装载。role 为 tune 时，端上有本地读能力，view 才是确知已读。sealed 通道仅封存端有读能力。lock 与 unseal 使用 desk 的本地水位确定先后。槽位抗重放所需的实测安装轮次由仪器提供。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存现场规程和记录原件的 SHA-256。
