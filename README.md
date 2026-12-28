# XDSEC 会费账务系统

本系统有以下功能：

- 管账的同学填报收支
- 支持按经办人筛选收支记录
- 关联记录：可把多笔收支相互关联（一对多、多对一，例如一笔支出对应多笔退款收入，或一笔收入对应多笔支出），关联双方均可在列表、详情和导出表中查看，变动记入操作记录
- 标签：可给收支添加多个标签（如「外出参赛」「团建」），支持按标签筛选收支、统计与导出，变动记入操作记录
- 成果展示：管理员可添加比赛成绩、项目成果等成果（名称、类别、日期、说明、链接），可上传图片/PDF 附件（如获奖证书），并关联多笔收支（如比赛报销的 token 费用关联比赛成绩）；所有成员可在首页查看成果、附件及关联收支，关联变动记入账单操作记录；导出 ZIP 的「成果」表、账单「关联成果」列与成果附件同步输出
- 账务统计：按月收支柱状图与各标签收支条形图（随经办人筛选变化），点击月份或标签可直接筛选下方账单
- 页面体验：筛选条件写入地址栏（刷新、分享链接后保持），首屏启动请求合并，`app.js` 按版本长期缓存
- 管理员可对已登记的收支增加或删除凭据；删除凭据时审计记录保留原始文件，可在网页操作记录中查看
- 协会的同学通过协会公号访问系统，查看收支凭据和收支统计
- 管理员可一键导出 ZIP：内含账单表、汇总表与全部凭据附件
- 管理员可在凭据预览弹窗中重命名附件，变更会记入操作记录
- 管理员可通过 QQ 发送消息记账，连接断开时自动重连
- 协会成员登录后可在网页生成只读 Bearer Token，供 AI 助手通过接口查账
- 管理员也可通过协会统一身份认证登录：在后台「统一认证管理员」中配置允许成为管理员的统一认证账号（Kratos 身份 ID、邮箱或用户名）
- 凭据查重：同一份凭据内容（SHA-256 内容指纹）不能重复录入支出
- 数据完整性与异地副本：审计记录哈希链、账本整体摘要、多节点自动快照备份与恢复

Todos:

- [x] 自动审计：防止用同一份凭据录入多次支出
- [x] 去中心化？在协会的其他服务器上部署节点，当单点的数据被篡改时可以自恢复
- [ ] webhook / maillist？有新收支时发送通知

## 配置

复制 `.env.example` 为 `.env` 并按需修改。

### 主副备份机制

`replica/` 目录提供了一个仅依赖 Go 标准库的轻量副本节点，可编译为单个静态二进制，不需要部署主节点的 Node 代码和 SQLite 数据库。它两种连接方式都支持：

- **主动拉取（适合内网/无公网地址的副本）**：配置 `PRIMARY_URL` 和/或 `REPLICA_URLS`，定时轮询对方的 `GET /api/replica/manifest`，摘要变化时再下载 `GET /api/replica/latest` 并校验保存；
- **被动接收/被拉取（适合有公网地址的副本）**：同样开放 `/api/replica/snapshots*`、`/api/replica/manifest`、`/api/replica/latest` 接口，可接受主节点推送，也可被其他副本拉取。

主动拉取型副本即使没有公网地址，也会在每次同步（含定时轮询）后向 `PRIMARY_URL` 调用 `POST /api/replica/checkin` 上报自己当前保存快照的摘要。主节点会保存这些上报并在「数据完整性」面板中对比：一致显示正常，落后显示等待拉取，不一致（同审计数或更前的数据摘要不同）会标红提示并写入服务日志；此外主节点默认每 5 分钟也会自动做一次本地校验与上报摘要比对。

## 部署方式

### 本地运行部署

```bash
npm install
node server.js
```

首次打开页面会引导创建管理员账号和查看账号。

### Docker 部署

```bash
cp .env.example .env     # 填写 PORT、BOT_TOKEN 等
docker compose up -d --build
docker compose ps
docker compose logs -f ledger
```

数据存放在命名卷 `ledger-data` 中，重建镜像或容器不会丢失。

```bash
docker compose up -d --build     # 更新代码后重新构建并启动
docker compose restart           # 重启
docker compose down              # 停止，保留数据
docker compose down -v           # 停止并删除数据卷（会清空账目）
```

如果从旧版本迁移后日志出现 `/app/data` 权限错误，修正数据卷属主：

```bash
docker run --rm --user root -v ledger-data:/data association-ledger:latest \
  chown -R 1000:1000 /data
```

备份/恢复数据卷：

```bash
# 备份到当前目录
docker run --rm -v ledger-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/ledger-data.tar.gz -C /data .

# 恢复
docker run --rm -v ledger-data:/data -v "$PWD":/backup alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/ledger-data.tar.gz -C /data"
```

### 单文件程序部署

用 Bun 把后端编译成一个可直接执行的文件。前端文件、`.env`、PDF 预览资源和数据目录都放在二进制文件旁边。构建脚本可在 Windows/macOS/Linux 上运行，支持交叉编译。

```bash
npm install
npm run build:binary          # 默认 linux-x64；ARM 服务器用 build:binary:linux-arm64
```

构建产物在 `dist/linux-x64/`：

```
dist/linux-x64/
├── ledger          # 单文件可执行程序
├── index.html      # 前端页面
├── app.js          # 前端脚本
├── .env.example
├── vendor/         # PDF 预览依赖（pdf.js）
└── data/           # 首次运行后生成：SQLite 数据库和凭据文件
```

部署：

```bash
scp -r dist/linux-x64 user@server:/opt/ledger
ssh user@server
cd /opt/ledger
chmod +x ledger
cp .env.example .env    # 填写 PORT、BOT_* 等
./ledger
```

默认数据写入二进制旁边的`data/`。若该目录不可写，在`.env`中设置`LEDGER_DATA_DIR=/var/lib/ledger`，并确保运行用户有写权限。