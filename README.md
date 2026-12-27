<p align="center">
  <img src="./docs/kya-kyw-duo-green.png" alt="KYA & KYW" width="680" />
</p>

<h1 align="center">⚡ KYA · KivaYulor Agent</h1>

<p align="center">
  <strong>多引擎 AI 执行中枢 · 多电脑跨网协同 · 极简个人/小团队私有化工作站</strong>
</p>

> 🙏 **开源来源致谢（必读）**
> **KYA（KivaYulor Agent）基于优秀的开源项目 [Yulor (MoeAisaka/yulor)](https://github.com/MoeAisaka/yulor) 进行深度私有化定制、瘦身与架构升级而成！**
> 衷心感谢 Yulor 原作者与社区的开源贡献，本项目严格遵循原项目开源协议，所有核心协议与底座均传承自 [https://github.com/MoeAisaka/yulor](https://github.com/MoeAisaka/yulor)。

---

## ✨ 为什么折腾出 KYA？

原版 Yulor 非常强大，但随着版本演进加入了越来越多面向大型企业的治理功能（部门组织、积分商城、社区广场、排行榜等）。对于**个人极客或小团队私有部署**来说，我们真正想要的是：

- 🚀 **轻装上阵，不烧冤枉 Token**：通过 `privateUiFeatures.ts` 统一开关收起积分商城、社区广场、排行榜、节日装扮与企业钉钉组织同步，**直接短路 9 类无用后台请求**，并精简无用 MCP 工具注入（每轮省约 **1,800 Token**）！
- 👥 **保留开放注册与小团队共享**：完整保留成员邀请、开放注册、成员管理与资源权限授权，随时可以分享给朋友或小团队一起用。
- 💻 **家里 + 公司多台电脑跨网协同**：在任意电脑装上轻量 Agent 连回自己的公网服务器，无需公网 IP、无需局域网 SSH，跨设备无缝调度 Codex / Claude Code / Antigravity。
- 🎙️ **开箱语音对话**：内置 OpenAI 兼容 Whisper 语音转写通道，可直接免费对接硅基流动 `FunAudioLLM/SenseVoiceSmall` 实现语音输入。
- 🔄 **断线自动回退 + 额度护栏**：内置 Socket.IO `websocket + polling` 断线回退、Codex 默认模型护栏与额度并发看板。
- 🧠 **按需加载固定上下文**：新建固定上下文默认采用 `skill_index` 索引外置模式，命中场景才读全文，省钱又清爽。
- 🌐 **无缝联动 [KYW (KY Workspace)](https://github.com/superkiva/kyw)**：内置 SSO 单点跳转，把“对话执行（KYA）”和“个人知识库 + 创意工坊（KYW）”优雅解耦。

---

## 🛠️ 快速部署（Docker Compose）

### 1. 克隆仓库并准备环境变量

```bash
git clone https://github.com/superkiva/kya.git
cd kya/deploy/docker
cp .env.example .env   # 按需修改数据库密码、LMC_MASTER_KEY 与你的域名
```

### 2. 启动服务

```bash
docker compose up -d
```

启动后访问 `http://127.0.0.1:4193`（或你配置的反代域名）即可完成管理员初始化。

### 3. 连接你的多台电脑（执行机）

登录 KYA 网页端 → 点击 **「设备 → 添加执行机」** → 复制页面生成的专属一键命令，在 Windows / macOS / Linux 终端运行并完成浏览器确认即可跨网绑定！

---

## 🤝 姐妹项目

- 📚 **[KYW · KY Workspace](https://github.com/superkiva/kyw)** — 本地优先的个人知识库管理后台 + 决策待审箱 + 自由画布定时定量创意工坊。

---

## 📄 开源协议与致谢

- 原始上游项目：[https://github.com/MoeAisaka/yulor](https://github.com/MoeAisaka/yulor)
- 遵循原仓库 MIT License。欢迎 Star ⭐、提 Issue 或 Fork 打造你自己的私人 AI 中枢！
